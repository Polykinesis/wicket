import widget from "widget-under-test";

/**
 * The real widget Worker, with one thing replaced: Cloudflare's answer to
 * "was this challenge solved?". Without this every run would call the live
 * siteverify endpoint. Site key, origin and signature checks all still run.
 */
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) =>
  input === SITEVERIFY ? Response.json({ success: true }) : await realFetch(input, init);

export default widget;
