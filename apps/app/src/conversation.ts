import { env, tracing } from "cloudflare:workers";
import { findReplySettings, type ReplySettings } from "@cf-chat/db";
import {
  ClaudeGenerator,
  type EscalationDecision,
  type Generator,
  type GeneratorMessage,
  runTurn,
  type TurnSummary,
  WorkersAIGenerator,
} from "@cf-chat/reply-loop";
import { AISearchRetriever, type RetrievedChunk } from "@cf-chat/retrieval";
import {
  CONVERSATION_HISTORY,
  type ConversationId,
  type EscalationThresholds,
  newVisitorId,
  parseConversationAgentName,
  type TenantId,
  UNKNOWN_CLIENT,
  type VisitorId,
  visitorIdSchema,
} from "@cf-chat/shared";
import { AIChatAgent } from "@cloudflare/ai-chat";
import { type Connection, type ConnectionContext, getCurrentAgent } from "agents";
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { USAGE_CLIENT_HEADER, USAGE_SESSION_HEADER, VISITOR_ID_HEADER } from "./agent-auth.ts";
import { sendAnalytics } from "./analytics.ts";
import { withDb } from "./api/db.ts";
import { claudeThroughGateway } from "./claude-client.ts";
import { readPageTitle } from "./page-context.ts";
import { resolveReplySettings } from "./reply-settings.ts";
import { boundMessages, boundRetriever } from "./reply-window.ts";
import {
  liveUsageGate,
  type ReplyCaller,
  UNAVAILABLE_MESSAGE,
  type UsageGate,
  type UsageLimits,
} from "./usage.ts";

/**
 * Persisted agent state.
 *
 * Everything here has to survive hibernation, which is why it is state rather
 * than instance fields: the object sleeps between visitor messages and loses
 * in-memory variables when it does (ADR-014). Caching the thresholds here is
 * what keeps the tenant lookup to once per conversation rather than once per
 * turn, without a field that would silently empty after a sleep.
 */
export interface ConversationState {
  readonly thresholds: EscalationThresholds | null;
  readonly tenantName: string | null;
  /**
   * Set once, on the first connection that carries one, and never from a
   * message body. See `#rememberVisitor`.
   */
  readonly visitorId: VisitorId | null;
}

/**
 * The reply loop's Durable Object.
 *
 * Deliberately thin. Every decision lives in `@cf-chat/reply-loop`, which has
 * no bindings and is tested with fixtures; this class resolves the environment,
 * runs the turn, and forwards the events onto the socket. See ADR-010 for why
 * it is exported from `app` rather than living in its own Worker.
 *
 * Hibernation is left at its default of on. `static options = { hibernate:
 * false }` is what would break it, and `AIChatAgent` calls `keepAlive()` itself
 * while streaming, so an idle open tab costs nothing and a generating one is
 * billed for exactly as long as it generates.
 */
export class Conversation extends AIChatAgent<Cloudflare.Env, ConversationState> {
  override initialState: ConversationState = {
    thresholds: null,
    tenantName: null,
    visitorId: null,
  };

  /**
   * Only this class may write agent state.
   *
   * The Agents SDK accepts a state message from any connected client and
   * replaces the whole of it. Here that would hand a visitor their own
   * escalation thresholds, a visitor id of their choosing, and `tenantName`,
   * which goes into the system prompt at whatever length they like. The widget
   * never writes state, so refusing costs nothing. Rejected here rather than by
   * marking connections read-only, because that also blocks the writes this
   * class makes while handling a visitor's message.
   */
  override validateStateChange(_next: ConversationState, source: Connection | "server"): void {
    if (source !== "server") {
      throw new Error("Conversation state is written by the server only");
    }
  }

  /**
   * The only trustworthy moment to learn who the visitor is.
   *
   * `onChatMessage` sees nothing but client-supplied data, so a visitor id taken
   * from the message body is worth exactly as much as the socket that sent it,
   * which is to say nothing once the socket is open. The upgrade request is
   * different: `app` verified the visitor token and stamped the result onto it
   * (ADR-016), overwriting anything the client tried to send under that name.
   *
   * Written to agent state rather than an instance field because the object
   * hibernates between messages and would lose a field (ADR-014).
   */
  override async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    this.#rememberVisitor(ctx.request.headers.get(VISITOR_ID_HEADER));
    // On the connection, not in agent state, because it describes this socket
    // and not the conversation: two people can have one conversation open. It
    // survives hibernation, and no client message can write to it.
    connection.setState({
      sessionKey: ctx.request.headers.get(USAGE_SESSION_HEADER) ?? UNKNOWN_CLIENT,
      clientKey: ctx.request.headers.get(USAGE_CLIENT_HEADER) ?? UNKNOWN_CLIENT,
    } satisfies ReplyCaller);
    // `AIChatAgent` sends a new socket the reply in progress but not the
    // messages before it, so a visitor who reloaded saw an empty panel while the
    // model still remembered the conversation.
    if (this.messages.length > 0) {
      connection.send(JSON.stringify({ type: CONVERSATION_HISTORY, messages: this.messages }));
    }
  }

  override async onChatMessage(_onFinish: unknown): Promise<Response> {
    // One id for the turn, minted before anything can fail, so its rows in the
    // log can be told apart from the same question asked again.
    const turn: TurnClock = { id: crypto.randomUUID(), askedAt: Date.now(), firstTextAt: null };
    // The tenant comes from the Durable Object's name, which was chosen by the
    // Worker that authenticated the request. Taking it from the message body
    // would mean taking it from the socket.
    // Decoded defensively: a caller that percent-encodes the colon would
    // otherwise create an object whose name no one can parse. The widget no
    // longer encodes it, so this is a no-op on the expected path.
    const identity = parseConversationAgentName(safeDecode(this.name));
    if (!identity) {
      // Worded without the placeholder braces on purpose: as a plain string
      // they trip the template-literal lint, and this is prose, not a template.
      return new Response(
        "Conversation names must be a tenant id and a conversation id, colon separated",
        {
          status: 400,
        },
      );
    }
    const { tenantId, conversationId } = identity;

    let usage: UsageGate;
    try {
      usage = liveUsageGate();
    } catch (cause) {
      // Answered rather than thrown, which would leave the visitor waiting on a
      // reply that never arrives.
      console.error("USAGE_LIMITS is missing or invalid, refusing to reply", cause);
      return plainReply(UNAVAILABLE_MESSAGE);
    }
    const { replies } = usage.limits;

    const bounded = boundMessages(toGeneratorMessages(this.messages), replies);
    if (!bounded.ok) {
      return plainReply(
        `That message is too long for the demo. Please keep it under ${replies.maxQuestionChars} characters.`,
      );
    }
    const messages = bounded.value;
    if (messages.length === 0) {
      return new Response("No message to answer", { status: 400 });
    }

    // Everything past this line can cost money: the search, the query rewrite
    // inside it, and the answer.
    const caller = currentCaller();
    const reserved = await usage.reply(caller);
    if (!reserved.ok) {
      return plainReply(reserved.error.message);
    }

    const { thresholds, tenantName } = await this.#settings(tenantId);
    const generator = this.#generator(replies, tenantName);
    const retriever = boundRetriever(new AISearchRetriever(env.AI_SEARCH), replies.maxSourceChars);
    const visitorId = this.#visitorId();
    const pageTitle = readPageTitle(this.messages.at(-1));

    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        const textId = crypto.randomUUID();
        let started = false;
        let summary: TurnSummary | null = null;

        await tracing.enterSpan("reply_loop.turn", async (span) => {
          span.setAttribute("tenant.id", tenantId);
          span.setAttribute("turn.id", turn.id);
          span.setAttribute("model.id", generator.modelId);

          for await (const event of runTurn({
            tenantId,
            messages,
            retriever,
            generator,
            thresholds,
            context: pageTitle ? { pageTitle } : undefined,
          })) {
            switch (event.type) {
              case "sources":
                // A data part rather than prose, so the client renders
                // citations as UI and the model cannot fabricate one.
                writer.write({
                  type: "data-sources",
                  id: crypto.randomUUID(),
                  data: { sources: event.chunks.map(toCitation) },
                });
                span.setAttribute("retrieval.k", event.chunks.length);
                break;
              case "text-delta":
                if (!started) {
                  writer.write({ type: "text-start", id: textId });
                  started = true;
                  turn.firstTextAt = Date.now();
                }
                writer.write({ type: "text-delta", id: textId, delta: event.text });
                break;
              case "escalation":
                writer.write({
                  type: "data-escalation",
                  id: crypto.randomUUID(),
                  data: toEscalationData(event.decision),
                });
                break;
              case "done":
                summary = event.summary;
                break;
              default: {
                const exhaustive: never = event;
                throw new Error(`Unhandled turn event ${JSON.stringify(exhaustive)}`);
              }
            }
          }

          if (started) {
            writer.write({ type: "text-end", id: textId });
          }
          if (summary) {
            annotate(span, summary);
          }
        });

        if (summary) {
          // Fire and forget onto the analytics queue: a Neon blip must not fail
          // a reply the visitor has already read. See architecture.md's hot path.
          await this.#record(tenantId, conversationId, visitorId, summary, {
            ...turn,
            answeredAt: Date.now(),
            isPreview: isStaff(caller),
          });
        }
      },
    });

    return createUIMessageStreamResponse({ stream });
  }

  /** Read once per conversation and cached in persisted state. */
  #settings(tenantId: TenantId): Promise<ReplySettings> {
    return resolveReplySettings(
      { thresholds: this.state?.thresholds ?? null, tenantName: this.state?.tenantName ?? null },
      () => withDb((db) => findReplySettings(db, tenantId)),
      ({ thresholds, tenantName }) => this.setState({ ...this.state, thresholds, tenantName }),
    );
  }

  /**
   * Persist the visitor id `app` verified, once.
   *
   * Ignored when absent, which is the staff path: a dashboard user opening a
   * conversation carries a session, not a visitor token. Ignored again once set,
   * because the token binds one visitor to one conversation, so a later
   * connection claiming a different visitor is either a bug or an attempt.
   */
  #rememberVisitor(header: string | null): void {
    if (!header || this.state?.visitorId) {
      return;
    }
    const parsed = visitorIdSchema.safeParse(header);
    if (parsed.success) {
      this.setState({ ...this.state, visitorId: parsed.data });
    }
  }

  /**
   * The visitor this conversation belongs to.
   *
   * Falls back to a minted id that is then persisted, so a staff-opened
   * conversation still satisfies the not-null column on `conversations` and,
   * more importantly, reports the same visitor on every turn. The previous
   * implementation minted a fresh uuid per turn whenever the body carried
   * nothing usable, which attributed the turns of one conversation to several
   * different visitors in `question_log`.
   */
  #visitorId(): VisitorId {
    const known = this.state?.visitorId;
    if (known) {
      return known;
    }
    const minted = newVisitorId();
    this.setState({ ...this.state, visitorId: minted });
    return minted;
  }

  /**
   * Model id and gateway are config, never literals (ADR-005). Both are vars in
   * `wrangler.jsonc`, so a missing one is a deploy-time mistake rather than a
   * silent fallback to something nobody chose. The id also says whose model it
   * is: those on Workers AI start with `@cf/`.
   */
  #generator(limits: UsageLimits["replies"], tenantName: string | null): Generator {
    const modelId: string = env.REPLY_MODEL_ID;
    const options = { maxOutputTokens: limits.maxOutputTokens, tenantName };
    if (modelId.startsWith("@cf/")) {
      const workersai = createWorkersAI({ binding: env.AI, gateway: { id: env.AI_GATEWAY_ID } });
      return new WorkersAIGenerator(workersai(modelId), modelId, options);
    }
    const client = claudeThroughGateway(env.AI, env.AI_GATEWAY_ID, env.ANTHROPIC_API_KEY);
    return new ClaudeGenerator(client, modelId, options);
  }

  async #record(
    tenantId: TenantId,
    conversationId: ConversationId,
    visitorId: VisitorId,
    summary: TurnSummary,
    turn: FinishedTurn,
  ): Promise<void> {
    try {
      await sendAnalytics({
        kind: "turn",
        turnId: turn.id,
        askedAt: new Date(turn.askedAt).toISOString(),
        answeredAt: new Date(turn.answeredAt).toISOString(),
        firstTextMs: turn.firstTextAt === null ? null : turn.firstTextAt - turn.askedAt,
        latencyMs: turn.answeredAt - turn.askedAt,
        isPreview: turn.isPreview,
        tenantId,
        conversationId,
        visitorId,
        question: summary.question,
        answer: summary.answer,
        topScore: summary.topScore,
        scoreKind: summary.scoreKind,
        chunkCount: summary.chunkCount,
        chunkIds: [...summary.chunkIds],
        inputTokens: summary.usage?.inputTokens ?? null,
        outputTokens: summary.usage?.outputTokens ?? null,
        confidence: summary.confidence,
        escalated: summary.decision.escalate,
        signal: summary.decision.escalate ? summary.decision.signal : null,
        rule: summary.decision.escalate ? summary.decision.rule : null,
        modelId: summary.modelId,
      });
    } catch (cause) {
      // The reply already reached the visitor. Losing the analytics row is bad,
      // but failing the turn after the fact would be worse and is not possible
      // anyway at this point in the stream.
      console.error("Could not enqueue turn analytics", { conversationId, turnId: turn.id, cause });
    }
  }
}

/** When a turn's moments happened, in epoch milliseconds. */
interface TurnClock {
  readonly id: string;
  readonly askedAt: number;
  firstTextAt: number | null;
}

interface FinishedTurn extends Readonly<TurnClock> {
  readonly answeredAt: number;
  /** The owner trying their own chat, which must not count as a visitor. */
  readonly isPreview: boolean;
}

/** `withPrincipal` names a signed-in dashboard user `user:` and a visitor `visitor:`. */
function isStaff(caller: ReplyCaller): boolean {
  return caller.sessionKey.startsWith("user:");
}

/**
 * Who the current turn is counted against.
 *
 * A turn the SDK starts by itself has no connection. It still costs money, so
 * it is counted, against the allowance shared by every caller we cannot name.
 */
function currentCaller(): ReplyCaller {
  const { connection } = getCurrentAgent();
  const state = connection?.state as Partial<ReplyCaller> | null | undefined;
  return {
    sessionKey: state?.sessionKey ?? UNKNOWN_CLIENT,
    clientKey: state?.clientKey ?? UNKNOWN_CLIENT,
  };
}

/** A fixed sentence in the shape of a reply. No search, no model, no cost. */
function plainReply(text: string): Response {
  const id = crypto.randomUUID();
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute: ({ writer }) => {
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: text });
        writer.write({ type: "text-end", id });
      },
    }),
  });
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The span attributes ADR-007 requires on every reply. */
function annotate(span: Span, summary: TurnSummary): void {
  span.setAttribute("escalation.decision", summary.decision.escalate);
  if (summary.decision.escalate) {
    span.setAttribute("escalation.signal", summary.decision.signal);
    span.setAttribute("escalation.rule", summary.decision.rule);
  }
  if (summary.topScore !== null) {
    span.setAttribute("retrieval.top_score", summary.topScore);
  }
  if (summary.scoreKind) {
    // Not in ADR-007's list. Added because it is the only way to see that a
    // tenant's reranking is off.
    span.setAttribute("retrieval.score_kind", summary.scoreKind);
  }
  if (summary.confidence !== null) {
    span.setAttribute("model.confidence", summary.confidence);
  }
}

/** Only the fields a client needs to render a citation. */
function toCitation(chunk: RetrievedChunk) {
  return {
    id: chunk.source.id,
    title: chunk.source.title,
    url: chunk.source.url,
    score: chunk.score,
  };
}

function toEscalationData(decision: EscalationDecision) {
  return decision.escalate
    ? { escalated: true, signal: decision.signal, rule: decision.rule, reason: decision.reason }
    : { escalated: false };
}

/**
 * `UIMessage` carries parts, not a string. Only text parts are of interest: the
 * data parts this agent writes are its own output and have no business being
 * fed back in as context.
 */
export function toGeneratorMessages(uiMessages: readonly UIMessage[]): GeneratorMessage[] {
  const messages: GeneratorMessage[] = [];
  for (const message of uiMessages) {
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }
    const content = message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("")
      .trim();
    if (content.length > 0) {
      messages.push({ role: message.role, content });
    }
  }
  return messages;
}
