import { FixtureRetriever, type RetrievedChunk } from "@cf-chat/retrieval";
import { DEFAULT_ESCALATION_THRESHOLDS, newTenantId, ok } from "@cf-chat/shared";
import { describe, expect, it } from "vitest";
import { FixtureGenerator } from "../src/fixture.ts";
import { runTurn, type TurnEvent, type TurnSummary } from "../src/turn.ts";
import type { GenerationChunk, Generator, GeneratorMessage } from "../src/types.ts";

const tenantId = newTenantId();
const thresholds = DEFAULT_ESCALATION_THRESHOLDS;

function chunk(id: string, content: string): RetrievedChunk {
  return {
    id,
    content,
    score: 0,
    scoreKind: "reranker",
    source: { id: `src-${id}`, title: `${id}.md`, url: null },
  };
}

/** Term overlap in FixtureRetriever means a full match scores 1. */
const knowledge = {
  [tenantId]: [
    chunk("refunds", "refunds are issued within 14 days"),
    chunk("shipping", "shipping takes three to five working days"),
  ],
};

async function collect(events: AsyncIterable<TurnEvent>) {
  const all: TurnEvent[] = [];
  let text = "";
  let summary: TurnSummary | null = null;
  for await (const event of events) {
    all.push(event);
    if (event.type === "text-delta") text += event.text;
    if (event.type === "done") summary = event.summary;
  }
  return { all, text, summary };
}

/** A model that says exactly this. `FixtureGenerator` always has an answer. */
function streaming(chunks: readonly GenerationChunk[]): Generator {
  return {
    modelId: "fixture/exact",
    stream: async () =>
      ok(
        (async function* () {
          yield* chunks;
        })(),
      ),
  };
}

function ask(content: string): GeneratorMessage[] {
  return [{ role: "user", content }];
}

describe("runTurn", () => {
  it("answers from retrieved sources and does not escalate when everything is clear", async () => {
    const { all, text, summary } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator: new FixtureGenerator("fixture/echo", {
          report: { confidence: 0.92, needsHuman: false, reason: null },
          usage: { inputTokens: 4100, outputTokens: 180 },
        }),
        thresholds,
      }),
    );

    expect(text).toBe("refunds are issued within 14 days");
    expect(all.some((e) => e.type === "escalation")).toBe(false);
    expect(summary?.decision.escalate).toBe(false);
    expect(summary?.confidence).toBe(0.92);
    expect(summary?.chunkCount).toBe(1);
    expect(summary?.chunkIds).toEqual(["refunds"]);
    expect(summary?.usage).toEqual({ inputTokens: 4100, outputTokens: 180 });
  });

  it("hands the visitor's page context to the generator untouched", async () => {
    const generator = new FixtureGenerator("fixture/echo", {
      report: { confidence: 0.9, needsHuman: false, reason: null },
    });
    await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator,
        thresholds,
        context: { pageTitle: "Refunds | Acme" },
      }),
    );
    expect(generator.inputs[0]?.context).toEqual({ pageTitle: "Refunds | Acme" });
  });

  it("emits sources before any answer text, so citations can render alongside", async () => {
    const { all } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator: new FixtureGenerator(),
        thresholds,
      }),
    );

    const sourcesAt = all.findIndex((e) => e.type === "sources");
    const firstTextAt = all.findIndex((e) => e.type === "text-delta");
    expect(sourcesAt).toBeGreaterThanOrEqual(0);
    expect(sourcesAt).toBeLessThan(firstTextAt);
  });

  it("escalates on a hard rule without spending retrieval or inference", async () => {
    const retriever = new FixtureRetriever(knowledge);
    const generator = new FixtureGenerator();

    const { all, summary } = await collect(
      runTurn({
        tenantId,
        messages: ask("can I speak to a human please"),
        retriever,
        generator,
        thresholds,
      }),
    );

    expect(summary?.decision.escalate).toBe(true);
    if (!summary?.decision.escalate) return;
    expect(summary.decision.signal).toBe(3);
    // The point of evaluating signal 3 first: neither of these was touched.
    expect(retriever.queries).toHaveLength(0);
    expect(generator.inputs).toHaveLength(0);
    expect(all.some((e) => e.type === "sources")).toBe(false);
  });

  it("lets the model reply when nothing was retrieved", async () => {
    const generator = streaming([
      { type: "text-delta", text: "Hello! What would you like to know?" },
      { type: "self-report", report: { confidence: 1, needsHuman: false, reason: null } },
    ]);

    const { summary, text } = await collect(
      runTurn({
        tenantId,
        messages: ask("hello"),
        retriever: new FixtureRetriever(knowledge),
        generator,
        thresholds,
      }),
    );

    expect(text).toBe("Hello! What would you like to know?");
    expect(summary?.decision.escalate).toBe(false);
    expect(summary).toMatchObject({ chunkCount: 0, topScore: null, scoreKind: null });
  });

  it("does not search for a message that is only a greeting or thanks", async () => {
    const searched = async (text: string) => {
      const retriever = new FixtureRetriever(knowledge);
      const generator = streaming([{ type: "text-delta", text: "Hello!" }]);
      const { summary } = await collect(
        runTurn({ tenantId, messages: ask(text), retriever, generator, thresholds }),
      );
      expect(summary?.decision.escalate).toBe(false);
      return retriever.queries.length > 0;
    };

    for (const text of ["hi", "Hello there!", "hey, good morning", "Thanks so much :)", "bye 👋"]) {
      expect(await searched(text), text).toBe(false);
    }
    for (const text of [
      "hi, do you have a pool?",
      "thanksgiving menu",
      "hello 有游泳池吗",
      "refunds",
    ]) {
      expect(await searched(text), text).toBe(true);
    }
  });

  it("lets the model answer from a passage that scored close to nothing", async () => {
    const { summary, text } = await collect(
      runTurn({
        tenantId,
        messages: ask("what's the wifi password"),
        retriever: {
          search: async () =>
            ok([
              { ...chunk("rooms", "there are 14 bedrooms"), score: 0.001 },
              { ...chunk("wifi", "there is no password"), score: 0.005 },
            ]),
        },
        generator: new FixtureGenerator("fixture/echo", {
          report: { confidence: 0.9, needsHuman: false, reason: null },
        }),
        thresholds,
      }),
    );

    expect(text).toBe("there is no password");
    expect(summary?.decision.escalate).toBe(false);
    // Decides nothing, still logged.
    expect(summary?.topScore).toBe(0.005);
  });

  it("escalates when the model says the content does not cover it", async () => {
    const { summary, text } = await collect(
      runTurn({
        tenantId,
        messages: ask("what is your VAT number"),
        retriever: new FixtureRetriever(),
        generator: new FixtureGenerator(),
        thresholds,
      }),
    );

    expect(summary?.decision).toMatchObject({ escalate: true, rule: "model_requested_human" });
    expect(text).toContain("I do not have anything on that");
  });

  it("escalates when the model reports low confidence, keeping the answer it gave", async () => {
    const { text, summary } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator: new FixtureGenerator("fixture/echo", {
          report: { confidence: 0.1, needsHuman: false, reason: "Not sure that covers it" },
        }),
        thresholds,
      }),
    );

    expect(text).toBe("refunds are issued within 14 days");
    expect(summary?.decision.escalate).toBe(true);
    if (!summary?.decision.escalate) return;
    expect(summary.decision.signal).toBe(2);
    expect(summary.decision.rule).toBe("below_confidence_threshold");
  });

  it("does not escalate a whole answer because the model skipped its report", async () => {
    const { summary } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator: new FixtureGenerator("fixture/echo", { report: null }),
        thresholds,
      }),
    );

    expect(summary?.decision.escalate).toBe(false);
    expect(summary?.confidence).toBeNull();
  });

  it("degrades a retrieval outage into a handoff rather than an error", async () => {
    const { summary, text } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever({}, { kind: "unavailable", message: "index offline" }),
        generator: new FixtureGenerator(),
        thresholds,
      }),
    );

    expect(summary?.decision.escalate).toBe(true);
    if (!summary?.decision.escalate) return;
    expect(summary.decision.rule).toBe("retrieval_failed");
    expect(text).toContain("pass you to someone");
  });

  it("says a workspace has no knowledge base when that is the actual problem", async () => {
    const { text } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever({}, { kind: "not_configured", message: "no instance" }),
        generator: new FixtureGenerator(),
        thresholds,
      }),
    );

    expect(text).toContain("no knowledge base set up yet");
  });

  it("escalates a half-answer, with or without a report", async () => {
    // Let through, the visitor sees a truncated reply presented as complete.
    const { summary } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator: new FixtureGenerator("fixture/echo", {
          midStreamFailure: { kind: "unavailable", message: "connection lost" },
        }),
        thresholds,
      }),
    );

    expect(summary?.decision.escalate).toBe(true);
    expect(summary?.confidence).toBeNull();
    // Unknown, not free.
    expect(summary?.usage).toBeNull();

    const { summary: reported } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator: streaming([
          { type: "text-delta", text: "refunds are" },
          { type: "self-report", report: { confidence: 1, needsHuman: false, reason: null } },
          { type: "error", error: { kind: "cut_off", message: "output limit" } },
        ]),
        thresholds,
      }),
    );
    expect(reported?.decision).toMatchObject({ escalate: true, rule: "no_self_report" });
    expect(reported?.confidence).toBeNull();
  });

  it.each([
    ["nothing", []],
    ["only whitespace", [{ type: "text-delta", text: " \n" }]],
  ] satisfies [string, GenerationChunk[]][])(
    "does not count a confident report as an answer when the model wrote %s",
    async (_wrote, written) => {
      const { all, text, summary } = await collect(
        runTurn({
          tenantId,
          messages: ask("refunds"),
          retriever: new FixtureRetriever(knowledge),
          generator: streaming([
            ...written,
            { type: "self-report", report: { confidence: 0.95, needsHuman: false, reason: null } },
          ]),
          thresholds,
        }),
      );

      expect(summary?.decision).toMatchObject({ escalate: true, rule: "no_self_report" });
      expect(summary?.confidence).toBeNull();
      expect(all.filter((e) => e.type === "escalation")).toHaveLength(1);
      expect(text).toContain("pass you to someone");
      expect(summary?.answer).toBe(text.trim());
    },
  );

  it("keeps the model's own reason when it asked for a person without answering", async () => {
    const { summary } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge),
        generator: streaming([
          {
            type: "self-report",
            report: { confidence: 0.9, needsHuman: true, reason: "Needs an account change." },
          },
        ]),
        thresholds,
      }),
    );

    expect(summary?.decision).toMatchObject({
      rule: "model_requested_human",
      reason: "Needs an account change.",
    });
  });

  it("passes the whole window to retrieval so follow-ups can be rewritten", async () => {
    const retriever = new FixtureRetriever(knowledge);
    const window: GeneratorMessage[] = [
      { role: "user", content: "tell me about refunds" },
      { role: "assistant", content: "refunds are issued within 14 days" },
      { role: "user", content: "refunds" },
    ];

    await collect(
      runTurn({
        tenantId,
        messages: window,
        retriever,
        generator: new FixtureGenerator(),
        thresholds,
      }),
    );

    expect(retriever.queries.at(-1)).toEqual(window);
  });

  it("records the score kind so a misconfigured reranker is visible in the log", async () => {
    const { summary } = await collect(
      runTurn({
        tenantId,
        messages: ask("refunds"),
        retriever: new FixtureRetriever(knowledge, null, "fused"),
        generator: new FixtureGenerator("fixture/echo", {
          report: { confidence: 0.9, needsHuman: false, reason: null },
        }),
        thresholds,
      }),
    );

    expect(summary?.scoreKind).toBe("fused");
    expect(summary?.decision.escalate).toBe(false);
  });
});
