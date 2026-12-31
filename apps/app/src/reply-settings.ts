import type { ReplySettings } from "@cf-chat/db";
import { DEFAULT_ESCALATION_THRESHOLDS, type EscalationThresholds } from "@cf-chat/shared";

/** What a conversation has already read, as persisted in agent state. */
export interface CachedReplySettings {
  readonly thresholds: EscalationThresholds | null;
  readonly tenantName: string | null;
}

/**
 * The tenant's thresholds and name, read once per conversation.
 *
 * Both have to be cached to count: conversations from before the name was read
 * hold thresholds alone, and would otherwise never learn it. Falls back to the
 * defaults rather than failing the turn, because an unreachable database is not
 * a reason to refuse to answer from a knowledge base that is reachable. A
 * fallback is not saved, so the next turn tries again.
 */
export async function resolveReplySettings(
  cached: CachedReplySettings,
  load: () => Promise<ReplySettings>,
  save: (settings: ReplySettings) => void,
): Promise<ReplySettings> {
  if (cached.thresholds && cached.tenantName) {
    return { thresholds: cached.thresholds, tenantName: cached.tenantName };
  }
  try {
    const loaded = await load();
    save(loaded);
    return loaded;
  } catch (cause) {
    console.error("Could not read reply settings, using defaults", cause);
    return {
      thresholds: cached.thresholds ?? DEFAULT_ESCALATION_THRESHOLDS,
      tenantName: cached.tenantName,
    };
  }
}
