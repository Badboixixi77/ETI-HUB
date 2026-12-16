import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import http from 'http';
import { Server as SocketServer, Socket } from 'socket.io';
import { appRouter } from './routers';
import { createContext } from './_core/context';
import path from 'path';

const app = express();
const PORT = process.env.PORT || 3001;
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';
const isProd = process.env.NODE_ENV === 'production';

// ── Security middleware ──────────────────────────────────────────────

app.use(
  helmet({
    contentSecurityPolicy: isProd
      ? {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
            fontSrc: ["'self'", 'https://fonts.gstatic.com'],
            imgSrc: ["'self'", 'data:', 'https:'],
            connectSrc: ["'self'", 'ws:', 'wss:'],
          },
        }
      : false,
    crossOriginEmbedderPolicy: false,
  }),
);

app.use(
  cors({
    origin: isProd ? [CLIENT_URL] : ['http://localhost:5173', 'http://localhost:3001'],
    credentials: true,
  }),
);

app.use(cookieParser());
app.use(express.json({ limit: '10mb' }));

// ── Rate limiting ────────────────────────────────────────────────────

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many login attempts, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply login rate limit only to login endpoint
app.use('/api/trpc/auth.login', loginLimiter);

// General API rate limit
app.use(
  '/api',
  rateLimit({
    windowMs: 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

// ── HTTPS redirect in production ─────────────────────────────────────

if (isProd) {
  app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] !== 'https') {
      return res.redirect(301, `https://${req.headers.host}${req.url}`);
    }
    next();
  });
}

// ── tRPC ─────────────────────────────────────────────────────────────

app.use(
  '/api/trpc',
  createExpressMiddleware({ router: appRouter, createContext }),
);

// ── WebSocket (Socket.IO) ────────────────────────────────────────────

const server = http.createServer(app);
const io = new SocketServer(server, {
  cors: {
    origin: isProd ? [CLIENT_URL] : ['http://localhost:5173'],
    credentials: true,
  },
});

// Track online users: userId → socket id
const onlineUsers = new Map<string, string>();

// Extend Socket to carry userId
interface AuthenticatedSocket extends Socket {
  userId?: string;
}

io.on('connection', (socket: AuthenticatedSocket) => {
  socket.on('auth', (userId: string) => {
    onlineUsers.set(userId, socket.id);
    socket.userId = userId;
    // Join a personal room so we can push directly to this user
    socket.join(`user:${userId}`);
    io.emit('presence', { userId, online: true });
  });

  socket.on('disconnect', () => {
    if (socket.userId) {
      onlineUsers.delete(socket.userId);
      io.emit('presence', { userId: socket.userId, online: false });
    }
  });

  socket.on("join_channel", async (channelId: string) => {
    if (!socket.userId) return;
    try {
      const { db, schema } = await import("./db");
      const { eq, and } = await import("drizzle-orm");
      const [member] = await db
        .select()
        .from(schema.channelMembers)
        .where(
          and(
            eq(schema.channelMembers.channelId, channelId),
            eq(schema.channelMembers.userId, socket.userId!),
          ),
        )
        .limit(1);
      if (member) socket.join(`channel:${channelId}`);
      // Silently ignore if not a member
    } catch { /* DB error — don't join */ }
  });

  socket.on("leave_channel", (channelId: string) => {
    socket.leave(`channel:${channelId}`);
  });

  socket.on('message_sent', (data: { channelId: string; message: unknown }) => {
    socket.to(`channel:${data.channelId}`).emit('new_message', data.message);
  });

  socket.on('typing', (data: { channelId: string; userName: string; isTyping: boolean }) => {
    socket.to(`channel:${data.channelId}`).emit('typing', data);
  });
});

/**
 * Push a real-time notification to a specific user via Socket.IO.
 * Call this alongside createNotification() so the bell updates instantly.
 */
export function pushNotificationToUser(userId: string, notification: {
  type: string;
  title: string;
  body?: string;
  link?: string;
}) {
  io.to(`user:${userId}`).emit('notification', notification);
}

// ── Serve static client in production ────────────────────────────────

if (isProd) {
  // When compiled: dist/server/server/index.js → go up 3 levels to reach dist/client
  const clientPath = path.join(__dirname, '..', '..', 'client');

  // Hashed JS/CSS assets — cache for 1 year (they get new hashes on every build)
  app.use('/assets', express.static(path.join(clientPath, 'assets'), {
    maxAge: '1y',
    immutable: true,
  }));

  // Everything else (index.html, icons, manifest) — never cache so deploys are instant
  app.use(express.static(clientPath, { maxAge: 0 }));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(path.join(clientPath, 'index.html'));
  });
}

// ── Start ─────────────────────────────────────────────────────────────

server.listen(PORT, async () => {
  console.log(`ETI Hub server running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);

  // ── Auto-migrate: ensure all schema columns exist ─────────────────
  // Runs safe ALTER TABLE ADD COLUMN IF NOT EXISTS statements so new columns
  // added to the schema are created on the live DB without a manual migration step.
  try {
    const { db } = await import('./db');
    const { sql } = await import('drizzle-orm');
    // Add password_changed_at if it doesn't exist
    await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS "passwordChangedAt" timestamp`);
    // Add audit log columns — using snake_case to match Drizzle schema
    await db.execute(sql`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS "user_email" varchar(320)`);
    await db.execute(sql`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS "target_type" varchar(100)`);
    await db.execute(sql`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS "target_id" varchar(255)`);
    await db.execute(sql`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS "user_agent" varchar(500)`);
    // Create message_reactions table if it doesn't exist
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS message_reactions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji varchar(10) NOT NULL,
        created_at timestamp NOT NULL DEFAULT now()
      )
    `);
    // Unique constraint to prevent duplicate reactions
    await db.execute(sql`
      CREATE UNIQUE INDEX IF NOT EXISTS message_reactions_unique
      ON message_reactions(message_id, user_id, emoji)
    `);
    console.log('[Startup] Schema columns verified ✅');
  } catch (err) {
    console.warn('[Startup] Schema migration warning:', (err as Error).message?.slice(0, 100));
  }

  // ── Security warning: users with default passwords ────────────────
  try {
    const { db, schema } = await import('./db');
    const { isNull } = await import('drizzle-orm');
    const defaultPasswordUsers = await db
      .select({ id: schema.users.id, email: schema.users.email, name: schema.users.name })
      .from(schema.users)
      .where(isNull(schema.users.passwordChangedAt));

    if (defaultPasswordUsers.length > 0) {
      console.warn(
        `\n⚠️  SECURITY WARNING: ${defaultPasswordUsers.length} user(s) have never changed their default password:`
      );
      for (const u of defaultPasswordUsers) {
        console.warn(`   - ${u.name} <${u.email}> (id: ${u.id})`);
      }
      console.warn(`   These accounts are at risk. Notify the users to change their passwords.\n`);
    }
  } catch {
    // DB may not be available yet (first deploy) — swallow silently
  }
});

export { io };
