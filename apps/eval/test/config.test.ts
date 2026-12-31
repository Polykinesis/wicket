import { fileURLToPath, URL } from "node:url";
import { expect, it } from "vitest";
import { unstable_readConfig } from "wrangler";
import { z } from "zod";

function vars(path: string): unknown {
  const config = fileURLToPath(new URL(path, import.meta.url));
  return unstable_readConfig({ config }).vars;
}

it("evaluates the model and limits that ship", () => {
  const app = z
    .object({
      REPLY_MODEL_ID: z.string(),
      USAGE_LIMITS: z.object({
        replies: z.object({ maxOutputTokens: z.number(), maxSourceChars: z.number() }),
      }),
    })
    .parse(vars("../../app/wrangler.jsonc"));

  expect(vars("../wrangler.jsonc")).toMatchObject({
    REPLY_MODEL_ID: app.REPLY_MODEL_ID,
    MAX_OUTPUT_TOKENS: app.USAGE_LIMITS.replies.maxOutputTokens,
    MAX_SOURCE_CHARS: app.USAGE_LIMITS.replies.maxSourceChars,
  });
});
