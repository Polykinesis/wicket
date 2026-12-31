import { pageContextSchema } from "@cf-chat/shared";
import type { UIMessage } from "ai";
import { z } from "zod";

const metadataSchema = z.object({ page: pageContextSchema }).partial();

/**
 * The title of the page the visitor was on when they asked, as the widget
 * reported it in `UIMessage.metadata.page`. Client-supplied, so parsed strictly
 * and used as data only: it goes to the prompt inside its own delimiter. The
 * address is checked and then dropped. Which page someone was reading is theirs,
 * and it does not belong in a trace.
 */
export function readPageTitle(message: UIMessage | undefined): string | null {
  if (message?.role !== "user") {
    return null;
  }
  const parsed = metadataSchema.safeParse(message.metadata);
  return parsed.success ? parsed.data.page?.title.trim() || null : null;
}
