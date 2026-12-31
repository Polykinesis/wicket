import { describe, expect, it, vi } from "vitest";
import { claudeThroughGateway } from "../src/claude-client.ts";

const ask = { model: "claude-test", max_tokens: 10, messages: [] };

function gatewayAnswering(response: () => Response) {
  const run = vi.fn(async (..._call: unknown[]) => response());
  const gateway = vi.fn((_id: string) => ({ run }));
  return { ai: { gateway } as unknown as Ai, gateway, run };
}

describe("claudeThroughGateway", () => {
  it("sends the call to the gateway with the key, and keeps the text out of its log", async () => {
    const { ai, gateway, run } = gatewayAnswering(() => Response.json({ content: [] }));

    await claudeThroughGateway(ai, "demo", "not-a-key", { skipCache: true }).messages.create(ask);

    expect(gateway).toHaveBeenCalledWith("demo");
    expect(run).toHaveBeenCalledWith(
      {
        provider: "anthropic",
        endpoint: "v1/messages",
        headers: expect.objectContaining({
          "x-api-key": "not-a-key",
          "cf-aig-collect-log-payload": "false",
        }),
        query: ask,
      },
      { gateway: { id: "demo", skipCache: true } },
    );
    // With a bearer token the gateway bills Cloudflare credits, not this key.
    expect(run.mock.calls[0]?.[0]).not.toHaveProperty("headers.authorization");
  });

  it("logs the status of a refused call, and nothing else", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ai } = gatewayAnswering(() =>
      Response.json({ error: { message: "what the visitor wrote" } }, { status: 401 }),
    );

    await expect(claudeThroughGateway(ai, "demo", "bad").messages.create(ask)).rejects.toThrow();

    expect(logged.mock.calls).toEqual([["Claude call failed with status", 401]]);
    logged.mockRestore();
  });
});
