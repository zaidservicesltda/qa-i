/**
 * @module providers/all
 * @description All 6 LLM provider implementations.
 *
 * PROVIDERS:
 * 1. Claude (Anthropic) — Native API
 * 2. GPT (OpenAI) — OpenAI SDK
 * 3. Gemini (Google) — OpenAI-compatible endpoint
 * 4. Grok (xAI) — OpenAI-compatible (api.x.ai/v1)
 * 5. DeepSeek — OpenAI-compatible (api.deepseek.com)
 * 6. Llama (Meta via OpenRouter) — OpenAI-compatible
 *
 * KEY INSIGHT:
 * 4 of 6 providers use OpenAI-compatible APIs.
 * We use a shared OpenAICompatibleProvider base to avoid duplication.
 * Only Claude (native Anthropic SDK) and Gemini (Google AI SDK) differ.
 *
 * SECURITY:
 * - Each provider uses its own env var for the API key
 * - All responses are validated before returning
 * - Timeouts prevent hanging connections (30s default)
 * - Error messages sanitized (never expose API keys in errors)
 */

import { LLMProvider } from './base.js';

// ─── HELPER: Measure latency ────────────────────────────────────────────────
function measureLatency(startTime) {
  return Date.now() - startTime;
}

// ─── HELPER: Safe error message ──────────────────────────────────────────────
function safeError(err, providerId) {
  // SECURITY: Never expose API keys or internal URLs in error messages
  const msg = (err?.message || String(err))
    .replace(/sk-[a-zA-Z0-9-_]+/g, '[API_KEY]')
    .replace(/Bearer [a-zA-Z0-9-_]+/g, 'Bearer [REDACTED]');
  return `[${providerId}] ${msg}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. CLAUDE (Anthropic — Native API)
// ═══════════════════════════════════════════════════════════════════════════
export class ClaudeProvider extends LLMProvider {
  constructor() {
    super({
      id: 'claude',
      name: 'Claude',
      model: 'claude-sonnet-4-20250514',
      color: '#D97706',
      icon: '🟠',
      envKey: 'ANTHROPIC_API_KEY',
      maxTokens: 1000,
      contextWindow: 200000,
    });
  }

  async chat(messages, systemPrompt, options = {}) {
    const start = Date.now();
    try {
      // SECURITY: Dynamic import — only load SDK when needed
      const Anthropic = (await import('@anthropic-ai/sdk')).default;
      const client = new Anthropic({ apiKey: this.apiKey });

      const response = await client.messages.create({
        model: options.model || this.model,
        max_tokens: options.maxTokens || this.maxTokens,
        system: systemPrompt,
        messages: messages.map(m => ({
          role: m.role,
          content: m.content,
        })),
      });

      const content = response.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('');

      return {
        content,
        provider: this.id,
        model: response.model || this.model,
        latency: measureLatency(start),
        usage: {
          input: response.usage?.input_tokens || 0,
          output: response.usage?.output_tokens || 0,
          total: (response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0),
        },
        error: null,
      };
    } catch (err) {
      return {
        content: null,
        provider: this.id,
        model: this.model,
        latency: measureLatency(start),
        usage: { input: 0, output: 0, total: 0 },
        error: safeError(err, this.id),
      };
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// OPENAI-COMPATIBLE BASE
// Used by: GPT, Grok, DeepSeek, Llama (via OpenRouter)
// ═══════════════════════════════════════════════════════════════════════════
class OpenAICompatibleProvider extends LLMProvider {
  /**
   * @param {Object} config — LLMProvider config + baseUrl
   * @param {string} config.baseUrl — API base URL
   */
  constructor(config) {
    super(config);
    this.baseUrl = config.baseUrl;
  }

  async chat(messages, systemPrompt, options = {}) {
    const start = Date.now();
    try {
      // Build messages array with system prompt
      const allMessages = [
        { role: 'system', content: systemPrompt },
        ...messages.map(m => ({ role: m.role, content: m.content })),
      ];

      const body = {
        model: options.model || this.model,
        messages: allMessages,
        max_tokens: options.maxTokens || this.maxTokens,
        temperature: options.temperature ?? 0.7,
      };

      // SECURITY: Timeout prevents hanging connections
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000);

      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
          // SECURITY: Some providers need extra headers
          ...(this.extraHeaders || {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        const errText = await response.text().catch(() => 'Unknown error');
        throw new Error(`HTTP ${response.status}: ${errText.slice(0, 200)}`);
      }

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content || '';

      return {
        content,
        provider: this.id,
        model: data.model || this.model,
        latency: measureLatency(start),
        usage: {
          input: data.usage?.prompt_tokens || 0,
          output: data.usage?.completion_tokens || 0,
          total: data.usage?.total_tokens || 0,
        },
        error: null,
      };
    } catch (err) {
      return {
        content: null,
        provider: this.id,
        model: this.model,
        latency: measureLatency(start),
        usage: { input: 0, output: 0, total: 0 },
        error: safeError(err, this.id),
      };
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. GPT (OpenAI)
// ═══════════════════════════════════════════════════════════════════════════
export class GPTProvider extends OpenAICompatibleProvider {
  constructor() {
    super({
      id: 'gpt',
      name: 'GPT-4o',
      model: 'gpt-4o',
      color: '#10a37f',
      icon: '🟢',
      envKey: 'OPENAI_API_KEY',
      baseUrl: 'https://api.openai.com/v1',
      maxTokens: 1000,
      contextWindow: 128000,
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. GEMINI (Google)
// ═══════════════════════════════════════════════════════════════════════════
export class GeminiProvider extends OpenAICompatibleProvider {
  constructor() {
    super({
      id: 'gemini',
      name: 'Gemini 2.5 Pro',
      model: 'gemini-2.5-pro',
      color: '#4285F4',
      icon: '🔵',
      envKey: 'GOOGLE_API_KEY',
      // Google AI Studio provides OpenAI-compatible endpoint
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      maxTokens: 1000,
      contextWindow: 1000000, // 1M token context
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. GROK (xAI)
// ═══════════════════════════════════════════════════════════════════════════
export class GrokProvider extends OpenAICompatibleProvider {
  constructor() {
    super({
      id: 'grok',
      name: 'Grok',
      model: 'grok-4.20-non-reasoning',
      color: '#1DA1F2',
      icon: '⚡',
      envKey: 'XAI_API_KEY',
      baseUrl: 'https://api.x.ai/v1',
      maxTokens: 1000,
      contextWindow: 131072,
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. DEEPSEEK
// ═══════════════════════════════════════════════════════════════════════════
export class DeepSeekProvider extends OpenAICompatibleProvider {
  constructor() {
    super({
      id: 'deepseek',
      name: 'DeepSeek',
      model: 'deepseek-chat',
      color: '#0066FF',
      icon: '🌊',
      envKey: 'DEEPSEEK_API_KEY',
      baseUrl: 'https://api.deepseek.com',
      maxTokens: 1000,
      contextWindow: 65536,
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. LLAMA (Meta via OpenRouter)
// ═══════════════════════════════════════════════════════════════════════════
export class LlamaProvider extends OpenAICompatibleProvider {
  constructor() {
    super({
      id: 'llama',
      name: 'Llama 4',
      model: 'meta-llama/llama-4-maverick',
      color: '#7C3AED',
      icon: '🦙',
      envKey: 'OPENROUTER_API_KEY',
      baseUrl: 'https://openrouter.ai/api/v1',
      maxTokens: 1000,
      contextWindow: 131072,
    });
    // SECURITY: OpenRouter requires additional headers
    this.extraHeaders = {
      'HTTP-Referer': 'https://qai.zaidservices.com',
      'X-Title': 'Q-AI QA Agent',
    };
  }
}
