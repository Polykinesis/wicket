import { defineConfig, devices } from "@playwright/test";
import { PORT } from "./env.ts";

export default defineConfig({
  testDir: "tests",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // Mostly spent waiting for a socket or a poll, so more than the cores is fine.
  workers: 4,
  // No retries: a test that only passes the second time has found something.
  retries: 0,
  timeout: 30_000,
  // Inside the CI job's own limit, so a hung run still leaves its report.
  globalTimeout: 8 * 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: { ...devices["Desktop Chrome"], trace: "retain-on-failure" },
  webServer: {
    command: "node serve.ts",
    // A host name the harness does not know, which is how it is asked "ready?".
    url: `http://127.0.0.1:${PORT}/`,
    // Never someone else's server: it could be running an older build.
    reuseExistingServer: false,
    // The build's output. The Workers log to a file; see serve.ts.
    stdout: "pipe",
    timeout: 3 * 60_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
  },
});
