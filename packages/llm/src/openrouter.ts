import type { Completion, CompletionRequest, LlmClient } from "./client.ts";

export interface OpenRouterOptions {
  /** Not needed by local servers (Ollama, LM Studio); sent as a bearer token when set. */
  apiKey?: string | undefined;
  /**
   * Any OpenAI-compatible chat-completions API, e.g. "http://localhost:11434/v1"
   * for Ollama. Default OpenRouter. Elsewhere the OpenRouter-only request
   * fields (model fallbacks, the `reasoning` object) are left out, and
   * `reasoning` is sent as the standard `reasoning_effort` instead.
   */
  baseUrl?: string | undefined;
  /** Primary model id, e.g. "anthropic/claude-opus-5". */
  model: string;
  /** Tried in order if the primary is unavailable. */
  fallbackModels?: string[] | undefined;
  /** Per-request timeout. Default 25s. */
  timeoutMs?: number | undefined;
  /** Attach response_format json_schema. Some models reject it; default true. */
  useJsonSchema?: boolean | undefined;
  /**
   * OpenRouter's unified reasoning control. Thinking models default to
   * thinking, which is slow and pointless for a 300-token recipe. "none" asks
   * for no reasoning, "low"/"medium"/"high" set effort. Unset leaves the
   * provider default.
   */
  reasoning?: "none" | "minimal" | "low" | "medium" | "high" | undefined;
  /** Optional attribution headers OpenRouter shows in its dashboard. */
  appName?: string | undefined;
  appUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
}

const OPENROUTER_URL = "https://openrouter.ai/api/v1";

export class OpenRouterError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "OpenRouterError";
    this.status = status;
  }
}

/**
 * Minimal OpenRouter chat-completions client over fetch. No SDK so it runs
 * identically in Workers, Node and tests.
 */
export class OpenRouterClient implements LlmClient {
  private readonly opts: OpenRouterOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenRouterOptions) {
    this.opts = opts;
    // Wrap rather than store the global: Workers throw "Illegal invocation"
    // when fetch is called with a different `this`.
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  async complete(req: CompletionRequest): Promise<Completion> {
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: req.messages,
      temperature: req.temperature ?? 0.8,
      max_tokens: req.maxTokens ?? 4000, // thinking tokens count against this on reasoning models
    };
    const baseUrl = (this.opts.baseUrl || OPENROUTER_URL).replace(/\/$/, "");
    if (baseUrl !== OPENROUTER_URL) {
      if (this.opts.reasoning) body.reasoning_effort = this.opts.reasoning;
    } else {
      if (this.opts.fallbackModels?.length) body.models = [this.opts.model, ...this.opts.fallbackModels];
      if (this.opts.reasoning === "none") body.reasoning = { enabled: false };
      else if (this.opts.reasoning) body.reasoning = { effort: this.opts.reasoning };
    }
    if (req.jsonSchema && (this.opts.useJsonSchema ?? true)) {
      body.response_format = {
        type: "json_schema",
        json_schema: { name: req.jsonSchema.name, strict: false, schema: req.jsonSchema.schema },
      };
    }

    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 25_000);
    const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    if (this.opts.appUrl) headers["HTTP-Referer"] = this.opts.appUrl;
    if (this.opts.appName) headers["X-Title"] = this.opts.appName;

    const res = await this.fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new OpenRouterError(res.status, `OpenRouter ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      model?: string;
      choices?: { message?: { content?: string | null } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      error?: { message?: string };
    };
    if (data.error) throw new OpenRouterError(res.status, data.error.message ?? "unknown error");
    const text = data.choices?.[0]?.message?.content ?? "";
    return {
      text,
      model: data.model ?? this.opts.model,
      usage: data.usage
        ? { promptTokens: data.usage.prompt_tokens ?? 0, completionTokens: data.usage.completion_tokens ?? 0 }
        : undefined,
    };
  }
}
