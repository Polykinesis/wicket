import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { apiFetch } from "../api-client.ts";
import { allProgress, type FileProgress, isUnsettled } from "../source-progress.ts";
import {
  httpWorkspaceApi,
  type LoadOutcome,
  type WorkspaceSnapshot,
  WorkspaceStore,
} from "../workspace-store.ts";

/** Indexing normally settles in seconds, so ask often while something is moving. */
const POLL_MS = 2_000;
/** After a failed check. Slower, but it never stops: one dropped request used to end the updates. */
const RETRY_POLL_MS = 5_000;

/** One per tab. Only event handlers and effects write to it, so never the server. */
const store = new WorkspaceStore(httpWorkspaceApi);

export interface Workspace extends WorkspaceSnapshot {
  /** Uploads and saved files together, or null until the first answer. */
  readonly files: readonly FileProgress[] | null;
  readonly upload: (file: File) => void;
  readonly retryUpload: (id: string) => void;
  readonly dismissUpload: (id: string) => void;
  readonly remove: (id: string) => void;
  readonly switchTenant: (tenantId: string) => void;
  readonly logout: () => void;
}

/** The signed-in workspace, kept up to date for as long as the page is open. */
export function useWorkspace(): Workspace {
  const navigate = useNavigate();
  const snapshot = useSyncExternalStore(store.subscribe, store.snapshot, store.serverSnapshot);

  const settle = useCallback(
    async (outcome: Promise<LoadOutcome>): Promise<LoadOutcome> => {
      const result = await outcome;
      if (result === "signed_out") {
        store.reset();
        await navigate({ to: "/login" });
      }
      return result;
    },
    [navigate],
  );

  useEffect(() => {
    void settle(store.open());
  }, [settle]);

  // Poll only while the server has work left, so an idle page is quiet.
  const unsettled = snapshot.sources?.some(isUnsettled) ?? false;
  useEffect(() => {
    if (!unsettled) {
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const result = await settle(store.refresh());
      if (!stopped && result !== "signed_out") {
        timer = setTimeout(check, result === "ok" ? POLL_MS : RETRY_POLL_MS);
      }
    };
    timer = setTimeout(check, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [unsettled, settle]);

  const { uploads, sources, checkedAt } = snapshot;
  const files = useMemo(
    () =>
      sources === null && uploads.length === 0
        ? null
        : allProgress(uploads, sources ?? [], checkedAt),
    [uploads, sources, checkedAt],
  );

  return {
    ...snapshot,
    files,
    upload: (file) => void store.upload(file),
    retryUpload: (id) => void store.retryUpload(id),
    dismissUpload: (id) => store.dismissUpload(id),
    remove: (id) => void settle(store.remove(id)),
    switchTenant: (tenantId) => void settle(store.switchTenant(tenantId)),
    logout: () => {
      void apiFetch("/api/auth/logout", { method: "POST" }).then(() => {
        store.reset();
        return navigate({ to: "/login" });
      });
    },
  };
}
