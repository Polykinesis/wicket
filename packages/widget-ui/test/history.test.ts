import { CONVERSATION_HISTORY } from "@cf-chat/shared/widget";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { mergeHistory, readHistoryMessage } from "../src/embed/history.ts";

const message = (id: string, role: UIMessage["role"], text: string): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text }],
});
const QUESTION = message("q1", "user", "How do refunds work?");
const ANSWER = message("a1", "assistant", "Within 14 days.");

describe("readHistoryMessage", () => {
  it("reads the saved conversation", () => {
    const data = JSON.stringify({ type: CONVERSATION_HISTORY, messages: [QUESTION, ANSWER] });
    expect(readHistoryMessage(data)).toEqual([QUESTION, ANSWER]);
  });

  it("ignores every other message, including an answer that quotes the name", () => {
    for (const data of [
      JSON.stringify({ type: "cf_agent_use_chat_response", body: CONVERSATION_HISTORY }),
      JSON.stringify({ type: "cf_agent_chat_messages", messages: [QUESTION] }),
      JSON.stringify({ type: CONVERSATION_HISTORY, messages: "none" }),
      `${CONVERSATION_HISTORY} but not JSON`,
      new ArrayBuffer(8),
    ]) {
      expect(readHistoryMessage(data)).toBeNull();
    }
  });

  it("drops an entry the panel could not draw and keeps the rest", () => {
    const data = JSON.stringify({
      type: CONVERSATION_HISTORY,
      messages: [null, { id: "x" }, QUESTION],
    });
    expect(readHistoryMessage(data)).toEqual([QUESTION]);
  });
});

describe("mergeHistory", () => {
  it("fills an empty panel", () => {
    expect(mergeHistory([QUESTION, ANSWER], [])).toEqual([QUESTION, ANSWER]);
  });

  it("keeps a question asked before the history arrived, after what came before it", () => {
    const early = message("q2", "user", "And exchanges?");
    expect(mergeHistory([QUESTION, ANSWER], [early])).toEqual([QUESTION, ANSWER, early]);
  });

  it("completes an answer that was cut off on screen, without repeating it", () => {
    const half = message("a1", "assistant", "Within");
    expect(mergeHistory([QUESTION, ANSWER], [QUESTION, half])).toEqual([QUESTION, ANSWER]);
  });
});
