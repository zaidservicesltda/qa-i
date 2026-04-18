/**
 * @module providers/base
 * @description Base class and interface for LLM providers.
 *
 * ARCHITECTURE:
 * Every LLM provider implements the same interface.
 * The Router decides which provider(s) to call based on mode:
 * - Single: one provider
 * - Arena: 2+ providers in parallel, compare results
 * - Consensus: all providers, synthesize best answer
 *
 * ADDING A NEW PROVIDER:
 * 1. Create src/lib/providers/your-provider.js
 * 2. Extend LLMProvider base class
 * 3. Implement chat() method
 * 4. Add to PROVIDER_REGISTRY in router.js
 * 5. Add env var to .env.example
 *
 * SECURITY:
 * - Each provider's API key is stored in its own env var
 * - Keys are NEVER logged (PII redaction handles this)
 * - Keys are NEVER sent to the frontend
 * - If a key is missing, provider is auto-disabled
 * - All providers share the same input sanitization
 */

/**
 * @typedef {Object} ChatMessage
 * @property {'user'|'assistant'|'system'} role
 * @property {string} content
 */

/**
 * @typedef {Object} ChatResponse
 * @property {string} content — The model's text response
 * @property {string} provider — Provider ID (e.g., "claude")
 * @property {string} model — Exact model used (e.g., "claude-sonnet-4-20250514")
 * @property {number} latency — Response time in ms
 * @property {Object} usage — Token usage { input, output, total }
 * @property {string|null} error — Error message if failed
 */

export class LLMProvider {
  /**
   * @param {Object} config
   * @param {string} config.id — Unique provider ID ("claude", "gpt", etc)
   * @param {string} config.name — Display name ("Claude", "GPT-4o", etc)
   * @param {string} config.model — Default model identifier
   * @param {string} config.color — Brand color (hex)
   * @param {string} config.icon — Emoji or icon identifier
   * @param {string} config.envKey — Environment variable name for API key
   * @param {number} [config.maxTokens=1000] — Default max output tokens
   * @param {number} [config.contextWindow=128000] — Context window size
   */
  constructor(config) {
    this.id = config.id;
    this.name = config.name;
    this.model = config.model;
    this.color = config.color;
    this.icon = config.icon;
    this.envKey = config.envKey;
    this.maxTokens = config.maxTokens || 1000;
    this.contextWindow = config.contextWindow || 128000;

    // SECURITY: API key loaded from env, never hardcoded
    this.apiKey = process.env[config.envKey] || null;
  }

  /**
   * Check if this provider is available (has API key configured).
   * @returns {boolean}
   */
  isAvailable() {
    return Boolean(this.apiKey);
  }

  /**
   * Send a chat request to the LLM.
   * Must be implemented by each provider subclass.
   *
   * @param {ChatMessage[]} messages — Conversation history
   * @param {string} systemPrompt — System instructions
   * @param {Object} [options] — Provider-specific options
   * @param {number} [options.maxTokens] — Override default max tokens
   * @param {number} [options.temperature] — Temperature (0-1)
   * @returns {Promise<ChatResponse>}
   */
  async chat(messages, systemPrompt, options = {}) {
    throw new Error(`chat() not implemented for provider ${this.id}`);
  }

  /**
   * Get provider metadata for frontend display.
   * SECURITY: Never includes API key.
   * @returns {Object}
   */
  toJSON() {
    return {
      id: this.id,
      name: this.name,
      model: this.model,
      color: this.color,
      icon: this.icon,
      available: this.isAvailable(),
      contextWindow: this.contextWindow,
      // SECURITY: API key NEVER included
    };
  }
}
