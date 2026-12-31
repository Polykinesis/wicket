import Anthropic from "@anthropic-ai/sdk";
import type { GenerationChunk } from "@cf-chat/reply-loop";
import { unsafeTenantId } from "@cf-chat/shared";
import { describe, expect, it } from "vitest";
import { ClaudeGenerator } from "../src/claude.ts";
import type { Finish } from "../src/finish.ts";

const report = { confidence: 0.9, needs_human: false, reason: "" };

/** The events the Messages API streams for some text and then a tool call. */
function reply(stopReason: string, toolInput: unknown = report): Response {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "From " } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "7am." } },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "toolu_1", name: "report_confidence", input: {} },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(toolInput) },
    },
    { type: "content_block_stop", index: 1 },
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 42 },
    },
    { type: "message_stop" },
  ];
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function generate(response: Response) {
  const sent: Record<string, unknown>[] = [];
  const client = new Anthropic({
    apiKey: "not-a-key",
    maxRetries: 0,
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return response;
    },
  });
  const finish: Finish = { reason: null, reasoningTokens: null };
  const generator = new ClaudeGenerator(client, "claude-test", {
    tenantName: "Larkmoor House",
    maxOutputTokens: 1000,
    finish,
  });
  const started = await generator.stream({
    tenantId: unsafeTenantId("0e7a1000-0000-4000-8000-000000000001"),
    messages: [{ role: "user", content: "When does the pool open?" }],
    chunks: [],
  });
  if (!started.ok) throw new Error(started.error.message);
  const chunks: GenerationChunk[] = [];
  for await (const chunk of started.value) chunks.push(chunk);
  return { chunks, finish, request: sent[0] };
}

describe("ClaudeGenerator", () => {
  it("streams the text, the report and the usage", async () => {
    const { chunks, finish } = await generate(reply("tool_use"));

    expect(chunks).toEqual([
      { type: "text-delta", text: "From " },
      { type: "text-delta", text: "7am." },
      { type: "self-report", report: expect.objectContaining({ confidence: 0.9 }) },
      { type: "usage", usage: { inputTokens: 120, outputTokens: 42 } },
    ]);
    expect(finish.reason).toBe("tool_use");
  });

  it("sends the shipped prompt, tool and output limit", async () => {
    const { request } = await generate(reply("tool_use"));

    expect(request).toMatchObject({
      model: "claude-test",
      max_tokens: 1000,
      system: expect.stringContaining("Larkmoor House"),
      tools: [{ name: "report_confidence", input_schema: { type: "object" } }],
    });
  });

  it("ignores a report cut off by the output limit", async () => {
    const { chunks, finish } = await generate(reply("max_tokens"));

    expect(chunks.map((c) => c.type)).toEqual(["text-delta", "text-delta", "usage"]);
    expect(finish.reason).toBe("max_tokens");
  });

  it("says so when the report has the wrong shape", async () => {
    const { chunks } = await generate(reply("tool_use", { confidence: "very" }));

    expect(chunks).toContainEqual({
      type: "error",
      error: expect.objectContaining({ kind: "malformed_output" }),
    });
  });

  it("tells a rate limit apart from other failures", async () => {
    const error = { type: "error", error: { type: "rate_limit_error", message: "slow down" } };
    const limited = await generate(Response.json(error, { status: 429 }));
    const broken = await generate(Response.json(error, { status: 500 }));

    expect(limited.chunks).toMatchObject([{ type: "error", error: { kind: "rate_limited" } }]);
    expect(broken.chunks).toMatchObject([{ type: "error", error: { kind: "unavailable" } }]);
  });
});
