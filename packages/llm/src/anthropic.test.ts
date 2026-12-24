import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClaudeClient, ClaudeRefusal, claudeEffort } from "./anthropic.ts";
import { PROPOSAL_JSON_SCHEMA } from "./parse.ts";

/** A fetch that records the request and answers with a canned Messages API reply. */
function fakeApi(reply: Record<string, unknown>) {
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, headers: request.headers, body: (await request.json()) as Record<string, unknown> });
    return new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        stop_reason: "end_turn",
        stop_sequence: null,
        content: [{ type: "text", text: "{}" }],
        usage: { input_tokens: 120, output_tokens: 45 },
        ...reply,
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  return { calls, fetchImpl };
}

describe("ClaudeClient", () => {
  it("sends the system prompt beside the conversation and returns the text", async () => {
    const api = fakeApi({
      content: [
        { type: "thinking", thinking: "", signature: "s" },
        { type: "text", text: '{"name":"Quiet Bonfire"}' },
      ],
    });
    const client = new ClaudeClient({ apiKey: "test-key", effort: "low", fetch: api.fetchImpl });
    const completion = await client.complete({
      messages: [
        { role: "system", content: "You run a bar." },
        { role: "user", content: "Something smoky." },
      ],
      temperature: 0.9,
    });

    assert.deepEqual(completion, {
      text: '{"name":"Quiet Bonfire"}',
      model: "claude-opus-5-5",
      usage: { promptTokens: 120, completionTokens: 45 },
    });
    const [call] = api.calls;
    assert.ok(call);
    assert.match(call.url, /\/v1\/messages/);
    assert.equal(call.headers.get("authorization"), "Bearer test-key");
    assert.equal(call.body.model, "claude-opus-5-5");
    assert.equal(call.body.system, "You run a bar.");
    assert.deepEqual(call.body.messages, [{ role: "user", content: "Something smoky." }]);
    assert.deepEqual(call.body.output_config, { effort: "low" });
    assert.equal(call.body.fallbacks, "default");
    assert.equal("temperature" in call.body, false, "current Claude models reject temperature");
  });

  it("asks for the request's JSON schema, minus what the API can't enforce", async () => {
    const api = fakeApi({});
    const client = new ClaudeClient({ apiKey: "test-key", model: "claude-haiku-5-5", fetch: api.fetchImpl });
    await client.complete({
      messages: [{ role: "user", content: "A drink." }],
      jsonSchema: { name: "proposal", schema: PROPOSAL_JSON_SCHEMA },
      maxTokens: 8000,
    });

    const body = api.calls[0]!.body as { model: string; max_tokens: number; output_config: { format: { type: string; schema: unknown } } };
    assert.equal(body.model, "claude-haiku-5-5");
    assert.equal(body.max_tokens, 8000);
    assert.equal(body.output_config.format.type, "json_schema");
    const sent = JSON.stringify(body.output_config.format.schema);
    assert.match(sent, /"required":\["name","recipe","glass","description"\]/);
    assert.doesNotMatch(sent, /"maxLength":/);
    assert.match(JSON.stringify(PROPOSAL_JSON_SCHEMA), /"maxLength":/, "the caller's schema is left as it was");
  });

  it("throws when the model declines", async () => {
    const api = fakeApi({ stop_reason: "refusal", stop_details: { type: "refusal", category: "bio", explanation: null }, content: [] });
    const client = new ClaudeClient({ apiKey: "test-key", fetch: api.fetchImpl });
    await assert.rejects(client.complete({ messages: [{ role: "user", content: "A drink." }] }), ClaudeRefusal);
  });
});

describe("claudeEffort", () => {
  it("maps the app's reasoning setting, with no way to turn thinking off", () => {
    assert.equal(claudeEffort("none"), "low");
    assert.equal(claudeEffort("medium"), "medium");
    assert.equal(claudeEffort(undefined), undefined);
    assert.equal(claudeEffort("bogus"), undefined);
  });
});
