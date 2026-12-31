/**
 * Builds the app and the embed, then runs both Workers and the harness around
 * them in one local `wrangler dev`. Playwright starts this and stops it.
 *
 * The configs are the real ones with every binding that leaves the machine
 * replaced, written to `generated/`. So a new route or flag in a
 * `wrangler.jsonc` is tested without being copied here.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { unstable_readConfig } from "wrangler";
import {
  LOCAL_ONLY_SESSION_SECRET,
  LOCAL_ONLY_WIDGET_SECRET,
  PORT,
  TURNSTILE_SITE_KEY,
} from "./env.ts";

const here = import.meta.dirname;
const root = resolve(here, "..");
const generated = join(here, "generated");
/**
 * The static files of both Workers, in one folder. `wrangler dev` (4.128) keeps
 * a single asset folder per session, so with one each, every file of the other
 * Worker is a 500. A name in both stops the run rather than hiding one.
 */
const assets = join(generated, "assets");

/** One local namespace, shared by all three Workers as the real one is by two. */
const LOCAL_KV = [{ binding: "KV", id: "e2e" }];

const env = {
  ...process.env,
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_LOG_PATH: join(generated, "logs"),
  // A registry of our own, so a `pnpm dev` running at the same time is neither
  // found by these Workers nor finds them.
  WRANGLER_REGISTRY_PATH: join(generated, "registry"),
};

build();
snapshot();
serve([
  // First is the one that gets the port.
  config("harness", harnessConfig()),
  config("widget", widgetConfig()),
  config("app", appConfig()),
]);

/** Turbo skips whatever has not changed since the last build. */
function build(): void {
  run(["exec", "turbo", "run", "build", "--filter=@cf-chat/app", "--output-logs=errors-only"]);
  run(["--filter", "@cf-chat/widget", "run", "assets"]);
}

/** Copied, so that a build during the run does not reload the Workers under test. */
function snapshot(): void {
  rmSync(generated, { recursive: true, force: true });
  mkdirSync(assets, { recursive: true });
  cpSync(join(root, "apps/app/dist/server"), join(generated, "server"), { recursive: true });
  for (const folder of ["apps/app/dist/client", "apps/widget/public"]) {
    for (const name of readdirSync(join(root, folder))) {
      const options = { recursive: true, force: false, errorOnExist: true };
      cpSync(join(root, folder, name), join(assets, name), options);
    }
  }
}

function run(args: readonly string[]): void {
  const { status } = spawnSync("pnpm", args, { cwd: root, env, stdio: "inherit" });
  if (status !== 0) {
    process.exit(status ?? 1);
  }
}

function serve(configs: readonly string[]): void {
  const args = [
    ...configs.flatMap((path) => ["--config", path]),
    ...["--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", "0"],
    ...["--persist-to", join(generated, "state")],
    // Refuses remote bindings outright, on top of there being none configured.
    "--local",
    "--show-interactive-dev-session=false",
  ];
  const wrangler = join(here, "node_modules/wrangler/bin/wrangler.js");
  // To a file: every conversation logs that it could not reach the database,
  // which is expected here and would bury the test results.
  const log = join(generated, "server.log");
  const out = openSync(log, "w");
  console.log(`Starting the Workers. Their log is ${log}`);
  const child = spawn(process.execPath, [wrangler, "dev", ...args], {
    cwd: here,
    env,
    stdio: ["ignore", out, out],
  });

  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      stopping = true;
      child.kill(signal);
    });
  }
  child.on("exit", (code) => {
    if (!stopping) {
      console.error(readFileSync(log, "utf8"));
    }
    process.exit(code ?? 1);
  });
}

function harnessConfig() {
  return {
    name: "cf-chat-e2e",
    main: join(here, "harness/index.ts"),
    compatibility_date: "2026-08-22",
    kv_namespaces: LOCAL_KV,
    services: [
      { binding: "APP", service: "cf-chat-app" },
      { binding: "WIDGET", service: "cf-chat-widget" },
    ],
  };
}

function widgetConfig() {
  const path = join(root, "apps/widget");
  const real = unstable_readConfig({ config: join(path, "wrangler.jsonc") });
  return {
    name: real.name,
    main: join(here, "harness/widget.ts"),
    alias: { "widget-under-test": join(path, "src/index.ts") },
    compatibility_date: real.compatibility_date,
    compatibility_flags: real.compatibility_flags,
    assets: { ...real.assets, directory: assets },
    kv_namespaces: LOCAL_KV,
    services: real.services,
    vars: {
      ...real.vars,
      WIDGET_TOKEN_SECRET: LOCAL_ONLY_WIDGET_SECRET,
      TURNSTILE_SECRET_KEY: "unused",
    },
  };
}

/** The built app, from the config the build wrote. */
function appConfig() {
  const server = join(generated, "server");
  const real = JSON.parse(readFileSync(join(server, "wrangler.json"), "utf8"));
  const { replies, ...limits } = real.vars.USAGE_LIMITS;
  return {
    name: real.name,
    main: join(server, real.main),
    no_bundle: true,
    rules: real.rules,
    compatibility_date: real.compatibility_date,
    compatibility_flags: real.compatibility_flags,
    assets: { ...real.assets, directory: assets },
    durable_objects: real.durable_objects,
    migrations: real.migrations,
    kv_namespaces: LOCAL_KV,
    r2_buckets: [{ binding: "KNOWLEDGE", bucket_name: "e2e" }],
    // No consumers: what they write goes to a database this suite does not have.
    queues: { producers: real.queues.producers },
    // Nothing listens on port 1, so replies use the default escalation settings.
    hyperdrive: [
      {
        binding: "HYPERDRIVE",
        id: "e2e",
        localConnectionString: "postgres://e2e:e2e@127.0.0.1:1/e2e",
      },
    ],
    services: [
      { binding: "AI", service: "cf-chat-e2e", entrypoint: "Ai" },
      { binding: "AI_SEARCH", service: "cf-chat-e2e", entrypoint: "Search" },
    ],
    vars: {
      ...real.vars,
      SESSION_SECRET: LOCAL_ONLY_SESSION_SECRET,
      WIDGET_TOKEN_SECRET: LOCAL_ONLY_WIDGET_SECRET,
      TURNSTILE_SECRET_KEY: "unused",
      ANTHROPIC_API_KEY: "unused",
      TURNSTILE_SITE_KEY,
      // Every test asks from one address, which the demo's own limits would stop.
      USAGE_LIMITS: {
        ...limits,
        replies: { ...replies, perSessionPerDay: 5000, perClientPerDay: 5000, perDay: 5000 },
      },
    },
  };
}

function config(name: string, contents: object): string {
  const path = join(generated, `${name}.json`);
  writeFileSync(path, JSON.stringify(contents, null, 2));
  return path;
}
