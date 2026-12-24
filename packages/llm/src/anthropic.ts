import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import type { Completion, CompletionRequest, LlmClient } from "./client.ts";

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeOptions {
  /** An Anthropic API key. Left out, the SDK looks in the environment (ANTHROPIC_API_KEY). */
  apiKey?: string | undefined;
  /** Default "claude-opus-5-5". */
  model?: string | undefined;
  /**
   * How hard the model thinks. Current Claude models always think, so this
   * is the only speed control; "low" suits a 300-token recipe. Unset leaves
   * the model's default.
   */
  effort?: ClaudeEffort | undefined;
  /** Per-request timeout. Default 25s. */
  timeoutMs?: number | undefined;
  /** Constrain replies to the request's JSON schema. Default true. */
  useJsonSchema?: boolean | undefined;
  fetch?: typeof fetch | undefined;
}

export const CLAUDE_MODEL = "claude-opus-5-5";

/** The model declined the request (its safety classifiers), and so did any fallback. */
export class ClaudeRefusal extends Error {
  constructor(category: string | null | undefined) {
    super(`Claude declined the request${category ? ` (${category})` : ""}`);
    this.name = "ClaudeRefusal";
  }
}

/** The app's "none | low | medium | high" reasoning setting as a Claude effort level. Thinking can't be turned off, so "none" is "low". */
export function claudeEffort(reasoning: string | undefined): ClaudeEffort | undefined {
  if (reasoning === "none" || reasoning === "minimal") return "low";
  return reasoning === "low" || reasoning === "medium" || reasoning === "high" ? reasoning : undefined;
}

/** Claude through Anthropic's own API and SDK (which runs in Workers and Node alike). */
export class ClaudeClient implements LlmClient {
  private readonly opts: ClaudeOptions;
  private readonly client: Anthropic;

  constructor(opts: ClaudeOptions = {}) {
    this.opts = opts;
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      // Wrapped for the same reason as in openrouter.ts: Workers need fetch called on the global.
      fetch: opts.fetch ?? ((input, init) => fetch(input, init)),
      // The SDK retries timeouts too, and a guest is waiting: one retry, not two.
      maxRetries: 1,
    });
  }

  async complete(req: CompletionRequest): Promise<Completion> {
    // Claude takes the system prompt beside the conversation, not in it.
    const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const messages = req.messages.flatMap((m) => (m.role === "system" ? [] : [{ role: m.role, content: m.content }]));

    const outputConfig: Anthropic.Beta.BetaOutputConfig = {};
    if (this.opts.effort) outputConfig.effort = this.opts.effort;
    if (req.jsonSchema && (this.opts.useJsonSchema ?? true)) {
      // The helper moves constraints the API can't enforce (minLength and the like) into descriptions.
      const { schema } = jsonSchemaOutputFormat(req.jsonSchema.schema as { type: "object" });
      outputConfig.format = { type: "json_schema", schema };
    }

    // No temperature: current Claude models reject sampling settings.
    const response = await this.client.beta.messages.create(
      {
        model: this.opts.model ?? CLAUDE_MODEL,
        // Thinking counts against this, so it's roomier than the reply needs.
        max_tokens: req.maxTokens ?? 16000,
        ...(system ? { system } : {}),
        messages,
        output_config: outputConfig,
        // If the model's safety classifiers decline, Anthropic reruns the request on the model it recommends instead.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { timeout: this.opts.timeoutMs ?? 25_000, signal: req.signal },
    );

    if (response.stop_reason === "refusal") {
      const details = response.stop_details;
      throw new ClaudeRefusal(details?.type === "refusal" ? details.category : null);
    }
    const text = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    return {
      text,
      model: response.model,
      usage: { promptTokens: response.usage.input_tokens, completionTokens: response.usage.output_tokens },
    };
  }
}
