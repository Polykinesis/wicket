import {
  type ConversationId,
  conversationIdSchema,
  newConversationId,
  type TenantId,
} from "@cf-chat/shared/ids";

/**
 * Which conversation the owner's preview is having.
 *
 * Kept in `sessionStorage` per workspace, so moving between the dashboard and
 * the sources page, or reloading, carries on the same conversation instead of
 * starting an empty one each time. Tab-scoped for the reasons in
 * `embed/session.ts`. Unlike a visitor's session there is no token to store:
 * the dashboard cookie is what authorises the socket.
 */
export const previewStorageKey = (tenantId: TenantId): string => `cfchat-preview:${tenantId}`;

export function previewConversationId(
  tenantId: TenantId,
  storage: Storage | null = defaultStorage(),
): ConversationId {
  const key = previewStorageKey(tenantId);
  try {
    const stored = conversationIdSchema.safeParse(storage?.getItem(key));
    if (stored.success) {
      return stored.data;
    }
  } catch {
    // Storage is off. The conversation then lasts as long as the page does.
  }
  const minted = newConversationId();
  try {
    storage?.setItem(key, minted);
  } catch {
    // As above.
  }
  return minted;
}

function defaultStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    // Reading the global itself throws when storage is disabled.
    return null;
  }
}
