import { signSession } from "@cf-chat/shared";
import { test as base, expect, type Page, type Route } from "@playwright/test";
import { APP, LOCAL_ONLY_SESSION_SECRET, TENANT_ID, TENANT_NAME } from "../env.ts";

/** One row of `GET /api/sources`, as `SourceSummary` in apps/app. */
interface Source {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly status: "uploaded" | "indexing" | "ready" | "error" | "deleting";
  readonly chunkCount: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function source(
  filename: string,
  status: Source["status"],
  extra: Partial<Source> = {},
): Source {
  const now = new Date().toISOString();
  return {
    id: filename,
    filename,
    contentType: "text/markdown",
    sizeBytes: 4200,
    status,
    chunkCount: status === "ready" ? 3 : null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

/**
 * Someone signed in to the dashboard.
 *
 * The pages, the session cookie and the chat socket are real. `/api` is
 * answered here, because the real one needs Postgres and because a test has to
 * choose when a file moves on.
 */
export class Owner {
  readonly page: Page;
  /** What the server says about the workspace's files. Change it to move one on. */
  sources: readonly Source[] = [];
  /** While true, asking about files fails as a dropped request does. */
  offline = false;
  /** Set to refuse uploads, with the message to give. */
  refusal: string | null = null;
  /** Sockets the chat preview has opened. */
  sockets = 0;
  #uploadsHeld: Promise<void> = Promise.resolve();

  constructor(page: Page) {
    this.page = page;
    page.on("websocket", (socket) => {
      if (socket.url().includes("/agents/")) {
        this.sockets += 1;
      }
    });
  }

  /** Keep uploads waiting for an answer until the returned function is called. */
  holdUploads(): () => void {
    let release = (): void => {};
    this.#uploadsHeld = new Promise((resolve) => {
      release = resolve;
    });
    return () => release();
  }

  async openSources(): Promise<void> {
    await this.page.goto(`${APP}/sources`);
  }

  async upload(filename: string): Promise<void> {
    await this.page.getByLabel("Add a file").setInputFiles({
      name: filename,
      mimeType: "text/markdown",
      buffer: Buffer.from("Team plan: 12 pounds"),
    });
  }

  /** A file in the list, by where it has got to. */
  file(stage: string) {
    return this.page.locator(`.file[data-stage="${stage}"]`);
  }

  async answer(route: Route): Promise<void> {
    const request = route.request();
    const { pathname } = new URL(request.url());
    switch (`${request.method()} ${pathname}`) {
      case "GET /api/auth/me":
        return await route.fulfill({
          json: {
            userId: "owner",
            activeTenantId: TENANT_ID,
            tenants: [
              { tenantId: TENANT_ID, name: TENANT_NAME, slug: "n", plan: "free", role: "owner" },
            ],
          },
        });
      case "GET /api/widget":
        return await route.fulfill({ json: { settings: null, sites: [] } });
      case "GET /api/sources":
        return this.offline
          ? await route.abort()
          : await route.fulfill({
              json: {
                sources: this.sources,
                accepts: { extensions: [".md", ".markdown", ".txt"], maxFileBytes: 512_000 },
              },
            });
      case "PUT /api/sources": {
        await this.#uploadsHeld;
        if (this.refusal) {
          return await route.fulfill({
            status: 429,
            json: { error: "rate_limited", message: this.refusal },
          });
        }
        const row = source(request.headers()["x-filename"] ?? "", "uploaded");
        this.sources = [row, ...this.sources];
        return await route.fulfill({ status: 201, json: row });
      }
      default:
        // Nothing should fall through to the real API and its missing database.
        throw new Error(`The dashboard asked for something unexpected: ${request.url()}`);
    }
  }
}

export const test = base.extend<{ owner: Owner }>({
  owner: async ({ page, context }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const session = await signSession(
      {
        sid: crypto.randomUUID(),
        userId: crypto.randomUUID(),
        tenantId: TENANT_ID,
        exp: Math.floor(Date.now() / 1000) + 3600,
      } as Parameters<typeof signSession>[0],
      LOCAL_ONLY_SESSION_SECRET,
    );
    await context.addCookies([{ name: "cf_chat_session", value: session, url: APP }]);
    const owner = new Owner(page);
    await context.route("**/api/**", (route) => owner.answer(route));
    await use(owner);
    expect(errors, "uncaught errors on the page").toEqual([]);
  },
});

export { expect };
