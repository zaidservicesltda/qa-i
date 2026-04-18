/**
 * @module routes/index
 * @description API route registry. Each route module is isolated
 * and receives the Fastify instance to register its handlers.
 *
 * ROUTE STRUCTURE:
 * POST /api/webhook          — GitHub webhook receiver
 * POST /api/parse-doc        — Parse documentation → extract scenarios
 * POST /api/detect-login     — Analyze URL → detect login fields
 * POST /api/credentials      — Encrypt and store credentials in session
 * POST /api/execute           — Run autonomous test execution
 * GET  /api/execute/status    — WebSocket for execution streaming
 * POST /api/generate-tests   — Generate tests from PR diff via AI
 * POST /api/run-tests        — Execute tests against PR diff via AI
 * POST /api/chat             — Chat with QA agent
 *
 * SECURITY: All POST routes are CSRF-protected (via csrfPlugin)
 * except /api/webhook (which uses HMAC-SHA256 instead)
 */

import { webhookRoutes } from './webhook.routes.js';
import { docRoutes } from './doc.routes.js';
import { execRoutes } from './exec.routes.js';
import { prRoutes } from './pr.routes.js';
import { chatRoutes } from './chat.routes.js';
import { githubRoutes } from './github.routes.js';

export async function registerRoutes(fastify) {
  // Health check (no auth required)
  fastify.get('/health', async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
  }));

  // Register route modules
  await fastify.register(webhookRoutes, { prefix: '/webhook' });
  await fastify.register(docRoutes, { prefix: '/doc' });
  await fastify.register(execRoutes, { prefix: '/exec' });
  await fastify.register(prRoutes, { prefix: '/pr' });
  await fastify.register(chatRoutes, { prefix: '/chat' });
  await fastify.register(githubRoutes, { prefix: '/github' });
}
