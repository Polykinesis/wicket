import { DurableObject } from "cloudflare:workers";

export type UsagePeriod = "day" | "month";

/** One counter to check, and how much to take from it. */
export interface UsageClaim {
  /** What is being counted and for whom, e.g. `replies:client:<hash>`. */
  readonly scope: string;
  readonly period: UsagePeriod;
  readonly limit: number;
  readonly amount: number;
  /** Check that `amount` would fit without taking it. */
  readonly peek?: boolean;
}

export type ReserveResult =
  | { readonly ok: true }
  /** `refused` is the index of the first claim that did not fit. */
  | { readonly ok: false; readonly refused: number };

/**
 * The counter in front of everything that costs money.
 *
 * One object for the whole deployment, deliberately not one per tenant. Anyone
 * can sign up, so a per-tenant count is a limit a stranger resets by signing up
 * again; only a count shared by everyone bounds the bill. It holds no tenant
 * data, just totals under opaque scope names.
 *
 * A Durable Object rather than Cloudflare's rate limiting binding, which is
 * approximate, counts separately in each location and only knows 10 and 60
 * second windows. Rather than Neon, because the chat path must not depend on a
 * database round trip.
 *
 * It knows nothing about signups, uploads or replies. What is limited, and to
 * how much, is `usage.ts`.
 */
export class UsageLimiter extends DurableObject<Cloudflare.Env> {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // `period` is part of the key because a day and a month can end at the same
    // instant, on the last day of every month.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS usage (
        scope TEXT NOT NULL,
        period TEXT NOT NULL,
        used INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (scope, period)
      )
    `);
  }

  /**
   * Take from every counter, or from none.
   *
   * All of it runs synchronously inside one transaction, so two requests cannot
   * both see the last unit. Called before the spend rather than after it: a
   * count recorded afterwards lets every concurrent request through first.
   *
   * Nothing is ever given back. A failed call may still have been billed, and a
   * refund on delete would make upload, delete, upload free.
   */
  async reserve(claims: readonly UsageClaim[]): Promise<ReserveResult> {
    for (const claim of claims) {
      // A negative amount would add allowance, and NaN compares false against
      // every limit, which would let everything through.
      if (!Number.isSafeInteger(claim.amount) || claim.amount < 0) {
        throw new Error(`Invalid usage amount for ${claim.scope}`);
      }
      if (!Number.isSafeInteger(claim.limit) || claim.limit < 0) {
        throw new Error(`Invalid usage limit for ${claim.scope}`);
      }
    }

    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => this.#apply(claims, now));
    await this.#scheduleCleanup();
    return result;
  }

  #apply(claims: readonly UsageClaim[], now: number): ReserveResult {
    const sql = this.ctx.storage.sql;
    // Expired rows go first, so everything read below is from a live window.
    sql.exec("DELETE FROM usage WHERE expires_at <= ?", now);

    for (const [index, claim] of claims.entries()) {
      const [row] = sql
        .exec<{ used: number }>(
          "SELECT used FROM usage WHERE scope = ? AND period = ?",
          claim.scope,
          claim.period,
        )
        .toArray();
      if ((row?.used ?? 0) + claim.amount > claim.limit) {
        return { ok: false, refused: index };
      }
    }

    for (const claim of claims) {
      if (claim.peek) {
        continue;
      }
      sql.exec(
        `INSERT INTO usage (scope, period, used, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (scope, period) DO UPDATE SET used = used + excluded.used`,
        claim.scope,
        claim.period,
        claim.amount,
        periodEnd(claim.period, now),
      );
    }
    return { ok: true };
  }

  /**
   * Deletes counters when their window closes even if nobody calls again, so a
   * hashed address is not kept longer than the day it was counting.
   */
  override async alarm(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM usage WHERE expires_at <= ?", Date.now());
    await this.#scheduleCleanup();
  }

  async #scheduleCleanup(): Promise<void> {
    const { next } = this.ctx.storage.sql
      .exec<{ next: number | null }>("SELECT MIN(expires_at) AS next FROM usage")
      .one();
    if (next === null) {
      return;
    }
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > next) {
      await this.ctx.storage.setAlarm(next);
    }
  }
}

/** Calendar windows in UTC, which is also when Workers AI's free allocation resets. */
export function periodEnd(period: UsagePeriod, now: number): number {
  const date = new Date(now);
  return period === "day"
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
    : Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}
