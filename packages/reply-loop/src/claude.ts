import Anthropic from "@anthropic-ai/sdk";
import { ok, type Result } from "@cf-chat/shared";
import { asSchema } from "ai";
import { parseSelfReport, REPORT_CONFIDENCE_TOOL, replyTools } from "./output.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { GenerationChunk, GenerationError, GenerationInput, Generator } from "./types.ts";

export interface ClaudeGeneratorOptions {
  /** Null when it could not be read. The prompt then says "this company". */
  readonly tenantName: string | null;
  readonly maxOutputTokens: number;
  /** Why the model stopped, for the evals. `Generator` does not say. */
  readonly onFinish?: (reason: string | null, reasoningTokens: number | null) => void;
}

/**
 * The generator the demo runs on. Takes a constructed client, so this package
 * needs neither a key nor a binding: `apps/app` builds one that goes through AI
 * Gateway. No thinking or effort setting is sent, so the model runs at the API's
 * defaults, which is how the evals measured it.
 */
export class ClaudeGenerator implements Generator {
  readonly modelId: string;
  readonly #client: Anthropic;
  readonly #options: ClaudeGeneratorOptions;

  constructor(client: Anthropic, modelId: string, options: ClaudeGeneratorOptions) {
    this.#client = client;
    this.modelId = modelId;
    this.#options = options;
  }

  async stream(
    input: GenerationInput,
  ): Promise<Result<AsyncIterable<GenerationChunk>, GenerationError>> {
    return ok(this.#chunks(input));
  }

  async *#chunks(input: GenerationInput): AsyncIterable<GenerationChunk> {
    const { maxOutputTokens, onFinish, tenantName } = this.#options;
    const report = replyTools[REPORT_CONFIDENCE_TOOL];
    try {
      const stream = this.#client.messages.stream({
        model: this.modelId,
        max_tokens: maxOutputTokens,
        system: buildSystemPrompt({ chunks: input.chunks, tenantName, context: input.context }),
        messages: input.messages.map(({ role, content }) => ({ role, content })),
        tools: [
          {
            name: REPORT_CONFIDENCE_TOOL,
            description: String(report.description),
            input_schema: (await asSchema(report.inputSchema)
              .jsonSchema) as Anthropic.Tool.InputSchema,
          },
        ],
      });

      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "text-delta", text: event.delta.text };
        }
      }

      const message = await stream.finalMessage();
      onFinish?.(message.stop_reason, message.usage.output_tokens_details?.thinking_tokens ?? null);

      // Arguments that do not validate count as no report: the answer in front of
      // them is still whole.
      const call = message.content.find(
        (block) => block.type === "tool_use" && block.name === REPORT_CONFIDENCE_TOOL,
      );
      const parsed = call?.type === "tool_use" ? parseSelfReport(call.input) : null;
      if (parsed) {
        yield { type: "self-report", report: parsed };
      }
      yield {
        type: "usage",
        usage: {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
        },
      };
      if (message.stop_reason === "max_tokens") {
        yield {
          type: "error",
          error: { kind: "cut_off", message: "The model reached its output limit" },
        };
      }
      if (message.stop_reason === "refusal") {
        // It can arrive part way through, with text already on screen.
        yield { type: "error", error: { kind: "cut_off", message: "The model declined" } };
      }
    } catch (cause) {
      yield { type: "error", error: toGenerationError(cause) };
    }
  }
}

function toGenerationError(cause: unknown): GenerationError {
  if (cause instanceof Anthropic.RateLimitError) {
    return { kind: "rate_limited", message: cause.message };
  }
  return { kind: "unavailable", message: cause instanceof Error ? cause.message : String(cause) };
}
