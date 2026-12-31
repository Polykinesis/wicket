import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { RetrievedChunk } from "@cf-chat/retrieval";
import { newTenantId } from "@cf-chat/shared";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { describe, expect, it } from "vitest";
import type { GenerationChunk, GenerationInput } from "../src/types.ts";
import { WorkersAIGenerator } from "../src/workers-ai.ts";

const tenantId = newTenantId();

const chunk: RetrievedChunk = {
  id: "c1",
  content: "Refunds are issued within 14 days.",
  score: 0.9,
  scoreKind: "reranker",
  source: { id: "src-1", title: "billing-faq.md", url: null },
};

const input: GenerationInput = {
  tenantId,
  messages: [{ role: "user", content: "how do refunds work" }],
  chunks: [chunk],
};

const FINISH: LanguageModelV4StreamPart = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
};

/**
 * A model that emits exactly the parts we script. Drives the real `streamText`
 * so the mapping is tested through the SDK rather than around it.
 */
function modelEmitting(parts: LanguageModelV4StreamPart[]) {
  // Annotated rather than `satisfies`: ReadableStream is invariant in its
  // element type, so the array has to *be* the SDK union, not merely satisfy it.
  const chunks: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
    ...parts,
    FINISH,
  ];
  return new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks }) }),
  });
}

function text(id: string, ...deltas: string[]): LanguageModelV4StreamPart[] {
  return [
    { type: "text-start", id },
    ...deltas.map((delta) => ({ type: "text-delta" as const, id, delta })),
    { type: "text-end", id },
  ];
}

function toolCall(input: string): LanguageModelV4StreamPart {
  return { type: "tool-call", toolCallId: "call-1", toolName: "report_confidence", input };
}

async function drain(stream: AsyncIterable<GenerationChunk>) {
  const chunks: GenerationChunk[] = [];
  let answer = "";
  for await (const part of stream) {
    chunks.push(part);
    if (part.type === "text-delta") answer += part.text;
  }
  return { chunks, answer };
}

describe("WorkersAIGenerator", () => {
  it("streams text deltas through and surfaces the self report from the tool call", async () => {
    const generator = new WorkersAIGenerator(
      modelEmitting([
        ...text("t1", "Refunds ", "take ", "14 days."),
        toolCall(JSON.stringify({ confidence: 0.85, needs_human: false, reason: "In the FAQ" })),
      ]),
      "@cf/zai-org/glm-4.7-flash",
    );

    const result = await generator.stream(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { chunks, answer } = await drain(result.value);
    expect(answer).toBe("Refunds take 14 days.");
    expect(chunks.find((c) => c.type === "self-report")).toEqual({
      type: "self-report",
      report: { confidence: 0.85, needsHuman: false, reason: "In the FAQ" },
    });
  });

  it("reports the tokens spent, and nothing when the provider sent no count", async () => {
    const usageOf = async (finish: LanguageModelV4StreamPart) => {
      const chunks: LanguageModelV4StreamPart[] = [
        { type: "stream-start", warnings: [] },
        ...text("t1", "ok"),
        finish,
      ];
      const model = new MockLanguageModelV4({
        doStream: async () => ({ stream: simulateReadableStream({ chunks }) }),
      });
      const result = await new WorkersAIGenerator(model, "m").stream(input);
      if (!result.ok) throw new Error("did not start");
      return (await drain(result.value)).chunks.filter((c) => c.type === "usage");
    };

    expect(await usageOf(FINISH)).toEqual([
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    // What workers-ai-provider sends when the model reported nothing.
    const unreported: LanguageModelV4StreamPart = {
      ...FINISH,
      usage: {
        inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, text: 0, reasoning: undefined },
      },
    };
    expect(await usageOf(unreported)).toEqual([]);
  });

  it("emits no self report when the model skipped the tool call", async () => {
    const generator = new WorkersAIGenerator(
      modelEmitting(text("t1", "Probably about two weeks.")),
      "@cf/zai-org/glm-4.7-flash",
    );

    const result = await generator.stream(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { chunks } = await drain(result.value);
    expect(chunks.some((c) => c.type === "self-report")).toBe(false);
  });

  it("counts malformed tool arguments as no report, and keeps the answer", async () => {
    const generator = new WorkersAIGenerator(
      modelEmitting([
        ...text("t1", "Refunds take 14 days."),
        toolCall(JSON.stringify({ confidence: 7, needs_human: "maybe" })),
      ]),
      "@cf/zai-org/glm-4.7-flash",
    );

    const result = await generator.stream(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { chunks, answer } = await drain(result.value);
    expect(answer).toBe("Refunds take 14 days.");
    expect(chunks.some((c) => c.type === "self-report" || c.type === "error")).toBe(false);
  });

  it("says when the output limit cut the answer off", async () => {
    const chunks: LanguageModelV4StreamPart[] = [
      { type: "stream-start", warnings: [] },
      ...text("t1", "Refunds take"),
      { ...FINISH, finishReason: { unified: "length", raw: "length" } },
    ];
    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: simulateReadableStream({ chunks }) }),
    });
    const result = await new WorkersAIGenerator(model, "m").stream(input);
    if (!result.ok) throw new Error("did not start");

    expect((await drain(result.value)).chunks.slice(-2)).toEqual([
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
      { type: "error", error: expect.objectContaining({ kind: "cut_off" }) },
    ]);
  });

  it("delivers a mid-stream model error as a chunk, not a throw", async () => {
    const generator = new WorkersAIGenerator(
      modelEmitting([
        ...text("t1", "Refunds "),
        { type: "error", error: new Error("upstream capacity exceeded") },
      ]),
      "@cf/zai-org/glm-4.7-flash",
    );

    const result = await generator.stream(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { chunks, answer } = await drain(result.value);
    expect(answer).toBe("Refunds ");
    expect(chunks.some((c) => c.type === "error" && c.error.kind === "rate_limited")).toBe(true);
  });

  it("puts the retrieved content and the tool instruction in the system prompt", async () => {
    let seenSystem = "";
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const system = prompt.find((message) => message.role === "system");
        seenSystem = typeof system?.content === "string" ? system.content : "";
        const chunks: LanguageModelV4StreamPart[] = [
          { type: "stream-start", warnings: [] },
          ...text("t1", "ok"),
          FINISH,
        ];
        return { stream: simulateReadableStream({ chunks }) };
      },
    });

    const result = await new WorkersAIGenerator(model, "@cf/zai-org/glm-4.7-flash", {
      tenantName: "Acme",
    }).stream(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    await drain(result.value);

    expect(seenSystem).toContain("Acme");
    expect(seenSystem).toContain("Refunds are issued within 14 days.");
    expect(seenSystem).toContain("report_confidence");
  });

  it("carries the model id as data, per ADR-005", () => {
    const generator = new WorkersAIGenerator(modelEmitting([]), "@cf/zai-org/glm-4.7-flash");
    expect(generator.modelId).toBe("@cf/zai-org/glm-4.7-flash");
  });
});
