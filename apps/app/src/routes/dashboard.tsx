import { createFileRoute, Link } from "@tanstack/react-router";
import { FileAnnouncer, FileList } from "../components/FileList.tsx";
import { TryChat } from "../components/TryChat.tsx";
import { useWorkspace, type Workspace } from "../components/useWorkspace.ts";
import { allProgress, needsAttention } from "../source-progress.ts";

export const Route = createFileRoute("/dashboard")({ component: Dashboard });

function Dashboard() {
  const workspace = useWorkspace();
  const { me, error, stale } = workspace;

  if (!me) {
    return (
      <main>
        <h1>Dashboard</h1>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : (
          <p className="lede">Loading...</p>
        )}
      </main>
    );
  }

  return (
    <main className="wide">
      <h1>Dashboard</h1>
      <p className="lede">What your chat can answer from, and how new files are getting on.</p>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {stale ? <p className="lede">Could not check for updates. Trying again.</p> : null}

      <div className="columns">
        <div>
          {me.activeTenantId ? <Files workspace={workspace} /> : null}

          <h2>Workspaces</h2>
          <ul className="tenants">
            {me.tenants.map((tenant) => (
              <li key={tenant.tenantId}>
                <span>
                  {tenant.name} <span className="role">{tenant.role}</span>
                </span>
                {tenant.tenantId === me.activeTenantId ? (
                  <span className="role">active</span>
                ) : (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => workspace.switchTenant(tenant.tenantId)}
                  >
                    Switch
                  </button>
                )}
              </li>
            ))}
          </ul>

          <button type="button" className="secondary" onClick={workspace.logout}>
            Sign out
          </button>
        </div>

        {me.activeTenantId ? <TryChat workspace={workspace} /> : null}
      </div>
    </main>
  );
}

/** Files on the move, failed or just finished. The rest are a count and a link. */
function Files({ workspace }: { readonly workspace: Workspace }) {
  const { files, uploads, sources, checkedAt } = workspace;
  const shown = allProgress(
    uploads,
    sources?.filter((source) => needsAttention(source, checkedAt)) ?? [],
    checkedAt,
  );
  const ready = files?.filter((file) => file.stage === "ready").length ?? 0;

  return (
    <section aria-labelledby="files">
      <h2 id="files">Knowledge sources</h2>
      <FileAnnouncer files={files} />
      <p className="lede">{files === null ? "Loading your files..." : summary(ready)}</p>
      {shown.length > 0 ? <FileList files={shown} /> : null}
      <nav>
        <Link to="/sources">
          {files !== null && files.length === 0 ? "Add your first file" : "Add or remove files"}
        </Link>
      </nav>
    </section>
  );
}

function summary(ready: number): string {
  switch (ready) {
    case 0:
      return "The chat has no files to answer from yet.";
    case 1:
      return "The chat can answer from 1 file.";
    default:
      return `The chat can answer from ${ready} files.`;
  }
}
