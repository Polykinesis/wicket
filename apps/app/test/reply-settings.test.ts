import type { ReplySettings } from "@cf-chat/db";
import { DEFAULT_ESCALATION_THRESHOLDS } from "@cf-chat/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveReplySettings } from "../src/reply-settings.ts";

const thresholds = { retrieval: 0.5, confidence: 0.7 };
const loaded: ReplySettings = { thresholds, tenantName: "Acme" };

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("resolveReplySettings", () => {
  it("reads and saves both on a conversation's first turn", async () => {
    const save = vi.fn();
    const cached = { thresholds: null, tenantName: null };
    expect(await resolveReplySettings(cached, async () => loaded, save)).toEqual(loaded);
    expect(save).toHaveBeenCalledWith(loaded);
  });

  it("does not read again once both are cached", async () => {
    const load = vi.fn(async () => loaded);
    const cached = { thresholds, tenantName: "Cached" };
    expect(await resolveReplySettings(cached, load, vi.fn())).toEqual(cached);
    expect(load).not.toHaveBeenCalled();
  });

  it("reads again for a conversation that cached thresholds before names were read", async () => {
    const cached = { thresholds, tenantName: null };
    const settings = await resolveReplySettings(cached, async () => loaded, vi.fn());
    expect(settings.tenantName).toBe("Acme");
  });

  it("still answers when the database is down, and tries again next turn", async () => {
    const save = vi.fn();
    const settings = await resolveReplySettings(
      { thresholds: null, tenantName: null },
      async () => {
        throw new Error("connection reset");
      },
      save,
    );
    expect(settings).toEqual({ thresholds: DEFAULT_ESCALATION_THRESHOLDS, tenantName: null });
    expect(save).not.toHaveBeenCalled();
  });
});
