import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

/**
 * Bindings are declared here rather than read from wrangler.jsonc, for two
 * reasons. `main` (./src/server.ts) imports TanStack Start's server handler,
 * which resolves modules such as `#tanstack-start-server-fn-resolver` that only
 * the framework's Vite plugin provides, so the test pool cannot load it as an
 * entry. And the config declares Workers AI, AI Search and Hyperdrive, none of
 * which run locally. Tests import modules directly and get only the bindings
 * below. Tests that need Postgres live in packages/db, guarded on
 * TEST_DATABASE_URL.
 *
 * `main` is a test entry that exports only the Durable Object classes, so the
 * usage counter and the reply loop run against real SQLite storage. AI Search
 * stays undeclared and AI is a stub that refuses, so a test that gets past the
 * limits fails there and cannot spend anything.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      singleWorker: true,
      main: "./test/worker.ts",
      miniflare: {
        compatibilityDate: "2026-08-22",
        compatibilityFlags: ["nodejs_compat"],
        kvNamespaces: ["KV"],
        r2Buckets: ["KNOWLEDGE"],
        // Present because the model provider checks for a binding up front.
        serviceBindings: { AI: () => new Response("No model in tests", { status: 503 }) },
        durableObjects: {
          CONVERSATION: { className: "Conversation", useSQLite: true },
          USAGE: { className: "UsageLimiter", useSQLite: true },
        },
        bindings: {
          SESSION_SECRET: "test-secret-not-a-real-key",
          WIDGET_TOKEN_SECRET: "test-widget-secret-not-a-real-key",
          TURNSTILE_SITE_KEY: "0x-public-site-key",
          TURNSTILE_SECRET_KEY: "test-turnstile-secret-not-a-real-key",
          AI_GATEWAY_ID: "default",
          REPLY_MODEL_ID: "test-model",
          USAGE_LIMITS: {
            signups: { perClientPerDay: 2, perDay: 5 },
            uploads: {
              perClientPerDay: 3,
              perWorkspacePerDay: 3,
              extensions: [".md", ".txt"],
              maxFileBytes: 1000,
            },
            indexing: { bytesPerDay: 2000, bytesPerMonth: 5000 },
            replies: {
              perSessionPerDay: 2,
              perClientPerDay: 3,
              perDay: 5,
              maxQuestionChars: 100,
              maxHistoryChars: 200,
              maxSourceChars: 400,
              maxOutputTokens: 50,
            },
          },
        },
      },
    }),
  ],
  test: {
    name: "app",
    include: ["test/**/*.test.ts"],
    // AI Search and Hyperdrive have no local emulation, so neither is declared
    // here: the ingest consumer takes its dependencies as arguments and tests
    // supply FixtureIndexer and a stub database. R2 is emulated, so the
    // consumer reads real objects.
  },
});
