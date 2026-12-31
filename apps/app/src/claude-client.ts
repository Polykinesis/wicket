import Anthropic from "@anthropic-ai/sdk";

/**
 * A Claude client whose calls go through AI Gateway over the AI binding. The
 * gateway only takes signed-in calls and the binding already is, so the Anthropic
 * key is the only secret this needs.
 */
export function claudeThroughGateway(
  ai: Ai,
  gatewayId: string,
  apiKey: string,
  options: { readonly skipCache?: boolean } = {},
): Anthropic {
  return new Anthropic({
    apiKey,
    // The SDK sends the key as a bearer token. The gateway does not take that as
    // an Anthropic key, and bills Cloudflare credits instead.
    defaultHeaders: { "x-api-key": apiKey, Authorization: null },
    fetch: async (url, init) => {
      const response = await ai.gateway(gatewayId).run(
        {
          provider: "anthropic",
          endpoint: new URL(String(url)).pathname.slice(1),
          headers: {
            ...Object.fromEntries(new Headers(init?.headers)),
            // The gateway keeps the cost and token counts, not what visitors wrote.
            "cf-aig-collect-log-payload": "false",
          },
          query: JSON.parse(String(init?.body)),
        },
        { gateway: { id: gatewayId, ...options } },
      );
      if (!response.ok) {
        // The visitor only sees a handoff, so a bad key would otherwise be silent.
        console.error("Claude call failed with status", response.status);
      }
      return response;
    },
  });
}
