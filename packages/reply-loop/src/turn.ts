import {
  latestUserMessage,
  type RetrievalError,
  type RetrievedChunk,
  type Retriever,
  type ScoreKind,
} from "@cf-chat/retrieval";
import { type EscalationThresholds, ok, type Result, type TenantId } from "@cf-chat/shared";
import { checkHardRules, checkSelfReport, type EscalationDecision } from "./escalation.ts";
import type { Generator, GeneratorMessage, SelfReport, TokenUsage, TurnContext } from "./types.ts";

/**
 * What one visitor turn produces, in the order it produces it.
 *
 * An event stream rather than a return value because the answer is streamed:
 * the caller forwards `text-delta` to the socket as it arrives and only sees
 * `done` once everything is settled.
 */
export type TurnEvent =
  | { readonly type: "sources"; readonly chunks: readonly RetrievedChunk[] }
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "escalation"; readonly decision: EscalationDecision }
  | { readonly type: "done"; readonly summary: TurnSummary };

/** Everything the question log and the span need, gathered as the turn runs. */
export interface TurnSummary {
  readonly question: string;
  readonly answer: string;
  readonly topScore: number | null;
  readonly scoreKind: ScoreKind | null;
  readonly chunkCount: number;
  /** What was retrieved, best first, so a bad turn can be traced to its passages. */
  readonly chunkIds: readonly string[];
  readonly confidence: number | null;
  readonly decision: EscalationDecision;
  readonly modelId: string;
  /** Null when no model ran, or it stopped before reporting. Never zero. */
  readonly usage: TokenUsage | null;
}

export interface TurnInput {
  readonly tenantId: TenantId;
  /** The recent window, oldest first, ending with the visitor's new message. */
  readonly messages: readonly GeneratorMessage[];
  readonly retriever: Retriever;
  readonly generator: Generator;
  readonly thresholds: EscalationThresholds;
  /** Where the visitor is. Goes to the generator as data; retrieval ignores it for now. */
  readonly context?: TurnContext | undefined;
}

const COULD_NOT_ANSWER: EscalationDecision = {
  escalate: true,
  signal: 2,
  rule: "no_self_report",
  reason: "The assistant could not answer just now.",
};

/**
 * A message that is only a greeting, thanks or goodbye. English only: in another
 * language it is searched like a question, and still answered. Punctuation is
 * spelled out because `\W` also matches letters outside English, which would
 * count "hello" plus a question in Chinese as a greeting.
 */
const SMALL_TALK =
  /^[\s\p{P}\p{S}]*(?:(?:hi|hiya|hello|hey|good (?:morning|afternoon|evening)|how are you|thanks|thank you|cheers|bye|goodbye)(?: (?:there|again|so much|very much|a lot|today))?(?:[\s\p{P}\p{S}]+|$))+$/iu;

/**
 * The reply loop.
 *
 * The model always gets to reply, unless the visitor asked for a person or
 * search is down. How well the passages matched is logged but decides nothing:
 * "hello" matches no document and still deserves an answer.
 */
export async function* runTurn(input: TurnInput): AsyncIterable<TurnEvent> {
  const question = latestUserMessage(input.messages);
  const modelId = input.generator.modelId;

  // Signal 3, before anything is spent. Deterministic, and not something the
  // model should get a chance to talk the visitor out of.
  const hardRule = checkHardRules(question);
  if (hardRule.escalate) {
    yield* handoff(hardRule);
    yield {
      type: "done",
      summary: {
        question,
        answer: handoffText(hardRule),
        topScore: null,
        scoreKind: null,
        chunkCount: 0,
        chunkIds: [],
        confidence: null,
        decision: hardRule,
        modelId,
        usage: null,
      },
    };
    return;
  }

  // Whatever a search for "hi" returns has nothing to do with the reply, and the
  // widget would show it as the source.
  const retrieved: Result<RetrievedChunk[], RetrievalError> = SMALL_TALK.test(question)
    ? ok([])
    : await input.retriever.search(input.tenantId, input.messages);
  if (!retrieved.ok) {
    // Retrieval failing is not the visitor's problem to solve, and the model
    // would say the content is missing when it is only out of reach. It degrades
    // into a handoff rather than a 500, which is why `Retriever` returns a
    // Result in the first place.
    const decision: EscalationDecision = {
      escalate: true,
      signal: 1,
      rule: "retrieval_failed",
      reason:
        retrieved.error.kind === "not_configured"
          ? "There is no knowledge base set up yet."
          : "The knowledge base is unavailable right now.",
    };
    yield* handoff(decision);
    yield {
      type: "done",
      summary: {
        question,
        answer: handoffText(decision),
        topScore: null,
        scoreKind: null,
        chunkCount: 0,
        chunkIds: [],
        confidence: null,
        decision,
        modelId,
        usage: null,
      },
    };
    return;
  }

  const chunks = retrieved.value;
  const chunkIds = chunks.map((chunk) => chunk.id);
  const best = chunks.reduce<RetrievedChunk | null>(
    (top, chunk) => (top && top.score >= chunk.score ? top : chunk),
    null,
  );
  const topScore = best?.score ?? null;
  const scoreKind = best?.scoreKind ?? null;
  // Emitted before the answer so a client can render citations alongside the
  // text as it streams rather than after it finishes.
  yield { type: "sources", chunks };

  const generated = await input.generator.stream({
    tenantId: input.tenantId,
    messages: input.messages,
    chunks,
    context: input.context,
  });

  if (!generated.ok) {
    const decision = COULD_NOT_ANSWER;
    yield* handoff(decision);
    yield {
      type: "done",
      summary: {
        question,
        answer: handoffText(decision),
        topScore,
        scoreKind,
        chunkCount: chunks.length,
        chunkIds,
        confidence: null,
        decision,
        modelId,
        usage: null,
      },
    };
    return;
  }

  let answer = "";
  let report: SelfReport | null = null;
  let usage: TokenUsage | null = null;
  let failed = false;
  for await (const chunk of generated.value) {
    switch (chunk.type) {
      case "text-delta":
        answer += chunk.text;
        yield { type: "text-delta", text: chunk.text };
        break;
      case "self-report":
        report = chunk.report;
        break;
      case "usage":
        usage = chunk.usage;
        break;
      case "error":
        // Mid-stream: the visitor is already reading a partial answer, so the
        // stream is not restarted. The turn is finished off as an escalation,
        // which is what a half-answer deserves.
        failed = true;
        break;
      default: {
        const exhaustive: never = chunk;
        throw new Error(`Unhandled generation chunk ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  const reported = checkSelfReport(report, input.thresholds);
  const answered = answer.trim().length > 0;
  // A half-answer is not an answer, however confident its report. Nor is a
  // confident report with no text: let through, it would be logged as a success
  // while the visitor saw nothing.
  const decision = failed || !(answered || reported.escalate) ? COULD_NOT_ANSWER : reported;
  if (decision.escalate) {
    if (answered) {
      // No canned text here: the visitor already has the model's answer. Adding a
      // second paragraph contradicting it reads worse than a quiet handoff.
      yield { type: "escalation", decision };
    } else {
      answer = handoffText(decision);
      yield* handoff(decision);
    }
  }

  yield {
    type: "done",
    summary: {
      question,
      answer,
      topScore,
      scoreKind,
      chunkCount: chunks.length,
      chunkIds,
      confidence: failed || !answered ? null : (report?.confidence ?? null),
      decision,
      modelId,
      usage,
    },
  };
}

/**
 * What the visitor sees when a turn escalates before the model ever ran. Said
 * plainly, because the alternative is silence while a human is found.
 */
function handoffText(decision: EscalationDecision): string {
  const reason = decision.escalate ? decision.reason : "";
  return `${reason} Let me pass you to someone who can help.`.trim();
}

function* handoff(decision: EscalationDecision): TurnEventGenerator {
  yield { type: "escalation", decision };
  yield { type: "text-delta", text: handoffText(decision) };
}

/**
 * Qualified as `globalThis.Generator` because this module exports its own
 * `Generator` interface, which shadows the built-in one.
 */
type TurnEventGenerator = globalThis.Generator<TurnEvent, void, unknown>;
