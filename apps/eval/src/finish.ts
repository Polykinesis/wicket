import { type LanguageModel, wrapLanguageModel } from "ai";

/**
 * Why the model stopped. Thinking counts towards the output limit, so a bad
 * answer may only be a cut-off one, and `Generator` does not say.
 */
export interface Finish {
  reason: string | null;
  reasoningTokens: number | null;
}

/** Passes an AI SDK model through unchanged and notes how it finished. */
export function noteFinish(
  model: Parameters<typeof wrapLanguageModel>[0]["model"],
  into: Finish,
): LanguageModel {
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      async wrapStream({ doStream }) {
        const { stream, ...rest } = await doStream();
        const noted = stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              if (part.type === "finish") {
                into.reason = part.finishReason.unified;
                into.reasoningTokens = part.usage.outputTokens.reasoning ?? null;
              }
              controller.enqueue(part);
            },
          }),
        );
        return { stream: noted, ...rest };
      },
    },
  });
}
