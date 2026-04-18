/**
 * @module csrf
 * @description CSRF (Cross-Site Request Forgery) protection.
 *
 * WHY CSRF protection is needed even with SameSite=Strict cookies:
 * - SameSite=Strict is supported by all modern browsers BUT
 *   older browsers may not enforce it
 * - Defense in depth: if SameSite is somehow bypassed,
 *   CSRF tokens provide a second layer
 *
 * IMPLEMENTATION: Double-Submit Cookie Pattern
 * 1. Server generates a random CSRF token
 * 2. Token is set as a cookie (httpOnly=false — JS must read it)
 * 3. Client sends the token in X-CSRF-Token header
 * 4. Server compares cookie value vs header value
 *
 * WHY double-submit (not synchronizer token):
 * - Stateless: no server-side session storage needed
 * - Works with distributed systems (multiple API servers)
 * - The cookie is SameSite=Strict, so attacker can't read it
 *
 * OWASP 2025 MAPPING:
 * - A01 Broken Access Control: Prevent unauthorized state changes
 */

import crypto from 'node:crypto';

// ─── CONSTANTS ───────────────────────────────────────────────────────────────
const CSRF_COOKIE_NAME = '__qai_csrf';
const CSRF_HEADER_NAME = 'x-csrf-token';
const CSRF_TOKEN_LENGTH = 32; // 256-bit random token

// ─── GENERATE TOKEN ──────────────────────────────────────────────────────────
/**
 * Generate a cryptographically random CSRF token.
 * @returns {string} Hex-encoded 32-byte token
 */
export function generateCsrfToken() {
  return crypto.randomBytes(CSRF_TOKEN_LENGTH).toString('hex');
}

// ─── CSRF COOKIE OPTIONS ─────────────────────────────────────────────────────
/**
 * Cookie options for the CSRF token.
 *
 * NOTE: httpOnly is FALSE here — intentionally!
 * The client JavaScript MUST be able to read this cookie
 * to include it in the X-CSRF-Token header.
 *
 * SameSite=Strict ensures the cookie is never sent cross-origin,
 * so an attacker on evil.com can't read or send it.
 */
export const CSRF_COOKIE_OPTIONS = {
  httpOnly: false,      // Client JS must read this to set header
  secure: true,         // HTTPS only
  sameSite: 'strict',   // Never sent cross-origin
  maxAge: 3600,         // 1 hour
  path: '/',            // Available on all paths
};

// ─── FASTIFY PLUGIN ──────────────────────────────────────────────────────────
/**
 * Fastify plugin that adds CSRF protection.
 *
 * Automatically:
 * 1. Sets CSRF cookie on GET requests (token generation)
 * 2. Validates CSRF token on POST/PUT/DELETE requests
 *
 * Usage:
 *   await app.register(csrfPlugin);
 *   // All state-changing routes are now CSRF-protected
 */
export async function csrfPlugin(fastify) {
  // Set CSRF cookie on every GET response
  // (so the client always has a fresh token)
  fastify.addHook('onSend', async (request, reply) => {
    if (request.method === 'GET') {
      const token = generateCsrfToken();
      reply.setCookie(CSRF_COOKIE_NAME, token, CSRF_COOKIE_OPTIONS);
    }
  });

  // Validate CSRF on state-changing methods
  fastify.addHook('preHandler', async (request, reply) => {
    const PROTECTED_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

    if (!PROTECTED_METHODS.includes(request.method)) {
      return; // GET/HEAD/OPTIONS don't need CSRF
    }

    // SECURITY: Skip CSRF for webhook routes
    // (webhooks use HMAC validation instead)
    if (request.url.startsWith('/api/webhook')) {
      return;
    }

    const cookieToken = request.cookies[CSRF_COOKIE_NAME];
    const headerToken = request.headers[CSRF_HEADER_NAME];

    // SECURITY: Both must be present
    if (!cookieToken || !headerToken) {
      request.log.warn({
        msg: 'CSRF token missing',
        hasCookie: Boolean(cookieToken),
        hasHeader: Boolean(headerToken),
        url: request.url,
        ip: request.ip,
      });
      return reply.code(403).send({ error: 'CSRF token missing' });
    }

    // SECURITY: Constant-time comparison
    // Same reason as webhook HMAC — prevent timing attacks
    const cookieBuf = Buffer.from(cookieToken, 'utf8');
    const headerBuf = Buffer.from(headerToken, 'utf8');

    if (cookieBuf.length !== headerBuf.length) {
      return reply.code(403).send({ error: 'Invalid CSRF token' });
    }

    if (!crypto.timingSafeEqual(cookieBuf, headerBuf)) {
      request.log.warn({
        msg: 'CSRF token mismatch',
        url: request.url,
        ip: request.ip,
      });
      return reply.code(403).send({ error: 'Invalid CSRF token' });
    }

    // Token is valid — continue to handler
  });
}
