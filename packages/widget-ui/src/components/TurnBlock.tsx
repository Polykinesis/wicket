import { type ReactElement, type Ref, useState } from "react";
import type { HandoffReceipt, SubmitHandoff } from "../handoff.ts";
import { handoffRecipient, type WidgetScope } from "../scope.ts";
import type { TurnView } from "../turn.ts";
import { AnswerCard } from "./AnswerCard.tsx";
import { HandoffForm } from "./HandoffForm.tsx";
import { CannotSend, GapNotice, HandoffSent, LoopLine, Question, Searching } from "./states.tsx";

/**
 * What the visitor has done with this turn's handoff. Local to the turn because
 * it is UI state about this question's form, not conversation state: the agent
 * learns about a handoff from the submit call, not from this.
 *
 * Only actions are stored, never a default derived from `turn.kind`: a turn
 * mounts as `searching` and changes kind as the stream arrives, so a default
 * captured at mount would be the wrong one by the time it matters.
 */
type Handoff =
  | { readonly phase: "untouched" }
  | { readonly phase: "opened" }
  | { readonly phase: "sent"; readonly receipt: HandoffReceipt };

export function TurnBlock({
  turn,
  scope,
  now,
  onSubmitHandoff,
  onAskAgain,
  canAsk,
  ref,
}: {
  readonly turn: TurnView;
  readonly scope: WidgetScope;
  readonly now: Date;
  /** Null when there is no way to send a question to a person yet. */
  readonly onSubmitHandoff: SubmitHandoff | null;
  /** Null on every turn but the newest: an older one has been moved on from. */
  readonly onAskAgain: ((question: string) => void) | null;
  /** Whether a question could be sent right now. */
  readonly canAsk: boolean;
  /** Set on the newest turn so the panel can scroll it into view. */
  readonly ref?: Ref<HTMLDivElement> | undefined;
}): ReactElement {
  const [handoff, setHandoff] = useState<Handoff>({ phase: "untouched" });
  const recipient = handoffRecipient(scope);

  /** A button first. The form, and the email it asks for, only once pressed. */
  const sendToPerson = (
    defaultQuestion: string,
    label = `Write to ${recipient}`,
  ): ReactElement | null => {
    if (!onSubmitHandoff) {
      return null;
    }
    switch (handoff.phase) {
      case "untouched":
        return (
          <button
            type="button"
            onClick={() => setHandoff({ phase: "opened" })}
            className={`${BUTTON} border border-line bg-surface text-brand`}
          >
            {label}
          </button>
        );
      case "opened":
        return (
          <HandoffForm
            defaultQuestion={defaultQuestion}
            recipient={recipient}
            replyTime={scope.replyTime}
            cta={`Send to ${recipient}`}
            onSubmit={onSubmitHandoff}
            onSent={(receipt) => setHandoff({ phase: "sent", receipt })}
          />
        );
      case "sent":
        return (
          <div className="mt-3">
            <HandoffSent
              receipt={handoff.receipt}
              recipient={recipient}
              replyTime={scope.replyTime}
            />
          </div>
        );
      default: {
        const exhaustive: never = handoff;
        throw new Error(`Unhandled handoff ${JSON.stringify(exhaustive)}`);
      }
    }
  };

  const askAgain = (question: string): ReactElement | null =>
    onAskAgain ? (
      <button
        type="button"
        disabled={!canAsk}
        onClick={() => onAskAgain(question)}
        className={`${BUTTON} bg-brand text-brand-ink disabled:opacity-60`}
      >
        Ask again
      </button>
    ) : null;

  return (
    <div ref={ref} className="flex flex-col gap-4">
      <Question text={turn.question} />
      {body()}
    </div>
  );

  function body(): ReactElement {
    switch (turn.kind) {
      case "searching":
        return <Searching tenantName={scope.tenantName} searched={turn.searched} />;

      case "answered":
        return (
          <AnswerCard
            text={turn.text}
            cited={turn.cited}
            searched={turn.searched}
            streaming={turn.streaming}
            now={now}
          />
        );

      case "partial":
        return (
          <>
            <AnswerCard
              text={turn.text}
              cited={turn.cited}
              searched={turn.searched}
              streaming={false}
              now={now}
            />
            <GapNotice
              heading={
                turn.uncovered
                  ? "Not covered in what was published"
                  : "This may not be the full answer"
              }
            >
              <p>
                {turn.uncovered ??
                  `The published content only partly covers this.${onSubmitHandoff ? ` ${recipient} can confirm the rest.` : ""}`}
              </p>
              {sendToPerson(
                turn.uncovered ?? turn.question,
                turn.uncovered ? `Send this part to ${recipient}` : `Check with ${recipient}`,
              )}
            </GapNotice>
          </>
        );

      case "not_found":
        return (
          <GapNotice heading={`Nothing ${scope.tenantName} has published covers this`}>
            {onSubmitHandoff ? (
              <p>Rather than guess, this can go to {recipient}.</p>
            ) : (
              <CannotSend tenantName={scope.tenantName} />
            )}
            {turn.searched.length > 0 ? (
              <p className="mt-2 text-[13px] text-ink-3">
                Looked in: {turn.searched.map((citation) => citation.title).join(", ")}
              </p>
            ) : null}
            {sendToPerson(turn.question)}
            <LoopLine tenantName={scope.tenantName} />
          </GapNotice>
        );

      case "person_requested":
        return (
          <GapNotice heading={personHeading(turn.why, recipient, onSubmitHandoff !== null)}>
            {turn.why === "sensitive" ? (
              <p>
                Questions about refunds, cancellations or legal matters go to a person rather than
                being answered automatically.
              </p>
            ) : onSubmitHandoff ? (
              <p>Leave your email and the question, and a person will reply.</p>
            ) : null}
            {onSubmitHandoff ? null : <CannotSend tenantName={scope.tenantName} />}
            {sendToPerson(turn.question)}
          </GapNotice>
        );

      case "unavailable":
        return (
          <GapNotice heading="Can't search right now">
            <p>
              Something on our side is not working.
              {onSubmitHandoff ? ` Your question can still go to ${recipient}.` : null}
            </p>
            {askAgain(turn.question)}
            {sendToPerson(turn.question)}
          </GapNotice>
        );

      case "failed":
        return (
          <GapNotice heading="That didn't come through">
            <p>No answer arrived for this question.</p>
            {askAgain(turn.question)}
            {sendToPerson(turn.question)}
          </GapNotice>
        );

      default: {
        const exhaustive: never = turn;
        throw new Error(`Unhandled turn ${JSON.stringify(exhaustive)}`);
      }
    }
  }
}

const BUTTON = "mt-3 min-h-11 w-full rounded-[10px] px-4 text-[15px] font-semibold";

function personHeading(why: "asked" | "sensitive", recipient: string, canSend: boolean): string {
  if (!canSend) {
    return why === "asked" ? "You can't reach a person from here yet" : "This one needs a person";
  }
  return why === "asked" ? `Passing you to ${recipient}` : `${recipient} handles this directly`;
}
