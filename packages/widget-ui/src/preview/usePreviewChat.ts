import { useAgentChat } from "agents/chat/react";
import { useAgent } from "agents/react";
import type { UIMessage } from "ai";
import { useCallback, useMemo, useState } from "react";
import type { ConnectionView } from "../embed/connection.ts";
import { mergeHistory, readHistoryMessage } from "../embed/history.ts";
import { useResend } from "../embed/useResend.ts";
import { buildTurns, type TurnView } from "../turn.ts";

export interface PreviewChat {
  readonly connection: ConnectionView;
  readonly turns: readonly TurnView[];
  readonly ask: (text: string) => void;
}

/**
 * The chat hook for the owner's preview: the visitor's conversation without the
 * visitor's gates.
 *
 * It connects straight to `app` on the dashboard's own origin, where the
 * session cookie authorises it as staff (`agent-auth.ts`). There is no site
 * key, origin allowlist or Turnstile to pass, so there is no connection machine
 * either: PartySocket's own reconnect is enough when the only way to be refused
 * is to be signed out.
 *
 * `history` is what `readHistory` returned, read before this mounts. Not the
 * hook's own `getInitialMessages`: that caches by conversation until the last
 * user of it unmounts, and on a route change the next page renders before the
 * last one unmounts, so it was handed the history from before the conversation.
 */
export function usePreviewChat(name: string, history: UIMessage[]): PreviewChat {
  const [connection, setConnection] = useState<ConnectionView>("connecting");

  const agent = useAgent({
    agent: "conversation",
    name,
    onOpen: () => {
      setConnection("ready");
      resend.onOpen();
    },
    // Never `refused`: that copy tells a visitor the site owner has not allowed
    // this page, and here the reader is the owner.
    onClose: () => {
      setConnection("offline");
      resend.onClose();
    },
    onMessage: (event) => {
      // Fills in an answer that finished while the connection was down.
      const saved = readHistoryMessage(event.data);
      if (saved) {
        setMessages((shown) => mergeHistory(saved, shown));
      }
      resend.onMessage(event.data);
    },
  });

  const { messages, status, sendMessage, setMessages } = useAgentChat({
    agent,
    getInitialMessages: null,
    messages: history,
    // `setMessages` only shows what the server already holds, as in the embed.
    syncMessagesToServer: false,
  });
  // With no message, `sendMessage` sends what is already on screen.
  const resend = useResend(messages, () => void sendMessage());
  const shownStatus = resend.waiting ? "submitted" : status;
  const turns = useMemo(() => buildTurns(messages, shownStatus), [messages, shownStatus]);
  const ask = useCallback((text: string) => void sendMessage({ text }), [sendMessage]);

  return useMemo(() => ({ connection, turns, ask }), [connection, turns, ask]);
}

/**
 * The conversation so far, read before the preview connects so the panel never
 * shows an empty state first. The agent also sends it on every connect, which is
 * what the embed relies on and what catches this hook up after a dropped one.
 *
 * Never rejects: the preview works without its history, so failing to read it is
 * worth a line in the console and not an error on the page.
 */
export async function readHistory(name: string): Promise<UIMessage[]> {
  try {
    // The colon goes as it is. The agents router does not decode the name, so an
    // encoded one is a different, empty conversation.
    const response = await fetch(`/agents/conversation/${name}/get-messages`);
    const messages: unknown = response.ok ? await response.json() : null;
    return Array.isArray(messages) ? messages : [];
  } catch (cause) {
    console.warn("Chat preview could not read its history", cause);
    return [];
  }
}
