/**
 * Names and addresses the harness and the tests both need.
 *
 * One port for everything: the harness Worker tells the three hosts apart, and
 * Chromium sends every `*.localhost` name to this machine without asking DNS.
 * Not a port `pnpm dev` uses, so a run does not collide with one.
 */
export const PORT = 4311;

/**
 * The dashboard, served by the `app` Worker. Plain `localhost`, because the chat
 * client uses `wss:` for every name it does not recognise as this machine.
 */
export const APP = `http://localhost:${PORT}`;
/** The embed and its gates, served by the `widget` Worker. */
export const WIDGET = `http://widget.localhost:${PORT}`;
/** A customer's website with the embed on it. */
export const SITE = `http://site.localhost:${PORT}`;

export const SITE_KEY = "wk_00000000000000000000000000000001";
export const TENANT_ID = "33333333-3333-4333-8333-333333333333";
export const TENANT_NAME = "Northwind Rota";
export const SUGGESTED_QUESTION = "What does the Team plan cost?";

/** Cloudflare's documented test key. Its challenge never runs here. */
export const TURNSTILE_SITE_KEY = "1x00000000000000000000AA";

/** Signs cookies and tokens for the Workers this suite starts, and nothing else. */
export const LOCAL_ONLY_SESSION_SECRET = "e2e-local-only-session-secret";
export const LOCAL_ONLY_WIDGET_SECRET = "e2e-local-only-widget-secret";
