/**
 * @module routes/pr
 * @description PR analysis routes — generate and execute tests via AI.
 *
 * ENDPOINTS:
 * POST /api/pr/generate-tests — Analyze diff → generate test cases
 * POST /api/pr/run-tests      — Execute generated tests against diff
 *
 * SECURITY:
 * - CSRF protected
 * - Input sanitized (diff content)
 * - Rate limited: 20/min
 * - Max diff size: 50k chars
 * - No code execution — purely analytical
 *
 * OWASP 2025:
 * - A05 Injection: Diff content sanitized before LLM
 * - A06 Insecure Design: Max tokens, rate limits
 */

import Anthropic from '@anthropic-ai/sdk';
import { sanitizeText } from '../lib/sanitize.js';

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

export async function prRoutes(fastify) {

  // ═══ GENERATE TESTS ═══
  fastify.post('/generate-tests', {
    config: {
      rateLimit: { max: 20, timeWindow: '1 minute' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['prNumber', 'title', 'branch', 'diff'],
        additionalProperties: false,
        properties: {
          prNumber: { type: 'integer', minimum: 1 },
          title: { type: 'string', maxLength: 500 },
          branch: { type: 'string', maxLength: 200 },
          author: { type: 'string', maxLength: 100 },
          diff: { type: 'string', maxLength: 50000 },
        },
      },
    },
  }, async (request, reply) => {
    const { prNumber, title, branch, author, diff } = request.body;

    // SECURITY: Sanitize diff content (could contain XSS payloads)
    const safeDiff = sanitizeText(diff, 50000);

    const prompt = `Analise este Pull Request e gere casos de teste específicos e realistas baseados NO QUE FOI ALTERADO no código.

PR #${prNumber}: ${sanitizeText(title, 500)}
Branch: ${sanitizeText(branch, 200)}
Autor: @${sanitizeText(author || 'unknown', 100)}

DIFF:
\`\`\`
${safeDiff}
\`\`\`

Gere entre 6 e 10 casos de teste, variando entre os tipos: "Regressão", "Progressão", "Integração", "Segurança", "Performance".
Cada teste deve ser ESPECÍFICO ao diff. Responda APENAS em JSON:
{
  "tests": [
    { "type": "Regressão|Progressão|Integração|Segurança|Performance", "name": "Nome específico", "priority": "critical|high|medium|low", "description": "1 linha" }
  ]
}`;

    try {
      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 1500,
        messages: [{ role: 'user', content: prompt }],
      });

      const text = response.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('');

      const clean = text.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean);

      // SECURITY: Validate and sanitize response
      const tests = (parsed.tests || []).slice(0, 15).map((t, i) => ({
        id: i + 1,
        type: ['Regressão', 'Progressão', 'Integração', 'Segurança', 'Performance']
          .includes(t.type) ? t.type : 'Integração',
        name: String(t.name || '').slice(0, 300),
        priority: ['critical', 'high', 'medium', 'low'].includes(t.priority)
          ? t.priority : 'medium',
        description: String(t.description || '').slice(0, 500),
        status: 'pending',
      }));

      return { tests };
    } catch (err) {
      request.log.error({ msg: 'Test generation failed', err: err.message });
      return reply.code(500).send({
        error: 'Falha ao gerar testes. Tente novamente.',
      });
    }
  });

  // ═══ RUN TESTS ═══
  fastify.post('/run-tests', {
    config: {
      rateLimit: { max: 10, timeWindow: '1 minute' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['prNumber', 'title', 'diff', 'tests'],
        additionalProperties: false,
        properties: {
          prNumber: { type: 'integer' },
          title: { type: 'string', maxLength: 500 },
          diff: { type: 'string', maxLength: 50000 },
          tests: {
            type: 'array',
            maxItems: 20,
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                type: { type: 'string' },
                name: { type: 'string', maxLength: 300 },
                priority: { type: 'string' },
                description: { type: 'string', maxLength: 500 },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const { prNumber, title, diff, tests } = request.body;

    const safeDiff = sanitizeText(diff, 50000);

    const prompt = `Você é um QA executando testes contra este PR.

PR #${prNumber}: ${sanitizeText(title, 500)}

DIFF:
${safeDiff}

TESTES A EXECUTAR:
${tests.map((t, i) => `${i + 1}. [${t.type}/${t.priority}] ${t.name}: ${t.description}`).join('\n')}

Para cada teste, analise se o código do diff PASSARIA ou FALHARIA. Seja realista.
Gere 2-4 previsões de bugs potenciais.

Responda APENAS em JSON:
{
  "results": [{ "testId": 1, "status": "passed|failed", "duration": "1.24s", "details": "Explicação curta" }],
  "predictions": [{ "title": "...", "description": "...", "probability": "XX%", "impact": "Alto|Médio|Baixo" }]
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

      // SECURITY: Validate response structure
      const results = (parsed.results || []).map(r => ({
        testId: r.testId,
        status: r.status === 'failed' ? 'failed' : 'passed',
        duration: String(r.duration || '0.5s').slice(0, 10),
        details: String(r.details || '').slice(0, 500),
      }));

      const predictions = (parsed.predictions || []).slice(0, 5).map(p => ({
        title: String(p.title || '').slice(0, 200),
        description: String(p.description || '').slice(0, 500),
        probability: String(p.probability || '').slice(0, 10),
        impact: ['Alto', 'Médio', 'Baixo'].includes(p.impact) ? p.impact : 'Médio',
      }));

      return { results, predictions };
    } catch (err) {
      request.log.error({ msg: 'Test execution failed', err: err.message });
      return reply.code(500).send({
        error: 'Falha ao executar testes. Tente novamente.',
      });
    }
  });
}
