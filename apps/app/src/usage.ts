import { env } from "cloudflare:workers";
import {
  AppError,
  type AppErrorCode,
  err,
  ok,
  type Result,
  sourceFileExtension,
  type TenantId,
} from "@cf-chat/shared";
import { z } from "zod";
import type { ReserveResult, UsageClaim } from "./usage-limiter.ts";

/**
 * How much of the demo anyone may use.
 *
 * The app is a public demo with open signup, so every call that costs money is
 * reserved here before it is made. The limits come in layers. The ones per
 * visitor, network and workspace stop one person using the demo up for everyone
 * else, and all of them can be got round with enough effort. The ones for the
 * whole demo cannot, and they are what bounds the bill.
 */

const count = z.number().int().nonnegative();

/**
 * The `USAGE_LIMITS` var in `wrangler.jsonc`. Strict, so a misspelt limit fails
 * loudly instead of leaving a cap unset.
 */
export const usageLimitsSchema = z.strictObject({
  signups: z.strictObject({ perClientPerDay: count, perDay: count }),
  uploads: z.strictObject({
    perClientPerDay: count,
    perWorkspacePerDay: count,
    /**
     * Plain text only. What is billed is the text that gets indexed, and only
     * for plain text is that the size of the file: a small Office document can
     * unpack to many times its own size.
     */
    extensions: z.array(z.string().regex(/^\.[a-z0-9]+$/)).min(1),
    maxFileBytes: count,
  }),
  indexing: z.strictObject({ bytesPerDay: count, bytesPerMonth: count }),
  replies: z.strictObject({
    perSessionPerDay: count,
    perClientPerDay: count,
    perDay: count,
    /** Bounds on one reply, which are what make a count of replies a cost. */
    maxQuestionChars: count,
    maxHistoryChars: count,
    maxSourceChars: count,
    maxOutputTokens: count.min(1),
  }),
});
export type UsageLimits = z.infer<typeof usageLimitsSchema>;

/** A JSON string as well as an object, because `.dev.vars` can only hold strings. */
export function parseUsageLimits(raw: unknown): UsageLimits {
  return usageLimitsSchema.parse(typeof raw === "string" ? JSON.parse(raw) : raw);
}

/**
 * `refused` is an answer and will be the same if asked again today.
 * `not_accepted` is about the file itself, and will be the same tomorrow too.
 * `unavailable` means the counter could not be reached, which is treated as a
 * no: a limiter that fails open is not a limiter.
 */
export interface UsageRefusal {
  readonly kind: "refused" | "not_accepted" | "unavailable";
  /** Written for the person who hit the limit. */
  readonly message: string;
}

export type UsageResult = Result<void, UsageRefusal>;

/** Who is asking for a reply. Both come from the verified socket, never from a message. */
export interface ReplyCaller {
  readonly sessionKey: string;
  readonly clientKey: string;
}

interface Rule extends UsageClaim {
  readonly message: string;
}

const TOMORROW = "Please try again tomorrow.";

/** Added to every limit message, so a visitor knows it is a setting and not a fault. */
const FREE_TIER_NOTE = "This demo is currently set to the free tier.";

export const UNAVAILABLE_MESSAGE =
  "The demo is unavailable right now. Please try again in a few minutes.";

export class UsageGate {
  readonly limits: UsageLimits;
  readonly #reserve: (claims: readonly UsageClaim[]) => Promise<ReserveResult>;

  constructor(
    limits: UsageLimits,
    reserve: (claims: readonly UsageClaim[]) => Promise<ReserveResult>,
  ) {
    this.limits = limits;
    this.#reserve = reserve;
  }

  signup(clientKey: string): Promise<UsageResult> {
    const { signups } = this.limits;
    return this.#take([
      {
        scope: `signups:client:${clientKey}`,
        period: "day",
        limit: signups.perClientPerDay,
        amount: 1,
        message: `Your network has created all the demo workspaces it can today. ${TOMORROW}`,
      },
      {
        scope: "signups:demo",
        period: "day",
        limit: signups.perDay,
        amount: 1,
        message: `The demo has reached its limit for new workspaces today. ${TOMORROW}`,
      },
    ]);
  }

  /**
   * Accepting a file. Counts the upload, and only checks that its bytes would
   * still fit: they are taken by `indexing`, right before the call that spends
   * them, so nothing is counted twice.
   */
  async upload(input: {
    readonly clientKey: string;
    readonly tenantId: TenantId;
    readonly filename: string;
    readonly sizeBytes: number;
  }): Promise<UsageResult> {
    const allowed = this.#checkFile(input);
    if (!allowed.ok) {
      return allowed;
    }
    const { uploads } = this.limits;
    return this.#take([
      {
        scope: `uploads:client:${input.clientKey}`,
        period: "day",
        limit: uploads.perClientPerDay,
        amount: 1,
        message: `You have reached the demo's upload limit for today. ${TOMORROW}`,
      },
      {
        scope: `uploads:workspace:${input.tenantId}`,
        period: "day",
        limit: uploads.perWorkspacePerDay,
        amount: 1,
        message: `This workspace has reached the demo's upload limit for today. ${TOMORROW}`,
      },
      ...this.#indexingRules(input.sizeBytes).map((rule) => ({ ...rule, peek: true })),
    ]);
  }

  /**
   * Sending a file to AI Search. Checks the file again because the queue can
   * hold one that was accepted under older rules.
   */
  async indexing(file: {
    readonly filename: string;
    readonly sizeBytes: number;
  }): Promise<UsageResult> {
    const allowed = this.#checkFile(file);
    return allowed.ok ? this.#take(this.#indexingRules(file.sizeBytes)) : allowed;
  }

  /** One reply: a search, the query rewrite inside it, and the answer. */
  reply(caller: ReplyCaller): Promise<UsageResult> {
    const { replies } = this.limits;
    const personal = `You have reached the demo's message limit for today. ${TOMORROW}`;
    return this.#take([
      {
        scope: `replies:session:${caller.sessionKey}`,
        period: "day",
        limit: replies.perSessionPerDay,
        amount: 1,
        message: personal,
      },
      {
        scope: `replies:client:${caller.clientKey}`,
        period: "day",
        limit: replies.perClientPerDay,
        amount: 1,
        message: personal,
      },
      {
        scope: "replies:demo",
        period: "day",
        limit: replies.perDay,
        amount: 1,
        message: `This demo has used all its replies for today. ${TOMORROW}`,
      },
    ]);
  }

  #checkFile(file: { readonly filename: string; readonly sizeBytes: number }): UsageResult {
    const { extensions, maxFileBytes } = this.limits.uploads;
    if (!extensions.includes(sourceFileExtension(file.filename))) {
      return notAccepted(`The demo only accepts ${extensions.join(", ")} files.`);
    }
    if (file.sizeBytes > maxFileBytes) {
      return notAccepted(`The demo only accepts files up to ${Math.floor(maxFileBytes / 1024)}KB.`);
    }
    return ok(undefined);
  }

  #indexingRules(bytes: number): Rule[] {
    const { indexing } = this.limits;
    return [
      {
        scope: "indexing:demo",
        period: "day",
        limit: indexing.bytesPerDay,
        amount: bytes,
        message: `The demo has used its shared upload allowance for today. ${TOMORROW}`,
      },
      {
        scope: "indexing:demo",
        period: "month",
        limit: indexing.bytesPerMonth,
        amount: bytes,
        message:
          "The demo has used its shared upload allowance for this month. Please try again next month.",
      },
    ];
  }

  async #take(rules: readonly Rule[]): Promise<UsageResult> {
    let result: ReserveResult;
    try {
      result = await this.#reserve(rules.map(({ message: _message, ...claim }) => claim));
    } catch (cause) {
      console.error("Usage limiter unavailable, refusing the request", cause);
      return err({ kind: "unavailable", message: UNAVAILABLE_MESSAGE });
    }
    if (result.ok) {
      return ok(undefined);
    }
    const rule = rules[result.refused];
    // The scope names a hash or an opaque id, so it is safe to log.
    console.warn("Usage limit reached", { scope: rule?.scope, period: rule?.period });
    const message = rule?.message ?? `The demo has reached its limit for today. ${TOMORROW}`;
    return refused(`${message} ${FREE_TIER_NOTE}`);
  }
}

function refused(message: string): UsageResult {
  return err({ kind: "refused", message });
}

function notAccepted(message: string): UsageResult {
  return err({ kind: "not_accepted", message });
}

/** There is one counter, so there is one name for it. */
const LIMITER_NAME = "demo";

/**
 * The production wiring. Throws when `USAGE_LIMITS` is missing or malformed, so
 * a bad deploy stops the paid calls rather than running them without a cap.
 */
export function liveUsageGate(): UsageGate {
  return new UsageGate(parseUsageLimits(env.USAGE_LIMITS), (claims) =>
    env.USAGE.getByName(LIMITER_NAME).reserve(claims),
  );
}

const ERROR_CODE = {
  refused: "rate_limited",
  not_accepted: "validation",
  unavailable: "internal",
} as const satisfies Record<UsageRefusal["kind"], AppErrorCode>;

/** For the API, where a refusal is an HTTP error like any other. */
export function requireUsage(result: UsageResult): void {
  if (!result.ok) {
    throw new AppError(ERROR_CODE[result.error.kind], result.error.message);
  }
}
