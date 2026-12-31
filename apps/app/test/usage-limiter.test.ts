import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { periodEnd, type UsageClaim } from "../src/usage-limiter.ts";

/** A fresh counter per test, against real Durable Object storage. */
function limiter() {
  return env.USAGE.getByName(crypto.randomUUID());
}

function claim(overrides: Partial<UsageClaim> = {}): UsageClaim {
  return { scope: "replies:demo", period: "day", limit: 3, amount: 1, ...overrides };
}

async function rows(stub: ReturnType<typeof limiter>) {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ scope: string; period: string; used: number }>(
        "SELECT scope, period, used FROM usage ORDER BY scope, period",
      )
      .toArray(),
  );
}

describe("UsageLimiter", () => {
  it("allows exactly the limit and then refuses", async () => {
    const stub = limiter();
    for (let i = 0; i < 3; i += 1) {
      expect(await stub.reserve([claim()])).toEqual({ ok: true });
    }
    expect(await stub.reserve([claim()])).toEqual({ ok: false, refused: 0 });
  });

  it("holds the limit when requests arrive at once", async () => {
    const stub = limiter();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => stub.reserve([claim({ limit: 10 })])),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(10);
  });

  it("takes from every counter or from none", async () => {
    const stub = limiter();
    const personal = claim({ scope: "replies:client:a", limit: 5 });
    const shared = claim({ limit: 1 });
    expect(await stub.reserve([personal, shared])).toEqual({ ok: true });
    expect(await stub.reserve([personal, shared])).toEqual({ ok: false, refused: 1 });
    // The refusal cost the caller nothing.
    expect(await rows(stub)).toEqual([
      { scope: "replies:client:a", period: "day", used: 1 },
      { scope: "replies:demo", period: "day", used: 1 },
    ]);
  });

  it("checks a peeked counter without taking from it", async () => {
    const stub = limiter();
    const bytes = claim({ scope: "indexing:demo", limit: 100, amount: 60 });
    expect(await stub.reserve([{ ...bytes, peek: true }])).toEqual({ ok: true });
    expect(await rows(stub)).toEqual([]);
    expect(await stub.reserve([bytes])).toEqual({ ok: true });
    expect(await stub.reserve([{ ...bytes, peek: true }])).toEqual({ ok: false, refused: 0 });
  });

  it("counts a day and a month for the same scope separately", async () => {
    const stub = limiter();
    const day = claim({ scope: "indexing:demo", limit: 10, amount: 4 });
    const month = claim({ scope: "indexing:demo", period: "month", limit: 100, amount: 4 });
    await stub.reserve([day, month]);
    await stub.reserve([month]);
    expect(await rows(stub)).toEqual([
      { scope: "indexing:demo", period: "day", used: 4 },
      { scope: "indexing:demo", period: "month", used: 8 },
    ]);
  });

  it("starts again once the window has closed", async () => {
    const stub = limiter();
    await stub.reserve([claim({ limit: 1 })]);
    expect((await stub.reserve([claim({ limit: 1 })])).ok).toBe(false);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE usage SET expires_at = ?", Date.now() - 1);
    });
    expect((await stub.reserve([claim({ limit: 1 })])).ok).toBe(true);
  });

  it("deletes expired counters on its own, and keeps live ones", async () => {
    const stub = limiter();
    await stub.reserve([claim({ scope: "old" }), claim({ scope: "live" })]);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE usage SET expires_at = ? WHERE scope = 'old'", Date.now() - 1);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await rows(stub)).map((row) => row.scope)).toEqual(["live"]);
    // Still armed for the row that is left.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
  });

  it("rejects amounts that would add allowance or defeat the comparison", async () => {
    await runInDurableObject(limiter(), async (instance) => {
      for (const amount of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
        await expect(instance.reserve([claim({ amount })]), String(amount)).rejects.toThrow(
          "Invalid usage amount",
        );
      }
      await expect(instance.reserve([claim({ limit: Number.NaN })])).rejects.toThrow(
        "Invalid usage limit",
      );
    });
  });
});

describe("periodEnd", () => {
  it("ends the day and the month at UTC midnight, across a year end", () => {
    const now = Date.UTC(2026, 11, 31, 23, 59);
    expect(periodEnd("day", now)).toBe(Date.UTC(2027, 0, 1));
    expect(periodEnd("month", now)).toBe(Date.UTC(2027, 0, 1));
    expect(periodEnd("month", Date.UTC(2026, 1, 3))).toBe(Date.UTC(2026, 2, 1));
  });
});
