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
 * name, the customer's website, and stand-ins for Workers AI and AI Search.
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

interface ModelInput {
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
}

/**
 * Stands in for the Workers AI binding: a confident answer that says how many
 * questions it was shown, so a test can tell whether the server remembered the
 * conversation. A question containing "slowly" is answered in pieces over a few
 * seconds, which leaves time to interrupt it.
 */
export class Ai extends WorkerEntrypoint {
  async run(_model: string, { messages }: ModelInput): Promise<ReadableStream> {
    const asked = messages.filter((message) => message.role === "user");
    const pause = JSON.stringify(asked.at(-1)?.content ?? "").includes("slowly") ? 900 : 0;
    const parts = [
      chunk({ role: "assistant", content: "The Team plan costs " }),
      chunk({ content: "12 pounds. " }),
      chunk({ content: `Questions remembered: ${asked.length}.` }),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call",
            type: "function",
            function: {
              name: "report_confidence",
              arguments: JSON.stringify({ confidence: 0.95, needs_human: false }),
            },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ];

    const { readable, writable } = new IdentityTransformStream();
    this.ctx.waitUntil(
      (async () => {
        const writer = writable.getWriter();
        const encoder = new TextEncoder();
        for (const part of parts) {
          await writer.write(encoder.encode(`data: ${JSON.stringify(part)}\n\n`));
          await scheduler.wait(pause);
        }
        await writer.write(encoder.encode("data: [DONE]\n\n"));
        await writer.close();
      })(),
    );
    return readable;
  }
}

function chunk(delta: unknown, finishReason: string | null = null) {
  return {
    id: "e2e",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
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
