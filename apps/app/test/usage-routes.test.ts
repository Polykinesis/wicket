import { env, runInDurableObject } from "cloudflare:test";
import { newSessionId, newTenantId, newUserId, SESSION_COOKIE, signSession } from "@cf-chat/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Signup and upload with the limits in place, from the request to the point of
 * writing. Neon has no local emulation, so the repository functions are
 * replaced and record what would have been written; the counter, R2 and the
 * session are real.
 */
const written = vi.hoisted(() => ({ tenants: 0, sources: 0 }));

vi.mock("../src/api/db.ts", () => ({
  withDb: async (fn: (db: unknown) => Promise<unknown>) => fn({}),
}));
vi.mock("@cf-chat/db", () => ({
  withTenant: async (_db: unknown, _tenant: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({}),
  findUserByEmail: async (_db: unknown, email: string) =>
    email === "taken@example.com" ? { id: "existing" } : undefined,
  findTenantBySlug: async () => undefined,
  insertTenant: async (_db: unknown, tenant: object) => {
    written.tenants += 1;
    return tenant;
  },
  insertUser: async (_db: unknown, user: object) => user,
  insertMembership: async () => undefined,
  insertSource: async (_db: unknown, _tenant: unknown, source: object) => {
    written.sources += 1;
    return {
      ...source,
      status: "uploaded",
      chunkCount: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  },
  listSources: async () => [],
}));

const { api } = await import("../src/api/index.ts");

let siteverify: { success: boolean; hostname: string };

beforeEach(async () => {
  written.tenants = 0;
  written.sources = 0;
  siteverify = { success: true, hostname: "example.com" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(siteverify));
  await runInDurableObject(env.USAGE.getByName("demo"), (_instance, state) => {
    state.storage.sql.exec("DELETE FROM usage");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function signup(ip: string, email = `${crypto.randomUUID()}@example.com`) {
  return api.fetch(
    new Request("https://example.com/api/auth/signup", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({
        email,
        password: "a-long-enough-password",
        name: "Sam",
        tenantName: "Acme",
        turnstileToken: "token",
      }),
    }),
  );
}

async function upload(ip: string, filename: string, body: string, tenantId = newTenantId()) {
  const token = await signSession(
    {
      sid: newSessionId(),
      userId: newUserId(),
      tenantId,
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    env.SESSION_SECRET,
  );
  return api.fetch(
    new Request("https://example.com/api/sources", {
      method: "PUT",
      headers: {
        cookie: `${SESSION_COOKIE}=${token}`,
        "x-filename": filename,
        "content-length": String(body.length),
        "cf-connecting-ip": ip,
      },
      body,
    }),
  );
}

describe("POST /api/auth/signup", () => {
  it("creates two workspaces for a network and refuses the third", async () => {
    expect((await signup("203.0.113.7")).status).toBe(201);
    expect((await signup("203.0.113.7")).status).toBe(201);
    const third = await signup("203.0.113.7");
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ error: "rate_limited" });
    expect(written.tenants).toBe(2);
    expect((await signup("203.0.113.8")).status).toBe(201);
  });

  it("does not get a fresh allowance from another address in the same IPv6 network", async () => {
    await signup("2001:db8:1:2::1");
    await signup("2001:db8:1:2::2");
    expect((await signup("2001:db8:1:2:ffff::3")).status).toBe(429);
  });

  it("creates nothing without a solved challenge", async () => {
    siteverify = { success: false, hostname: "example.com" };
    expect((await signup("203.0.113.7")).status).toBe(403);
    // Solved, but on some other page.
    siteverify = { success: true, hostname: "evil.example.net" };
    expect((await signup("203.0.113.7")).status).toBe(403);
    expect(written.tenants).toBe(0);
  });

  it("does not count an attempt with an address that is already registered", async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await signup("203.0.113.7", "taken@example.com")).status).toBe(409);
    }
    expect((await signup("203.0.113.7")).status).toBe(201);
  });
});

describe("PUT /api/sources", () => {
  // INGEST has no binding in the pool. The route logs that and still answers
  // 201, which is its documented behaviour when the queue is unreachable.
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("stores three files for a network and refuses the fourth before storing it", async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await upload("203.0.113.7", "faq.md", "Refunds take five days.")).status).toBe(201);
    }
    const before = (await env.KNOWLEDGE.list()).objects.length;
    const fourth = await upload("203.0.113.7", "faq.md", "Refunds take five days.");
    expect(fourth.status).toBe(429);
    expect(written.sources).toBe(3);
    expect((await env.KNOWLEDGE.list()).objects).toHaveLength(before);
  });

  it("refuses a PDF and an oversized file", async () => {
    expect((await upload("203.0.113.7", "manual.pdf", "%PDF")).status).toBe(400);
    expect((await upload("203.0.113.7", "big.md", "x".repeat(1001))).status).toBe(400);
    expect(written.sources).toBe(0);
  });
});
