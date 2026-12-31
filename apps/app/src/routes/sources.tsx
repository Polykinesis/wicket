import { createFileRoute, Link } from "@tanstack/react-router";
import type { ChangeEvent } from "react";
import { FileAnnouncer, FileList, formatSize } from "../components/FileList.tsx";
import { TryChat } from "../components/TryChat.tsx";
import { useWorkspace } from "../components/useWorkspace.ts";
import type { FileProgress } from "../source-progress.ts";

export const Route = createFileRoute("/sources")({ component: Sources });

function Sources() {
  const workspace = useWorkspace();
  const { files, accepts, error, stale } = workspace;

  function onPick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Cleared straight away, so picking the same file again still counts.
    event.target.value = "";
    if (file) {
      workspace.upload(file);
    }
  }

  function actions(file: FileProgress) {
    switch (file.stage) {
      case "uploading":
        return null;
      case "upload_failed":
        return (
          <>
            <button
              type="button"
              className="secondary"
              aria-label={`Try uploading ${file.filename} again`}
              onClick={() => workspace.retryUpload(file.id)}
            >
              Try again
            </button>
            <button
              type="button"
              className="secondary"
              aria-label={`Dismiss ${file.filename}`}
              onClick={() => workspace.dismissUpload(file.id)}
            >
              Dismiss
            </button>
          </>
        );
      // The delete has already happened; the row is waiting for its clean-up.
      case "removing":
        return null;
      default:
        return (
          <button
            type="button"
            className="secondary"
            aria-label={`Delete ${file.filename}`}
            onClick={() => workspace.remove(file.id)}
          >
            Delete
          </button>
        );
    }
  }

  return (
    <main className="wide">
      <h1>Knowledge sources</h1>
      <p className="lede">
        The chat answers only from the files you add here.
        {accepts
          ? ` This is a shared demo, so uploads are limited to ${accepts.extensions.join(", ")} files of up to ${formatSize(accepts.maxFileBytes)}, a few a day.`
          : null}
      </p>
      <p>
        <Link to="/dashboard">Back to the dashboard</Link>
      </p>

      <div className="columns">
        <section aria-labelledby="files">
          <h2 id="files">Your files</h2>
          <label>
            Add a file
            <input type="file" accept={accepts?.extensions.join(",")} onChange={onPick} />
          </label>
          {error ? (
            <p className="error" role="alert">
              {error}
            </p>
          ) : null}
          {stale ? <p className="lede">Could not check for updates. Trying again.</p> : null}
          <FileAnnouncer files={files} />
          {files === null ? (
            stale ? null : (
              <p className="lede">Loading your files...</p>
            )
          ) : files.length === 0 ? (
            <p className="lede">
              No files yet. Once you add one, you can follow it here until the chat can answer from
              it.
            </p>
          ) : (
            <FileList files={files} actions={actions} />
          )}
        </section>

        <TryChat workspace={workspace} />
      </div>
    </main>
  );
}
