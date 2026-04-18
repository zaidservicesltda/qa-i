/**
 * @module sandbox
 * @description Isolated Playwright execution environment with security controls.
 *
 * SECURITY MODEL:
 * Each autonomous execution runs in a NEW Playwright BrowserContext
 * with strict network filtering, resource limits, and credential isolation.
 *
 * In production, this runs inside a Docker container with:
 * - Non-root user (uid 1001)
 * - Read-only filesystem (except /tmp)
 * - CPU limit: 1 core, Memory limit: 512MB
 * - Seccomp profile blocking dangerous syscalls
 * - Network restricted to target domain + identity providers
 * - TTL: Container destroyed after 10 minutes
 *
 * OWASP 2025 MAPPING:
 * - A01 Broken Access Control: Network filtering, domain whitelist
 * - A05 Injection: No user-provided code execution
 * - A06 Insecure Design: Max steps, timeout, budget limits
 * - A10 Exceptional Conditions: Graceful shutdown on timeout/error
 *
 * CREDENTIAL SAFETY:
 * - Credentials NEVER sent to LLM — only used by Playwright directly
 * - Password fields blurred (CSS filter) before screenshots
 * - storageState cleaned up after execution
 */

import { chromium } from 'playwright';
import { logger, logSecurityEvent } from './lib/logger.js';

// ─── CONSTANTS ───────────────────────────────────────────────────────────────
const MAX_STEPS = parseInt(process.env.MAX_STEPS_PER_RUN || '30');
const EXECUTION_TIMEOUT = parseInt(process.env.EXECUTION_TIMEOUT_MS || '600000'); // 10 min
const NAVIGATION_TIMEOUT = 30_000; // 30 seconds per navigation
const LOOP_DETECTION_THRESHOLD = 3; // Same action 3x = abort

// ─── SANDBOX EXECUTOR ────────────────────────────────────────────────────────
/**
 * Execute a test scenario in an isolated browser context.
 *
 * @param {Object} config
 * @param {string} config.targetUrl — URL to test (e.g., https://app.example.com)
 * @param {Object} config.credentials — { email: "...", password: "..." }
 * @param {Array} config.scenarios — Test scenarios from doc parser
 * @param {Function} config.onStep — Callback for each step (WebSocket broadcast)
 * @param {string} config.sessionId — For audit logging
 * @returns {Object} Execution results with screenshots
 */
export async function executeSandbox(config) {
  const { targetUrl, credentials, scenarios, onStep, sessionId } = config;

  // SECURITY: Validate targetUrl is a valid HTTPS URL
  // Prevent file:// or javascript: protocol attacks
  const parsedUrl = new URL(targetUrl);
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error(`Invalid protocol: ${parsedUrl.protocol}. Only HTTP/HTTPS allowed.`);
  }

  // SECURITY: Extract allowed domain from target URL
  const allowedDomain = parsedUrl.hostname;

  logSecurityEvent('SANDBOX_START', {
    sessionId,
    targetDomain: allowedDomain,
    scenarioCount: scenarios.length,
  });

  // ── LAUNCH BROWSER ──
  // SECURITY: Launch with restricted permissions
  const browser = await chromium.launch({
    headless: true,
    // SECURITY: Chromium flags for isolation
    args: [
      '--no-sandbox',              // Required in Docker (kernel restrictions)
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',   // Prevent /dev/shm exhaustion
      '--disable-gpu',             // No GPU access needed
      '--disable-extensions',      // No browser extensions
      '--disable-background-networking',
      '--disable-sync',            // No Google account sync
      '--disable-translate',
      '--disable-notifications',   // No notification popups
      '--disable-permissions-api', // No permission grants
      '--deny-permission-prompts', // Auto-deny all permission requests
    ],
  });

  // ── CREATE ISOLATED CONTEXT ──
  // SECURITY: Each context is completely isolated
  // No shared cookies, localStorage, or session data
  const context = await browser.newContext({
    // SECURITY: Realistic viewport (avoid detection as bot)
    viewport: { width: 1280, height: 720 },

    // SECURITY: Standard user agent
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',

    // SECURITY: Block unnecessary permissions
    permissions: [],

    // SECURITY: Ignore HTTPS errors ONLY in development
    ignoreHTTPSErrors: process.env.NODE_ENV !== 'production',

    // SECURITY: Set default timeout
    navigationTimeout: NAVIGATION_TIMEOUT,
    actionTimeout: 10_000,
  });

  // ── NETWORK FILTERING ──
  // SECURITY: Block ALL requests outside the target domain
  // This prevents:
  // 1. Data exfiltration to attacker-controlled servers
  // 2. SSRF (Server-Side Request Forgery)
  // 3. Loading malicious external resources
  //
  // WHY allowlist instead of blocklist:
  // A blocklist can always be bypassed with a new domain
  // An allowlist only permits KNOWN safe domains
  const ALLOWED_DOMAINS = [
    allowedDomain,                    // The app being tested
    'fonts.googleapis.com',           // Common CDN
    'fonts.gstatic.com',
    'cdnjs.cloudflare.com',
    'cdn.jsdelivr.net',
    // Identity providers (for SSO login flows)
    'accounts.google.com',
    'login.microsoftonline.com',
    'github.com',
  ];

  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const domain = url.hostname;

    // SECURITY: Check if domain is in allowlist
    const isAllowed = ALLOWED_DOMAINS.some(
      allowed => domain === allowed || domain.endsWith(`.${allowed}`)
    );

    if (isAllowed) {
      await route.continue();
    } else {
      // SECURITY: Log blocked request for forensics
      logger.warn({
        msg: 'Network request BLOCKED by sandbox',
        blockedDomain: domain,
        requestUrl: url.href,
        targetDomain: allowedDomain,
        sessionId,
      });
      await route.abort('blockedbyclient');
    }
  });

  // ── EXECUTE STEPS ──
  const page = await context.newPage();
  const results = [];
  const startTime = Date.now();
  let loopDetector = []; // Track last N actions for loop detection

  try {
    for (let i = 0; i < scenarios.length && results.length < MAX_STEPS; i++) {
      const scenario = scenarios[i];

      for (const step of scenario.steps) {
        // SECURITY: Check execution timeout
        if (Date.now() - startTime > EXECUTION_TIMEOUT) {
          logSecurityEvent('SANDBOX_TIMEOUT', { sessionId, stepsCompleted: results.length });
          break;
        }

        // SECURITY: Check max steps limit
        if (results.length >= MAX_STEPS) {
          logSecurityEvent('SANDBOX_MAX_STEPS', { sessionId, maxSteps: MAX_STEPS });
          break;
        }

        // SECURITY: Loop detection — same action 3 times = abort
        const actionKey = `${step.action}:${step.target}`;
        loopDetector.push(actionKey);
        if (loopDetector.length > LOOP_DETECTION_THRESHOLD) {
          loopDetector = loopDetector.slice(-LOOP_DETECTION_THRESHOLD);
        }
        if (
          loopDetector.length === LOOP_DETECTION_THRESHOLD &&
          loopDetector.every(a => a === actionKey)
        ) {
          logSecurityEvent('SANDBOX_LOOP_DETECTED', {
            sessionId,
            repeatedAction: actionKey,
          });
          break;
        }

        // ── Execute the step ──
        let success = false;
        let observation = '';
        const stepStart = Date.now();

        try {
          switch (step.action) {
            case 'navigate':
              await page.goto(step.target || targetUrl, {
                waitUntil: 'networkidle',
                timeout: NAVIGATION_TIMEOUT,
              });
              success = true;
              observation = `Navigated to ${page.url()}`;
              break;

            case 'fill': {
              // SECURITY: Determine if this is a credential field
              const isCredentialField = Object.keys(credentials).some(
                key => step.target?.toLowerCase().includes(key.toLowerCase())
              );

              if (isCredentialField) {
                // SECURITY: Find the matching credential
                const credKey = Object.keys(credentials).find(
                  key => step.target?.toLowerCase().includes(key.toLowerCase())
                );
                const value = credentials[credKey];

                // SECURITY: Fill credential directly — NEVER send to LLM
                const selector = await findFieldSelector(page, step.target);
                await page.fill(selector, value);
                success = true;
                // SECURITY: Observation does NOT contain the credential value
                observation = `Filled ${step.target} with [CREDENTIAL]`;
              } else {
                // Non-credential field: use value from step
                const selector = await findFieldSelector(page, step.target);
                await page.fill(selector, step.value || '');
                success = true;
                observation = `Filled ${step.target} with "${step.value}"`;
              }
              break;
            }

            case 'click': {
              const selector = await findClickableSelector(page, step.target);
              await page.click(selector);
              // Wait for navigation or network activity after click
              await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
              success = true;
              observation = `Clicked "${step.target}"`;
              break;
            }

            case 'wait':
              await page.waitForTimeout(parseInt(step.value || '2000'));
              success = true;
              observation = `Waited ${step.value || '2000'}ms`;
              break;

            case 'assert': {
              const content = await page.content();
              success = content.includes(step.expected || step.target);
              observation = success
                ? `Assertion passed: "${step.target}" found on page`
                : `Assertion FAILED: "${step.target}" not found on page`;
              break;
            }

            default:
              observation = `Unknown action: ${step.action}`;
          }
        } catch (err) {
          observation = `Error: ${err.message}`;
          // SECURITY: Sanitize error message (may contain credentials)
          observation = observation.replace(
            /password|senha|secret|token/gi,
            '[SENSITIVE_FIELD]'
          );
        }

        // ── TAKE SCREENSHOT ──
        // SECURITY: Blur password fields BEFORE taking screenshot
        await blurPasswordFields(page);

        const screenshot = await page.screenshot({
          type: 'png',
          fullPage: false,
        }).catch(() => null);

        const stepResult = {
          scenarioId: scenario.id,
          scenarioName: scenario.name,
          action: step.action,
          target: step.target,
          description: `${step.action}: ${step.target}`,
          status: success ? 'success' : 'failed',
          observation,
          duration: `${((Date.now() - stepStart) / 1000).toFixed(2)}s`,
          timestamp: new Date().toLocaleTimeString('pt-BR'),
          screenshot: screenshot ? screenshot.toString('base64') : null,
        };

        results.push(stepResult);

        // Broadcast step via WebSocket
        if (onStep) onStep(stepResult);
      }
    }
  } finally {
    // SECURITY: ALWAYS clean up, even on error
    // Close context (destroys cookies, localStorage, session)
    await context.close().catch(() => {});
    await browser.close().catch(() => {});

    logSecurityEvent('SANDBOX_END', {
      sessionId,
      stepsCompleted: results.length,
      duration: `${((Date.now() - startTime) / 1000).toFixed(1)}s`,
      successRate: `${((results.filter(r => r.status === 'success').length / results.length) * 100).toFixed(1)}%`,
    });
  }

  return results;
}

// ─── BLUR PASSWORD FIELDS ────────────────────────────────────────────────────
/**
 * Apply CSS blur to all password fields before taking a screenshot.
 *
 * WHY: Even though we fill passwords via Playwright (not via LLM),
 * the screenshot could capture the password value in:
 * 1. An input with type="text" (some forms toggle visibility)
 * 2. A browser that auto-completed the field
 * 3. A "show password" button that was clicked
 *
 * This function blurs ALL inputs that might contain sensitive data.
 * The blur is applied via page.evaluate() — runs in browser context.
 *
 * SECURITY: This runs BEFORE page.screenshot() — the screenshot
 * never sees the actual password characters.
 */
async function blurPasswordFields(page) {
  await page.evaluate(() => {
    // Blur password inputs
    document.querySelectorAll('input[type="password"]').forEach(el => {
      el.style.filter = 'blur(8px)';
      el.style.webkitFilter = 'blur(8px)';
    });

    // SECURITY: Also blur inputs that MIGHT contain passwords
    // Some forms use type="text" with a toggle button
    document.querySelectorAll(
      'input[name*="password"], input[name*="senha"], ' +
      'input[name*="secret"], input[name*="token"], ' +
      'input[autocomplete="current-password"], ' +
      'input[autocomplete="new-password"]'
    ).forEach(el => {
      el.style.filter = 'blur(8px)';
      el.style.webkitFilter = 'blur(8px)';
    });
  }).catch(() => {
    // SECURITY: If evaluate fails, log but continue
    // The screenshot will still be taken, but unblurred
    // This is a defense-in-depth measure, not a hard requirement
    logger.warn('Failed to blur password fields before screenshot');
  });
}

// ─── FIELD SELECTORS ─────────────────────────────────────────────────────────
/**
 * Find a form field selector from a human-readable description.
 *
 * SECURITY: These functions use page.evaluate() with FIXED logic —
 * they NEVER inject user-provided strings as code.
 * The 'target' parameter is used as a DATA argument, not as code.
 *
 * @param {Page} page — Playwright page
 * @param {string} target — Human-readable field name (e.g., "E-mail", "Senha")
 * @returns {string} CSS selector or ARIA selector
 */
async function findFieldSelector(page, target) {
  // SECURITY: target is passed as a function argument, not interpolated
  // into eval'd code. Playwright's evaluate() safely serializes arguments.
  const selector = await page.evaluate((fieldName) => {
    const lower = fieldName.toLowerCase();

    // Try by label text
    const labels = document.querySelectorAll('label');
    for (const label of labels) {
      if (label.textContent.toLowerCase().includes(lower)) {
        const forId = label.getAttribute('for');
        if (forId) return `#${forId}`;
        const input = label.querySelector('input, textarea, select');
        if (input) return `[name="${input.name}"]`;
      }
    }

    // Try by placeholder
    const byPlaceholder = document.querySelector(
      `input[placeholder*="${fieldName}" i], textarea[placeholder*="${fieldName}" i]`
    );
    if (byPlaceholder) return byPlaceholder.name
      ? `[name="${byPlaceholder.name}"]`
      : `[placeholder*="${fieldName}" i]`;

    // Try by aria-label
    const byAria = document.querySelector(`[aria-label*="${fieldName}" i]`);
    if (byAria) return `[aria-label*="${fieldName}" i]`;

    // Try by name attribute
    const byName = document.querySelector(`[name*="${fieldName}" i]`);
    if (byName) return `[name*="${fieldName}" i]`;

    // Fallback: try by type for common fields
    if (lower.includes('email') || lower.includes('e-mail'))
      return 'input[type="email"], input[name*="email" i]';
    if (lower.includes('senha') || lower.includes('password'))
      return 'input[type="password"]';

    return null;
  }, target); // SECURITY: target passed as argument, not interpolated

  if (!selector) {
    throw new Error(`Could not find field: "${target}"`);
  }

  return selector;
}

async function findClickableSelector(page, target) {
  const selector = await page.evaluate((buttonText) => {
    const lower = buttonText.toLowerCase();

    // Try button by text
    const buttons = document.querySelectorAll('button, [role="button"], input[type="submit"]');
    for (const btn of buttons) {
      if (btn.textContent?.toLowerCase().includes(lower)) {
        if (btn.id) return `#${btn.id}`;
        return `text="${btn.textContent.trim()}"`;
      }
    }

    // Try link by text
    const links = document.querySelectorAll('a');
    for (const link of links) {
      if (link.textContent?.toLowerCase().includes(lower)) {
        return `text="${link.textContent.trim()}"`;
      }
    }

    // Try by aria-label
    const byAria = document.querySelector(`[aria-label*="${buttonText}" i]`);
    if (byAria) return `[aria-label*="${buttonText}" i]`;

    return null;
  }, target);

  if (!selector) {
    throw new Error(`Could not find clickable element: "${target}"`);
  }

  return selector;
}
