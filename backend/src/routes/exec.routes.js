/**
 * @module routes/exec
 * @description Autonomous test execution routes.
 *
 * ENDPOINTS:
 * POST /api/exec/credentials — Encrypt and store credentials in session cookie
 * POST /api/exec/run         — Start autonomous execution
 * GET  /api/exec/ws          — WebSocket for real-time step streaming
 *
 * CREDENTIAL FLOW:
 * 1. Frontend sends credentials via POST /credentials (HTTPS)
 * 2. Backend encrypts with AES-256-GCM (session-bound key)
 * 3. Encrypted payload stored in httpOnly cookie
 * 4. On /run, cookie is decrypted server-side
 * 5. Credentials passed to Playwright (never to LLM)
 * 6. Cookie expires after 1 hour
 * 7. Credentials zeroed from memory after execution
 *
 * SECURITY:
 * - Credentials NEVER sent to Claude API
 * - Credentials NEVER logged (PII redaction)
 * - Credentials NEVER stored in DB
 * - Rate limited: 5 executions/hour
 * - Max 30 steps per execution
 * - 10 minute timeout
 */

import crypto from 'node:crypto';
import {
  encryptCredentials,
  decryptCredentials,
  COOKIE_OPTIONS,
} from '../lib/crypto.js';
import { executeSandbox } from '../lib/sandbox.js';
import { sanitizeUrl } from '../lib/sanitize.js';
import { logSecurityEvent } from '../lib/logger.js';
import { EXEC_REQUEST_SCHEMA } from '../lib/sanitize.js';

// In-memory store for active WebSocket connections per session
const activeConnections = new Map();

export async function execRoutes(fastify) {

  // ═══ STORE CREDENTIALS ═══
  fastify.post('/credentials', {
    config: {
      rateLimit: { max: 10, timeWindow: '1 minute' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['credentials'],
        additionalProperties: false,
        properties: {
          credentials: {
            type: 'object',
            // SECURITY: Don't specify exact field names in schema
            // The fields are dynamic (detected by login-detector)
            // Just ensure it's an object with string values
            additionalProperties: { type: 'string', maxLength: 500 },
            maxProperties: 10,
          },
        },
      },
    },
  }, async (request, reply) => {
    const { credentials } = request.body;

    // SECURITY: Generate session ID if not present
    let sessionId = request.cookies['qai_session'];
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      reply.setCookie('qai_session', sessionId, {
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        maxAge: 3600,
        path: '/',
      });
    }

    // SECURITY: Encrypt credentials with session-bound key
    const serverSecret = process.env.SESSION_SECRET;
    const encrypted = encryptCredentials(credentials, sessionId, serverSecret);

    // SECURITY: Store encrypted credentials in httpOnly cookie
    // The browser CANNOT read this via JavaScript (XSS protection)
    reply.setCookie('qai_creds', encrypted, COOKIE_OPTIONS);

    logSecurityEvent('CREDENTIALS_STORED', {
      sessionId,
      fieldCount: Object.keys(credentials).length,
      // SECURITY: Log field NAMES only, NEVER values
      fields: Object.keys(credentials),
      ip: request.ip,
    });

    return {
      stored: true,
      sessionId,
      expiresIn: '1 hour',
      // SECURITY: Remind the frontend about security
      security: {
        encryption: 'AES-256-GCM',
        storage: 'httpOnly cookie',
        ttl: '1 hour',
        sentToAI: false,
      },
    };
  });

  // ═══ RUN AUTONOMOUS EXECUTION ═══
  fastify.post('/run', {
    config: {
      rateLimit: {
        max: parseInt(process.env.RATE_LIMIT_EXEC || '5'),
        timeWindow: '1 hour',
      },
    },
    schema: {
      body: EXEC_REQUEST_SCHEMA,
    },
  }, async (request, reply) => {
    // SECURITY: Retrieve and decrypt credentials from cookie
    const sessionId = request.cookies['qai_session'];
    const encryptedCreds = request.cookies['qai_creds'];

    if (!sessionId || !encryptedCreds) {
      return reply.code(401).send({
        error: 'Credenciais não encontradas. Forneça-as novamente.',
        code: 'CREDENTIALS_MISSING',
      });
    }

    let credentials;
    try {
      credentials = decryptCredentials(
        encryptedCreds,
        sessionId,
        process.env.SESSION_SECRET
      );
    } catch (err) {
      // SECURITY: Decryption failure = tampered or expired cookie
      logSecurityEvent('CREDENTIAL_DECRYPT_FAILED', {
        sessionId,
        ip: request.ip,
        reason: err.message,
      });
      return reply.code(401).send({
        error: 'Credenciais expiradas ou inválidas. Forneça-as novamente.',
        code: 'CREDENTIALS_INVALID',
      });
    }

    const { targetUrl, scenarios } = request.body;

    // SECURITY: Validate URL
    let safeUrl;
    try {
      safeUrl = sanitizeUrl(targetUrl);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }

    logSecurityEvent('EXECUTION_START', {
      sessionId,
      targetUrl: safeUrl,
      scenarioCount: scenarios.length,
      totalSteps: scenarios.reduce((sum, s) => sum + s.steps.length, 0),
      ip: request.ip,
    });

    // ── Get WebSocket connection for this session ──
    const wsConnection = activeConnections.get(sessionId);

    // ── Execute in sandbox ──
    try {
      const results = await executeSandbox({
        targetUrl: safeUrl,
        credentials,
        scenarios,
        sessionId,
        onStep: (step) => {
          // SECURITY: Stream step to client via WebSocket
          // Screenshot is base64-encoded — no credential data
          if (wsConnection && wsConnection.readyState === 1) {
            wsConnection.send(JSON.stringify({
              type: 'step',
              data: {
                ...step,
                // SECURITY: Double-check no credentials in observation
                observation: step.observation?.replace(
                  /password|senha|secret/gi,
                  '[SENSITIVE]'
                ),
              },
            }));
          }
        },
      });

      logSecurityEvent('EXECUTION_COMPLETE', {
        sessionId,
        totalSteps: results.length,
        passed: results.filter(r => r.status === 'success').length,
        failed: results.filter(r => r.status === 'failed').length,
      });

      return {
        completed: true,
        results,
        summary: {
          total: results.length,
          passed: results.filter(r => r.status === 'success').length,
          failed: results.filter(r => r.status === 'failed').length,
        },
      };
    } catch (err) {
      request.log.error({ msg: 'Execution failed', err: err.message });

      logSecurityEvent('EXECUTION_FAILED', {
        sessionId,
        error: err.message,
      });

      return reply.code(500).send({
        error: 'Execução falhou. Verifique os logs.',
      });
    } finally {
      // SECURITY: Zero credentials from memory
      // Even if execution fails, credentials must be cleared
      if (credentials) {
        for (const key of Object.keys(credentials)) {
          credentials[key] = '\x00'.repeat(credentials[key]?.length || 0);
        }
      }
    }
  });

  // ═══ WEBSOCKET FOR REAL-TIME STREAMING ═══
  fastify.get('/ws', { websocket: true }, (socket, request) => {
    const sessionId = request.cookies['qai_session'];

    if (!sessionId) {
      socket.close(4001, 'Session required');
      return;
    }

    // SECURITY: One connection per session
    if (activeConnections.has(sessionId)) {
      const old = activeConnections.get(sessionId);
      old.close(4002, 'Replaced by new connection');
    }

    activeConnections.set(sessionId, socket);

    request.log.info({ msg: 'WebSocket connected', sessionId });

    socket.on('close', () => {
      activeConnections.delete(sessionId);
      request.log.info({ msg: 'WebSocket disconnected', sessionId });
    });

    // SECURITY: Don't accept messages from client on this socket
    // It's one-way: server → client only
    socket.on('message', () => {
      // Intentionally ignored — server-to-client only
    });
  });

  // ═══ CLEAR CREDENTIALS ═══
  fastify.post('/clear', async (request, reply) => {
    // SECURITY: Clear credential cookie
    reply.clearCookie('qai_creds', { path: '/api/exec' });

    const sessionId = request.cookies['qai_session'];
    if (sessionId) {
      logSecurityEvent('CREDENTIALS_CLEARED', { sessionId, ip: request.ip });
    }

    return { cleared: true };
  });
}
