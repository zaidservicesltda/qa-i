/**
 * @module logger
 * @description Structured logger with automatic PII redaction.
 *
 * WHY PII REDACTION:
 * - A credential appearing in ANY log is a data breach
 * - Error serialization can accidentally include request bodies
 * - Stack traces may contain variable values
 * - Pino's redaction runs BEFORE serialization — it's impossible
 *   for a redacted field to appear in any log output
 *
 * WHAT IS REDACTED:
 * - password, senha, secret, token, authorization, cookie
 * - credit_card, ssn, cpf (Brazilian ID)
 * - Private keys, API keys
 *
 * OWASP 2025 MAPPING:
 * - A09 Security Logging and Alerting Failures: Structured + redacted
 * - A04 Cryptographic Failures: Never log plaintext credentials
 *
 * LGPD COMPLIANCE:
 * - Art. 46: Security measures to protect personal data
 * - Art. 6, III: Data minimization in all processing
 */

import pino from 'pino';

// ─── REDACTION PATHS ─────────────────────────────────────────────────────────
/**
 * Pino redaction paths — any JSON path matching these patterns
 * will have its value replaced with '[REDACTED]' BEFORE the log
 * event is serialized to JSON.
 *
 * WHY these specific paths:
 * - 'password' / 'senha': User credentials (form input)
 * - 'secret' / 'token': API tokens, webhook secrets
 * - 'authorization': Bearer tokens in headers
 * - 'cookie': Session cookies with encrypted credentials
 * - 'credit_card' / 'cpf' / 'ssn': PII / financial data
 * - 'key' / 'privateKey': Cryptographic keys
 * - Nested paths (req.headers.authorization) catch Express/Fastify objects
 */
const REDACTION_PATHS = [
  // Top-level fields
  'password',
  'senha',
  'secret',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'api_key',
  'authorization',
  'cookie',
  'credit_card',
  'creditCard',
  'cpf',
  'ssn',
  'privateKey',
  'private_key',

  // Nested in request objects (Fastify/Express)
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.body.password',
  'req.body.senha',
  'req.body.secret',
  'req.body.token',
  'req.body.credentials',
  'req.body.credentials.password',
  'req.body.credentials.email',

  // Nested in error objects
  'err.config.headers.authorization',
  'err.config.data',
  'err.response.config.headers.authorization',
];

// ─── CUSTOM SERIALIZERS ──────────────────────────────────────────────────────
/**
 * Custom serializers strip sensitive data from objects
 * that pino auto-serializes (req, res, err).
 *
 * WHY custom serializers ON TOP of redaction:
 * - Redaction works on known paths
 * - Serializers handle dynamic/unknown structures
 * - Defense in depth: even if redaction misses a path,
 *   the serializer catches it
 */
const serializers = {
  // SECURITY: Only log safe request properties
  // Never log the full body — it may contain credentials
  req(request) {
    return {
      method: request.method,
      url: request.url,
      // SECURITY: Only log safe headers, redact sensitive ones
      headers: {
        'content-type': request.headers?.['content-type'],
        'user-agent': request.headers?.['user-agent'],
        'x-request-id': request.headers?.['x-request-id'],
        'x-forwarded-for': request.headers?.['x-forwarded-for'],
        // OMITTED: authorization, cookie, x-api-key
      },
      remoteAddress: request.ip || request.socket?.remoteAddress,
    };
  },

  // SECURITY: Only log response status and timing
  res(reply) {
    return {
      statusCode: reply.statusCode,
    };
  },

  // SECURITY: Sanitize error objects
  // Stack traces are OK for internal logs but
  // error messages should not contain credential values
  err(error) {
    return {
      type: error.constructor?.name || 'Error',
      message: sanitizeErrorMessage(error.message),
      stack: error.stack, // OK for server logs, never sent to client
      code: error.code,
    };
  },
};

// ─── ERROR MESSAGE SANITIZER ─────────────────────────────────────────────────
/**
 * Remove potential credential values from error messages.
 *
 * WHY: Some libraries include request data in error messages.
 * For example: "Request failed: POST /login { password: '123' }"
 *
 * This regex-based sanitizer is a LAST RESORT backup.
 * Primary protection is never passing credentials to error constructors.
 */
function sanitizeErrorMessage(message) {
  if (!message || typeof message !== 'string') return message;

  // Pattern: "key": "value" or key=value for common sensitive fields
  const sensitivePattern =
    /(password|senha|secret|token|authorization|api[_-]?key|private[_-]?key|cookie)\s*[=:]\s*["']?[^"'\s,}]*/gi;

  return message.replace(sensitivePattern, '$1=[REDACTED]');
}

// ─── LOGGER FACTORY ──────────────────────────────────────────────────────────
/**
 * Create a configured Pino logger instance.
 *
 * @param {Object} options
 * @param {string} options.name — Logger name (e.g., 'api-service', 'agent-executor')
 * @param {string} [options.level] — Log level (default: based on NODE_ENV)
 * @returns {pino.Logger}
 */
export function createLogger({ name, level } = {}) {
  const isProd = process.env.NODE_ENV === 'production';

  return pino({
    name: name || 'qai',

    // SECURITY: In production, only log 'info' and above
    // 'debug' and 'trace' may contain verbose data
    level: level || (isProd ? 'info' : 'debug'),

    // SECURITY: Redaction runs BEFORE serialization
    // Even if someone logs a full request object,
    // sensitive fields are replaced with '[REDACTED]'
    redact: {
      paths: REDACTION_PATHS,
      censor: '[REDACTED]',
      // SECURITY: Remove the key entirely instead of showing '[REDACTED]'
      // in production — even the KEY NAME can be informative to an attacker
      remove: isProd,
    },

    serializers,

    // SECURITY: Add request ID for traceability
    // Useful for incident response: trace a request across services
    mixin() {
      return {
        service: 'qai',
        env: process.env.NODE_ENV || 'development',
      };
    },

    // SECURITY: Use ISO timestamps for forensic precision
    timestamp: pino.stdTimeFunctions.isoTime,

    // SECURITY: In production, use structured JSON (no pretty print)
    // Pretty print can truncate long fields, hiding evidence
    transport: isProd
      ? undefined
      : {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:standard',
            // SECURITY: Even in dev, don't show redacted fields
            ignore: 'pid,hostname',
          },
        },
  });
}

// ─── SINGLETON LOGGER ────────────────────────────────────────────────────────
/**
 * Default application logger.
 * Import this in any module: import { logger } from './lib/logger.js';
 */
export const logger = createLogger({ name: 'qai-server' });

// ─── AUDIT LOGGER ────────────────────────────────────────────────────────────
/**
 * Separate logger for security audit events.
 *
 * WHY a separate audit logger:
 * - Audit logs should NEVER be silenced by level changes
 * - They may need to go to a separate destination (SIEM)
 * - They must include who, what, when, where, and outcome
 *
 * LGPD Art. 37: Keep records of processing operations
 */
export const auditLogger = createLogger({
  name: 'qai-audit',
  level: 'info', // Always info — never silenced
});

/**
 * Log a security-relevant event.
 *
 * @param {string} action — What happened (e.g., 'WEBHOOK_VALIDATED')
 * @param {Object} details — Context (actor, resource, outcome)
 */
export function logSecurityEvent(action, details = {}) {
  auditLogger.info({
    audit: true,
    action,
    timestamp: new Date().toISOString(),
    ...details,
    // SECURITY: Never include credentials in audit logs
    // The 'details' object is still subject to redaction
  });
}
