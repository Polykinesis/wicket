import type { WidgetScope } from "@cf-chat/widget-ui/preview";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { apiFetch, type WidgetSettingsResponse } from "../api-client.ts";
import { previewStatus } from "../source-progress.ts";
import type { Workspace } from "./useWorkspace.ts";

/**
 * Loaded on its own, because it brings the chat SDK and the page around it
 * should not wait for that. The stylesheet comes with it, as text for the
 * preview's shadow root; the `widget-css` script builds it.
 */
const ChatPreview = lazy(async () => {
  const [{ ChatPreview: component }, { default: css }] = await Promise.all([
    import("@cf-chat/widget-ui/preview"),
    import("@cf-chat/widget-ui/styles.css?inline"),
  ]);
  return {
    default: (props: Omit<Parameters<typeof component>[0], "css">) => component({ ...props, css }),
  };
});

/** The chat visitors get, on the page where the files that feed it are managed. */
export function TryChat({ workspace }: { readonly workspace: Workspace }) {
  const { me, files, sources } = workspace;
  const tenantId = me?.activeTenantId ?? null;
  const tenantName = me?.tenants.find((tenant) => tenant.tenantId === tenantId)?.name;
  const settings = useWidgetSettings(tenantId);
  const { preparing, hold } = useMemo(() => previewStatus(files), [files]);

  const scope = useMemo<WidgetScope>(() => {
    const ready = sources?.filter((source) => source.status === "ready") ?? [];
    const updatedAt = ready
      .map((source) => source.updatedAt)
      .sort()
      .at(-1);
    return {
      tenantName: tenantName ?? "your workspace",
      documentCount: ready.length,
      ...(updatedAt ? { updatedAt } : {}),
      ...(settings?.topics?.length ? { topics: [...settings.topics] } : {}),
      ...(settings?.suggestedQuestions?.length
        ? { suggestedQuestions: [...settings.suggestedQuestions] }
        : {}),
      ...(settings?.ownerName ? { ownerName: settings.ownerName } : {}),
      ...(settings?.replyTime ? { replyTime: settings.replyTime } : {}),
    };
  }, [sources, tenantName, settings]);

  if (me && !tenantId) {
    return null;
  }

  return (
    <section aria-labelledby="try-chat" className="try-chat">
      <h2 id="try-chat">Try your chat</h2>
      <p className="lede">
        This is the chat visitors see, answering from your files. Questions you ask here count
        towards the demo's daily limit. Sending a question to a person does not work yet.
      </p>
      <div className="chat-box">
        {tenantId ? (
          <Suspense fallback={<p className="chat-loading">Loading the chat...</p>}>
            <ChatPreview
              key={tenantId}
              tenantId={tenantId}
              scope={scope}
              brandColor={settings?.brandColor ?? undefined}
              preparing={preparing}
              hold={hold}
            />
          </Suspense>
        ) : (
          <p className="chat-loading">Loading the chat...</p>
        )}
      </div>
    </section>
  );
}

/**
 * Topics, suggested questions and colour, so the preview looks like the real
 * thing. Only decoration: if it cannot be read, the preview uses the defaults
 * and still works, so a failure is logged and not shown.
 */
function useWidgetSettings(tenantId: string | null): WidgetSettingsResponse["settings"] {
  const [loaded, setLoaded] = useState<{
    readonly tenantId: string;
    readonly settings: WidgetSettingsResponse["settings"];
  } | null>(null);

  useEffect(() => {
    if (!tenantId) {
      return;
    }
    let live = true;
    apiFetch<WidgetSettingsResponse>("/api/widget").then(
      ({ settings }) => {
        if (live) {
          setLoaded({ tenantId, settings });
        }
      },
      (cause: unknown) => console.warn("Chat preview is using default settings", cause),
    );
    return () => {
      live = false;
    };
  }, [tenantId]);

  return loaded?.tenantId === tenantId ? (loaded?.settings ?? null) : null;
}
