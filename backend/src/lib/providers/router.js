/**
 * @module providers/router
 * @description Multi-LLM Router — orchestrates requests across providers.
 *
 * MODES:
 *
 * 1. SINGLE — Send to one provider, get one response.
 *    Use case: Normal chat, default mode.
 *
 * 2. ARENA — Send same prompt to 2+ providers in parallel.
 *    Returns all responses side-by-side for comparison.
 *    Use case: "Which AI gives the best bug analysis?"
 *
 * 3. CONSENSUS — Send to ALL available providers in parallel.
 *    Then synthesize the best parts of each response using
 *    the primary provider (Claude by default).
 *    Use case: Critical QA decisions, want maximum confidence.
 *
 * SECURITY:
 * - Each provider call is independent (no shared state)
 * - Failed providers don't crash the request (graceful degradation)
 * - Rate limits are per-provider (not shared)
 * - API keys are isolated per provider
 * - Consensus synthesis runs through the same sanitization pipeline
 *
 * PERFORMANCE:
 * - Arena and Consensus use Promise.allSettled (parallel, not sequential)
 * - Each provider has a 30s timeout
 * - Total request timeout: 60s (for Consensus synthesis step)
 */

import {
  ClaudeProvider,
  GPTProvider,
  GeminiProvider,
  GrokProvider,
  DeepSeekProvider,
  LlamaProvider,
} from './all.js';
import { logger } from '../logger.js';

// ─── PROVIDER REGISTRY ───────────────────────────────────────────────────────
/**
 * All available providers. Each is instantiated once at startup.
 * Disabled providers (missing API key) are filtered out automatically.
 */
const ALL_PROVIDERS = [
  new ClaudeProvider(),
  new GPTProvider(),
  new GeminiProvider(),
  new GrokProvider(),
  new DeepSeekProvider(),
  new LlamaProvider(),
];

// ─── PUBLIC: Get available providers ─────────────────────────────────────────
/**
 * List all providers with their availability status.
 * Used by the frontend to show which AIs are available.
 *
 * SECURITY: Never exposes API keys — uses toJSON() which strips them.
 *
 * @returns {Object[]} Array of provider metadata
 */
export function getAvailableProviders() {
  return ALL_PROVIDERS.map(p => p.toJSON());
}

/**
 * Get a specific provider by ID.
 * @param {string} id — Provider ID (e.g., "claude")
 * @returns {LLMProvider|null}
 */
function getProvider(id) {
  return ALL_PROVIDERS.find(p => p.id === id && p.isAvailable()) || null;
}

// ─── SINGLE MODE ─────────────────────────────────────────────────────────────
/**
 * Send a chat request to a single provider.
 *
 * @param {string} providerId — Which provider to use
 * @param {ChatMessage[]} messages — Conversation history
 * @param {string} systemPrompt — System instructions
 * @param {Object} [options] — Provider-specific options
 * @returns {Promise<ChatResponse>}
 */
export async function chatSingle(providerId, messages, systemPrompt, options = {}) {
  const provider = getProvider(providerId);

  if (!provider) {
    // SECURITY: Don't reveal which providers exist but are unconfigured
    return {
      content: null,
      provider: providerId,
      model: 'unknown',
      latency: 0,
      usage: { input: 0, output: 0, total: 0 },
      error: `Provider "${providerId}" não está disponível.`,
    };
  }

  logger.info({
    msg: 'LLM request (single)',
    provider: providerId,
    model: provider.model,
    messageCount: messages.length,
  });

  const response = await provider.chat(messages, systemPrompt, options);

  logger.info({
    msg: 'LLM response (single)',
    provider: providerId,
    latency: response.latency,
    tokens: response.usage?.total,
    hasError: Boolean(response.error),
  });

  return response;
}

// ─── ARENA MODE ──────────────────────────────────────────────────────────────
/**
 * Send the same prompt to multiple providers in parallel.
 * Returns all responses for side-by-side comparison.
 *
 * WHY Promise.allSettled (not Promise.all):
 * - If one provider fails, we still get the others
 * - Promise.all would reject on first failure
 *
 * @param {string[]} providerIds — Which providers to use (e.g., ["claude", "gpt"])
 * @param {ChatMessage[]} messages — Conversation history
 * @param {string} systemPrompt — System instructions
 * @param {Object} [options]
 * @returns {Promise<ChatResponse[]>} Array of responses, one per provider
 */
export async function chatArena(providerIds, messages, systemPrompt, options = {}) {
  // SECURITY: Filter to only available providers
  const providers = providerIds
    .map(id => getProvider(id))
    .filter(Boolean);

  if (providers.length === 0) {
    return [{
      content: null,
      provider: 'none',
      model: 'unknown',
      latency: 0,
      usage: { input: 0, output: 0, total: 0 },
      error: 'Nenhum provider disponível para Arena.',
    }];
  }

  logger.info({
    msg: 'LLM request (arena)',
    providers: providers.map(p => p.id),
    messageCount: messages.length,
  });

  // PERFORMANCE: All requests run in parallel
  const results = await Promise.allSettled(
    providers.map(provider =>
      provider.chat(messages, systemPrompt, options)
    )
  );

  // Map settled results to ChatResponse format
  const responses = results.map((result, i) => {
    if (result.status === 'fulfilled') {
      return result.value;
    }
    // Failed provider — return error response
    return {
      content: null,
      provider: providers[i].id,
      model: providers[i].model,
      latency: 0,
      usage: { input: 0, output: 0, total: 0 },
      error: result.reason?.message || 'Provider failed',
    };
  });

  logger.info({
    msg: 'LLM response (arena)',
    results: responses.map(r => ({
      provider: r.provider,
      latency: r.latency,
      hasError: Boolean(r.error),
    })),
  });

  return responses;
}

// ─── CONSENSUS MODE ──────────────────────────────────────────────────────────
/**
 * Send to ALL available providers, then synthesize the best answer.
 *
 * FLOW:
 * 1. Send prompt to all available providers in parallel
 * 2. Collect all responses
 * 3. Send all responses to the primary provider (Claude) with instructions
 *    to synthesize the best parts of each into a single, superior answer
 *
 * WHY Claude as synthesizer:
 * - Strongest instruction-following for synthesis tasks
 * - Can handle long context (200k tokens) for multiple responses
 * - The user can change the primary provider via options
 *
 * @param {ChatMessage[]} messages — Conversation history
 * @param {string} systemPrompt — System instructions
 * @param {Object} [options]
 * @param {string} [options.synthesizer='claude'] — Provider for final synthesis
 * @returns {Promise<Object>} { synthesis, individualResponses }
 */
export async function chatConsensus(messages, systemPrompt, options = {}) {
  // Get all available providers
  const providers = ALL_PROVIDERS.filter(p => p.isAvailable());

  if (providers.length === 0) {
    return {
      synthesis: {
        content: 'Nenhum provider disponível.',
        provider: 'none',
        model: 'unknown',
        latency: 0,
        usage: { input: 0, output: 0, total: 0 },
        error: 'No providers available',
      },
      individualResponses: [],
    };
  }

  logger.info({
    msg: 'LLM request (consensus)',
    providers: providers.map(p => p.id),
    messageCount: messages.length,
  });

  // Step 1: Send to all providers in parallel
  const results = await Promise.allSettled(
    providers.map(provider =>
      provider.chat(messages, systemPrompt, options)
    )
  );

  const individualResponses = results.map((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    return {
      content: null,
      provider: providers[i].id,
      model: providers[i].model,
      latency: 0,
      usage: { input: 0, output: 0, total: 0 },
      error: result.reason?.message || 'Provider failed',
    };
  });

  // Filter successful responses for synthesis
  const successResponses = individualResponses.filter(r => r.content && !r.error);

  if (successResponses.length === 0) {
    return {
      synthesis: {
        content: 'Todos os providers falharam.',
        provider: 'none',
        model: 'unknown',
        latency: 0,
        usage: { input: 0, output: 0, total: 0 },
        error: 'All providers failed',
      },
      individualResponses,
    };
  }

  // If only one succeeded, no need to synthesize
  if (successResponses.length === 1) {
    return {
      synthesis: { ...successResponses[0], provider: `${successResponses[0].provider} (único)` },
      individualResponses,
    };
  }

  // Step 2: Synthesize the best answer
  const synthesizerId = options.synthesizer || 'claude';
  const synthesizer = getProvider(synthesizerId) || providers[0];

  const synthesisPrompt = `Você recebeu respostas de ${successResponses.length} IAs diferentes para a mesma pergunta de QA.

Analise TODAS as respostas e gere UMA resposta final superior que:
1. Capture os melhores insights de cada IA
2. Resolva contradições (escolha a resposta mais precisa)
3. Adicione informação complementar quando relevante
4. Mantenha a resposta concisa e acionável

${successResponses.map(r => `
─── ${r.provider.toUpperCase()} (${r.model}) ───
${r.content}
`).join('\n')}

Gere a resposta final de consenso. NÃO mencione que você está sintetizando ou cite as IAs pelo nome. Apenas forneça a melhor resposta possível como se fosse sua.`;

  const synthesis = await synthesizer.chat(
    [{ role: 'user', content: synthesisPrompt }],
    systemPrompt,
    { maxTokens: 1500 }
  );

  // Tag the synthesis
  synthesis.provider = `consensus (${successResponses.map(r => r.provider).join('+')})`;

  logger.info({
    msg: 'LLM response (consensus)',
    participatingProviders: successResponses.map(r => r.provider),
    synthesizer: synthesizerId,
    synthesisLatency: synthesis.latency,
    totalLatency: individualResponses.reduce((sum, r) => Math.max(sum, r.latency), 0) + synthesis.latency,
  });

  return {
    synthesis,
    individualResponses,
  };
}

// ─── PUBLIC: Unified chat function ───────────────────────────────────────────
/**
 * Unified entry point for all chat modes.
 *
 * @param {Object} config
 * @param {'single'|'arena'|'consensus'} config.mode
 * @param {string|string[]} config.providers — Provider ID(s)
 * @param {ChatMessage[]} config.messages
 * @param {string} config.systemPrompt
 * @param {Object} [config.options]
 * @returns {Promise<Object>}
 */
export async function chat(config) {
  const { mode, providers, messages, systemPrompt, options } = config;

  switch (mode) {
    case 'single': {
      const providerId = Array.isArray(providers) ? providers[0] : providers;
      const response = await chatSingle(providerId, messages, systemPrompt, options);
      return { mode: 'single', responses: [response] };
    }

    case 'arena': {
      const providerIds = Array.isArray(providers) ? providers : [providers];
      const responses = await chatArena(providerIds, messages, systemPrompt, options);
      return { mode: 'arena', responses };
    }

    case 'consensus': {
      const result = await chatConsensus(messages, systemPrompt, options);
      return {
        mode: 'consensus',
        responses: result.individualResponses,
        synthesis: result.synthesis,
      };
    }

    default:
      throw new Error(`Unknown chat mode: ${mode}`);
  }
}
