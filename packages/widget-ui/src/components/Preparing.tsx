import { type ReactElement, useId } from "react";
import { CheckIcon } from "../icons.tsx";

/**
 * What the owner's preview says about the content behind the chat: a file on
 * its way in, nothing to answer from yet, or ready to try.
 *
 * The words come from the dashboard, which knows about uploads. The widget only
 * knows how to show them, so the embed on a customer's site never imports any
 * of this vocabulary and never passes this prop: visitors do not see it.
 */
export interface PreparingView {
  readonly tone: "working" | "ready" | "problem" | "empty";
  readonly heading: string;
  readonly detail: string;
  /** Where the file has got to. Null when there is no file moving. */
  readonly step: {
    readonly current: number;
    readonly total: number;
    readonly label: string;
  } | null;
}

/**
 * Not a live region. The dashboard page around the preview already announces
 * each stage once, and two regions saying the same thing talk over each other.
 */
export function Preparing({ view }: { readonly view: PreparingView }): ReactElement {
  const id = useId();
  return (
    <section aria-labelledby={id} className={`rounded-xl border p-3.5 ${BOX[view.tone]}`}>
      <h3 id={id} className="flex items-start gap-2.5 text-[15px] leading-snug font-semibold">
        <Mark tone={view.tone} />
        <span className="min-w-0 wrap-anywhere">{view.heading}</span>
      </h3>
      <p className="mt-1.5 text-sm leading-normal text-ink-2">{view.detail}</p>
      {view.step ? (
        <div className="mt-3">
          <p className="text-[13px] text-ink-2">
            Step {view.step.current} of {view.step.total}: {view.step.label}
          </p>
          <div aria-hidden="true" className="mt-1.5 flex gap-1">
            {Array.from({ length: view.step.total }, (_, index) => (
              <span
                // The segments are positions and nothing else.
                // biome-ignore lint/suspicious/noArrayIndexKey: see above
                key={index}
                className={`h-1 flex-1 rounded-full ${index < (view.step?.current ?? 0) ? "bg-brand" : "bg-line"}`}
              />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

const BOX: Readonly<Record<PreparingView["tone"], string>> = {
  working: "border-line bg-surface-2",
  ready: "border-line bg-surface-2",
  problem: "border-dashed border-gap-line bg-gap",
  empty: "border-dashed border-gap-line bg-gap",
};

function Mark({ tone }: { readonly tone: PreparingView["tone"] }): ReactElement | null {
  switch (tone) {
    case "working":
      return (
        <span
          aria-hidden="true"
          className="mt-px size-[18px] shrink-0 rounded-full border-2 border-brand border-t-transparent motion-safe:animate-spin"
        />
      );
    case "ready":
      return (
        <span className="mt-px grid size-[18px] shrink-0 place-items-center rounded-full bg-brand-soft text-ok">
          <CheckIcon />
        </span>
      );
    case "problem":
    case "empty":
      return null;
    default: {
      const exhaustive: never = tone;
      throw new Error(`Unhandled tone ${String(exhaustive)}`);
    }
  }
}
