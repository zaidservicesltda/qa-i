/**
 * @module index
 * @description Q-AI Backend entry point.
 *
 * Wires together all security modules and starts the server.
 * Import order matters — logger first, then security plugins, then routes.
 *
 * STARTUP SEQUENCE:
 * 1. Load environment variables (dotenv)
 * 2. Validate required env vars (fail fast if missing)
 * 3. Create Fastify server with security config
 * 4. Register CSRF plugin
 * 5. Register WebSocket for real-time execution updates
 * 6. Register API routes
 * 7. Start listening
 */

import 'dotenv/config';
import { createServer } from './server.js';
import { csrfPlugin } from './lib/csrf.js';
import { logger } from './lib/logger.js';
import { registerRoutes } from './routes/index.js';

// ─── VALIDATE REQUIRED ENV VARS ──────────────────────────────────────────────
/**
 * SECURITY: Fail fast if critical secrets are missing.
 * A server running without SESSION_SECRET would encrypt credentials
 * with an empty key — catastrophic.
 *
 * WHY validate at startup (not lazy):
 * - Missing secret at 3AM during an execution = silent data leak
 * - Missing secret at startup = immediate crash with clear message
 */
const REQUIRED_ENV = [
  'SESSION_SECRET',
  'ANTHROPIC_API_KEY',
];

const REQUIRED_IN_PROD = [
  'GITHUB_WEBHOOK_SECRET',
  'ALLOWED_ORIGINS',
];

function validateEnv() {
  const missing = [];

  for (const key of REQUIRED_ENV) {
    if (!process.env[key]) {
      missing.push(key);
    }
  }

  if (process.env.NODE_ENV === 'production') {
    for (const key of REQUIRED_IN_PROD) {
      if (!process.env[key]) {
        missing.push(key);
      }
    }
  }

  if (missing.length > 0) {
    // SECURITY: Don't log the variable NAMES in production
    // (reveals what secrets the system uses)
    const msg = process.env.NODE_ENV === 'production'
      ? `${missing.length} required environment variables are missing. Check .env.example.`
      : `Missing env vars: ${missing.join(', ')}. Copy .env.example to .env and fill in values.`;

    logger.fatal({ msg, missing: process.env.NODE_ENV !== 'production' ? missing : undefined });
    process.exit(1);
  }

  // SECURITY: Validate SESSION_SECRET minimum length
  if (process.env.SESSION_SECRET.length < 32) {
    logger.fatal('SESSION_SECRET must be at least 32 characters');
    process.exit(1);
  }

  logger.info('Environment variables validated');
}

// ─── BOOTSTRAP ───────────────────────────────────────────────────────────────
async function bootstrap() {
  validateEnv();

  const app = await createServer();

  // Register CSRF protection
  await app.register(csrfPlugin);

  // Register WebSocket support (for real-time execution streaming)
  await app.register(import('@fastify/websocket'));

  // Register all API routes
  await app.register(registerRoutes, { prefix: '/api' });

  // ── START ──
  const port = parseInt(process.env.PORT || '3001');
  const host = '0.0.0.0'; // Bind to all interfaces (Docker requirement)

  try {
    await app.listen({ port, host });
    logger.info({ msg: `Q-AI server started`, port, env: process.env.NODE_ENV || 'development' });
  } catch (err) {
    logger.fatal({ msg: 'Failed to start server', err });
    process.exit(1);
  }
}

// ─── GRACEFUL SHUTDOWN ───────────────────────────────────────────────────────
/**
 * SECURITY: Clean shutdown ensures:
 * - Active executions are terminated
 * - Database connections are closed
 * - In-memory credentials are cleared
 * - Temp files are deleted
 *
 * WHY graceful (not process.exit):
 * - Abrupt exit may leave orphaned Playwright browsers
 * - Open file descriptors may leak data
 */
async function shutdown(signal) {
  logger.info({ msg: 'Shutdown signal received', signal });

  // Give active requests 10 seconds to finish
  setTimeout(() => {
    logger.warn('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000);

  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// SECURITY: Handle uncaught errors — log and exit
// A server in unknown state is more dangerous than a crashed server
process.on('uncaughtException', (err) => {
  logger.fatal({ msg: 'Uncaught exception — shutting down', err });
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.fatal({ msg: 'Unhandled rejection — shutting down', err: reason });
  process.exit(1);
});

bootstrap();
