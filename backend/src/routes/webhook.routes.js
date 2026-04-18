/**
 * @module routes/webhook
 * @description GitHub webhook receiver (pull_request events).
 *
 * SECURITY:
 * - HMAC-SHA256 validation via preHandler (webhook.js)
 * - rawBody required for signature verification
 * - Only processes 'pull_request' events
 * - CSRF exempted (uses HMAC instead)
 * - Rate limited: 30/min (GitHub sends max ~10/min normally)
 */

import { createWebhookGuard } from '../lib/webhook.js';
import { logSecurityEvent } from '../lib/logger.js';

export async function webhookRoutes(fastify) {
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;

  // SECURITY: Skip webhook routes if no secret configured (dev mode)
  if (!webhookSecret && process.env.NODE_ENV === 'production') {
    fastify.log.error('GITHUB_WEBHOOK_SECRET not set — webhook routes disabled');
    return;
  }

  const guard = webhookSecret ? createWebhookGuard(webhookSecret) : null;

  fastify.post('/', {
    // SECURITY: Require rawBody for HMAC validation
    config: { rawBody: true },

    // SECURITY: HMAC preHandler (replaces CSRF for this route)
    preHandler: guard ? [guard] : [],

    // SECURITY: Rate limit webhooks separately
    config: {
      rateLimit: {
        max: 30,
        timeWindow: '1 minute',
      },
    },

    // SECURITY: Strict schema validation
    schema: {
      body: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string' },
          pull_request: {
            type: 'object',
            properties: {
              number: { type: 'integer' },
              title: { type: 'string' },
              state: { type: 'string' },
              head: {
                type: 'object',
                properties: {
                  ref: { type: 'string' },
                  sha: { type: 'string' },
                },
              },
              user: {
                type: 'object',
                properties: {
                  login: { type: 'string' },
                },
              },
            },
          },
          repository: {
            type: 'object',
            properties: {
              full_name: { type: 'string' },
            },
          },
          installation: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const event = request.headers['x-github-event'];
    const delivery = request.headers['x-github-delivery'];

    // SECURITY: Only process pull_request events
    // Ignore push, issues, etc — reduces attack surface
    if (event !== 'pull_request') {
      return reply.code(200).send({ ignored: true, event });
    }

    const { action, pull_request: pr, repository } = request.body;

    // SECURITY: Only process relevant actions
    const RELEVANT_ACTIONS = ['opened', 'synchronize', 'reopened'];
    if (!RELEVANT_ACTIONS.includes(action)) {
      return reply.code(200).send({ ignored: true, action });
    }

    logSecurityEvent('WEBHOOK_PR_RECEIVED', {
      action,
      prNumber: pr?.number,
      repo: repository?.full_name,
      author: pr?.user?.login,
      branch: pr?.head?.ref,
      delivery,
    });

    // TODO: Queue analysis job (BullMQ)
    // For now, acknowledge receipt
    fastify.log.info({
      msg: 'PR event received',
      pr: pr?.number,
      action,
      repo: repository?.full_name,
    });

    return reply.code(202).send({
      accepted: true,
      pr: pr?.number,
      action,
    });
  });
}
