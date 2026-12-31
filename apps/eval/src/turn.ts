import {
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
  /** What production decides on this turn, at the default thresholds. */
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
    thresholds: DEFAULT_ESCALATION_THRESHOLDS,
    context: input.pageTitle ? { pageTitle: input.pageTitle } : undefined,
  })) {
    if (event.type === "done") {
      settled = { decision: event.summary.decision, usage: event.summary.usage };
    }
  }
  if (!settled) {
    throw new Error("runTurn ended without a summary");
  }

  return {
    modelId: input.generator.modelId,
    answer: recorded.ran ? recorded.answer : null,
    selfReport: recorded.report,
    generationError: recorded.error,
    usage: settled.usage,
    decisionAtDefaults: settled.decision,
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
