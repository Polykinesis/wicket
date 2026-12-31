import {
  ApiError,
  apiFetch,
  type MeResponse,
  type SourceSummary,
  type SourcesResponse,
} from "./api-client.ts";
import type { PendingUpload } from "./source-progress.ts";

/** The calls the store makes, passed in so tests need no network. */
export interface WorkspaceApi {
  me(): Promise<MeResponse>;
  sources(): Promise<SourcesResponse>;
  upload(file: File): Promise<SourceSummary>;
  remove(id: string): Promise<void>;
  switchTenant(tenantId: string): Promise<void>;
}

export const httpWorkspaceApi: WorkspaceApi = {
  me: () => apiFetch("/api/auth/me"),
  sources: () => apiFetch("/api/sources"),
  // Raw body, not multipart: the Worker streams it straight into R2. The
  // browser sets content-length from the File itself.
  upload: (file) =>
    apiFetch("/api/sources", {
      method: "PUT",
      headers: { "x-filename": file.name, "content-type": "application/octet-stream" },
      body: file,
    }),
  remove: (id) => apiFetch(`/api/sources/${id}`, { method: "DELETE" }),
  switchTenant: (tenantId) =>
    apiFetch("/api/session/tenant", { method: "POST", body: JSON.stringify({ tenantId }) }),
};

export interface WorkspaceSnapshot {
  readonly me: MeResponse | null;
  /** Null until the first answer. */
  readonly sources: readonly SourceSummary[] | null;
  readonly accepts: SourcesResponse["accepts"] | null;
  /** Files picked in this tab that have no row on the server yet. */
  readonly uploads: readonly PendingUpload[];
  /** When `sources` was last read. What "now" means for everything derived from it. */
  readonly checkedAt: number;
  /** The last check failed, so what is on screen may be out of date. */
  readonly stale: boolean;
  /** Something the person asked for did not happen. */
  readonly error: string | null;
}

export type LoadOutcome = "ok" | "signed_out" | "failed";

const EMPTY: WorkspaceSnapshot = {
  me: null,
  sources: null,
  accepts: null,
  uploads: [],
  checkedAt: 0,
  stale: false,
  error: null,
};

/**
 * The signed-in workspace and its files, shared by every dashboard page.
 *
 * Outside React because an upload outlives the page it was started on. Someone
 * who picks a file and goes straight to the dashboard should see it there, not
 * a dashboard that has never heard of it.
 */
export class WorkspaceStore {
  readonly #api: WorkspaceApi;
  readonly #now: () => number;
  #snapshot = EMPTY;
  readonly #listeners = new Set<() => void>();
  /** Files behind `uploads`, kept so a failed one can be sent again. */
  readonly #files = new Map<string, File>();
  /** Bumped when the workspace changes. Answers from before it are dropped. */
  #generation = 0;
  /** Bumped when a file is added or removed. A list read across one is out of date. */
  #changes = 0;

  constructor(api: WorkspaceApi, now: () => number = Date.now) {
    this.#api = api;
    this.#now = now;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly snapshot = (): WorkspaceSnapshot => this.#snapshot;

  /** What the server renders. Nothing is known there, and nothing is shared between requests. */
  readonly serverSnapshot = (): WorkspaceSnapshot => EMPTY;

  /** On arriving at a page: who is signed in, and their files, at the same time. */
  async open(): Promise<LoadOutcome> {
    const generation = this.#generation;
    const sources = this.refresh();
    try {
      const me = await this.#api.me();
      if (generation !== this.#generation) {
        return "ok";
      }
      this.#set({ me });
      if (me.activeTenantId === null) {
        // No workspace, so the files request was refused, and rightly.
        await sources;
        this.#set({ sources: [], stale: false });
        return "ok";
      }
    } catch (cause) {
      return this.#failed(cause, generation, "Could not load the workspace");
    }
    return await sources;
  }

  /** Read the files again. Quiet on failure: the caller decides when to try next. */
  async refresh(): Promise<LoadOutcome> {
    const generation = this.#generation;
    const changes = this.#changes;
    try {
      const { sources, accepts } = await this.#api.sources();
      if (generation !== this.#generation) {
        return "ok";
      }
      if (changes !== this.#changes) {
        // A file was added or removed while this was in the air, so the answer
        // may predate it. Showing it would make a new upload vanish.
        return await this.refresh();
      }
      this.#set({ sources, accepts, checkedAt: this.#now(), stale: false });
      return "ok";
    } catch (cause) {
      if (generation === this.#generation) {
        this.#set({ stale: true });
      }
      return isSignedOut(cause) ? "signed_out" : "failed";
    }
  }

  /** Shows the file at once, then swaps it for the server's row. */
  async upload(file: File): Promise<void> {
    const id = crypto.randomUUID();
    this.#files.set(id, file);
    this.#set({
      error: null,
      uploads: [
        { id, filename: file.name, sizeBytes: file.size, error: null },
        ...this.#snapshot.uploads,
      ],
    });
    await this.#send(id, file);
  }

  async retryUpload(id: string): Promise<void> {
    const file = this.#files.get(id);
    if (!file) {
      return;
    }
    this.#patchUpload(id, null);
    await this.#send(id, file);
  }

  dismissUpload(id: string): void {
    this.#files.delete(id);
    this.#set({ uploads: this.#snapshot.uploads.filter((upload) => upload.id !== id) });
  }

  async remove(id: string): Promise<LoadOutcome> {
    const generation = this.#generation;
    this.#set({ error: null });
    try {
      await this.#api.remove(id);
      if (generation !== this.#generation) {
        return "ok";
      }
      this.#changes += 1;
      this.#set({
        sources:
          this.#snapshot.sources?.map((source) =>
            source.id === id ? { ...source, status: "deleting" as const } : source,
          ) ?? null,
      });
      return "ok";
    } catch (cause) {
      return this.#failed(cause, generation, "Could not delete the file");
    }
  }

  async switchTenant(tenantId: string): Promise<LoadOutcome> {
    const generation = this.#generation;
    this.#set({ error: null });
    try {
      await this.#api.switchTenant(tenantId);
    } catch (cause) {
      return this.#failed(cause, generation, "Could not switch workspace");
    }
    const { me } = this.#snapshot;
    this.reset();
    // The names are still right; only which one is active has changed.
    this.#set({ me: me && { ...me, activeTenantId: tenantId } });
    return await this.open();
  }

  /** Forget everything: signed out, or another workspace. */
  reset(): void {
    this.#generation += 1;
    this.#files.clear();
    this.#snapshot = EMPTY;
    this.#emit();
  }

  async #send(id: string, file: File): Promise<void> {
    const generation = this.#generation;
    try {
      const row = await this.#api.upload(file);
      if (generation !== this.#generation) {
        return;
      }
      this.#changes += 1;
      this.#files.delete(id);
      this.#set({
        uploads: this.#snapshot.uploads.filter((upload) => upload.id !== id),
        sources: [row, ...(this.#snapshot.sources ?? [])],
        checkedAt: this.#now(),
      });
    } catch (cause) {
      if (generation === this.#generation) {
        this.#patchUpload(
          id,
          cause instanceof ApiError
            ? cause.message
            : "The upload did not get through. Check your connection and try again.",
        );
      }
    }
  }

  #patchUpload(id: string, error: string | null): void {
    this.#set({
      uploads: this.#snapshot.uploads.map((upload) =>
        upload.id === id ? { ...upload, error } : upload,
      ),
    });
  }

  #failed(cause: unknown, generation: number, fallback: string): LoadOutcome {
    if (isSignedOut(cause)) {
      return "signed_out";
    }
    if (generation === this.#generation) {
      this.#set({ error: cause instanceof ApiError ? cause.message : fallback });
    }
    return "failed";
  }

  #set(change: Partial<WorkspaceSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

function isSignedOut(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 401;
}
