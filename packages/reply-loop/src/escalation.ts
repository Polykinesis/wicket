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
 * even with the answer published. The model handles those questions like any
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
 * Signal 2: the model's self report.
 *
 * A missing report does not escalate, unlike in ADR-006. The model skips it on
 * about a quarter of its answers, so treating that as doubt sent good ones to a
 * person. A reply that failed or came out empty is `runTurn`'s to catch.
 */
export function checkSelfReport(
  report: SelfReport | null,
  thresholds: EscalationThresholds,
): EscalationDecision {
  if (!report) {
    return NO_ESCALATION;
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
