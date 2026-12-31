import { env, runInDurableObject } from "cloudflare:test";
import { conversationAgentName, newConversationId, newTenantId } from "@cf-chat/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { USAGE_CLIENT_HEADER, USAGE_SESSION_HEADER } from "../src/agent-auth.ts";

/**
 * The limits as a visitor meets them: a real socket to the real agent. AI and
 * AI Search have no binding in the pool, so a turn that is let through reaches
 * the search, fails there and hands off. That is how these tests tell "allowed"
 * from "refused" without a model.
 */
const ALLOWED = "knowledge base";

async function open(caller: { session: string; client: string }) {
  const name = conversationAgentName(newTenantId(), newConversationId());
  const response = await env.CONVERSATION.getByName(name).fetch(
    new Request(`https://app.example.com/agents/conversation/${name}`, {
      headers: {
        upgrade: "websocket",
        "x-partykit-room": name,
        [USAGE_SESSION_HEADER]: caller.session,
        [USAGE_CLIENT_HEADER]: caller.client,
      },
    }),
  );
  const socket = response.webSocket;
  if (!socket) throw new Error(`no socket: ${response.status}`);
  socket.accept();

  return {
    name,
    send: (data: unknown) => socket.send(JSON.stringify(data)),
    ask(text: string): Promise<string> {
      const id = crypto.randomUUID();
      return new Promise((resolve) => {
        let body = "";
        const listen = (event: MessageEvent) => {
          const message = JSON.parse(String(event.data));
          if (message.type !== "cf_agent_use_chat_response" || message.id !== id) return;
          body += message.body ?? "";
          if (message.done) {
            socket.removeEventListener("message", listen);
            resolve(body);
          }
        };
        socket.addEventListener("message", listen);
        socket.send(
          JSON.stringify({
            type: "cf_agent_use_chat_request",
            id,
            init: {
              method: "POST",
              body: JSON.stringify({
                messages: [
                  { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] },
                ],
              }),
            },
          }),
        );
      });
    },
  };
}

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await runInDurableObject(env.USAGE.getByName("demo"), (_instance, state) => {
    state.storage.sql.exec("DELETE FROM usage");
  });
});

describe("reply limits over a socket", () => {
  it("answers up to the session's limit, then says so without searching", async () => {
    const chat = await open({ session: "visitor:1", client: "a" });
    expect(await chat.ask("How do refunds work?")).toContain(ALLOWED);
    expect(await chat.ask("And exchanges?")).toContain(ALLOWED);
    const refused = await chat.ask("And gift cards?");
    expect(refused).toContain("message limit for today");
    expect(refused).toContain("currently set to the free tier");
    expect(refused).not.toContain(ALLOWED);
  });

  it("carries a network's count into its next conversation", async () => {
    const first = await open({ session: "visitor:1", client: "a" });
    await first.ask("One");
    await first.ask("Two");
    const second = await open({ session: "visitor:2", client: "a" });
    expect(await second.ask("Three")).toContain(ALLOWED);
    expect(await second.ask("Four")).toContain("message limit for today");
  });

  it("does not let a client write agent state, which reaches the prompt", async () => {
    const chat = await open({ session: "visitor:1", client: "a" });
    await chat.ask("One");
    chat.send({
      type: "cf_agent_state",
      state: { tenantName: "x".repeat(100_000), sessionKey: "visitor:9", clientKey: "z" },
    });
    // The socket is ordered, so by the time this is answered the write above
    // has been handled. It is also the session's second and last reply.
    await chat.ask("Two");
    const state = await runInDurableObject(
      env.CONVERSATION.getByName(chat.name),
      (agent) => agent.state,
    );
    expect(state.tenantName).toBeNull();
    expect(state).not.toHaveProperty("sessionKey");
    expect(await chat.ask("Three")).toContain("message limit for today");
  });

  it("refuses an overlong question without counting it", async () => {
    const chat = await open({ session: "visitor:1", client: "a" });
    expect(await chat.ask("x".repeat(101))).toContain("too long");
    expect(await chat.ask("One")).toContain(ALLOWED);
    expect(await chat.ask("Two")).toContain(ALLOWED);
  });
});
