import { type ReactElement, useEffect, useRef, useState } from "react";
import { Composer } from "./components/Composer.tsx";
import { EmptyState } from "./components/EmptyState.tsx";
import { HandoffForm } from "./components/HandoffForm.tsx";
import { Launcher, type LauncherVariant, Panel } from "./components/Panel.tsx";
import { Preparing, type PreparingView } from "./components/Preparing.tsx";
import { ConnectionRefused, GapNotice, HandoffSent } from "./components/states.tsx";
import { TurnBlock } from "./components/TurnBlock.tsx";
import type { ConnectionView } from "./embed/connection.ts";
import type { HandoffReceipt, SubmitHandoff } from "./handoff.ts";
import { handoffRecipient, launcherLabel, scopeLine, type WidgetScope } from "./scope.ts";
import type { TurnKind, TurnView } from "./turn.ts";

export interface WidgetProps {
  readonly scope: WidgetScope;
  /** From `buildTurns(messages, status)`. */
  readonly turns: readonly TurnView[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAsk: (question: string) => void;
  /** Null while there is no way to send a question to a person. */
  readonly onSubmitHandoff: SubmitHandoff | null;
  /** Icon-only launcher for crowded host corners. Labelled by default. */
  readonly launcher?: LauncherVariant;
  /**
   * Whether a question can be sent right now. Defaults to `ready` so fixtures
   * and the preview need not say. `refused` replaces the body with a notice;
   * the other two only hold the composer and say why in its footer.
   */
  readonly connection?: ConnectionView;
  /** The host page, for the "On this page" line in the empty state. */
  readonly page?: { readonly title: string } | null;
  /**
   * `floating` (the default) opens over the page and can be closed. `inline` is
   * a fixed part of the page: always open, no launcher and no Close button.
   */
  readonly placement?: "floating" | "inline";
  /** The owner's preview only: how the content behind the chat is getting on. */
  readonly preparing?: PreparingView | null;
  /**
   * The owner's preview only: why a question cannot be sent yet. Typing still
   * works, and suggested questions are hidden because they send on click.
   */
  readonly hold?: string | null;
  /** Injected for tests and so relative dates agree with the server's clock. */
  readonly now?: Date;
}

/** The footer's "Talk to a person", independent of any turn. */
type Direct =
  | { readonly phase: "closed" }
  | { readonly phase: "open" }
  | { readonly phase: "sent"; readonly receipt: HandoffReceipt };

/**
 * The whole widget, controlled. It owns no transport and no conversation
 * state: the embed holds the chat hook, derives `turns`, and passes callbacks.
 * That keeps every state renderable from fixtures, which is how the tests and
 * any preview page drive it.
 */
export function Widget({
  scope,
  turns,
  open,
  onOpenChange,
  onAsk,
  onSubmitHandoff,
  launcher = "labelled",
  connection = "ready",
  page = null,
  placement = "floating",
  preparing = null,
  hold = null,
  now = new Date(),
}: WidgetProps): ReactElement {
  const [direct, setDirect] = useState<Direct>({ phase: "closed" });

  // Focus moves between launcher and panel only on a change the visitor made.
  // Neither takes focus on the widget's first render, whichever way it mounts:
  // a widget must not steal focus from the page it was embedded in.
  const mounted = useRef(false);
  const everOpened = useRef(open);
  useEffect(() => {
    mounted.current = true;
    if (open) {
      everOpened.current = true;
    }
  }, [open]);

  const bodyRef = useRef<HTMLDivElement>(null);
  const latestRef = useRef<HTMLDivElement>(null);
  const turnCount = turns.length;
  // On a new turn and on reopen: the body unmounts with the panel, so a
  // conversation resumed later would otherwise show its first turn.
  useEffect(() => {
    if (!open || turnCount === 0) {
      return;
    }
    scrollToLatest(bodyRef.current, latestRef.current);
  }, [open, turnCount]);

  // It opens below the conversation, which can be well out of sight.
  const directRef = useRef<HTMLDivElement>(null);
  const directOpen = direct.phase === "open";
  useEffect(() => {
    if (directOpen) {
      scrollToLatest(bodyRef.current, directRef.current);
    }
  }, [directOpen]);

  const inline = placement === "inline";
  if (!open && !inline) {
    return (
      <Launcher
        label={launcherLabel(scope)}
        variant={launcher}
        focusOnMount={everOpened.current}
        onOpen={() => onOpenChange(true)}
      />
    );
  }

  const last = turns.at(-1);
  const busy = last?.kind === "searching" || (last?.kind === "answered" && last.streaming);
  const recipient = handoffRecipient(scope);

  return (
    <Panel
      title={`Ask ${scope.tenantName}`}
      scopeLine={scopeLine(scope, now)}
      onClose={inline ? null : () => onOpenChange(false)}
      focusOnMount={mounted.current}
      bodyRef={bodyRef}
      footer={
        <Composer
          tenantName={scope.tenantName}
          busy={busy}
          connection={connection}
          hold={hold}
          onAsk={onAsk}
          onTalkToPerson={
            onSubmitHandoff
              ? () =>
                  setDirect((current) => (current.phase === "sent" ? current : { phase: "open" }))
              : null
          }
        />
      }
    >
      {connection === "refused" ? <ConnectionRefused /> : null}
      {/* "Ready to try" has done its job once a question has been asked. */}
      {preparing && (preparing.tone !== "ready" || turns.length === 0) ? (
        <Preparing view={preparing} />
      ) : null}
      {connection !== "refused" && hold === null && turns.length === 0 ? (
        <EmptyState scope={scope} page={page} onAsk={onAsk} />
      ) : null}
      {turns.map((turn, index) => (
        <TurnBlock
          // Turns are append-only and never reorder, so position is identity.
          // biome-ignore lint/suspicious/noArrayIndexKey: see above
          key={index}
          ref={index === turns.length - 1 ? latestRef : undefined}
          turn={turn}
          scope={scope}
          now={now}
          onSubmitHandoff={onSubmitHandoff}
          onAskAgain={index === turns.length - 1 ? onAsk : null}
          canAsk={!busy && connection === "ready" && hold === null}
        />
      ))}
      {direct.phase === "open" && onSubmitHandoff ? (
        <div ref={directRef}>
          <GapNotice heading={`Message ${recipient}`}>
            <HandoffForm
              defaultQuestion=""
              recipient={recipient}
              replyTime={scope.replyTime}
              cta={`Send to ${recipient}`}
              onSubmit={onSubmitHandoff}
              onSent={(receipt) => setDirect({ phase: "sent", receipt })}
            />
          </GapNotice>
        </div>
      ) : null}
      {direct.phase === "sent" ? (
        <HandoffSent receipt={direct.receipt} recipient={recipient} replyTime={scope.replyTime} />
      ) : null}
      <p className="sr-only" role="status">
        {last && !busy ? announce(last.kind, onSubmitHandoff !== null) : ""}
      </p>
    </Panel>
  );
}

/**
 * Bring the newest turn to the top of the panel body, so the visitor sees
 * their question and the answer fills in below it. Done on the scroller
 * directly rather than with `scrollIntoView`, which also aligns every
 * scrolling ancestor including the window and jumps the host page under a
 * fixed panel.
 */
function scrollToLatest(scroller: HTMLDivElement | null, latest: HTMLDivElement | null): void {
  if (!scroller || !latest) {
    return;
  }
  // Align the turn with the top of the content area, under the body's own
  // padding, not with the border where the header divider sits.
  const padding = Number.parseFloat(getComputedStyle(scroller).paddingTop) || 0;
  const top =
    latest.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top +
    scroller.scrollTop -
    padding;
  const reduceMotion =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (typeof scroller.scrollTo === "function") {
    scroller.scrollTo({ top, behavior: reduceMotion ? "auto" : "smooth" });
  } else {
    scroller.scrollTop = top;
  }
}

/**
 * What a screen reader hears when a turn settles. Streaming text is not put in
 * a live region, since reading every delta aloud is unusable; this one line
 * says the turn is done and what kind of outcome to look for. The offer of a
 * person is only made when there is a way to send to one.
 */
function announce(kind: TurnKind, canSend: boolean): string {
  const { outcome, offer } = ANNOUNCE[kind];
  return canSend && offer ? `${outcome} ${offer}` : outcome;
}

const ANNOUNCE: Readonly<Record<TurnKind, { readonly outcome: string; readonly offer?: string }>> =
  {
    searching: { outcome: "" },
    answered: { outcome: "Answer ready, with its source." },
    partial: { outcome: "Partly answered.", offer: "The rest can go to a person." },
    not_found: {
      outcome: "Not covered in the published content.",
      offer: "You can send the question to a person.",
    },
    person_requested: { outcome: "This needs a person.", offer: "You can send it to one." },
    unavailable: {
      outcome: "Search is unavailable. You can ask again.",
      offer: "You can also send the question to a person.",
    },
    failed: { outcome: "The answer did not arrive. You can ask again." },
  };
