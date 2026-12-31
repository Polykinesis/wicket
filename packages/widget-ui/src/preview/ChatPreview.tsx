import { type TenantId, unsafeTenantId } from "@cf-chat/shared/ids";
import { conversationAgentName } from "@cf-chat/shared/reply";
import { err } from "@cf-chat/shared/result";
import type { WidgetScope } from "@cf-chat/shared/widget";
import type { UIMessage } from "ai";
import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PreparingView } from "../components/Preparing.tsx";
import { brandInk } from "../embed/brand.ts";
import { adoptStyles } from "../embed/styles.ts";
import { useNow } from "../embed/useNow.ts";
import type { SubmitHandoff } from "../handoff.ts";
import { Widget } from "../Widget.tsx";
import { previewConversationId } from "./conversation.ts";
import { type PreviewChat, readHistory, usePreviewChat } from "./usePreviewChat.ts";

export interface ChatPreviewProps {
  readonly tenantId: string;
  readonly scope: WidgetScope;
  readonly brandColor?: string | undefined;
  /** The compiled stylesheet, as text. */
  readonly css: string;
  readonly preparing: PreparingView | null;
  /** Why nothing can be asked yet, or null once something can answer. */
  readonly hold: string | null;
}

/** Same answer as the embed's client: the handoff route does not exist yet. */
const submitHandoff: SubmitHandoff = async () => err({ kind: "unavailable" });

const ignoreClose = (): void => {};

/** Before there is a connection. Sending is blocked, so `ask` is never reached. */
const NOT_CONNECTED: PreviewChat = { connection: "connecting", turns: [], ask: () => {} };

/**
 * The real chat, on the owner's own dashboard, usable as soon as one file is
 * ready and explaining itself until then.
 *
 * Rendered in a shadow root like the embed, for the same reason: the widget's
 * reset and the dashboard's element styles (`button`, `form`, `label`) would
 * otherwise restyle each other. A portal rather than a second React root, so
 * the dashboard's props reach it without a mount and update protocol.
 *
 * Fills its box; the dashboard gives it a height. Pass `key={tenantId}`: the
 * conversation is chosen once, at mount.
 */
export function ChatPreview({
  tenantId,
  scope,
  brandColor,
  css,
  preparing,
  hold,
}: ChatPreviewProps): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [chat, setChat] = useState(NOT_CONNECTED);
  const now = useNow();

  useLayoutEffect(() => {
    if (!host.current) {
      return;
    }
    const shadow = host.current.shadowRoot ?? host.current.attachShadow({ mode: "open" });
    adoptStyles(shadow, css);
    const root = document.createElement("div");
    root.className = "widget-root";
    root.style.height = "100%";
    shadow.append(root);
    setContainer(root);
    return () => {
      root.remove();
    };
  }, [css]);

  useLayoutEffect(() => {
    const style = host.current?.style;
    if (!style || !brandColor) {
      return;
    }
    style.setProperty("--color-brand", brandColor);
    style.setProperty("--color-brand-ink", brandInk(brandColor));
    return () => {
      style.removeProperty("--color-brand");
      style.removeProperty("--color-brand-ink");
    };
  }, [brandColor]);

  return (
    <div ref={host} style={{ height: "100%" }}>
      {hold === null ? <Connection tenantId={unsafeTenantId(tenantId)} onChange={setChat} /> : null}
      {container
        ? createPortal(
            <Widget
              scope={scope}
              turns={chat.turns}
              open={true}
              onOpenChange={ignoreClose}
              onAsk={chat.ask}
              onSubmitHandoff={submitHandoff}
              connection={chat.connection}
              placement="inline"
              preparing={preparing}
              hold={hold}
              now={now}
            />,
            container,
          )
        : null}
    </div>
  );
}

/**
 * The live half, mounted only while something can answer: a workspace with no
 * files opens no socket and creates no Durable Object. Beside the panel rather
 * than around it, so a question typed during the wait is still there when this
 * arrives, and so the panel stays on screen while the history loads.
 */
function Connection({
  tenantId,
  onChange,
}: {
  readonly tenantId: TenantId;
  readonly onChange: (chat: PreviewChat) => void;
}): ReactElement | null {
  const [name] = useState(() => conversationAgentName(tenantId, previewConversationId(tenantId)));
  const [history, setHistory] = useState<UIMessage[] | null>(null);

  useEffect(() => {
    let live = true;
    void readHistory(name).then((messages) => {
      if (live) {
        setHistory(messages);
      }
    });
    return () => {
      live = false;
    };
  }, [name]);

  return history ? <Conversation name={name} history={history} onChange={onChange} /> : null;
}

function Conversation({
  name,
  history,
  onChange,
}: {
  readonly name: string;
  readonly history: UIMessage[];
  readonly onChange: (chat: PreviewChat) => void;
}): null {
  const chat = usePreviewChat(name, history);
  useEffect(() => onChange(chat), [chat, onChange]);
  useEffect(() => () => onChange(NOT_CONNECTED), [onChange]);
  return null;
}
