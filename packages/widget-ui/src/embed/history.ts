import { CONVERSATION_HISTORY } from "@cf-chat/shared/widget";
import type { UIMessage } from "ai";

/**
 * The saved conversation out of a socket message, or null for any other message.
 *
 * Checked only as far as the panel relies on: `buildTurns` already copes with
 * parts it does not know, and a stricter schema here would throw away a whole
 * conversation over one part a newer server added.
 */
export function readHistoryMessage(data: unknown): UIMessage[] | null {
  // Every streamed word of an answer arrives here too, so most messages are
  // turned away before they are parsed.
  if (typeof data !== "string" || !data.includes(CONVERSATION_HISTORY)) {
    return null;
  }
  let message: { type?: unknown; messages?: unknown } | null;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  if (message?.type !== CONVERSATION_HISTORY || !Array.isArray(message.messages)) {
    return null;
  }
  return message.messages.filter(isMessage);
}

/**
 * What the server has saved, then anything on screen it has not saved yet: a
 * question asked while the socket was still opening. Where both have a message
 * the server's copy wins, since a dropped connection can leave half an answer on
 * screen that was finished on the server.
 */
export function mergeHistory(
  saved: readonly UIMessage[],
  shown: readonly UIMessage[],
): UIMessage[] {
  const ids = new Set(saved.map((message) => message.id));
  return [...saved, ...shown.filter((message) => !ids.has(message.id))];
}

function isMessage(value: unknown): value is UIMessage {
  const message = value as Partial<UIMessage> | null;
  return (
    typeof message?.id === "string" &&
    typeof message.role === "string" &&
    Array.isArray(message.parts)
  );
}
