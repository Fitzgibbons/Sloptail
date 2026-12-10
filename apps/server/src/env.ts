import type { BarDO } from "./bar-do.ts";

export interface Env {
  BAR: DurableObjectNamespace<BarDO>;
  ASSETS: Fetcher;
  /** Not needed when LLM_BASE_URL points at a local model server. */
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
  /** Shared secret the bar screen sends as a bearer token. */
  BAR_TOKEN: string;
  /** Secret for /admin. Falls back to BAR_TOKEN if unset. */
  ADMIN_TOKEN?: string;
}
