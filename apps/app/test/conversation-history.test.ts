import { env } from "cloudflare:test";
import {
  CONVERSATION_HISTORY,
  conversationAgentName,
  newConversationId,
  newTenantId,
} from "@cf-chat/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { USAGE_CLIENT_HEADER, USAGE_SESSION_HEADER } from "../src/agent-auth.ts";

/**
 * What a socket is told about the conversation it joins. A reload is a second
 * socket to the same Durable Object, so that is how these tests make one.
 */
interface Frame {
  readonly type: string;
  readonly id?: string;
  readonly done?: boolean;
  readonly messages?: ReadonlyArray<{ role: string; parts: ReadonlyArray<{ text?: string }> }>;
}

async function connect(name: string) {
  const response = await env.CONVERSATION.getByName(name).fetch(
    new Request(`https://app.example.com/agents/conversation/${name}`, {
      headers: {
        upgrade: "websocket",
        "x-partykit-room": name,
        [USAGE_SESSION_HEADER]: `visitor:${name}`,
        [USAGE_CLIENT_HEADER]: name,
      },
    }),
  );
  const socket = response.webSocket;
  if (!socket) throw new Error(`no socket: ${response.status}`);
  const frames: Frame[] = [];
  socket.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
  socket.accept();

  return {
    async ask(text: string) {
      const id = crypto.randomUUID();
      const messages = [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }];
      socket.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id,
          init: { method: "POST", body: JSON.stringify({ messages }) },
        }),
      );
      await vi.waitFor(() => expect(frames.some((f) => f.id === id && f.done)).toBe(true));
    },
    /**
     * The histories this socket was sent. The socket is ordered and the agent
     * answers this probe after `onConnect`, so once it is answered nothing the
     * connect sent is still on its way.
     */
    async histories() {
      socket.send(JSON.stringify({ type: "cf_agent_stream_resume_request", probeId: "p" }));
      await vi.waitFor(() =>
        expect(frames.some((f) => f.type === "cf_agent_stream_resume_none")).toBe(true),
      );
      return frames.filter((f) => f.type === CONVERSATION_HISTORY);
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("joining a conversation", () => {
  it("sends a visitor who reloads the conversation so far", async () => {
    const name = conversationAgentName(newTenantId(), newConversationId());
    await (await connect(name)).ask("How do refunds work?");

    const histories = await (await connect(name)).histories();
    expect(histories).toHaveLength(1);
    const messages = histories[0]?.messages ?? [];
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messages[0]?.parts[0]?.text).toBe("How do refunds work?");
  });

  it("sends nothing for a conversation that has not started", async () => {
    const name = conversationAgentName(newTenantId(), newConversationId());
    expect(await (await connect(name)).histories()).toEqual([]);
  });

  it("does not send one conversation to another in the same workspace", async () => {
    const tenantId = newTenantId();
    await (await connect(conversationAgentName(tenantId, newConversationId()))).ask("Mine");
    const other = await connect(conversationAgentName(tenantId, newConversationId()));
    expect(await other.histories()).toEqual([]);
  });
});
