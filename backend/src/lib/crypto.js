/**
 * @module crypto
 * @description AES-256-GCM credential encryption with PBKDF2 key derivation.
 *
 * WHY AES-256-GCM:
 * - GCM provides authenticated encryption (confidentiality + integrity)
 * - Detects tampering — if ciphertext is modified, decryption fails
 * - 256-bit key = 2^256 brute-force resistance
 *
 * WHY PBKDF2 with 100k iterations:
 * - Slows down brute-force of the derived key
 * - NIST SP 800-132 recommends >= 10k iterations (we use 10x that)
 * - Salt prevents rainbow table attacks
 *
 * SECURITY INVARIANTS:
 * 1. Each encryption produces a UNIQUE IV (12 bytes, crypto-random)
 * 2. Each session has a UNIQUE salt (32 bytes, crypto-random)
 * 3. plaintext is zeroed from memory after encryption (Buffer.fill(0))
 * 4. Decrypted credentials exist in memory only during execution
 *
 * OWASP 2025 MAPPING:
 * - A04 Cryptographic Failures: AES-256-GCM, not AES-CBC or DES
 * - A07 Auth Failures: Session-bound keys, TTL enforcement
 */

import crypto from 'node:crypto';

// ─── CONSTANTS ───────────────────────────────────────────────────────────────
const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;       // 256 bits
const IV_LENGTH = 12;        // GCM recommended IV length
const SALT_LENGTH = 32;      // 256-bit salt
const TAG_LENGTH = 16;       // 128-bit auth tag (GCM default)
const PBKDF2_ITERATIONS = 100_000;  // NIST SP 800-132 compliant
const PBKDF2_DIGEST = 'sha512';

// ─── KEY DERIVATION ──────────────────────────────────────────────────────────
/**
 * Derive an encryption key from session ID + server secret.
 *
 * WHY session-bound keys:
 * If an attacker steals one session's encrypted cookie, they can't
 * decrypt other sessions' credentials — each has a unique derived key.
 *
 * @param {string} sessionId — Unique per session (crypto.randomUUID)
 * @param {string} serverSecret — process.env.SESSION_SECRET (64 chars)
 * @param {Buffer} salt — Unique per session (32 bytes)
 * @returns {Buffer} 256-bit derived key
 */
export function deriveKey(sessionId, serverSecret, salt) {
  // SECURITY: Both sessionId AND serverSecret are required
  // serverSecret alone is not enough — shared across all sessions
  // sessionId alone is not enough — predictable UUID format
  const material = `${sessionId}:${serverSecret}`;

  return crypto.pbkdf2Sync(
    material,
    salt,
    PBKDF2_ITERATIONS,
    KEY_LENGTH,
    PBKDF2_DIGEST
  );
}

// ─── ENCRYPT ─────────────────────────────────────────────────────────────────
/**
 * Encrypt credentials using AES-256-GCM.
 *
 * Output format: salt(32) + iv(12) + authTag(16) + ciphertext
 * All concatenated as a single base64 string for cookie storage.
 *
 * @param {Object} credentials — { email: "...", password: "..." }
 * @param {string} sessionId
 * @param {string} serverSecret
 * @returns {string} Base64-encoded encrypted payload
 */
export function encryptCredentials(credentials, sessionId, serverSecret) {
  // SECURITY: Generate unique salt and IV for EVERY encryption
  // Reusing IV with the same key in GCM is CATASTROPHIC
  // (reveals the XOR of two plaintexts)
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = deriveKey(sessionId, serverSecret, salt);

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_LENGTH,
  });

  // SECURITY: Convert to Buffer for zeroing later
  const plaintextBuffer = Buffer.from(JSON.stringify(credentials), 'utf8');

  const encrypted = Buffer.concat([
    cipher.update(plaintextBuffer),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  // SECURITY: Zero plaintext from memory IMMEDIATELY
  // JavaScript strings are immutable and may persist in memory,
  // but zeroing the Buffer prevents the most common leaks
  plaintextBuffer.fill(0);

  // Pack: salt + iv + authTag + ciphertext
  const packed = Buffer.concat([salt, iv, authTag, encrypted]);

  // SECURITY: Zero the derived key from memory
  key.fill(0);

  return packed.toString('base64');
}

// ─── DECRYPT ─────────────────────────────────────────────────────────────────
/**
 * Decrypt credentials from encrypted payload.
 *
 * SECURITY: If the authTag doesn't match (payload tampered),
 * decryption throws — this is GCM's integrity guarantee.
 *
 * @param {string} encryptedBase64 — Output from encryptCredentials
 * @param {string} sessionId
 * @param {string} serverSecret
 * @returns {Object} Decrypted credentials
 * @throws {Error} If tampered, expired, or invalid
 */
export function decryptCredentials(encryptedBase64, sessionId, serverSecret) {
  const packed = Buffer.from(encryptedBase64, 'base64');

  // SECURITY: Validate minimum length before unpacking
  // Prevents buffer underflow attacks
  const MIN_LENGTH = SALT_LENGTH + IV_LENGTH + TAG_LENGTH + 1;
  if (packed.length < MIN_LENGTH) {
    throw new Error('Invalid encrypted payload: too short');
  }

  // Unpack: salt(32) + iv(12) + authTag(16) + ciphertext(rest)
  const salt = packed.subarray(0, SALT_LENGTH);
  const iv = packed.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
  const authTag = packed.subarray(
    SALT_LENGTH + IV_LENGTH,
    SALT_LENGTH + IV_LENGTH + TAG_LENGTH
  );
  const ciphertext = packed.subarray(SALT_LENGTH + IV_LENGTH + TAG_LENGTH);

  const key = deriveKey(sessionId, serverSecret, salt);

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_LENGTH,
  });

  // SECURITY: Set authTag BEFORE decrypting
  // If authTag doesn't match, decipher.final() throws
  // This prevents using tampered ciphertext
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(), // Throws if tampered!
  ]);

  // SECURITY: Zero the derived key
  key.fill(0);

  const credentials = JSON.parse(decrypted.toString('utf8'));

  // SECURITY: Zero decrypted buffer after parsing
  decrypted.fill(0);

  return credentials;
}

// ─── SESSION SALT GENERATOR ──────────────────────────────────────────────────
/**
 * Generate a crypto-random salt for a new session.
 * Called once when user starts the credential flow.
 */
export function generateSessionSalt() {
  return crypto.randomBytes(SALT_LENGTH);
}

// ─── SECURE COOKIE OPTIONS ──────────────────────────────────────────────────
/**
 * Cookie configuration for encrypted credentials.
 *
 * WHY each option:
 * - httpOnly: Prevents JavaScript access (blocks XSS token theft)
 * - secure: Only sent over HTTPS (blocks MITM interception)
 * - sameSite 'strict': Never sent cross-origin (blocks CSRF)
 * - maxAge 3600: 1 hour TTL (limits exposure window if stolen)
 * - path '/api/exec': Only sent to execution endpoints (minimizes exposure)
 * - signed: Server-side HMAC prevents cookie tampering
 *
 * OWASP 2025: A07 Authentication Failures — secure session management
 */
export const COOKIE_OPTIONS = {
  httpOnly: true,       // CRITICAL: No document.cookie access
  secure: true,         // CRITICAL: HTTPS only
  sameSite: 'strict',   // CRITICAL: No cross-origin sends
  maxAge: 3600,         // 1 hour TTL
  path: '/api/exec',    // Scoped to execution endpoints ONLY
  signed: true,         // Tamper detection via HMAC
};
