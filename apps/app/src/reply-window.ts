import type { GeneratorMessage } from "@cf-chat/reply-loop";
import type { Retriever } from "@cf-chat/retrieval";
import { err, ok, type Result } from "@cf-chat/shared";

/**
 * How much text one reply may carry.
 *
 * A daily count of replies only bounds the bill if a reply has a maximum size,
 * and the visitor controls most of it: the browser sends the whole conversation
 * with every message, so both its length and its contents are theirs to choose.
 */

export interface WindowLimits {
  readonly maxQuestionChars: number;
  readonly maxHistoryChars: number;
}

/**
 * The question, plus as much of the recent conversation as fits.
 *
 * A question that is too long is refused rather than cut, because half a
 * question gets a confident answer to something nobody asked. History is
 * dropped oldest first, in whole messages.
 */
export function boundMessages(
  messages: readonly GeneratorMessage[],
  limits: WindowLimits,
): Result<GeneratorMessage[], "question_too_long"> {
  const latest = messages.at(-1);
  if (!latest) {
    return ok([]);
  }
  if (latest.content.length > limits.maxQuestionChars) {
    return err("question_too_long");
  }

  const kept: GeneratorMessage[] = [latest];
  let remaining = limits.maxHistoryChars;
  for (const message of messages.slice(0, -1).reverse()) {
    remaining -= message.content.length;
    if (remaining < 0) {
      break;
    }
    kept.unshift(message);
  }
  return ok(kept);
}

/**
 * Caps the text a search hands to the model. The best matches come first, so
 * the cut falls on the weakest; one that straddles the limit is shortened.
 */
export function boundRetriever(retriever: Retriever, maxSourceChars: number): Retriever {
  return {
    async search(tenantId, messages, options) {
      const found = await retriever.search(tenantId, messages, options);
      if (!found.ok) {
        return found;
      }
      let remaining = maxSourceChars;
      const kept = [];
      for (const chunk of found.value) {
        if (remaining <= 0) {
          break;
        }
        kept.push({ ...chunk, content: chunk.content.slice(0, remaining) });
        remaining -= chunk.content.length;
      }
      return ok(kept);
    },
  };
}
