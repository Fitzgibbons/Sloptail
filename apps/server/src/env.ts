import type { BarDO } from "./bar-do.ts";

export interface Env {
  BAR: DurableObjectNamespace<BarDO>;
  ASSETS: Fetcher;
  /**
   * An Anthropic API key. When set, drinks and drawings come from Claude
   * through Anthropic's API and the OpenRouter and LLM_BASE_URL settings
   * below are ignored, except the two reasoning ones, which set its effort.
   */
  ANTHROPIC_API_KEY?: string;
  /** Claude model id. Default "claude-opus-5-5". */
  ANTHROPIC_MODEL?: string;
  /** Claude model for the ticket drawing; defaults to ANTHROPIC_MODEL. */
  ANTHROPIC_ART_MODEL?: string;
  /** Not needed when LLM_BASE_URL points at a local model server, or with ANTHROPIC_API_KEY. */
  OPENROUTER_API_KEY?: string;
  /**
   * Use another OpenAI-compatible API instead of OpenRouter, e.g.
   * "http://localhost:11434/v1" for Ollama on the same machine. The model ids
   * below are then that server's names ("gemma4:31b").
   */
  LLM_BASE_URL?: string;
  /** Per-call timeout for drink requests, in ms. Default 25000; local models need more. */
  LLM_TIMEOUT_MS?: string;
  /** How long a ticket waits for its drawing before printing without it, in ms. Default 30000. */
  ART_WAIT_MS?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_FALLBACK_MODELS?: string;
  /** Model for the ticket drawing; defaults to OPENROUTER_MODEL. */
  ART_MODEL?: string;
  /** none | low | medium | high; see OpenRouterOptions.reasoning */
  OPENROUTER_REASONING?: string;
  /** Reasoning effort for the ticket drawing; default medium. */
  ART_REASONING?: string;
  /** "off" drops the cocktail-or-mocktail question: guests only pick full or half strength. */
  MOCKTAILS?: string;
  /** Shared secret the bar screen sends as a bearer token. */
  BAR_TOKEN: string;
  /** Secret for /admin. Falls back to BAR_TOKEN if unset. */
  ADMIN_TOKEN?: string;
}
