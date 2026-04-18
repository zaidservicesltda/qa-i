/**
 * @module webhook
 * @description GitHub webhook signature validation using HMAC-SHA256.
 *
 * WHY HMAC-SHA256:
 * - Verifies the payload was sent by GitHub (not a spoofed request)
 * - SHA256 is collision-resistant (no known practical attacks)
 * - HMAC adds a secret key layer on top of the hash
 *
 * WHY timingSafeEqual:
 * - Regular string comparison (===) leaks timing information
 * - An attacker can guess the signature byte-by-byte by measuring
 *   response times (timing side-channel attack)
 * - timingSafeEqual compares in constant time regardless of where
 *   the first difference occurs
 *
 * OWASP 2025 MAPPING:
 * - A08 Software and Data Integrity Failures: Webhook signature validation
 * - A01 Broken Access Control: Reject unauthorized webhook senders
 *
 * FLOW:
 * 1. GitHub sends POST with header X-Hub-Signature-256: sha256={hash}
 * 2. We compute HMAC-SHA256(body, WEBHOOK_SECRET)
 * 3. Compare with timingSafeEqual — NOT with === or ==
 * 4. Reject if mismatch (401) and log the attempt
 */

import crypto from 'node:crypto';

// ─── CONSTANTS ───────────────────────────────────────────────────────────────
const SIGNATURE_HEADER = 'x-hub-signature-256';
const SIGNATURE_PREFIX = 'sha256=';

// ─── VALIDATE WEBHOOK ────────────────────────────────────────────────────────
/**
 * Validate GitHub webhook payload signature.
 *
 * @param {Buffer|string} payload — Raw request body (MUST be raw, not parsed JSON)
 * @param {string} signatureHeader — Value of X-Hub-Signature-256 header
 * @param {string} secret — GITHUB_WEBHOOK_SECRET from environment
 * @returns {boolean} true if signature is valid
 *
 * SECURITY NOTES:
 * - payload MUST be the raw body buffer, not JSON.parse'd
 *   (parsing then re-stringifying may change whitespace/ordering)
 * - We validate the header format before comparing
 *   (prevents crashes on malformed input)
 */
export function validateWebhookSignature(payload, signatureHeader, secret) {
  // SECURITY: Reject if no signature header present
  // This catches misconfigured webhooks or direct API calls
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return false;
  }

  // SECURITY: Validate signature format before processing
  // Prevents prefix-based attacks or format confusion
  if (!signatureHeader.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }

  // SECURITY: Reject empty or missing secret
  // A missing secret means HMAC would be computed with empty key,
  // making the verification meaningless
  if (!secret || secret.length < 32) {
    throw new Error(
      'WEBHOOK_SECRET is missing or too short (min 32 chars). ' +
      'This is a critical misconfiguration.'
    );
  }

  // Compute expected HMAC
  const expectedSignature = SIGNATURE_PREFIX +
    crypto
      .createHmac('sha256', secret)
      .update(typeof payload === 'string' ? payload : payload)
      .digest('hex');

  const receivedSignature = signatureHeader;

  // SECURITY: Both signatures must be the same length
  // timingSafeEqual throws if lengths differ, which would leak info
  const expected = Buffer.from(expectedSignature, 'utf8');
  const received = Buffer.from(receivedSignature, 'utf8');

  if (expected.length !== received.length) {
    return false;
  }

  // SECURITY: Constant-time comparison
  // This is the CRITICAL line — using === here would be a vulnerability
  return crypto.timingSafeEqual(expected, received);
}

// ─── FASTIFY PLUGIN ──────────────────────────────────────────────────────────
/**
 * Fastify preHandler that validates webhook signatures.
 * Attach this to webhook routes ONLY.
 *
 * Usage:
 *   fastify.post('/webhook', {
 *     preHandler: webhookGuard,
 *     config: { rawBody: true }
 *   }, handler);
 *
 * SECURITY: Requires rawBody plugin to be enabled
 * (fastify.register(rawBody)) — parsed JSON loses byte-exact fidelity
 */
export function createWebhookGuard(secret) {
  return async function webhookGuard(request, reply) {
    const signature = request.headers[SIGNATURE_HEADER];
    const body = request.rawBody; // MUST be raw bytes, not parsed

    // SECURITY: rawBody must be available
    if (!body) {
      request.log.error({
        msg: 'Webhook received without rawBody — rawBody plugin may be missing',
        ip: request.ip,
      });
      return reply.code(500).send({ error: 'Server misconfiguration' });
    }

    const isValid = validateWebhookSignature(body, signature, secret);

    if (!isValid) {
      // SECURITY: Log the failed attempt with IP for forensics
      // but NEVER log the signature value (could be used for analysis)
      request.log.warn({
        msg: 'Webhook signature validation FAILED',
        ip: request.ip,
        event: request.headers['x-github-event'] || 'unknown',
        delivery: request.headers['x-github-delivery'] || 'unknown',
        // NEVER log: signature, body, or secret
      });

      return reply.code(401).send({ error: 'Invalid signature' });
    }

    // SECURITY: Log successful validation for audit trail
    request.log.info({
      msg: 'Webhook signature validated',
      event: request.headers['x-github-event'],
      delivery: request.headers['x-github-delivery'],
    });
  };
}
