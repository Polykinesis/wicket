import Anthropic from "@anthropic-ai/sdk";
import {
  buildSystemPrompt,
  type GenerationChunk,
  type GenerationError,
  type GenerationInput,
  type Generator,
  parseSelfReport,
  REPORT_CONFIDENCE_TOOL,
  replyTools,
} from "@cf-chat/reply-loop";
import { ok, type Result } from "@cf-chat/shared";
import { asSchema } from "ai";
import type { Finish } from "./finish.ts";

export interface ClaudeGeneratorOptions {
  readonly tenantName: string;
  readonly maxOutputTokens: number;
  readonly finish: Finish;
}

/**
 * The challenger, behind the same seam as the model that ships: same prompt,
 * tool, schema and output limit. No thinking or effort setting is sent, so it
 * runs at the API's defaults, as the shipped model does at its provider's.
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
    const { finish, maxOutputTokens, tenantName } = this.#options;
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
      finish.reason = message.stop_reason;
      finish.reasoningTokens = message.usage.output_tokens_details?.thinking_tokens ?? null;

      // A report counts only when the model finished it: one cut off by the
      // output limit can still parse.
      const call = message.content.find(
        (block) => block.type === "tool_use" && block.name === REPORT_CONFIDENCE_TOOL,
      );
      if (call?.type === "tool_use" && message.stop_reason === "tool_use") {
        const parsed = parseSelfReport(call.input);
        yield parsed
          ? { type: "self-report", report: parsed }
          : {
              type: "error",
              error: {
                kind: "malformed_output",
                message: "The model reported its confidence in an unusable shape",
              },
            };
      }
      yield {
        type: "usage",
        usage: {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
        },
      };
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
