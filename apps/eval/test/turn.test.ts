import { FixtureGenerator } from "@cf-chat/reply-loop";
import type { RetrievedChunk } from "@cf-chat/retrieval";
import { unsafeTenantId } from "@cf-chat/shared";
import { describe, expect, it } from "vitest";
import { runEvalTurn } from "../src/turn.ts";

const tenantId = unsafeTenantId("0e7a1000-0000-4000-8000-000000000001");

function passage(score: number): RetrievedChunk {
  return {
    id: "pool-1",
    content: "The pool opens at 7am.",
    score,
    scoreKind: "reranker",
    source: { id: "pool.md", title: "pool.md", url: null },
  };
}

function ask(question: string, score: number, generator = new FixtureGenerator()) {
  return runEvalTurn({
    tenantId,
    messages: [{ role: "user", content: question }],
    chunks: [passage(score)],
    pageTitle: null,
    generator,
  });
}

describe("runEvalTurn", () => {
  it("records what the model wrote, reported and led to", async () => {
    const sure = await ask("When does the pool open?", 0.9);
    expect(sure.answer).toContain("7am");
    expect(sure.selfReport?.confidence).toBe(0.9);
    expect(sure.decisionAtDefaults).toEqual({ escalate: false });

    const unsure = await ask("When does the pool open?", 0.1);
    expect(unsure.answer).toContain("7am");
    expect(unsure.decisionAtDefaults).toMatchObject({
      escalate: true,
      rule: "below_confidence_threshold",
    });
  });

  it("runs no model for a visitor who asks for a person", async () => {
    const generator = new FixtureGenerator();
    const turn = await ask("Human please", 0.9, generator);

    expect(generator.inputs).toHaveLength(0);
    expect(turn.answer).toBeNull();
    expect(turn.decisionAtDefaults).toMatchObject({ escalate: true, rule: "asked_for_human" });
  });

  it("keeps the error when the model fails part-way, and does not trust its report", async () => {
    const generator = new FixtureGenerator("fixture/echo", {
      report: { confidence: 1, needsHuman: false, reason: null },
      midStreamFailure: { kind: "unavailable", message: "gone" },
    });
    const turn = await ask("When does the pool open?", 0.9, generator);

    expect(turn.generationError).toEqual({ kind: "unavailable", message: "gone" });
    expect(turn.decisionAtDefaults).toMatchObject({ escalate: true, rule: "no_self_report" });
  });
});
