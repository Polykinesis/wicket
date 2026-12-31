import {
  decideEscalation,
  type EscalationDecision,
  type GenerationError,
  type Generator,
  type GeneratorMessage,
  runTurn,
  type SelfReport,
  type TokenUsage,
} from "@cf-chat/reply-loop";
import type { RetrievedChunk, Retriever } from "@cf-chat/retrieval";
import { DEFAULT_ESCALATION_THRESHOLDS, ok, type TenantId } from "@cf-chat/shared";

/**
 * Thresholds of 0, so the model answers even where production would have handed
 * off before asking it. The real thresholds are applied afterwards, to the same
 * recorded turn. They do not switch signal 3 off: a visitor who asks for a
 * person still gets no search and no model.
 */
const NO_THRESHOLDS = { retrieval: 0, confidence: 0 };

export interface EvalTurnInput {
  readonly tenantId: TenantId;
  readonly messages: readonly GeneratorMessage[];
  /** Passages recorded by an earlier search, so every model sees the same ones. */
  readonly chunks: readonly RetrievedChunk[];
  readonly pageTitle: string | null;
  readonly generator: Generator;
}

export interface EvalTurn {
  readonly modelId: string;
  /** What the model wrote, before any handoff text. Null when no model ran. */
  readonly answer: string | null;
  readonly selfReport: SelfReport | null;
  readonly generationError: GenerationError | null;
  readonly usage: TokenUsage | null;
  /** What production would have decided on this turn. */
  readonly decisionAtDefaults: EscalationDecision;
  /** Generation only. Search is timed where it runs. */
  readonly firstTextMs: number | null;
  readonly totalMs: number;
}

/** One turn through the shipped reply loop, with everything it normally hides. */
export async function runEvalTurn(input: EvalTurnInput): Promise<EvalTurn> {
  const recorded: Recorded = { ran: false, answer: "", report: null, error: null, firstText: null };
  const startedAt = Date.now();

  let settled: { decision: EscalationDecision; usage: TokenUsage | null } | null = null;
  for await (const event of runTurn({
    tenantId: input.tenantId,
    messages: input.messages,
    retriever: replay(input.chunks),
    generator: record(input.generator, recorded),
    thresholds: NO_THRESHOLDS,
    context: input.pageTitle ? { pageTitle: input.pageTitle } : undefined,
  })) {
    if (event.type === "done") {
      settled = { decision: event.summary.decision, usage: event.summary.usage };
    }
  }
  if (!settled) {
    throw new Error("runTurn ended without a summary");
  }

  const atDefaults = decideEscalation({
    message: input.messages.at(-1)?.content ?? "",
    chunks: input.chunks,
    // The loop drops a report from a stream that failed, so this does too.
    report: recorded.error ? null : recorded.report,
    thresholds: DEFAULT_ESCALATION_THRESHOLDS,
  });

  return {
    modelId: input.generator.modelId,
    answer: recorded.ran ? recorded.answer : null,
    selfReport: recorded.report,
    generationError: recorded.error,
    usage: settled.usage,
    // `decideEscalation` cannot see a confident report with no answer in front
    // of it. `runTurn` can, whatever the thresholds are.
    decisionAtDefaults: atDefaults.escalate ? atDefaults : settled.decision,
    firstTextMs: recorded.firstText === null ? null : recorded.firstText - startedAt,
    totalMs: Date.now() - startedAt,
  };
}

interface Recorded {
  ran: boolean;
  answer: string;
  report: SelfReport | null;
  error: GenerationError | null;
  firstText: number | null;
}

function replay(chunks: readonly RetrievedChunk[]): Retriever {
  return { search: async () => ok([...chunks]) };
}

/** Passes a generator through unchanged and keeps a copy of what it said. */
function record(generator: Generator, into: Recorded): Generator {
  return {
    modelId: generator.modelId,
    async stream(input) {
      into.ran = true;
      const started = await generator.stream(input);
      if (!started.ok) {
        into.error = started.error;
        return started;
      }
      return ok(
        (async function* () {
          for await (const chunk of started.value) {
            if (chunk.type === "text-delta") {
              into.firstText ??= Date.now();
              into.answer += chunk.text;
            } else if (chunk.type === "self-report") {
              into.report = chunk.report;
            } else if (chunk.type === "error") {
              into.error = chunk.error;
            }
            yield chunk;
          }
        })(),
      );
    },
  };
}
