import type { RetrievedChunk, ScoreKind } from "@cf-chat/retrieval";
import type { EscalationRule, EscalationThresholds } from "@cf-chat/shared";
import type { SelfReport } from "./types.ts";

/**
 * ADR-006's three signals, numbered as the ADR numbers them because
 * `escalation.signal` goes onto the span as a number (ADR-007).
 */
export type EscalationSignal = 1 | 2 | 3;

export type EscalationDecision =
  | { readonly escalate: false }
  | {
      readonly escalate: true;
      readonly signal: EscalationSignal;
      /** Which sub-rule fired. Stable identifier for the question log and traces. */
      readonly rule: EscalationRule;
      /** Human-readable, and safe to show a visitor. */
      readonly reason: string;
    };

/** Re-exported so existing importers of `@cf-chat/reply-loop` keep working. */
export type { EscalationRule };

export const NO_ESCALATION: EscalationDecision = { escalate: false };

const PERSON =
  "(?:human(?:\\s+being)?|person|people|agent|advis[eo]r|rep|representative|someone|somebody|manager|supervisor|team)";

/**
 * Ways of saying "put me through to a person". Phrases rather than bare words:
 * a match is never searched, so it can never be answered however good the
 * content is, and "manager" alone fires on "does it work with my password
 * manager?". English only; other languages rely on the model's `needs_human`.
 */
const HUMAN_REQUEST_PATTERNS: readonly RegExp[] = [
  // "speak to a human", "talk with your team". Not "my team", which is a
  // question about the product.
  new RegExp(
    `\\b(?:speak|talk|chat)\\s+(?:to|with)\\s+(?:(?:an?|the|your)\\s+)?(?:(?:real|actual|live)\\s+)?${PERSON}\\b`,
    "i",
  ),
  // "get me your manager", "put me through to someone".
  new RegExp(
    `\\b(?:get|put|pass|transfer|connect)\\s+me\\s+(?:(?:through|over)\\s+)?(?:(?:to|with)\\s+)?(?:(?:an?|the|your)\\s+)?(?:(?:real|actual|live)\\s+)?${PERSON}\\b`,
    "i",
  ),
  /\b(?:real|actual|live)\s+(?:human|person|agent)\b/i,
  /\bhuman\s+(?:agent|support|being\s+please)\b/i,
  // A statement, not "do I need a person to sign for it?".
  /(?<!\b(?:do|does|did|if|when|should|will|would|might)\s+)\bI\s+(?:just\s+|really\s+)?(?:need|want)\s+an?\s+(?:human|person|agent|representative|rep)\b/i,
  // "can someone call me". Not "can you call me a taxi?".
  /\b(?:can|could)\s+(?:someone|somebody|anyone)\s+(?:please\s+)?(?:call|phone|ring|contact)\s+me\b/i,
  // The whole message is the request: "human please".
  /^\W*(?:an?\s+)?(?:human|person|agent|representative|operator|manager|supervisor)(?:\s+(?:please|pls|now))*\W*$/i,
  /\b(?:escalate|escalation)\b/i,
];

/**
 * Signal 3: deterministic rules on what the visitor said.
 *
 * Runs before retrieval and before any inference, so "let me talk to a human"
 * costs nothing and does not go through a model that might argue with them.
 *
 * Asking for a person is the only rule. ADR-006 also lists sensitive topics
 * (refund / cancel / legal), removed on 31 December 2026: keywords sent
 * "What is your refund policy?" and "Do you have a tennis court?" to a person
 * even with the answer published. Signals 1 and 2 cover those questions like any
 * other. Its last rule, strongly negative sentiment, was never built: it needs
 * either a classifier call, which the same ADR forbids, or a lexicon nobody has
 * chosen.
 */
export function checkHardRules(message: string): EscalationDecision {
  if (HUMAN_REQUEST_PATTERNS.some((pattern) => pattern.test(message))) {
    return {
      escalate: true,
      signal: 3,
      rule: "asked_for_human",
      reason: "The visitor asked to speak to a person.",
    };
  }
  return NO_ESCALATION;
}

/**
 * What the retrieval gate concluded, plus the inputs ADR-006 says every
 * decision must record. Returned together because the caller needs all of it
 * for the span and the question log, and asking twice would rank the chunks
 * twice.
 */
export interface RetrievalAssessment {
  readonly decision: EscalationDecision;
  /**
   * False when the top chunk carried no reranker score, so the threshold could
   * not honestly be applied. That is a misconfigured instance (reranking off),
   * and it is recorded rather than papered over.
   */
  readonly thresholdApplied: boolean;
  readonly topScore: number | null;
  readonly scoreKind: ScoreKind | null;
}

/**
 * Signal 1: the retrieval gate.
 *
 * Nothing retrieved is an escalation. Something retrieved but below the
 * reranker threshold is an escalation. Something retrieved whose score is the
 * fused hybrid number is *not* an escalation on this signal, because that score
 * is rank-derived and comparing it to a fixed threshold would be superstition.
 * Those turns fall through to signal 2, where the model's own self report still
 * catches a groundless answer.
 */
export function assessRetrieval(
  chunks: readonly RetrievedChunk[],
  thresholds: EscalationThresholds,
): RetrievalAssessment {
  let best: RetrievedChunk | null = null;
  for (const chunk of chunks) {
    if (!best || chunk.score > best.score) {
      best = chunk;
    }
  }

  if (!best) {
    return {
      decision: {
        escalate: true,
        signal: 1,
        rule: "no_chunks",
        reason: "Nothing in the knowledge base matches this question.",
      },
      thresholdApplied: false,
      topScore: null,
      scoreKind: null,
    };
  }

  if (best.scoreKind !== "reranker") {
    return {
      decision: NO_ESCALATION,
      thresholdApplied: false,
      topScore: best.score,
      scoreKind: best.scoreKind,
    };
  }

  return {
    decision:
      best.score < thresholds.retrieval
        ? {
            escalate: true,
            signal: 1,
            rule: "below_retrieval_threshold",
            reason: "Nothing in the knowledge base matches this question closely enough.",
          }
        : NO_ESCALATION,
    thresholdApplied: true,
    topScore: best.score,
    scoreKind: best.scoreKind,
  };
}

/**
 * Signal 2: the model's self report.
 *
 * A missing report is treated as confidence 0, which escalates. ADR-006 says
 * the bias is toward over-escalating, and a model that skipped the tool call is
 * exactly the case where we know least about the answer it just gave.
 */
export function checkSelfReport(
  report: SelfReport | null,
  thresholds: EscalationThresholds,
): EscalationDecision {
  if (!report) {
    return {
      escalate: true,
      signal: 2,
      rule: "no_self_report",
      reason: "The assistant did not report its confidence, so this is going to a person.",
    };
  }
  if (report.needsHuman) {
    return {
      escalate: true,
      signal: 2,
      rule: "model_requested_human",
      reason: report.reason ?? "The assistant asked for a person to take over.",
    };
  }
  if (report.confidence < thresholds.confidence) {
    return {
      escalate: true,
      signal: 2,
      rule: "below_confidence_threshold",
      reason: report.reason ?? "The assistant was not confident enough in that answer.",
    };
  }
  return NO_ESCALATION;
}

/**
 * The three signals composed in hot-path order, for callers that have all the
 * inputs at once (the eval harness in step 10, and the tests).
 *
 * The agent does not call this: it evaluates each signal at the point where the
 * input becomes available, so signal 3 can skip retrieval and signal 1 can skip
 * generation.
 */
export function decideEscalation(input: {
  readonly message: string;
  readonly chunks: readonly RetrievedChunk[];
  readonly report: SelfReport | null;
  readonly thresholds: EscalationThresholds;
}): EscalationDecision {
  const hard = checkHardRules(input.message);
  if (hard.escalate) {
    return hard;
  }
  const retrieval = assessRetrieval(input.chunks, input.thresholds);
  if (retrieval.decision.escalate) {
    return retrieval.decision;
  }
  return checkSelfReport(input.report, input.thresholds);
}
