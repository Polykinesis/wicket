import { DEFAULT_ESCALATION_THRESHOLDS, type EscalationThresholds } from "@cf-chat/shared";
import { describe, expect, it } from "vitest";
import { checkHardRules, checkSelfReport } from "../src/escalation.ts";
import type { SelfReport } from "../src/types.ts";

const thresholds: EscalationThresholds = DEFAULT_ESCALATION_THRESHOLDS;

function report(overrides: Partial<SelfReport> = {}): SelfReport {
  return { confidence: 0.9, needsHuman: false, reason: null, ...overrides };
}

describe("signal 3, hard rules", () => {
  it.each([
    "can I speak to a human",
    "talk to an agent please",
    "get me through to a person",
    "I want a real person",
    "please escalate this",
    "let me speak with someone",
    "I need a human",
    "human please",
    "agent please",
    "Human!",
    "can someone call me",
    "I want to talk with your team",
    "Can I speak to the manager?",
    "get me your manager",
    "connect me with someone",
  ])("escalates when the visitor asks for a person: %s", (message) => {
    const decision = checkHardRules(message);
    expect(decision.escalate).toBe(true);
    if (!decision.escalate) return;
    expect(decision.signal).toBe(3);
    expect(decision.rule).toBe("asked_for_human");
  });

  // A match here can never be answered, however good the content is, so the
  // phrases have to leave these alone.
  it.each([
    "is this a human or a bot?",
    "how do I export my data",
    "what are your opening hours",
    "does the pro plan include SSO",
    "Does it work with my password manager?",
    "Who is the property manager?",
    "Is there a manager on site?",
    "Do I need a manager to approve leave?",
    "Do I need a person to sign for it?",
    "Can I chat with my team in the app?",
    "Can you call me a taxi?",
    "Do you have a tennis court?",
    "Is the food court open?",
    "Is Sue working today?",
  ])("does not fire on ordinary questions that merely contain the words: %s", (message) => {
    expect(checkHardRules(message).escalate).toBe(false);
  });

  // No topic is off limits by keyword. If the content covers it, it is
  // answered; if not, the model says so and hands it off like anything else.
  it.each([
    "What is your refund policy?",
    "I want a refund",
    "How do I cancel my booking?",
    "Are you GDPR compliant?",
    "How do I make a complaint?",
  ])("leaves the topic to the content: %s", (message) => {
    expect(checkHardRules(message).escalate).toBe(false);
  });
});

describe("signal 2, the model self report", () => {
  it("does not take a missing report for doubt", () => {
    expect(checkSelfReport(null, thresholds).escalate).toBe(false);
  });

  it("escalates when the model asked for a human", () => {
    const decision = checkSelfReport(
      report({ needsHuman: true, reason: "Needs an account change" }),
      thresholds,
    );
    expect(decision.escalate).toBe(true);
    if (!decision.escalate) return;
    expect(decision.rule).toBe("model_requested_human");
    expect(decision.reason).toBe("Needs an account change");
  });

  it("escalates below the confidence threshold", () => {
    const decision = checkSelfReport(report({ confidence: 0.3 }), thresholds);
    expect(decision.escalate).toBe(true);
    if (!decision.escalate) return;
    expect(decision.rule).toBe("below_confidence_threshold");
  });

  it("passes a confident answer", () => {
    expect(checkSelfReport(report({ confidence: 0.95 }), thresholds).escalate).toBe(false);
  });

  it("treats the threshold as a floor, not a ceiling", () => {
    const exactly = checkSelfReport(report({ confidence: thresholds.confidence }), thresholds);
    expect(exactly.escalate).toBe(false);
  });
});
