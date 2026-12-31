import { type BrowserContext, test as base, expect, type Page } from "@playwright/test";
import { SITE } from "../env.ts";

/** Runs in the page in place of Cloudflare's script, and passes at once. */
const TURNSTILE_SCRIPT = `window.turnstile = {
  render(container, options) { setTimeout(() => options.callback("e2e"), 50); return "e2e"; },
  remove() {},
};`;

/** Someone on a customer's website, using the chat in the corner. */
export class Visitor {
  /** How many times the visitor had to prove they are human. */
  sessionsMinted = 0;
  readonly page: Page;

  constructor(page: Page) {
    this.page = page;
    page.on("response", (response) => {
      const minted = response.request().method() === "POST" && response.ok();
      if (minted && new URL(response.url()).pathname === "/session") {
        this.sessionsMinted += 1;
      }
    });
  }

  async visit(path = "/"): Promise<void> {
    await this.page.goto(`${SITE}${path}`);
  }

  async openChat(): Promise<void> {
    await this.page.getByRole("button", { name: "Ask about pricing" }).click();
  }

  async ask(question: string): Promise<void> {
    await this.page.getByLabel("Ask a question").fill(question);
    // Enabled once the chat has connected, which `click` waits for.
    await this.page.getByRole("button", { name: "Send question" }).click();
  }

  text(text: string) {
    return this.page.getByText(text, { exact: true });
  }

  /**
   * The stub model says how many questions it was shown, so "2" proves the
   * server still had the first one when the second was asked.
   */
  answerRemembering(questions: number) {
    return this.page.getByText(`Questions remembered: ${questions}.`);
  }
}

/**
 * The visitor's connection to the server, which a test can cut. The browser is
 * told it closed, as it would be if the network went.
 */
export class Line {
  #up = true;
  #hangUp: (() => void) | null = null;

  static async on(context: BrowserContext): Promise<Line> {
    const line = new Line();
    await context.routeWebSocket(/\/chat\b/, (socket) => {
      if (!line.#up) {
        socket.close({ code: 3001 });
        return;
      }
      const server = socket.connectToServer();
      line.#hangUp = () => {
        server.close({ code: 3001 });
        socket.close({ code: 3001 });
      };
    });
    return line;
  }

  /** Cut the connection. The next attempt to connect works. */
  drop(): void {
    this.#hangUp?.();
  }

  /** Cut the connection and keep it down until `restore`. */
  cut(): void {
    this.#up = false;
    this.drop();
  }

  restore(): void {
    this.#up = true;
  }
}

export const test = base.extend<{ visitor: Visitor }>({
  visitor: async ({ page, context }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await context.route("https://challenges.cloudflare.com/**", (route) =>
      route.fulfill({ contentType: "text/javascript", body: TURNSTILE_SCRIPT }),
    );
    await use(new Visitor(page));
    expect(errors, "uncaught errors on the page").toEqual([]);
  },
});

export { expect };
