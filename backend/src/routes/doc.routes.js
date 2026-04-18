/**
 * @module routes/doc
 * @description Documentation parsing and login field detection.
 *
 * ENDPOINTS:
 * POST /api/doc/parse       — Parse doc → extract test scenarios (Claude API)
 * POST /api/doc/detect-login — Detect login fields on target URL (Claude API)
 *
 * SECURITY:
 * - CSRF protected (via global plugin)
 * - Input sanitized (XSS, injection, SSRF)
 * - Rate limited: 10/min (Claude API calls are expensive)
 * - Text truncated to 10k chars (prevent context exhaustion)
 * - URL validated against SSRF patterns
 *
 * OWASP 2025:
 * - A05 Injection: Input sanitization before LLM
 * - A06 Insecure Design: Rate limiting, budget control
 * - A01 Broken Access Control: SSRF prevention on URL
 */

import Anthropic from '@anthropic-ai/sdk';
import { sanitizeUrl, sanitizeText, validateLoginFields } from '../lib/sanitize.js';
import { logSecurityEvent } from '../lib/logger.js';

// SECURITY: Anthropic client created server-side only
// API key never exposed to frontend
const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

export async function docRoutes(fastify) {

  // ═══ PARSE DOCUMENTATION ═══
  fastify.post('/parse', {
    config: {
      rateLimit: { max: 10, timeWindow: '1 minute' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['content', 'targetUrl', 'mode'],
        additionalProperties: false,
        properties: {
          content: { type: 'string', maxLength: 15000 },
          targetUrl: { type: 'string', maxLength: 2048 },
          mode: { type: 'string', enum: ['guided', 'exploratory'] },
        },
      },
    },
  }, async (request, reply) => {
    const { content, targetUrl, mode } = request.body;

    // SECURITY: Validate and sanitize URL (SSRF prevention)
    let safeUrl;
    try {
      safeUrl = sanitizeUrl(targetUrl);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }

    // SECURITY: Sanitize documentation content
    const safeContent = sanitizeText(content, 10000);

    if (!safeContent) {
      return reply.code(400).send({ error: 'Conteúdo vazio após sanitização' });
    }

    logSecurityEvent('DOC_PARSE_START', {
      mode,
      targetUrl: safeUrl,
      contentLength: safeContent.length,
      ip: request.ip,
    });

    // Build prompt based on mode
    const prompt = mode === 'guided'
      ? `Analise esta documentação e extraia cenários de teste E2E FIELMENTE.

DOCUMENTAÇÃO:
${safeContent}

URL ALVO: ${safeUrl}

Extraia 3-6 cenários com passos concretos. Responda APENAS em JSON:
{
  "scenarios": [{
    "id": 1, "name": "", "description": "", "priority": "critical|high|medium|low",
    "steps": [{ "action": "navigate|click|fill|wait|assert", "target": "", "value": "", "expected": "" }]
  }]
}`
      : `Você é um QA exploratório autônomo. Baseado nestas instruções e URL, decida cenários de teste.

INSTRUÇÕES: ${safeContent}
URL ALVO: ${safeUrl}

Infira 3-6 cenários críticos (happy paths, edge cases, segurança). Responda APENAS em JSON:
{
  "scenarios": [{
    "id": 1, "name": "", "description": "", "priority": "critical|high|medium|low",
    "steps": [{ "action": "navigate|click|fill|wait|assert", "target": "", "value": "", "expected": "" }]
  }]
}`;

    try {
      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 2500,
        messages: [{ role: 'user', content: prompt }],
      });

      const text = response.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('');

      const clean = text.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean);

      // SECURITY: Validate parsed scenarios structure
      if (!Array.isArray(parsed.scenarios)) {
        throw new Error('Invalid response structure');
      }

      // SECURITY: Limit scenarios and steps
      const scenarios = parsed.scenarios.slice(0, 10).map((sc, i) => ({
        id: sc.id || i + 1,
        name: String(sc.name || '').slice(0, 200),
        description: String(sc.description || '').slice(0, 500),
        priority: ['critical', 'high', 'medium', 'low'].includes(sc.priority)
          ? sc.priority : 'medium',
        steps: (sc.steps || []).slice(0, 30).map(step => ({
          action: ['navigate', 'click', 'fill', 'wait', 'assert'].includes(step.action)
            ? step.action : 'wait',
          target: String(step.target || '').slice(0, 500),
          value: String(step.value || '').slice(0, 1000),
          expected: String(step.expected || '').slice(0, 500),
        })),
      }));

      logSecurityEvent('DOC_PARSE_SUCCESS', {
        mode,
        scenarioCount: scenarios.length,
        totalSteps: scenarios.reduce((sum, s) => sum + s.steps.length, 0),
      });

      return { scenarios };
    } catch (err) {
      request.log.error({ msg: 'Doc parse failed', err: err.message });
      return reply.code(500).send({
        error: 'Falha ao analisar documentação. Tente novamente.',
      });
    }
  });

  // ═══ DETECT LOGIN FIELDS ═══
  fastify.post('/detect-login', {
    config: {
      rateLimit: { max: 10, timeWindow: '1 minute' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['targetUrl'],
        additionalProperties: false,
        properties: {
          targetUrl: { type: 'string', maxLength: 2048 },
        },
      },
    },
  }, async (request, reply) => {
    const { targetUrl } = request.body;

    // SECURITY: Validate URL
    let safeUrl;
    try {
      safeUrl = sanitizeUrl(targetUrl);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }

    logSecurityEvent('LOGIN_DETECT_START', { targetUrl: safeUrl, ip: request.ip });

    // In production with Playwright backend:
    // 1. Launch browser in sandbox
    // 2. Navigate to URL
    // 3. Extract DOM (inputs, labels, forms)
    // 4. Take screenshot
    // 5. Send DOM + screenshot to Claude Vision
    // 6. Return detected fields
    //
    // For now: Claude infers from URL pattern

    const prompt = `Analise esta URL de aplicação e infira quais campos a tela de login provavelmente tem.

URL: ${safeUrl}

Considere que a maioria das apps tem email+senha. Algumas têm username+senha. Algumas têm 2FA.
Seja realista para esta URL específica.

Responda APENAS em JSON:
{
  "fields": [
    { "name": "email", "label": "E-mail", "type": "email", "placeholder": "seu@email.com", "required": true }
  ]
}`;

    try {
      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 800,
        messages: [{ role: 'user', content: prompt }],
      });

      const text = response.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('');

      const clean = text.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean);

      // SECURITY: Validate field structure (sanitize.js)
      const fields = validateLoginFields(parsed.fields || []);

      logSecurityEvent('LOGIN_DETECT_SUCCESS', {
        targetUrl: safeUrl,
        fieldCount: fields.length,
        fieldNames: fields.map(f => f.name),
      });

      return { fields };
    } catch (err) {
      request.log.error({ msg: 'Login detection failed', err: err.message });

      // SECURITY: Fallback — return common fields
      // Better than crashing: the user can correct them
      return {
        fields: [
          { name: 'email', label: 'E-mail', type: 'email', placeholder: 'seu@email.com', required: true },
          { name: 'password', label: 'Senha', type: 'password', placeholder: '••••••••', required: true },
        ],
        fallback: true,
      };
    }
  });
}
