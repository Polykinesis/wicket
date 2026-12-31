import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import {
  PORT,
  SITE,
  SITE_KEY,
  SUGGESTED_QUESTION,
  TENANT_ID,
  TENANT_NAME,
  TURNSTILE_SITE_KEY,
  WIDGET,
} from "../env.ts";

/**
 * Everything around the two real Workers: the front door that routes by host
 * name, the customer's website, and stand-ins for the model and AI Search.
 */
interface HarnessEnv {
  readonly APP: Fetcher;
  readonly WIDGET: Fetcher;
  /** The same local namespace `app` and `widget` read. */
  readonly KV: KVNamespace;
}

export default {
  async fetch(request, env): Promise<Response> {
    const { hostname, pathname } = new URL(request.url);
    switch (hostname) {
      case "localhost":
        return await env.APP.fetch(request);
      case "widget.localhost":
        return await env.WIDGET.fetch(request);
      case "site.localhost":
        return customerPage(pathname);
      default:
        return await ready(env);
    }
  },
} satisfies ExportedHandler<HarnessEnv>;

/**
 * What Playwright polls before the first test. Writes the site's config as well,
 * the way the dashboard would, and answers 200 only once the widget Worker can
 * reach the app through its service binding.
 */
async function ready(env: HarnessEnv): Promise<Response> {
  await env.KV.put(
    `widget:${SITE_KEY}`,
    JSON.stringify({
      tenantId: TENANT_ID,
      origins: [SITE],
      turnstileSiteKey: TURNSTILE_SITE_KEY,
      scope: {
        tenantName: TENANT_NAME,
        documentCount: 3,
        topics: ["Pricing"],
        suggestedQuestions: [SUGGESTED_QUESTION],
      },
    }),
  );
  const health = await env.WIDGET.fetch(`http://widget.localhost:${PORT}/health`);
  const body = await health.text();
  return new Response(body, { status: body.includes('"app":"ok"') ? 200 : 503 });
}

function customerPage(pathname: string): Response {
  const title = pathname === "/hours" ? "Opening hours" : "Pricing";
  return new Response(
    `<!doctype html><html lang="en"><title>${title} | ${TENANT_NAME}</title><h1>${title}</h1>
<script src="${WIDGET}/embed.js" data-site-key="${SITE_KEY}" async></script></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

interface GatewayRequest {
  readonly query: {
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  };
}

/** Stands in for the AI binding, whose gateway carries the calls to Claude. */
export class Ai extends WorkerEntrypoint {
  gateway(_id: string): RpcTarget {
    return new Gateway((work) => this.ctx.waitUntil(work));
  }
}

/**
 * A confident answer that says how many questions it was shown, so a test can
 * tell whether the server remembered the conversation. A question containing
 * "slowly" is answered in pieces over a few seconds, which leaves time to
 * interrupt it.
 */
class Gateway extends RpcTarget {
  readonly #waitUntil: (work: Promise<unknown>) => void;

  constructor(waitUntil: (work: Promise<unknown>) => void) {
    super();
    this.#waitUntil = waitUntil;
  }

  async run({ query }: GatewayRequest): Promise<Response> {
    const asked = query.messages.filter((message) => message.role === "user");
    const pause = JSON.stringify(asked.at(-1)?.content ?? "").includes("slowly") ? 900 : 0;
    const report = JSON.stringify({ confidence: 0.95, needs_human: false });
    const events = [
      {
        type: "message_start",
        message: {
          id: "e2e",
          type: "message",
          role: "assistant",
          model: "e2e",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      text("The Team plan costs "),
      text("12 pounds. "),
      text(`Questions remembered: ${asked.length}.`),
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "call", name: "report_confidence", input: {} },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: report },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 2 },
      },
      { type: "message_stop" },
    ];

    const { readable, writable } = new IdentityTransformStream();
    this.#waitUntil(
      (async () => {
        const writer = writable.getWriter();
        const encoder = new TextEncoder();
        for (const event of events) {
          const data = JSON.stringify(event);
          await writer.write(encoder.encode(`event: ${event.type}\ndata: ${data}\n\n`));
          if (event.type === "content_block_delta") {
            await scheduler.wait(pause);
          }
        }
        await writer.close();
      })(),
    );
    return new Response(readable, { headers: { "content-type": "text/event-stream" } });
  }
}

function text(piece: string) {
  return { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } };
}

/** Stands in for the AI Search namespace. One passage, well above the threshold. */
export class Search extends WorkerEntrypoint {
  get(_instance: string): RpcTarget {
    return new SearchInstance();
  }
}

class SearchInstance extends RpcTarget {
  async search(_params: unknown): Promise<unknown> {
    return {
      chunks: [
        {
          id: "chunk-1",
          text: "Team plan: 12 pounds per person each month.",
          score: 0.9,
          item: { key: "pricing.md", metadata: {} },
          scoring_details: { reranking_score: 0.92 },
        },
      ],
    };
  }
}
