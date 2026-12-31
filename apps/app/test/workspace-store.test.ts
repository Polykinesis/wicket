import { describe, expect, it } from "vitest";
import {
  ApiError,
  type MeResponse,
  type SourceSummary,
  type SourcesResponse,
} from "../src/api-client.ts";
import { type WorkspaceApi, WorkspaceStore } from "../src/workspace-store.ts";

const ME: MeResponse = {
  userId: "user",
  activeTenantId: "t1",
  tenants: [
    { tenantId: "t1", name: "Acme", slug: "acme", plan: "free", role: "owner" },
    { tenantId: "t2", name: "Beta", slug: "beta", plan: "free", role: "owner" },
  ],
};
const ACCEPTS = { extensions: [".md"], maxFileBytes: 1000 };

const row = (id: string, status: SourceSummary["status"] = "uploaded"): SourceSummary => ({
  id,
  filename: `${id}.md`,
  contentType: "text/markdown",
  sizeBytes: 10,
  status,
  chunkCount: null,
  errorCode: null,
  errorMessage: null,
  createdAt: "2026-12-31T09:00:00Z",
  updatedAt: "2026-12-31T09:00:00Z",
});
const list = (...sources: SourceSummary[]): SourcesResponse => ({ sources, accepts: ACCEPTS });
const file = (name = "new.md") => new File(["hello"], name);
const signedOut = () => new ApiError(401, { error: "unauthorised", message: "Sign in" });

/** A promise the test settles by hand, to put answers in a chosen order. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function storeWith(overrides: Partial<WorkspaceApi> = {}) {
  return new WorkspaceStore(
    {
      me: async () => ME,
      sources: async () => list(),
      upload: async () => row("new"),
      remove: async () => {},
      switchTenant: async () => {},
      ...overrides,
    },
    () => 1_000,
  );
}

describe("uploading", () => {
  it("shows the file before the server has answered, then swaps in the real row", async () => {
    const sending = deferred<SourceSummary>();
    const store = storeWith({ upload: () => sending.promise });
    await store.open();

    const done = store.upload(file());
    expect(store.snapshot().uploads).toMatchObject([{ filename: "new.md", error: null }]);
    expect(store.snapshot().sources).toEqual([]);

    sending.resolve(row("new"));
    await done;
    expect(store.snapshot().uploads).toEqual([]);
    expect(store.snapshot().sources?.map((source) => source.id)).toEqual(["new"]);
  });

  it("does not lose a new file to a list that was read before it existed", async () => {
    const stale = deferred<SourcesResponse>();
    const answers = [Promise.resolve(list()), stale.promise, Promise.resolve(list(row("new")))];
    const store = storeWith({ sources: () => answers.shift() ?? Promise.resolve(list()) });
    await store.open();

    const refreshing = store.refresh();
    await store.upload(file());
    stale.resolve(list());
    await refreshing;

    expect(store.snapshot().sources?.map((source) => source.id)).toEqual(["new"]);
    expect(answers).toHaveLength(0);
  });

  it("keeps a refused file on screen with the reason, and can send it again", async () => {
    let attempts = 0;
    const store = storeWith({
      upload: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new ApiError(429, { error: "rate_limited", message: "Upload limit reached." });
        }
        return row("new");
      },
    });
    await store.open();
    await store.upload(file());

    const failed = store.snapshot().uploads[0];
    expect(failed?.error).toBe("Upload limit reached.");

    await store.retryUpload(failed?.id ?? "");
    expect(store.snapshot().uploads).toEqual([]);
    expect(store.snapshot().sources).toHaveLength(1);
  });

  it("explains a dropped connection rather than showing the browser's error", async () => {
    const store = storeWith({
      upload: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await store.upload(file());
    const failed = store.snapshot().uploads[0];
    expect(failed?.error).toContain("Check your connection");

    store.dismissUpload(failed?.id ?? "");
    expect(store.snapshot().uploads).toEqual([]);
  });
});

describe("checking for updates", () => {
  it("keeps the last known files when a check fails, and recovers", async () => {
    const answers = [
      async () => list(row("a")),
      async () => Promise.reject(new TypeError("Failed to fetch")),
      async () => list(row("a", "ready")),
    ];
    const store = storeWith({ sources: () => (answers.shift() ?? (async () => list()))() });
    await store.open();

    expect(await store.refresh()).toBe("failed");
    expect(store.snapshot()).toMatchObject({ stale: true, sources: [{ id: "a" }] });

    expect(await store.refresh()).toBe("ok");
    expect(store.snapshot()).toMatchObject({ stale: false, sources: [{ status: "ready" }] });
  });

  it("reports an expired session from any call", async () => {
    const reject = async () => Promise.reject(signedOut());
    expect(await storeWith({ me: reject }).open()).toBe("signed_out");
    expect(await storeWith({ sources: reject }).open()).toBe("signed_out");
    expect(await storeWith({ remove: reject }).remove("a")).toBe("signed_out");
  });

  it("treats a person with no workspace as having no files, not as an error", async () => {
    const store = storeWith({
      me: async () => ({ ...ME, activeTenantId: null }),
      sources: async () => Promise.reject(new ApiError(403, { error: "forbidden", message: "" })),
    });
    expect(await store.open()).toBe("ok");
    expect(store.snapshot()).toMatchObject({ sources: [], stale: false, error: null });
  });
});

describe("changing workspace", () => {
  it("drops answers and uploads that belong to the previous one", async () => {
    const sending = deferred<SourceSummary>();
    let active = "t1";
    const store = storeWith({
      me: async () => ({ ...ME, activeTenantId: active }),
      sources: async () => list(row(active)),
      upload: () => sending.promise,
      switchTenant: async (tenantId) => {
        active = tenantId;
      },
    });
    await store.open();
    const uploading = store.upload(file());

    await store.switchTenant("t2");
    sending.resolve(row("t1-file"));
    await uploading;

    expect(store.snapshot().me?.activeTenantId).toBe("t2");
    expect(store.snapshot().uploads).toEqual([]);
    expect(store.snapshot().sources?.map((source) => source.id)).toEqual(["t2"]);
  });

  it("forgets everything on reset", async () => {
    const store = storeWith({ sources: async () => list(row("a")) });
    await store.open();
    store.reset();
    expect(store.snapshot()).toMatchObject({ me: null, sources: null, uploads: [] });
  });
});

describe("deleting", () => {
  it("marks the file as being removed straight away", async () => {
    const store = storeWith({ sources: async () => list(row("a", "ready")) });
    await store.open();
    expect(await store.remove("a")).toBe("ok");
    expect(store.snapshot().sources).toMatchObject([{ id: "a", status: "deleting" }]);
  });
});
