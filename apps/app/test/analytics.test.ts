import { newConversationId, newTenantId, newVisitorId } from "@cf-chat/shared";
import { describe, expect, it, vi } from "vitest";
import {
  type AnalyticsDeps,
  type AnalyticsMessage,
  analyticsDeadLetterBatch,
  analyticsOne,
  turnRows,
} from "../src/analytics.ts";
import { dispatchBatch, type QueueHandlers } from "../src/queues.ts";

const tenantId = newTenantId();
const conversationId = newConversationId();
const visitorId = newVisitorId();

function turn(overrides: Record<string, unknown> = {}) {
  return {
    kind: "turn",
    tenantId,
    conversationId,
    visitorId,
    question: "how do refunds work",
    answer: "Refunds take 14 days.",
    topScore: 0.82,
    scoreKind: "reranker",
    chunkCount: 3,
    confidence: 0.9,
    escalated: false,
    signal: null,
    rule: null,
    modelId: "@cf/zai-org/glm-4.7-flash",
    ...overrides,
  };
}

function harness(recordTurn?: AnalyticsDeps["recordTurn"]) {
  const recorded: unknown[] = [];
  const deps: AnalyticsDeps = {
    recordTurn:
      recordTurn ??
      (async (_tenantId, _conversationId, _visitorId, message) => {
        recorded.push(message);
      }),
  };
  return { deps, recorded };
}

describe("analyticsOne", () => {
  it("records a well formed turn", async () => {
    const { deps, recorded } = harness();
    expect(await analyticsOne(turn(), deps)).toBe(true);
    expect(recorded).toHaveLength(1);
  });

  it("carries the escalation signal and rule through to the row", async () => {
    const { deps, recorded } = harness();
    await analyticsOne(turn({ escalated: true, signal: 1, rule: "no_chunks" }), deps);
    expect(recorded[0]).toMatchObject({ escalated: true, signal: 1, rule: "no_chunks" });
  });

  it("keeps the score kind, so reranker and fused scores are never compared later", async () => {
    const { deps, recorded } = harness();
    await analyticsOne(turn({ scoreKind: "fused", topScore: 0.03 }), deps);
    expect(recorded[0]).toMatchObject({ scoreKind: "fused" });
  });

  it.each([
    ["a missing tenant", turn({ tenantId: "not-a-uuid" })],
    ["an out of range signal", turn({ signal: 9 })],
    ["a stringly typed confidence", turn({ confidence: "high" })],
    ["an unknown kind", turn({ kind: "something-else" })],
    ["nothing at all", undefined],
  ])("acks %s rather than retrying a shape no retry can fix", async (_label, message) => {
    const { deps, recorded } = harness();
    expect(await analyticsOne(message, deps)).toBe(true);
    expect(recorded).toHaveLength(0);
  });

  it("retries a database failure, because nobody is waiting on this write", async () => {
    const { deps } = harness(async () => {
      throw new Error("connection reset");
    });
    expect(await analyticsOne(turn(), deps)).toBe(false);
  });

  it("accepts a null confidence, which is what a skipped self report looks like", async () => {
    const { deps, recorded } = harness();
    expect(await analyticsOne(turn({ confidence: null, escalated: true, signal: 2 }), deps)).toBe(
      true,
    );
    expect(recorded[0]).toMatchObject({ confidence: null });
  });
});

/** A turn as the current agent sends it: its own id and times. */
function timedTurn(overrides: Partial<AnalyticsMessage> = {}): AnalyticsMessage {
  return {
    ...(turn() as AnalyticsMessage),
    turnId: crypto.randomUUID(),
    askedAt: "2026-12-31T10:00:00.000Z",
    answeredAt: "2026-12-31T10:00:02.500Z",
    chunkIds: ["k1", "k2", "k3"],
    inputTokens: 4100,
    outputTokens: 180,
    firstTextMs: 900,
    latencyMs: 2500,
    isPreview: false,
    ...overrides,
  };
}

function rowIds(message: AnalyticsMessage) {
  const { messages, log } = turnRows(conversationId, message);
  return [...messages.map((row) => row.id), log.id];
}

describe("turnRows", () => {
  it("gives the same question asked twice its own rows", () => {
    const ids = [...rowIds(timedTurn()), ...rowIds(timedTurn())];
    expect(new Set(ids).size).toBe(6);
  });

  it("gives a redelivered turn the same rows", () => {
    const message = timedTurn();
    expect(rowIds(message)).toEqual(rowIds({ ...message }));
  });

  it("keeps the times the turn happened, not the time it was written", () => {
    const { messages, log } = turnRows(conversationId, timedTurn());
    expect(messages.map((row) => row.createdAt?.toISOString())).toEqual([
      "2026-12-31T10:00:00.000Z",
      "2026-12-31T10:00:02.500Z",
    ]);
    expect(log.createdAt?.toISOString()).toBe("2026-12-31T10:00:00.000Z");
  });

  it("carries what the turn cost, what it read and whether it was a preview", () => {
    expect(turnRows(conversationId, timedTurn({ isPreview: true })).log).toMatchObject({
      chunkIds: ["k1", "k2", "k3"],
      inputTokens: 4100,
      outputTokens: 180,
      firstTextMs: 900,
      latencyMs: 2500,
      isPreview: true,
    });
  });

  it("still records a message queued before turns had an id", () => {
    const old = turn() as AnalyticsMessage;
    const { messages, log } = turnRows(conversationId, old);
    expect(messages).toHaveLength(2);
    expect(rowIds(old)).toEqual(rowIds({ ...old }));
    expect(log).toMatchObject({ inputTokens: null, latencyMs: null, isPreview: false });
    expect(log.createdAt).toBeUndefined();
  });
});

describe("what reaches the logs when a turn is lost", () => {
  const SECRET = "my card number is 4111";

  it("names the turn and never the visitor's words, when dead-lettered", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const message = timedTurn({ question: SECRET, answer: SECRET });
    await analyticsDeadLetterBatch({
      messages: [{ body: message, ack: vi.fn() }],
    } as unknown as MessageBatch<unknown>);
    const written = JSON.stringify(log.mock.calls);
    expect(written).toContain(message.turnId);
    expect(written).not.toContain(SECRET);
    log.mockRestore();
  });

  it("drops the query parameters a failed insert puts in its error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = harness(async () => {
      // The shape of a DrizzleQueryError.
      throw Object.assign(new Error(`Failed query: insert\nparams: ${SECRET}`), {
        params: [SECRET],
        cause: Object.assign(new Error("too many connections"), { code: "53300" }),
      });
    });
    expect(await analyticsOne(timedTurn({ question: SECRET }), deps)).toBe(false);
    const [, detail] = log.mock.calls[0] ?? [];
    expect(detail).toMatchObject({ cause: { code: "53300", message: "too many connections" } });
    expect(JSON.stringify(detail)).not.toContain(SECRET);
    log.mockRestore();
  });
});

describe("dispatchBatch", () => {
  function handlers() {
    return {
      ingest: vi.fn(async () => {}),
      ingestDeadLetter: vi.fn(async () => {}),
      analytics: vi.fn(async () => {}),
      analyticsDeadLetter: vi.fn(async () => {}),
    } satisfies QueueHandlers;
  }

  function batch(queue: string) {
    return {
      queue,
      messages: [],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    } as unknown as MessageBatch<unknown> & { ackAll: ReturnType<typeof vi.fn> };
  }

  it.each([
    ["cf-chat-ingest", "ingest"],
    ["cf-chat-ingest-dlq", "ingestDeadLetter"],
    ["cf-chat-analytics", "analytics"],
    ["cf-chat-analytics-dlq", "analyticsDeadLetter"],
  ] as const)("routes %s to its own consumer", async (queue, expected) => {
    const routes = handlers();
    await dispatchBatch(batch(queue), routes);

    for (const [name, handler] of Object.entries(routes)) {
      expect(handler, name).toHaveBeenCalledTimes(name === expected ? 1 : 0);
    }
  });

  it("acks a batch from a queue nobody claims, rather than retrying it forever", async () => {
    const received = batch("cf-chat-something-new");
    await dispatchBatch(received, handlers());
    expect(received.ackAll).toHaveBeenCalledTimes(1);
  });
});
