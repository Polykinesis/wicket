/**
 * The entry the test pool runs. The real one, `src/server.ts`, cannot load here
 * (see `vitest.config.ts`), and the pool needs an entry that exports the
 * Durable Object classes before it can bind them.
 */
export { Conversation } from "../src/conversation.ts";
export { UsageLimiter } from "../src/usage-limiter.ts";

export default {
  fetch: () => new Response("test entry", { status: 404 }),
};
