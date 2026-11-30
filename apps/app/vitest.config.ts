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
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      singleWorker: true,
      miniflare: {
        compatibilityDate: "2026-08-22",
        compatibilityFlags: ["nodejs_compat"],
        kvNamespaces: ["KV"],
        r2Buckets: ["KNOWLEDGE"],
        bindings: {
          SESSION_SECRET: "test-secret-not-a-real-key",
          WIDGET_TOKEN_SECRET: "test-widget-secret-not-a-real-key",
          TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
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
