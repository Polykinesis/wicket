import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  announceChanges,
  type FileProgress,
  isMoving,
  STEPS,
  type Stage,
} from "../source-progress.ts";

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Files and what is happening to each. The same list on the dashboard and the
 * sources page, so a file reads the same wherever it is looked at; only the
 * buttons beside it differ, and the page supplies those.
 */
export function FileList({
  files,
  actions,
}: {
  readonly files: readonly FileProgress[];
  readonly actions?: (file: FileProgress) => ReactNode;
}) {
  return (
    <ul className="files">
      {files.map((file) => (
        <li key={file.id} className="file" data-stage={file.stage}>
          <div className="file-head">
            <div className="file-name">
              <strong>{file.filename}</strong>
              <span className="role">{formatSize(file.sizeBytes)}</span>
            </div>
            <span className="badge">
              {isMoving(file) ? <span className="spinner" aria-hidden="true" /> : null}
              {file.label}
            </span>
          </div>
          {file.step === null ? null : <Steps current={file.step} />}
          <p className="file-detail">{file.detail}</p>
          {file.technical ? <p className="file-technical">Reason given: {file.technical}</p> : null}
          {actions ? <div className="file-actions">{actions(file)}</div> : null}
        </li>
      ))}
    </ul>
  );
}

/** The four steps, by name, with the current one marked for eyes and for screen readers. */
function Steps({ current }: { readonly current: number }) {
  return (
    <ol className="steps" aria-label="Progress">
      {STEPS.map((name, index) => {
        const position = index + 1;
        const state = position < current ? "done" : position === current ? "current" : "todo";
        return (
          <li key={name} data-state={state} aria-current={state === "current" ? "step" : undefined}>
            {name}
            {state === "done" ? <span className="visually-hidden"> (done)</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Says each change of stage once. Always mounted, because a live region added
 * together with its text is often not read out.
 */
export function FileAnnouncer({ files }: { readonly files: readonly FileProgress[] | null }) {
  const seen = useRef<ReadonlyMap<string, Stage> | null>(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (files === null) {
      return;
    }
    const next = announceChanges(seen.current, files);
    seen.current = new Map(files.map((file) => [file.id, file.stage]));
    if (next !== "") {
      setMessage(next);
    }
  }, [files]);

  return (
    <p className="visually-hidden" role="status">
      {message}
    </p>
  );
}
