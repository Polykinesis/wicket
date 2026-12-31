import {
  DEFAULT_ESCALATION_THRESHOLDS,
  newConversationId,
  newSourceId,
  newTenantId,
  newVisitorId,
  type SourceId,
} from "@cf-chat/shared";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect, type DbConnection } from "../src/client.ts";
import {
  insertMessages,
  insertQuestionLog,
  listMessages,
} from "../src/repositories/conversations.ts";
import {
  findSource,
  type InsertSource,
  insertSource,
  listSources,
} from "../src/repositories/sources.ts";
import { findReplySettings } from "../src/repositories/tenants.ts";
import { conversations, messages, sources, tenants } from "../src/schema.ts";
import { withTenant } from "../src/tenant.ts";

/**
 * Tenant isolation as Postgres enforces it, against a real database.
 *
 * Two layers, tested separately, because they guard different paths:
 *
 * - Reads run on a plain connection, outside any transaction, so that
 *   Hyperdrive can pool and cache them. RLS lets them through (migration 0003
 *   explains why), and the guard is the `tenant_id = $1` predicate every
 *   repository function emits from its branded `TenantId` argument.
 * - Writes run inside `withTenant`, which sets `app.tenant_id` for the
 *   transaction, and RLS refuses any write that does not match it.
 *
 * Covered so far: `sources`, plus append-only `messages` and `question_log`. The
 * other tenant-scoped tables are not exercised here yet.
 *
 * The suite has been checked by breaking the code on purpose. Re-run these
 * after changing `withTenant`, a repository's predicates or the setup below:
 *
 * - `set_config(..., false)` in `withTenant`, making the setting session-wide:
 *   "does not outlive its transaction on a reused connection" fails, and so
 *   does "are rejected outside withTenant", because the leaked setting lets a
 *   later write through.
 * - The tenant predicate dropped from `listSources` or `findSource`:
 *   "repository functions outside withTenant return only the caller's rows"
 *   fails.
 * - No `set role app_user`, so queries run as the superuser, which bypasses
 *   RLS: the `current_user` check in `beforeAll` fails the run before any test
 *   runs. With that check removed too, the RLS read test and all four write
 *   tests fail.
 */

const databaseUrl = inject("testDatabaseUrl");

/** SQLSTATE 42501, which Postgres raises for "new row violates row-level security policy". */
const RLS_VIOLATION = "42501";

/** Walks the `cause` chain: drizzle wraps the driver's error in a DrizzleQueryError. */
function sqlState(error: unknown): string | undefined {
  let current = error;
  while (current instanceof Error) {
    if ("code" in current && typeof current.code === "string") {
      return current.code;
    }
    current = current.cause;
  }
  return undefined;
}

async function rejectionCode(promise: Promise<unknown>): Promise<string | undefined> {
  return promise.then(
    () => "resolved",
    (error: unknown) => sqlState(error),
  );
}

const sourceInput = (id: SourceId): InsertSource => ({
  id,
  filename: "faq.md",
  contentType: "text/markdown",
  sizeBytes: 1,
  r2Key: `test/${id}`,
});

describe.skipIf(databaseUrl === null)("tenant isolation in Postgres", () => {
  const tenantA = newTenantId();
  const tenantB = newTenantId();
  const sourceA = newSourceId();
  const sourceB = newSourceId();
  const conversationA = newConversationId();
  const messageA = crypto.randomUUID();

  let owner: postgres.Sql;
  let app: DbConnection;

  beforeAll(async () => {
    if (databaseUrl === null) {
      throw new Error("unreachable: the suite is skipped without a database");
    }

    // Seeded as the superuser, which RLS does not apply to, the same way a
    // migration or backfill would write.
    owner = postgres(databaseUrl, { max: 1 });
    const ownerDb = drizzle(owner);
    await ownerDb.insert(tenants).values([
      { id: tenantA, name: "Tenant A", slug: `a-${tenantA}` },
      { id: tenantB, name: "Tenant B", slug: `b-${tenantB}` },
    ]);
    await ownerDb.insert(sources).values([
      { ...sourceInput(sourceA), tenantId: tenantA },
      { ...sourceInput(sourceB), tenantId: tenantB },
    ]);
    await ownerDb
      .insert(conversations)
      .values({ id: conversationA, tenantId: tenantA, visitorId: newVisitorId() });
    await ownerDb.insert(messages).values({
      id: messageA,
      tenantId: tenantA,
      conversationId: conversationA,
      role: "user",
      content: "original",
    });

    // The production client, acting as the role Hyperdrive connects as.
    // `connect()` holds a single connection (max: 1), so the role set here
    // holds for every query in this file, and consecutive transactions reuse
    // one session the way a pooled Hyperdrive connection would. If the
    // connection were ever replaced, queries would run as the superuser, which
    // bypasses RLS, and the rejection tests below would fail rather than pass.
    app = await connect(databaseUrl);
    await app.db.execute(sql`set role app_user`);
    const [session] = await app.db.execute<{ current_user: string }>(sql`select current_user`);
    expect(session?.current_user).toBe("app_user");
  });

  afterAll(async () => {
    await app.close();
    await owner.end();
  });

  async function tenantSetting(): Promise<string | null> {
    const [row] = await app.db.execute<{ tenant_id: string | null }>(
      sql`select nullif(current_setting('app.tenant_id', true), '') as tenant_id`,
    );
    return row?.tenant_id ?? null;
  }

  describe("reads", () => {
    it("repository functions outside withTenant return only the caller's rows", async () => {
      const listed = await listSources(app.db, tenantA);
      expect(new Set(listed.map((row) => row.tenantId))).toEqual(new Set([tenantA]));
      expect(await findSource(app.db, tenantA, sourceB)).toBeUndefined();
    });

    it("are not scoped by RLS outside withTenant, by design: the predicate is the guard", async () => {
      // Pins the documented trade-off, and shows the test above passes because
      // of the predicate rather than a policy.
      const rows = await app.db.select({ tenantId: sources.tenantId }).from(sources);
      expect(new Set(rows.map((row) => row.tenantId))).toEqual(new Set([tenantA, tenantB]));
    });

    it("inside withTenant, a query with no tenant predicate sees only that tenant", async () => {
      const rows = await withTenant(app.db, tenantA, (tx) =>
        tx.select({ tenantId: sources.tenantId }).from(sources),
      );
      expect(new Set(rows.map((row) => row.tenantId))).toEqual(new Set([tenantA]));
    });
  });

  describe("writes", () => {
    it("succeed inside withTenant for the same tenant", async () => {
      const row = await withTenant(app.db, tenantA, (tx) =>
        insertSource(tx, tenantA, sourceInput(newSourceId())),
      );
      expect(row.tenantId).toBe(tenantA);
    });

    it("are rejected outside withTenant", async () => {
      expect(await rejectionCode(insertSource(app.db, tenantA, sourceInput(newSourceId())))).toBe(
        RLS_VIOLATION,
      );
    });

    it("are rejected when the row's tenant differs from the transaction's", async () => {
      const attempt = withTenant(app.db, tenantA, (tx) =>
        insertSource(tx, tenantB, sourceInput(newSourceId())),
      );
      expect(await rejectionCode(attempt)).toBe(RLS_VIOLATION);
    });

    it("cannot move a row to another tenant", async () => {
      const attempt = withTenant(app.db, tenantA, (tx) =>
        tx.update(sources).set({ tenantId: tenantB }).where(eq(sources.id, sourceA)),
      );
      expect(await rejectionCode(attempt)).toBe(RLS_VIOLATION);
    });

    it("to messages are append-only: UPDATE and DELETE match no rows", async () => {
      // There is no UPDATE or DELETE policy on messages, so for app_user the
      // rows are invisible to those commands. Postgres reports zero rows
      // affected rather than raising an error.
      const updated = await withTenant(app.db, tenantA, (tx) =>
        tx
          .update(messages)
          .set({ content: "edited" })
          .where(eq(messages.id, messageA))
          .returning({ id: messages.id }),
      );
      const deleted = await withTenant(app.db, tenantA, (tx) =>
        tx.delete(messages).where(eq(messages.id, messageA)).returning({ id: messages.id }),
      );
      expect(updated).toEqual([]);
      expect(deleted).toEqual([]);

      const [row] = await owner<
        { content: string }[]
      >`select content from messages where id = ${messageA}`;
      expect(row?.content).toBe("original");
    });
  });

  describe("the turn log", () => {
    const logRow = (id: string) => ({
      id,
      conversationId: conversationA,
      question: "Is the pool open?",
      topScore: 0.8,
      scoreKind: "reranker",
      chunkCount: 2,
      chunkIds: ["k1", "k2"],
      confidence: 0.9,
      escalated: false,
      signal: null,
      rule: null,
      modelId: "test",
      inputTokens: 4100,
      outputTokens: null,
      firstTextMs: 900,
      latencyMs: 2500,
      isPreview: true,
    });

    it("stores a turn's detail once, however often it is delivered", async () => {
      const id = crypto.randomUUID();
      const write = () =>
        withTenant(app.db, tenantA, (tx) => insertQuestionLog(tx, tenantA, logRow(id)));
      expect(await write()).toMatchObject({
        chunkIds: ["k1", "k2"],
        inputTokens: 4100,
        outputTokens: null,
        firstTextMs: 900,
        latencyMs: 2500,
        isPreview: true,
      });
      expect(await write()).toBeUndefined();
    });

    it("refuses a row for another tenant", async () => {
      const code = await rejectionCode(
        withTenant(app.db, tenantB, (tx) =>
          insertQuestionLog(tx, tenantA, logRow(crypto.randomUUID())),
        ),
      );
      expect(code).toBe(RLS_VIOLATION);
    });

    it("reads a transcript in order, question first when the times are equal", async () => {
      const at = new Date("2027-01-01T10:00:00Z");
      const row = (role: "user" | "assistant", content: string, createdAt: Date) => ({
        id: crypto.randomUUID(),
        conversationId: conversationA,
        role,
        content,
        createdAt,
      });
      await withTenant(app.db, tenantA, (tx) =>
        insertMessages(tx, tenantA, [
          row("assistant", "second answer", new Date(at.getTime() + 2000)),
          row("assistant", "first answer", at),
          row("user", "second question", new Date(at.getTime() + 1000)),
          row("user", "first question", at),
        ]),
      );
      const transcript = await listMessages(app.db, tenantA, conversationA);
      expect(transcript.slice(-4).map((message) => message.content)).toEqual([
        "first question",
        "first answer",
        "second question",
        "second answer",
      ]);
      expect(await listMessages(app.db, tenantB, conversationA)).toEqual([]);
    });
  });

  it("reads the tenant's name with its thresholds, for the prompt", async () => {
    expect(await findReplySettings(app.db, tenantA)).toEqual({
      thresholds: DEFAULT_ESCALATION_THRESHOLDS,
      tenantName: "Tenant A",
    });
    expect((await findReplySettings(app.db, newTenantId())).tenantName).toBeNull();
  });

  describe("the tenant setting", () => {
    it("does not outlive its transaction on a reused connection", async () => {
      // Under Hyperdrive's transaction-mode pooling the next transaction on a
      // connection can belong to another tenant. set_config's third argument
      // (is_local) is what makes the setting end with the transaction, on
      // commit and on rollback alike.
      await withTenant(app.db, tenantA, async () => undefined);
      expect(await tenantSetting()).toBeNull();

      const failed = withTenant(app.db, tenantA, async () => {
        throw new Error("rolled back");
      });
      await expect(failed).rejects.toThrow("rolled back");
      expect(await tenantSetting()).toBeNull();
    });
  });
});
