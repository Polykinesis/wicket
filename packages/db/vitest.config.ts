import { defineConfig } from "vitest/config";

/**
 * Node, not workerd like the other packages. These tests are about what
 * Postgres enforces (row level security, transaction-local settings), not about
 * the Workers runtime, and the client under test is the same postgres.js
 * connection `connect()` builds in production. Hyperdrive is not in the loop:
 * it has no local emulation.
 *
 * Without TEST_DATABASE_URL the global setup does nothing and every test skips,
 * so `pnpm test` still runs on a machine with no Postgres.
 */
export default defineConfig({
  test: {
    name: "db",
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
  },
});
