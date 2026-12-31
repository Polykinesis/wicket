import type { UIMessage } from "ai";
import { useCallback, useEffect, useRef, useState } from "react";
import { readHistoryMessage } from "./history.ts";

/**
 * How long a question may wait for its connection to come back. After this the
 * turn is shown as failed and is left alone: by then the visitor may be typing
 * in the form that offers, and an answer arriving would take it away.
 */
export const RESEND_WINDOW_MS = 15_000;

export interface Resend {
  /** A question was cut off, and whether the server has it is not known yet. */
  readonly waiting: boolean;
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onMessage: (data: unknown) => void;
}

interface CutOff {
  readonly id: string;
  readonly timer: ReturnType<typeof setTimeout>;
  saved: boolean;
}

/**
 * Asks a question again when the connection dropped before the server got it.
 *
 * A socket that died while idle still accepts a send, so the question goes
 * nowhere, the close arrives a moment later, and the chat SDK ends the turn
 * with no reply. It does not try again.
 *
 * A reply costs money, so a question is only sent again when the server says it
 * does not have it. On a reconnect the agent sends its saved messages, if there
 * are any, and then answers the SDK's own probe for a running reply. A socket is
 * ordered, so an idle answer with no sight of the question means it never
 * arrived. Once per question: a second drop is shown as a failure.
 *
 * `send` must send the messages already on screen, not add a new one.
 */
export function useResend(messages: readonly UIMessage[], send: () => void): Resend {
  const [waiting, setWaiting] = useState(false);
  const latest = useRef({ messages, send });
  latest.current = { messages, send };

  const opened = useRef(false);
  const cutOff = useRef<CutOff | null>(null);
  const resentId = useRef<string | null>(null);

  const settle = useCallback(() => {
    clearTimeout(cutOff.current?.timer);
    cutOff.current = null;
  }, []);
  useEffect(() => settle, [settle]);

  const onOpen = useCallback(() => {
    opened.current = true;
  }, []);

  const onClose = useCallback(() => {
    // A failed attempt to connect closes too. Anything asked before the socket
    // opened is still queued in it, and will be sent without help.
    const wasOpen = opened.current;
    opened.current = false;
    const id = unansweredId(latest.current.messages);
    if (!wasOpen || cutOff.current || id === null || id === resentId.current) {
      return;
    }
    const timer = setTimeout(() => {
      settle();
      setWaiting(false);
    }, RESEND_WINDOW_MS);
    cutOff.current = { id, timer, saved: false };
    setWaiting(true);
  }, [settle]);

  const onMessage = useCallback(
    (data: unknown) => {
      const question = cutOff.current;
      if (!question) {
        return;
      }
      const saved = readHistoryMessage(data);
      if (saved) {
        question.saved = saved.some((message) => message.id === question.id);
        return;
      }
      const reply = readProbeReply(data);
      if (!reply) {
        return;
      }
      settle();
      // After the SDK has handled the same message. It ends its probe by marking
      // the chat ready, which would undo the status a send had just set.
      setTimeout(() => {
        const { messages: shown, send: sendAgain } = latest.current;
        if (reply === "idle" && !question.saved && unansweredId(shown) === question.id) {
          resentId.current = question.id;
          sendAgain();
        }
        setWaiting(false);
      }, 0);
    },
    [settle],
  );

  return { waiting, onOpen, onClose, onMessage };
}

function unansweredId(messages: readonly UIMessage[]): string | null {
  const last = messages.at(-1);
  return last?.role === "user" ? last.id : null;
}

/** The agent's answer to "is a reply running?", or null for any other message. */
function readProbeReply(data: unknown): "idle" | "running" | null {
  if (typeof data !== "string" || !data.includes("cf_agent_stream_")) {
    return null;
  }
  let message: { type?: unknown } | null;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  switch (message?.type) {
    case "cf_agent_stream_resume_none":
      return "idle";
    case "cf_agent_stream_resuming":
    case "cf_agent_stream_pending":
      return "running";
    default:
      return null;
  }
}
