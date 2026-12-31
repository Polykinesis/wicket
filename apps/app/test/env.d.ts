declare module "cloudflare:test" {
  interface ProvidedEnv {
    KV: KVNamespace;
    SESSION_SECRET: string;
    USAGE: DurableObjectNamespace<import("../src/usage-limiter.ts").UsageLimiter>;
    CONVERSATION: DurableObjectNamespace<import("../src/conversation.ts").Conversation>;
  }
}
