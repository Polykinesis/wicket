import { CONVERSATION_HISTORY } from "@cf-chat/shared/widget";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UIMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESEND_WINDOW_MS, useResend } from "../src/embed/useResend.ts";

const message = (id: string, role: UIMessage["role"]): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text: id }],
});
const EARLIER = [message("q1", "user"), message("a1", "assistant")];
const ASKED = [...EARLIER, message("q2", "user")];

const IDLE = JSON.stringify({ type: "cf_agent_stream_resume_none" });
const saved = (messages: readonly UIMessage[]) =>
  JSON.stringify({ type: CONVERSATION_HISTORY, messages });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function harness(messages: readonly UIMessage[] = ASKED) {
  const send = vi.fn();
  const hook = renderHook((shown: readonly UIMessage[]) => useResend(shown, send), {
    initialProps: messages,
  });
  const { current } = hook.result;
  return {
    send,
    show: hook.rerender,
    unmount: hook.unmount,
    waiting: () => hook.result.current.waiting,
    open: () => act(() => current.onOpen()),
    close: () => act(() => current.onClose()),
    receive: (...frames: unknown[]) =>
      act(() => {
        for (const frame of frames) current.onMessage(frame);
        vi.advanceTimersByTime(0);
      }),
  };
}

describe("a question cut off by a dropped connection", () => {
  it("is sent again when the server has the conversation but not the question", () => {
    const chat = harness();
    chat.open();
    chat.close();
    expect(chat.waiting()).toBe(true);
    chat.open();
    chat.receive(saved(EARLIER), IDLE);
    expect(chat.send).toHaveBeenCalledTimes(1);
    expect(chat.waiting()).toBe(false);
  });

  it("is sent again when it was the first, so the server has nothing to send", () => {
    const chat = harness([message("q1", "user")]);
    chat.open();
    chat.close();
    chat.open();
    chat.receive(IDLE);
    expect(chat.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["has saved it", [saved(ASKED), IDLE]],
    ["is answering it", [JSON.stringify({ type: "cf_agent_stream_resuming", id: "r" })]],
    ["is about to answer it", [JSON.stringify({ type: "cf_agent_stream_pending" }), IDLE]],
  ])("is not paid for twice when the server %s", (_state, frames) => {
    const chat = harness();
    chat.open();
    chat.close();
    chat.open();
    chat.receive(...frames);
    expect(chat.send).not.toHaveBeenCalled();
    expect(chat.waiting()).toBe(false);
  });

  it("is sent again once, however many times the connection drops", () => {
    const chat = harness();
    chat.open();
    for (let drop = 0; drop < 3; drop += 1) {
      chat.close();
      chat.open();
      chat.receive(saved(EARLIER), IDLE);
    }
    expect(chat.send).toHaveBeenCalledTimes(1);
    expect(chat.waiting()).toBe(false);
  });

  it("waits through failed attempts to reconnect, but not for ever", () => {
    const chat = harness();
    chat.open();
    chat.close();
    act(() => vi.advanceTimersByTime(RESEND_WINDOW_MS - 1));
    chat.close();
    expect(chat.waiting()).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(chat.waiting()).toBe(false);
    chat.open();
    chat.receive(IDLE);
    expect(chat.send).not.toHaveBeenCalled();
  });
});

describe("nothing is sent again", () => {
  it("when every question had its answer", () => {
    const chat = harness(EARLIER);
    chat.open();
    chat.close();
    expect(chat.waiting()).toBe(false);
    chat.open();
    chat.receive(IDLE);
    expect(chat.send).not.toHaveBeenCalled();
  });

  it("when the socket had never opened, because it still holds the question", () => {
    const chat = harness();
    chat.close();
    chat.open();
    chat.receive(IDLE);
    expect(chat.send).not.toHaveBeenCalled();
  });

  it("on frames that are not about it", () => {
    const chat = harness();
    chat.open();
    chat.close();
    chat.open();
    chat.receive("cf_agent_stream_ but not JSON", '{"type":"cf_agent_state"}', new ArrayBuffer(8));
    expect(chat.send).not.toHaveBeenCalled();
    expect(chat.waiting()).toBe(true);
  });

  it("after the chat is gone", () => {
    const chat = harness();
    chat.open();
    chat.close();
    chat.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
