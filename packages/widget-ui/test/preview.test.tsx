import { conversationIdSchema, unsafeTenantId } from "@cf-chat/shared/ids";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PreparingView } from "../src/components/Preparing.tsx";
import { ChatPreview } from "../src/preview/ChatPreview.tsx";
import { previewConversationId, previewStorageKey } from "../src/preview/conversation.ts";
import { type PreviewChat, readHistory } from "../src/preview/usePreviewChat.ts";
import { deriveTurn } from "../src/turn.ts";
import { Widget, type WidgetProps } from "../src/Widget.tsx";
import { assistant, NOW, SCOPE, text } from "./fixtures.ts";

const chat = vi.hoisted(() => ({
  connected: vi.fn(),
  current: { connection: "ready", turns: [], ask: vi.fn() } as PreviewChat,
}));
vi.mock("../src/preview/usePreviewChat.ts", async (original) => ({
  ...(await original<typeof import("../src/preview/usePreviewChat.ts")>()),
  usePreviewChat: (name: string, history: unknown) => {
    chat.connected(name, history);
    return chat.current;
  },
}));

beforeEach(() => {
  chat.connected.mockClear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WORKING: PreparingView = {
  tone: "working",
  heading: "Getting pricing.md ready",
  detail: "Your file is saved and waiting its turn.",
  step: { current: 2, total: 4, label: "Queued" },
};
const READY: PreparingView = { tone: "ready", heading: "Ready to try", detail: "Ask.", step: null };
const HOLD = "You can send this once a file is ready";

function renderInline(overrides: Partial<WidgetProps> = {}) {
  const props: WidgetProps = {
    scope: SCOPE,
    turns: [],
    open: false,
    onOpenChange: vi.fn(),
    onAsk: vi.fn(),
    onSubmitHandoff: vi.fn(),
    placement: "inline",
    now: NOW,
    ...overrides,
  };
  return { props, ...render(<Widget {...props} />) };
}

describe("inline placement", () => {
  it("is always open, as a region of the page with no Close button", () => {
    renderInline();
    expect(screen.getByRole("region", { name: "Ask Northwind Rota" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });
});

describe("while a file is on its way", () => {
  it("shows the stage and hides suggestions, which would send on click", () => {
    renderInline({ preparing: WORKING, hold: HOLD });
    expect(screen.getByRole("heading", { name: "Getting pricing.md ready" })).toBeTruthy();
    expect(screen.getByText("Step 2 of 4: Queued")).toBeTruthy();
    expect(screen.queryByText("Asked most often")).toBeNull();
  });

  it("keeps a question typed during the wait and sends it afterwards", () => {
    const { props, rerender } = renderInline({ preparing: WORKING, hold: HOLD });
    const input = screen.getByLabelText("Ask a question") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "What does it cost?" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onAsk).not.toHaveBeenCalled();
    expect(screen.getByText(HOLD).getAttribute("role")).toBe("status");

    rerender(<Widget {...props} preparing={READY} hold={null} />);
    expect(input.value).toBe("What does it cost?");
    fireEvent.click(screen.getByRole("button", { name: "Send question" }));
    expect(props.onAsk).toHaveBeenCalledWith("What does it cost?");
  });

  it("drops the invitation to try once there is a conversation, but not news of a file", () => {
    const turns = [deriveTurn("Hi", assistant(text("Hello.")), "ready")];
    const { props, rerender } = renderInline({ preparing: READY, turns });
    expect(screen.queryByText("Ready to try")).toBeNull();
    rerender(<Widget {...props} preparing={WORKING} />);
    expect(screen.getByText("Getting pricing.md ready")).toBeTruthy();
  });
});

describe("the embed", () => {
  it("shows none of this to visitors by default", () => {
    renderInline({ placement: "floating", open: true });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.queryByText(/Step \d of/)).toBeNull();
    expect(screen.getByText("Asked most often")).toBeTruthy();
  });
});

describe("ChatPreview", () => {
  const props = { tenantId: "t", scope: SCOPE, css: ".widget-root{}", preparing: WORKING };

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json([{ id: "m1" }])),
    );
  });

  it("renders in a shadow root and connects only when something can answer", async () => {
    const { container, rerender } = render(<ChatPreview {...props} hold={HOLD} />);
    const shadow = container.firstElementChild?.shadowRoot;
    expect(shadow?.textContent).toContain("Getting pricing.md ready");
    expect(container.textContent).not.toContain("Getting pricing.md ready");
    expect(fetch).not.toHaveBeenCalled();

    rerender(<ChatPreview {...props} preparing={READY} hold={null} />);
    expect(shadow?.textContent).toContain("Ready to try");
    await waitFor(() => expect(chat.connected).toHaveBeenCalled());
    expect(chat.connected).toHaveBeenCalledWith(expect.stringMatching(/^t:/), [{ id: "m1" }]);
  });

  it("reads the history again on every arrival, for the same conversation", async () => {
    const first = render(<ChatPreview {...props} hold={null} />);
    await waitFor(() => expect(chat.connected).toHaveBeenCalled());
    // The next page renders before the last one unmounts, as on a route change.
    vi.stubGlobal("fetch", async () => Response.json([{ id: "m1" }, { id: "m2" }]));
    render(<ChatPreview {...props} hold={null} />);
    first.unmount();
    await waitFor(() =>
      expect(chat.connected.mock.lastCall?.[1]).toEqual([{ id: "m1" }, { id: "m2" }]),
    );
    expect(new Set(chat.connected.mock.calls.map(([name]) => name)).size).toBe(1);
  });

  it("keeps a typed question across the connection, then sends it", async () => {
    const { container, rerender } = render(<ChatPreview {...props} hold={HOLD} />);
    const root =
      container.firstElementChild?.shadowRoot?.querySelector<HTMLElement>(".widget-root");
    const panel = within(root ?? document.body);
    fireEvent.change(panel.getByLabelText("Ask a question"), { target: { value: "Hello?" } });

    rerender(<ChatPreview {...props} preparing={READY} hold={null} />);
    const send = panel.getByRole("button", { name: "Send question" }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    expect(chat.current.ask).toHaveBeenCalledWith("Hello?");
  });
});

describe("readHistory", () => {
  it("reads the conversation by name, without encoding the colon", async () => {
    const fetched = vi.fn(async (_url: string) => Response.json([{ id: "m1" }]));
    vi.stubGlobal("fetch", fetched);
    expect(await readHistory("t:c")).toEqual([{ id: "m1" }]);
    expect(fetched).toHaveBeenCalledWith("/agents/conversation/t:c/get-messages");
  });

  it("falls back to an empty panel, never an error, when it cannot", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const answers = [
      async () => new Response("no", { status: 403 }),
      async () => Response.json({ not: "a list" }),
      async () => Promise.reject(new TypeError("Failed to fetch")),
    ];
    for (const answer of answers) {
      vi.stubGlobal("fetch", answer);
      expect(await readHistory("t:c")).toEqual([]);
    }
  });
});

describe("previewConversationId", () => {
  const tenant = unsafeTenantId("tenant-a");

  it("is kept for the tab, separately for each workspace", () => {
    const first = previewConversationId(tenant);
    expect(conversationIdSchema.safeParse(first).success).toBe(true);
    expect(previewConversationId(tenant)).toBe(first);
    expect(previewConversationId(unsafeTenantId("tenant-b"))).not.toBe(first);
  });

  it("replaces a stored value that is not an id, and works with storage off", () => {
    sessionStorage.setItem(previewStorageKey(tenant), "nonsense");
    expect(conversationIdSchema.safeParse(previewConversationId(tenant)).success).toBe(true);
    expect(conversationIdSchema.safeParse(previewConversationId(tenant, null)).success).toBe(true);
  });
});
