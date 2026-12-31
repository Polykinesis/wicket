import { env } from "cloudflare:test";
import { newTenantId } from "@cf-chat/shared";
import { describe, expect, it, vi } from "vitest";
import { parseUsageLimits, UsageGate, type UsageLimits, type UsageResult } from "../src/usage.ts";

const limits: UsageLimits = {
  signups: { perClientPerDay: 2, perDay: 3 },
  uploads: {
    perClientPerDay: 3,
    perWorkspacePerDay: 2,
    extensions: [".md", ".txt"],
    maxFileBytes: 1000,
  },
  indexing: { bytesPerDay: 1500, bytesPerMonth: 2000 },
  replies: {
    perSessionPerDay: 2,
    perClientPerDay: 3,
    perDay: 5,
    maxQuestionChars: 100,
    maxHistoryChars: 200,
    maxSourceChars: 400,
    maxOutputTokens: 50,
  },
};

/** The real counter, one per test. */
function gate(overrides: Partial<UsageLimits> = {}): UsageGate {
  const stub = env.USAGE.getByName(crypto.randomUUID());
  return new UsageGate({ ...limits, ...overrides }, (claims) => stub.reserve(claims));
}

function outcomes(results: readonly UsageResult[]): boolean[] {
  return results.map((result) => result.ok);
}

function messageOf(result: UsageResult): string {
  if (result.ok) throw new Error("expected a refusal");
  return result.error.message;
}

describe("replies", () => {
  it("stops one session, then the network behind it, then the whole demo", async () => {
    const usage = gate();
    const ask = (sessionKey: string, clientKey: string) => usage.reply({ sessionKey, clientKey });

    expect(outcomes([await ask("s1", "a"), await ask("s1", "a"), await ask("s1", "a")])).toEqual([
      true,
      true,
      false,
    ]);
    // A new session from the same network gets what the network has left.
    expect(outcomes([await ask("s2", "a"), await ask("s3", "a")])).toEqual([true, false]);
    // New networks get what the demo has left, and then nobody gets anything.
    expect(outcomes([await ask("s4", "b"), await ask("s5", "c")])).toEqual([true, true]);
    expect(messageOf(await ask("s6", "d"))).toContain("used all its replies");
  });
});

describe("signups", () => {
  it("limits a network, and limits everyone together", async () => {
    const usage = gate();
    expect(
      outcomes([await usage.signup("a"), await usage.signup("a"), await usage.signup("a")]),
    ).toEqual([true, true, false]);
    expect(outcomes([await usage.signup("b"), await usage.signup("c")])).toEqual([true, false]);
  });
});

describe("uploads", () => {
  const file = { filename: "faq.md", sizeBytes: 100 };

  it("is not reset by switching workspace or by switching network", async () => {
    const usage = gate();
    const [first, second, third] = [newTenantId(), newTenantId(), newTenantId()];
    const put = (tenantId: typeof first, clientKey: string) =>
      usage.upload({ ...file, tenantId, clientKey });

    expect(outcomes([await put(first, "a"), await put(first, "a")])).toEqual([true, true]);
    expect(messageOf(await put(first, "b"))).toContain("This workspace");
    expect(outcomes([await put(second, "a"), await put(third, "a")])).toEqual([true, false]);
  });

  it("refuses types whose text can be larger than the file, and files over the cap", async () => {
    const usage = gate();
    const put = (filename: string, sizeBytes: number) =>
      usage.upload({ filename, sizeBytes, tenantId: newTenantId(), clientKey: "a" });

    expect(messageOf(await put("report.docx", 10))).toContain(".md, .txt");
    expect(messageOf(await put("manual.PDF", 10))).toContain(".md, .txt");
    expect(messageOf(await put("big.md", 1001))).toContain("up to");
    // Neither refusal used up one of the caller's uploads.
    expect(outcomes([await put("a.md", 1), await put("b.md", 1), await put("c.md", 1)])).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("turns an upload away once the shared bytes are gone, without spending any itself", async () => {
    const usage = gate();
    const put = () =>
      usage.upload({ ...file, sizeBytes: 900, tenantId: newTenantId(), clientKey: "a" });
    // Accepting files takes no bytes, so two that would not both fit are accepted.
    expect(outcomes([await put(), await put()])).toEqual([true, true]);
    // Only one is indexed.
    const indexed = { filename: "faq.md", sizeBytes: 900 };
    expect(outcomes([await usage.indexing(indexed), await usage.indexing(indexed)])).toEqual([
      true,
      false,
    ]);
    expect(messageOf(await put())).toContain("shared upload allowance for today");
  });

  it("enforces the monthly total as well as the daily one", async () => {
    const usage = gate({ indexing: { bytesPerDay: 10_000, bytesPerMonth: 1500 } });
    const indexed = { filename: "faq.md", sizeBytes: 900 };
    expect((await usage.indexing(indexed)).ok).toBe(true);
    expect(messageOf(await usage.indexing(indexed))).toContain("this month");
  });

  it("refuses to index a queued file that today's rules would not accept", async () => {
    expect((await gate().indexing({ filename: "old.pdf", sizeBytes: 10 })).ok).toBe(false);
    expect((await gate().indexing({ filename: "old.md", sizeBytes: 5_000_000 })).ok).toBe(false);
  });
});

describe("the free tier note", () => {
  it("is on every limit message, and not on a file the demo never accepts", async () => {
    const none = gate({
      signups: { perClientPerDay: 0, perDay: 0 },
      indexing: { bytesPerDay: 0, bytesPerMonth: 0 },
      replies: { ...limits.replies, perDay: 0 },
    });
    const file = { filename: "faq.md", sizeBytes: 1, tenantId: newTenantId(), clientKey: "a" };
    for (const result of [
      await none.signup("a"),
      await none.upload(file),
      await none.indexing(file),
      await none.reply({ sessionKey: "s", clientKey: "a" }),
    ]) {
      expect(messageOf(result)).toContain("currently set to the free tier");
    }
    expect(messageOf(await none.upload({ ...file, filename: "a.pdf" }))).not.toContain("free tier");
  });
});

describe("when the counter cannot be reached", () => {
  it("says no", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const usage = new UsageGate(limits, async () => {
      throw new Error("durable object unavailable");
    });
    for (const result of [
      await usage.signup("a"),
      await usage.reply({ sessionKey: "s", clientKey: "a" }),
      await usage.indexing({ filename: "faq.md", sizeBytes: 1 }),
    ]) {
      expect(result).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    }
    logged.mockRestore();
  });
});

describe("parseUsageLimits", () => {
  it("reads an object, or the JSON string a .dev.vars override has to be", () => {
    expect(parseUsageLimits(limits)).toEqual(limits);
    expect(parseUsageLimits(JSON.stringify(limits))).toEqual(limits);
  });

  it("throws on a missing, misspelt or negative limit rather than leaving it uncapped", () => {
    expect(() => parseUsageLimits(undefined)).toThrow();
    const { perDay: _perDay, ...rest } = limits.replies;
    expect(() => parseUsageLimits({ ...limits, replies: rest })).toThrow();
    expect(() => parseUsageLimits({ ...limits, replies: { ...rest, perday: 5 } })).toThrow();
    expect(() =>
      parseUsageLimits({ ...limits, signups: { perClientPerDay: -1, perDay: 1 } }),
    ).toThrow();
  });
});
