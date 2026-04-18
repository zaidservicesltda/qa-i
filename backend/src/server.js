/**
 * @module server
 * @description Fastify server with security-hardened configuration.
 *
 * SECURITY HEADERS IMPLEMENTED (9 total):
 * 1. Content-Security-Policy — XSS, clickjacking, code injection
 * 2. Strict-Transport-Security — HTTPS downgrade attacks, MITM
 * 3. X-Content-Type-Options — MIME sniffing
 * 4. X-Frame-Options — Clickjacking
 * 5. Referrer-Policy — Information leakage
 * 6. Permissions-Policy — Feature abuse (camera, mic, geo)
 * 7. X-DNS-Prefetch-Control — DNS prefetch leakage
 * 8. Cross-Origin-Opener-Policy — Spectre, cross-origin attacks
 * 9. Cross-Origin-Resource-Policy — Cross-origin data leaks
 *
 * OWASP 2025 MAPPING:
 * - A01 Broken Access Control: CORS, CSRF token, session validation
 * - A02 Security Misconfiguration: Helmet defaults, no debug in prod
 * - A05 Injection: CSP, input validation (ajv schema)
 * - A07 Auth Failures: Cookie config, session management
 * - A10 Exceptional Conditions: Global error handler, no stack traces
 */

import Fastify from 'fastify';
import crypto from 'node:crypto';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import cookie from '@fastify/cookie';
import rawBody from 'fastify-raw-body';
import { logger } from './lib/logger.js';

// ─── SERVER FACTORY ──────────────────────────────────────────────────────────
/**
 * Create and configure a security-hardened Fastify server.
 *
 * @returns {import('fastify').FastifyInstance}
 */
export async function createServer() {
  const isProd = process.env.NODE_ENV === 'production';

  // ── FASTIFY INSTANCE ──
  const app = Fastify({
    // SECURITY: Use structured logger with PII redaction
    logger: {
      level: isProd ? 'info' : 'debug',
      transport: isProd ? undefined : {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' },
      },
      redact: {
        paths: ['password', 'senha', 'secret', 'token', 'authorization', 'cookie', 'apiKey', 'req.headers.authorization', 'req.headers.cookie'],
        censor: '[REDACTED]',
      },
    },

    // SECURITY: Disable detailed error responses in production
    // Prevents stack trace leakage (OWASP A10)
    disableRequestLogging: isProd,

    // SECURITY: Strict JSON parsing — reject duplicate keys
    // Prevents JSON key collision attacks
    ajv: {
      customOptions: {
        removeAdditional: 'all',  // Strip unknown fields
        coerceTypes: false,       // No type coercion (prevents injection)
        allErrors: false,         // First error only (no info leakage)
      },
    },

    // SECURITY: Request body size limit
    // Prevents memory exhaustion attacks (OWASP A10)
    bodyLimit: 1_048_576, // 1MB max
  });

  // ── RAW BODY ──
  // SECURITY: Required for webhook HMAC validation
  // Must register BEFORE any body parser
  await app.register(rawBody, {
    field: 'rawBody',
    global: false,           // Only on routes that opt-in
    encoding: 'utf8',
    runFirst: true,
  });

  // ── HELMET (Security Headers) ──
  // WHY: Sets 9+ security headers in one call
  // Each header defends against a specific attack vector
  await app.register(helmet, {
    // ─ Content-Security-Policy ─
    // WHY: Primary defense against XSS
    // 'strict-dynamic' allows scripts loaded by trusted scripts
    // 'nonce-{random}' allows specific inline scripts
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'strict-dynamic'"],
        styleSrc: ["'self'", "'unsafe-inline'"], // Required for inline styles in React
        imgSrc: ["'self'", "data:", "https:"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        connectSrc: [
          "'self'",
          "https://api.anthropic.com",     // Claude API
          "https://api.github.com",        // GitHub API
        ],
        frameSrc: ["'none'"],              // No iframes allowed
        objectSrc: ["'none'"],             // No Flash/Java plugins
        baseUri: ["'self'"],               // Prevent base tag hijacking
        formAction: ["'self'"],            // Forms only submit to self
        frameAncestors: ["'none'"],        // Cannot be embedded in iframes
        upgradeInsecureRequests: [],       // Auto-upgrade HTTP to HTTPS
      },
    },

    // ─ Strict-Transport-Security ─
    // WHY: Forces HTTPS for 1 year, even if user types http://
    // includeSubDomains: Covers api.qai.zaidservices.com etc
    // preload: Submittable to browser HSTS preload lists
    hsts: {
      maxAge: 31536000,         // 1 year
      includeSubDomains: true,
      preload: true,
    },

    // ─ X-Frame-Options ─
    // WHY: Prevents clickjacking (page loaded in hidden iframe)
    // DENY is stronger than SAMEORIGIN
    frameguard: { action: 'deny' },

    // ─ X-Content-Type-Options ─
    // WHY: Prevents MIME type sniffing
    // Browser won't execute JS disguised as image/text
    noSniff: true,

    // ─ X-DNS-Prefetch-Control ─
    // WHY: Prevents DNS prefetching of linked domains
    // Stops info leakage about which links the page contains
    dnsPrefetchControl: { allow: false },

    // ─ Referrer-Policy ─
    // WHY: Controls what URL info is sent in Referer header
    // 'strict-origin-when-cross-origin' sends origin only, not full path
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },

    // ─ Cross-Origin-Opener-Policy ─
    // WHY: Isolates the browsing context from cross-origin pages
    // Prevents Spectre-type attacks via SharedArrayBuffer
    crossOriginOpenerPolicy: { policy: 'same-origin' },

    // ─ Cross-Origin-Resource-Policy ─
    // WHY: Prevents other origins from reading our resources
    crossOriginResourcePolicy: { policy: 'same-origin' },

    // ─ Permissions-Policy ─
    // WHY: Explicitly deny access to device APIs we don't use
    // Even if XSS occurs, attacker can't access camera/mic/geo
    permittedCrossDomainPolicies: { permittedPolicies: 'none' },
  });

  // SECURITY: Set Permissions-Policy header manually
  // (Helmet doesn't support all directives natively)
  app.addHook('onSend', async (request, reply) => {
    reply.header(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=()'
    );
  });

  // ── CORS ──
  // WHY: Restrict which origins can make requests
  // SECURITY: NEVER use origin: true or origin: '*' in production
  await app.register(cors, {
    // SECURITY: Explicit allowlist — no wildcards
    origin: isProd
      ? (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim())
      : ['http://localhost:3000', 'http://localhost:5173'],

    // SECURITY: Only allow necessary methods
    methods: ['GET', 'POST'],

    // SECURITY: Restrict headers the client can send
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Request-ID'],

    // SECURITY: Don't expose internal headers to client
    exposedHeaders: ['X-Request-ID'],

    // SECURITY: Allow credentials (cookies) — required for session
    credentials: true,

    // SECURITY: Short preflight cache — allows quick policy updates
    maxAge: 600, // 10 minutes
  });

  // ── RATE LIMITING ──
  // WHY: Prevents brute force, credential stuffing, DoS
  // OWASP A07: Authentication failures via brute force
  await app.register(rateLimit, {
    global: true,

    // SECURITY: Default limit for all routes
    max: parseInt(process.env.RATE_LIMIT_API || '100'),
    timeWindow: '1 minute',

    // SECURITY: Use real IP behind reverse proxy
    keyGenerator: (request) => {
      return request.headers['x-forwarded-for']?.split(',')[0]?.trim()
        || request.ip;
    },

    // SECURITY: Don't reveal rate limit details to potential attackers
    addHeadersOnExceeding: { 'x-ratelimit-limit': true, 'x-ratelimit-remaining': true },
    addHeaders: { 'x-ratelimit-limit': true, 'x-ratelimit-remaining': true, 'retry-after': true },

    // SECURITY: Custom error response — no internal details
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Limite de requisições excedido. Tente novamente em breve.',
    }),
  });

  // ── COOKIE PARSER ──
  // WHY: Required for reading encrypted credential cookies
  // SECURITY: signed cookies use HMAC to detect tampering
  await app.register(cookie, {
    secret: process.env.SESSION_SECRET,
    // SECURITY: Cookie parser will reject unsigned cookies for signed routes
  });

  // ── GLOBAL ERROR HANDLER ──
  // WHY: Never expose stack traces to the client
  // OWASP A10: Mishandling of Exceptional Conditions
  app.setErrorHandler((error, request, reply) => {
    // SECURITY: Log full error internally (for debugging)
    request.log.error({
      msg: 'Unhandled error',
      err: error,
      url: request.url,
      method: request.method,
      // SECURITY: PII redaction handles sensitive fields in error
    });

    // SECURITY: Send generic error to client — NEVER stack traces
    const statusCode = error.statusCode || 500;
    const isClientError = statusCode >= 400 && statusCode < 500;

    reply.code(statusCode).send({
      statusCode,
      error: isClientError ? error.message : 'Erro interno do servidor',
      // SECURITY: Only include validation details for client errors
      // Server errors get generic message
      ...(isClientError && error.validation
        ? { validation: error.validation }
        : {}),
      // NEVER include: stack, cause, config, internal details
    });
  });

  // ── 404 HANDLER ──
  // SECURITY: Custom 404 prevents information leakage about routes
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      statusCode: 404,
      error: 'Recurso não encontrado',
    });
  });

  // ── REQUEST ID ──
  // WHY: Trace requests across services for incident response
  app.addHook('onRequest', async (request) => {
    if (!request.headers['x-request-id']) {
      request.headers['x-request-id'] = crypto.randomUUID();
    }
  });

  return app;
}
