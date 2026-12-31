import { env } from "cloudflare:workers";
import type { InsertMessage, InsertQuestionLog } from "@cf-chat/db";
import {
  insertMessages,
  insertQuestionLog,
  setConversationStatus,
  upsertConversation,
  withTenant,
} from "@cf-chat/db";
import {
  type ConversationId,
  conversationIdSchema,
  type TenantId,
  tenantIdSchema,
  type VisitorId,
  visitorIdSchema,
} from "@cf-chat/shared";
import { z } from "zod";
import { withDb } from "./api/db.ts";

/**
 * One visitor turn, as the agent hands it off.
 *
 * Parsed like every other queue message: a message that crossed a boundary is
 * input, and a malformed one must be discarded rather than allowed to take the
 * consumer down.
 */
const turnMessage = z.object({
  kind: z.literal("turn"),
  tenantId: tenantIdSchema,
  conversationId: conversationIdSchema,
  visitorId: visitorIdSchema,
  question: z.string(),
  answer: z.string(),
  topScore: z.number().nullable(),
  scoreKind: z.enum(["reranker", "fused"]).nullable(),
  chunkCount: z.number().int().nonnegative(),
  confidence: z.number().nullable(),
  escalated: z.boolean(),
  signal: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable(),
  rule: z.string().nullable(),
  modelId: z.string(),
  // Optional because messages queued by the version before them may still be
  // waiting when this one deploys. See `turnRows` for what each falls back to.
  turnId: z.uuid().optional(),
  askedAt: z.iso.datetime().optional(),
  answeredAt: z.iso.datetime().optional(),
  chunkIds: z.array(z.string()).optional(),
  inputTokens: z.number().int().nonnegative().nullish(),
  outputTokens: z.number().int().nonnegative().nullish(),
  firstTextMs: z.number().int().nonnegative().nullish(),
  latencyMs: z.number().int().nonnegative().nullish(),
  isPreview: z.boolean().optional(),
});

const analyticsMessage = z.discriminatedUnion("kind", [turnMessage]);

export type AnalyticsMessage = z.infer<typeof analyticsMessage>;
type TurnMessage = z.infer<typeof turnMessage>;

/**
 * Everything the analytics step touches, injected for the same reason the
 * ingest consumer injects its dependencies: Hyperdrive has no local emulation,
 * so a consumer that closed over its bindings could only be tested live.
 */
export interface AnalyticsDeps {
  readonly recordTurn: (
    tenantId: TenantId,
    conversationId: ConversationId,
    visitorId: VisitorId,
    turn: TurnMessage,
  ) => Promise<void>;
}

/**
 * One message. Never throws: every outcome is "done, ack it" (true) or
 * "transient, put it back" (false).
 */
export async function analyticsOne(raw: unknown, deps: AnalyticsDeps): Promise<boolean> {
  const parsed = analyticsMessage.safeParse(raw);
  if (!parsed.success) {
    // No number of retries fixes a shape, so this is acked rather than requeued.
    console.error("Discarding unparseable analytics message", parsed.error.message);
    return true;
  }

  const message = parsed.data;
  switch (message.kind) {
    case "turn":
      try {
        await deps.recordTurn(message.tenantId, message.conversationId, message.visitorId, message);
        return true;
      } catch (cause) {
        // A database blip is worth retrying: unlike the reply itself, nobody is
        // waiting on this write.
        console.error("Could not record turn analytics, retrying", {
          ...turnRef(message),
          cause: databaseFailure(cause),
        });
        return false;
      }
    default: {
      const exhaustive: never = message.kind;
      throw new Error(`Unhandled analytics message ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * The production wiring.
 *
 * One transaction per turn, because the RLS policies in migration 0006 require
 * `app.tenant_id` for every insert, and because a question-log row referencing
 * a conversation that failed to insert would violate the foreign key anyway.
 *
 * Every write is idempotent on its id (see `turnRows`): queues are
 * at-least-once, and a redelivery must not double the transcript or the log.
 */
export function liveAnalyticsDeps(): AnalyticsDeps {
  return {
    recordTurn: async (tenantId, conversationId, visitorId, turn) => {
      await withDb((db) =>
        withTenant(db, tenantId, async (tx) => {
          await upsertConversation(tx, tenantId, { id: conversationId, visitorId });

          const rows = turnRows(conversationId, turn);
          await insertMessages(tx, tenantId, rows.messages);
          await insertQuestionLog(tx, tenantId, rows.log);

          if (turn.escalated) {
            // `escalatedAt` is only set the first time, in the repository, so a
            // second escalating turn does not move the clock.
            await setConversationStatus(tx, tenantId, conversationId, "escalated");
          }
        }),
      );
    },
  };
}

/**
 * The rows one turn becomes.
 *
 * The ids come from the turn's own id, so a redelivered message collides with
 * itself while a visitor who asks the same thing twice gets two rows. Being
 * stuck and asking again is the case the log most needs to show.
 */
export function turnRows(
  conversationId: ConversationId,
  turn: TurnMessage,
): { readonly messages: InsertMessage[]; readonly log: InsertQuestionLog } {
  // Without a turn id (an older message), the question and model are all there
  // is to tell turns apart, and a repeated question is lost.
  const rowId = (part: "user" | "assistant" | "log"): string =>
    uuidFromString(
      turn.turnId
        ? `${turn.turnId}:${part}`
        : `${conversationId}:${part}:${turn.question}:${turn.modelId}`,
    );
  const askedAt = turn.askedAt ? new Date(turn.askedAt) : undefined;
  const answeredAt = turn.answeredAt ? new Date(turn.answeredAt) : undefined;

  const messages: InsertMessage[] = [
    {
      id: rowId("user"),
      conversationId,
      role: "user",
      content: turn.question,
      createdAt: askedAt,
    },
  ];
  if (turn.answer.length > 0) {
    messages.push({
      id: rowId("assistant"),
      conversationId,
      role: "assistant",
      content: turn.answer,
      createdAt: answeredAt,
    });
  }

  return {
    messages,
    log: {
      // The turn id itself, so a row can be matched to its trace and its queue
      // message without recomputing anything.
      id: turn.turnId ?? rowId("log"),
      conversationId,
      question: turn.question,
      topScore: turn.topScore,
      scoreKind: turn.scoreKind,
      chunkCount: turn.chunkCount,
      chunkIds: turn.chunkIds ?? null,
      confidence: turn.confidence,
      escalated: turn.escalated,
      signal: turn.signal,
      rule: turn.rule,
      modelId: turn.modelId,
      inputTokens: turn.inputTokens ?? null,
      outputTokens: turn.outputTokens ?? null,
      firstTextMs: turn.firstTextMs ?? null,
      latencyMs: turn.latencyMs ?? null,
      isPreview: turn.isPreview ?? false,
      createdAt: askedAt,
    },
  };
}

const turnRefSchema = z
  .object({ tenantId: z.uuid(), conversationId: z.uuid(), turnId: z.uuid() })
  .partial();

/** Which turn a message is about, for a log line. Ids only, never what was said. */
function turnRef(message: unknown): z.infer<typeof turnRefSchema> {
  const parsed = turnRefSchema.safeParse(message);
  return parsed.success ? parsed.data : {};
}

/**
 * Why a query failed, without what was in it. Drizzle puts every parameter in
 * its error message, and here the parameters are the visitor's words, so only
 * the driver's own code and message are kept.
 */
function databaseFailure(cause: unknown): { code: string | null; message: string } {
  let current = cause;
  while (current instanceof Error && current.cause instanceof Error) {
    current = current.cause;
  }
  if (!(current instanceof Error) || "params" in current) {
    return { code: null, message: "Query failed" };
  }
  const code = "code" in current && typeof current.code === "string" ? current.code : null;
  return { code, message: current.message };
}

/**
 * A deterministic uuid from arbitrary text. FNV-1a over four offsets, laid out
 * as a v4-shaped uuid so the column type is satisfied.
 *
 * Not a cryptographic hash: this is a collision-avoidance key for idempotency,
 * not a security boundary, and it is scoped to a single conversation. The
 * alternative was an async SHA-256, which would make every caller await for no
 * benefit at this scale.
 */
function uuidFromString(value: string): string {
  const hex: string[] = [];
  for (let seed = 0; seed < 4; seed += 1) {
    let hash = 0x811c9dc5 ^ seed;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hex.push(hash.toString(16).padStart(8, "0"));
  }
  const raw = hex.join("");
  return [
    raw.slice(0, 8),
    raw.slice(8, 12),
    `4${raw.slice(13, 16)}`,
    `8${raw.slice(17, 20)}`,
    raw.slice(20, 32),
  ].join("-");
}

/** Must match the queue name in `wrangler.jsonc`. */
export const ANALYTICS_QUEUE = "cf-chat-analytics";

export async function analyticsBatch(
  batch: MessageBatch<unknown>,
  deps: AnalyticsDeps,
): Promise<void> {
  const outcomes = await Promise.all(
    batch.messages.map(async (message) => {
      try {
        return { message, done: await analyticsOne(message.body, deps) };
      } catch (cause) {
        console.error("Analytics threw unexpectedly", cause);
        return { message, done: false };
      }
    }),
  );

  for (const { message, done } of outcomes) {
    if (done) {
      message.ack();
    } else {
      message.retry();
    }
  }
}

/**
 * The dead letter path. Nothing to salvage: the row is lost, and saying so in a
 * log is the whole remedy. Unlike ingest, there is no user-visible record to
 * mark, because analytics rows are the record.
 */
export async function analyticsDeadLetterBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    console.error("Analytics message dead-lettered and lost", turnRef(message.body));
    message.ack();
  }
}

/** Kept out of `liveAnalyticsDeps` so the queue send stays visible at the call site. */
export async function sendAnalytics(message: AnalyticsMessage): Promise<void> {
  await env.ANALYTICS.send(message);
}
