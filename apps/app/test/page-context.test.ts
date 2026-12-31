import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { readPageTitle } from "../src/page-context.ts";

const user = (metadata: unknown): UIMessage => ({
  id: "m1",
  role: "user",
  parts: [{ type: "text", text: "Can I pause?" }],
  metadata,
});

describe("readPageTitle", () => {
  it("reads the title from well-formed metadata", () => {
    expect(
      readPageTitle(
        user({ page: { url: "https://acme.example.com/pricing", title: " Pricing " } }),
      ),
    ).toBe("Pricing");
  });

  it("treats an empty title as none", () => {
    expect(
      readPageTitle(user({ page: { url: "https://acme.example.com/", title: "" } })),
    ).toBeNull();
  });

  it("refuses anything that is not the contract", () => {
    for (const metadata of [
      undefined,
      null,
      {},
      { page: null },
      { page: { url: "javascript:alert(1)", title: "x" } },
      { page: { url: "https://acme.example.com/a?session=abc", title: "x" } },
      { page: { url: "https://acme.example.com/a#frag", title: "x" } },
      { page: { url: "https://acme.example.com/a", title: "x".repeat(201) } },
      { page: { url: "https://acme.example.com/a" } },
      "https://acme.example.com/a",
    ]) {
      expect(readPageTitle(user(metadata)), JSON.stringify(metadata)).toBeNull();
    }
  });

  it("ignores assistant messages and a missing message", () => {
    const assistant: UIMessage = {
      id: "a1",
      role: "assistant",
      parts: [],
      metadata: { page: { url: "https://acme.example.com/a", title: "x" } },
    };
    expect(readPageTitle(assistant)).toBeNull();
    expect(readPageTitle(undefined)).toBeNull();
  });
});
