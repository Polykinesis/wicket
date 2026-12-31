import type { RetrievedChunk, Retriever } from "@cf-chat/retrieval";
import { newTenantId, ok } from "@cf-chat/shared";
import { describe, expect, it } from "vitest";
import { boundMessages, boundRetriever } from "../src/reply-window.ts";

const limits = { maxQuestionChars: 10, maxHistoryChars: 12 };

describe("boundMessages", () => {
  it("keeps the question and drops the oldest history first", () => {
    const bounded = boundMessages(
      [
        { role: "user", content: "oldest" },
        { role: "assistant", content: "middle" },
        { role: "user", content: "recent" },
        { role: "user", content: "question" },
      ],
      limits,
    );
    expect(bounded).toEqual(
      ok([
        { role: "assistant", content: "middle" },
        { role: "user", content: "recent" },
        { role: "user", content: "question" },
      ]),
    );
  });

  it("does not skip over a long message to reach older ones", () => {
    const bounded = boundMessages(
      [
        { role: "user", content: "old" },
        { role: "assistant", content: "x".repeat(50) },
        { role: "user", content: "question" },
      ],
      limits,
    );
    expect(bounded).toEqual(ok([{ role: "user", content: "question" }]));
  });

  it("refuses a question over the limit instead of cutting it", () => {
    expect(boundMessages([{ role: "user", content: "x".repeat(11) }], limits)).toEqual({
      ok: false,
      error: "question_too_long",
    });
  });
});

describe("boundRetriever", () => {
  it("caps the source text, keeping the best matches", async () => {
    const chunk = (id: string, content: string): RetrievedChunk => ({
      id,
      content,
      score: 0.9,
      scoreKind: "reranker",
      source: { id, title: `${id}.md`, url: null },
    });
    const inner: Retriever = {
      search: async () => ok([chunk("a", "aaaa"), chunk("b", "bbbb"), chunk("c", "cccc")]),
    };
    const found = await boundRetriever(inner, 6).search(newTenantId(), []);
    expect(found.ok && found.value.map((c) => c.content)).toEqual(["aaaa", "bb"]);
  });
});
