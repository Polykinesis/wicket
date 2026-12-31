import { ClaudeGenerator, type Generator, WorkersAIGenerator } from "@cf-chat/reply-loop";
import { AISearchIndexer, AISearchRetriever } from "@cf-chat/retrieval";
import { type TenantId, tenantIdSchema } from "@cf-chat/shared";
import { createWorkersAI } from "workers-ai-provider";
import { z } from "zod";
// The app's own code, not a copy: how much source text reaches the model, and how
// it is called, are part of what is being measured.
import { claudeThroughGateway } from "../../app/src/claude-client.ts";
import { boundRetriever } from "../../app/src/reply-window.ts";
import { type Finish, noteFinish } from "./finish.ts";
import { runEvalTurn } from "./turn.ts";

const messages = z
  .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().min(1) }))
  .min(1);

const chunk = z.object({
  id: z.string(),
  content: z.string(),
  score: z.number(),
  scoreKind: z.enum(["reranker", "fused"]),
  source: z.object({ id: z.string(), title: z.string(), url: z.string().nullable() }),
});

const documentRequest = z.object({ name: z.string().min(1), content: z.string().min(1) });
const statusRequest = z.object({ name: z.string().min(1) });
const searchRequest = z.object({ messages });
const turnRequest = z.object({
  model: z.enum(["haiku", "glm"]),
  messages,
  chunks: z.array(chunk),
  pageTitle: z.string().nullish(),
});

/** Called by evals/ on localhost. See wrangler.jsonc for why it has no URL. */
export default {
  async fetch(request, env): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ error: "Use POST" }, { status: 405 });
    }
    const tenantId = tenantIdSchema.parse(env.EVAL_TENANT_ID);
    const body: unknown = await request.json().catch(() => null);

    switch (new URL(request.url).pathname) {
      case "/documents":
        return respond(documentRequest, body, (doc) => index(env, tenantId, doc));
      case "/documents/status":
        return respond(statusRequest, body, (doc) => indexStatus(env, tenantId, doc.name));
      case "/search":
        return respond(searchRequest, body, (input) => search(env, tenantId, input));
      case "/turn":
        return respond(turnRequest, body, (input) => turn(env, tenantId, input));
      default:
        return Response.json({ error: "Not found" }, { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;

async function respond<T>(
  schema: z.ZodType<T>,
  body: unknown,
  handle: (input: T) => Promise<Response>,
): Promise<Response> {
  const parsed = schema.safeParse(body);
  return parsed.success
    ? handle(parsed.data)
    : Response.json({ error: z.prettifyError(parsed.error) }, { status: 400 });
}

async function index(env: Env, tenantId: TenantId, doc: z.infer<typeof documentRequest>) {
  const indexed = await new AISearchIndexer(env.AI_SEARCH).upload(tenantId, {
    name: doc.name,
    content: doc.content,
    metadata: { tenant_id: tenantId },
  });
  return indexed.ok
    ? Response.json(indexed.value)
    : Response.json({ error: indexed.error }, { status: 502 });
}

/** Indexing often outlives the upload's 30 second poll, so the seed script asks again. */
async function indexStatus(env: Env, tenantId: TenantId, name: string) {
  const found = await new AISearchIndexer(env.AI_SEARCH).findByKey(tenantId, name);
  return found.ok
    ? Response.json({ status: found.value?.status ?? "missing" })
    : Response.json({ error: found.error }, { status: 502 });
}

async function search(env: Env, tenantId: TenantId, input: z.infer<typeof searchRequest>) {
  const retriever = boundRetriever(new AISearchRetriever(env.AI_SEARCH), env.MAX_SOURCE_CHARS);
  const startedAt = Date.now();
  const found = await retriever.search(tenantId, input.messages);
  return found.ok
    ? Response.json({ chunks: found.value, searchMs: Date.now() - startedAt })
    : Response.json({ error: found.error }, { status: 502 });
}

async function turn(env: Env, tenantId: TenantId, input: z.infer<typeof turnRequest>) {
  if (input.model === "haiku" && !env.ANTHROPIC_API_KEY) {
    return Response.json({ error: "Set ANTHROPIC_API_KEY in .dev.vars" }, { status: 503 });
  }
  const finish: Finish = { reason: null, reasoningTokens: null };
  const result = await runEvalTurn({
    tenantId,
    messages: input.messages,
    chunks: input.chunks,
    pageTitle: input.pageTitle ?? null,
    generator: input.model === "haiku" ? haiku(env, finish) : glm(env, finish),
  });
  return Response.json({
    ...result,
    finishReason: finish.reason,
    reasoningTokens: finish.reasoningTokens,
  });
}

// Both are built the way `Conversation` builds them in apps/app, with one
// difference: no gateway cache, or three repeats would be one answer three times.
// Set per request because a gateway created with a cache TTL of 0 still served
// cached answers.

function haiku(env: Env, finish: Finish): Generator {
  const client = claudeThroughGateway(env.AI, env.AI_GATEWAY_ID, env.ANTHROPIC_API_KEY, {
    skipCache: true,
  });
  return new ClaudeGenerator(client, env.REPLY_MODEL_ID, {
    maxOutputTokens: env.MAX_OUTPUT_TOKENS,
    tenantName: env.EVAL_TENANT_NAME,
    onFinish: (reason, reasoningTokens) => Object.assign(finish, { reason, reasoningTokens }),
  });
}

function glm(env: Env, finish: Finish): Generator {
  const gateway = { id: env.AI_GATEWAY_ID, skipCache: true };
  const workersai = createWorkersAI({ binding: env.AI, gateway });
  const modelId = env.COMPARED_MODEL_ID;
  return new WorkersAIGenerator(noteFinish(workersai(modelId), finish), modelId, {
    maxOutputTokens: env.MAX_OUTPUT_TOKENS,
    tenantName: env.EVAL_TENANT_NAME,
  });
}
