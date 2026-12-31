import { INDEX_CHECK_DELAY_SECONDS, MAX_INDEX_CHECKS } from "@cf-chat/shared/sources";
import type { PreparingView } from "@cf-chat/widget-ui/preview";
import type { SourceSummary } from "./api-client.ts";

/**
 * What a file is doing, in words the person who uploaded it can use.
 *
 * Every page that shows a file reads it from here, so the dashboard, the
 * sources page and the chat preview cannot tell three different stories about
 * the same upload. Pure: the time is passed in, and nothing is fetched.
 */

/** A file the browser is still sending, or failed to send. It has no row yet. */
export interface PendingUpload {
  readonly id: string;
  readonly filename: string;
  readonly sizeBytes: number;
  /** Set when the upload was refused or the connection dropped. */
  readonly error: string | null;
}

export type Stage =
  | "uploading"
  | "upload_failed"
  | "queued"
  | "retrying"
  | "indexing"
  | "ready"
  | "failed"
  | "removing";

export interface FileProgress {
  readonly id: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly stage: Stage;
  /** A word or two: "Queued". */
  readonly label: string;
  /** What is happening, how long it takes and whether anything is needed. */
  readonly detail: string;
  /** The raw error, when it says something `detail` does not. */
  readonly technical: string | null;
  /** 1 to `STEPS.length`, or null when the file is not on its way in. */
  readonly step: number | null;
}

/** The four things that happen to a file, in order. */
export const STEPS = ["Upload", "Queue", "Read", "Ready"] as const;

/** Past this, "a few seconds" has stopped being true and the copy says so. */
export const SLOW_AFTER_MS = 60_000;

/** How long a finished file stays on the dashboard, so its owner sees it land. */
export const RECENTLY_READY_MS = 10 * 60_000;

/** The consumer calls a file failed after this long, so the copy can promise it. */
const MAX_MINUTES = Math.round((INDEX_CHECK_DELAY_SECONDS * MAX_INDEX_CHECKS) / 60);

const MOVING: ReadonlySet<Stage> = new Set(["uploading", "queued", "retrying", "indexing"]);

/** On its way to being answerable. A file being removed is moving, but not towards that. */
export function isMoving(file: FileProgress): boolean {
  return MOVING.has(file.stage);
}

/** Whether the server still has work to do on this row, so the page should keep asking. */
export function isUnsettled(source: SourceSummary): boolean {
  return source.status !== "ready" && source.status !== "error";
}

export function uploadProgress(upload: PendingUpload): FileProgress {
  const { id, filename, sizeBytes, error } = upload;
  const file = { id, filename, sizeBytes, technical: null };
  return error === null
    ? {
        ...file,
        stage: "uploading",
        label: "Uploading",
        detail: "Sending the file. Keep this tab open until it finishes.",
        step: 1,
      }
    : { ...file, stage: "upload_failed", label: "Not uploaded", detail: error, step: null };
}

export function sourceProgress(source: SourceSummary, now: number): FileProgress {
  const { id, filename, sizeBytes, status, errorCode, errorMessage } = source;
  const file = { id, filename, sizeBytes, technical: null };
  const slow = now - Date.parse(source.createdAt) > SLOW_AFTER_MS;

  switch (status) {
    case "uploaded":
      // A failed attempt goes back to `uploaded` with the reason still on the
      // row. Calling that "Queued" hid the fact that anything had gone wrong.
      if (errorCode === "retrying") {
        return {
          ...file,
          stage: "retrying",
          label: "Trying again",
          detail:
            "The last attempt did not work, so it is being tried again. You do not need to do anything.",
          technical: errorMessage,
          step: 2,
        };
      }
      return {
        ...file,
        stage: "queued",
        label: "Queued",
        detail: slow
          ? "Your file is saved, but it has waited longer than usual. If this does not change in a few minutes, delete it and upload it again."
          : "Your file is saved and waiting its turn, usually for a few seconds. You can leave this page.",
        step: 2,
      };
    case "indexing":
      return {
        ...file,
        stage: "indexing",
        label: "Reading",
        detail: slow
          ? `Still reading. Some files take up to ${MAX_MINUTES} minutes. You can leave this page and come back.`
          : "Reading the file and splitting it into short passages the chat can search. This usually takes less than a minute. You can leave this page.",
        step: 3,
      };
    case "ready":
      return {
        ...file,
        stage: "ready",
        label: "Ready",
        detail: `The chat can answer from this file${passages(source.chunkCount)}.`,
        step: null,
      };
    case "error":
      return {
        ...file,
        stage: "failed",
        label: "Not added",
        ...explainFailure(errorCode, errorMessage),
        step: null,
      };
    case "deleting":
      return {
        ...file,
        stage: "removing",
        label: "Removing",
        detail: "The chat is being told to forget this file.",
        step: null,
      };
    default: {
      // A new status must be explained here rather than rendered raw.
      const never: never = status;
      throw new Error(`Unhandled source status ${String(never)}`);
    }
  }
}

/** Uploads first: they are the newest thing the person did. */
export function allProgress(
  uploads: readonly PendingUpload[],
  sources: readonly SourceSummary[],
  now: number,
): FileProgress[] {
  return [...uploads.map(uploadProgress), ...sources.map((source) => sourceProgress(source, now))];
}

/**
 * The files worth showing on the dashboard: moving, failed, or just landed.
 * Everything that has been ready for a while is a count, not a list.
 */
export function needsAttention(source: SourceSummary, now: number): boolean {
  if (source.status === "deleting") {
    return false;
  }
  return source.status !== "ready" || now - Date.parse(source.updatedAt) < RECENTLY_READY_MS;
}

export interface PreviewStatus {
  readonly preparing: PreparingView | null;
  /** Why a question cannot be sent, or null when one can. */
  readonly hold: string | null;
}

/**
 * What the chat preview says about itself. One ready file is enough to answer
 * from, so a second one on its way in is news and not a reason to wait.
 */
export function previewStatus(files: readonly FileProgress[] | null): PreviewStatus {
  if (files === null) {
    return {
      preparing: {
        tone: "working",
        heading: "Checking your files",
        detail: "Finding out what this chat can answer from.",
        step: null,
      },
      hold: "Checking your files",
    };
  }

  const moving = files.filter(isMoving);
  // The one furthest along is the one that will change something soonest.
  const lead = moving.reduce<FileProgress | null>(
    (best, file) => ((file.step ?? 0) > (best?.step ?? 0) ? file : best),
    null,
  );
  const readyCount = files.filter((file) => file.stage === "ready").length;

  if (lead) {
    const what = moving.length === 1 ? lead.filename : `${moving.length} files`;
    const step = { current: lead.step ?? 1, total: STEPS.length, label: lead.label };
    return readyCount > 0
      ? {
          preparing: {
            tone: "working",
            heading: `Adding ${what}`,
            detail:
              "You can ask questions now. Answers come from your other files until it is ready.",
            step,
          },
          hold: null,
        }
      : {
          preparing: {
            tone: "working",
            heading: `Getting ${what} ready`,
            detail: `${lead.detail} You can type a question now and send it as soon as a file is ready.`,
            step,
          },
          hold: "You can send this once a file is ready",
        };
  }

  if (readyCount > 0) {
    return {
      preparing: {
        tone: "ready",
        heading: "Ready to try",
        detail:
          readyCount === 1
            ? "Ask something your file answers. If it is not in there, the chat says so instead of guessing."
            : `Ask something one of your ${readyCount} files answers. If it is not in there, the chat says so instead of guessing.`,
        step: null,
      },
      hold: null,
    };
  }

  const failed = files.find((file) => file.stage === "failed" || file.stage === "upload_failed");
  if (failed) {
    return {
      preparing: {
        tone: "problem",
        heading: `${failed.filename} was not added`,
        detail: failed.detail,
        step: null,
      },
      hold: "Add a file before asking a question",
    };
  }

  return {
    preparing: {
      tone: "empty",
      heading: "Nothing to answer from yet",
      detail: "Add a file and this chat starts answering from it, usually within a minute.",
      step: null,
    },
    hold: "Add a file before asking a question",
  };
}

/**
 * What a screen reader should hear: only the files whose stage changed since
 * last time. Reading the whole list out on every change would bury the news,
 * and on arrival (`previous` is null) nothing has changed yet.
 */
export function announceChanges(
  previous: ReadonlyMap<string, Stage> | null,
  files: readonly FileProgress[],
): string {
  if (previous === null) {
    return "";
  }
  return files
    .filter((file) => previous.get(file.id) !== file.stage)
    .map((file) => `${file.filename}: ${file.label}.`)
    .join(" ");
}

function passages(count: number | null): string {
  if (count === null) {
    return "";
  }
  return count === 1 ? ", stored as 1 passage" : `, stored as ${count} passages`;
}

/**
 * The index reports failures as codes and the row keeps its raw text. Neither
 * tells anyone what to do, so each code the consumer writes gets a cause and a
 * next step. Codes: `ingest.ts` and `classify` in `packages/retrieval`.
 */
function explainFailure(
  code: string | null,
  message: string | null,
): { readonly detail: string; readonly technical: string | null } {
  switch (code) {
    case "demo_limit":
      // Written for the reader already, by `usage.ts`.
      return { detail: message ?? "The demo has reached its limit for today.", technical: null };
    case "too_large":
      return {
        detail:
          "There is too much text in this file. Split it into smaller files and upload them separately.",
        technical: null,
      };
    case "unsupported_type":
    case "conversion_failed":
      return {
        detail:
          "This file could not be turned into text. Save it as a plain text file and upload that instead.",
        technical: message,
      };
    case "unreadable":
      return {
        detail:
          "This file is damaged or protected by a password. Save a new copy without a password and upload that.",
        technical: null,
      };
    case "empty":
      return {
        detail: "There was no text in this file. Check that it is not blank, then upload it again.",
        technical: null,
      };
    case "index_timeout":
    case "processing_timeout":
      return {
        detail: "This file took too long to read. Delete it and upload it again.",
        technical: null,
      };
    default:
      return {
        detail:
          "Something went wrong while reading this file. Delete it and upload it again. If it keeps happening, try a smaller file.",
        technical: message,
      };
  }
}
