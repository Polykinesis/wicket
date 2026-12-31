import { SOURCE_STATUSES } from "@cf-chat/shared";
import { describe, expect, it } from "vitest";
import type { SourceSummary } from "../src/api-client.ts";
import {
  allProgress,
  announceChanges,
  isUnsettled,
  needsAttention,
  type PendingUpload,
  previewStatus,
  RECENTLY_READY_MS,
  SLOW_AFTER_MS,
  sourceProgress,
} from "../src/source-progress.ts";

const NOW = Date.parse("2026-12-31T09:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function source(overrides: Partial<SourceSummary> = {}): SourceSummary {
  return {
    id: "a",
    filename: "pricing.md",
    contentType: "text/markdown",
    sizeBytes: 1200,
    status: "uploaded",
    chunkCount: null,
    errorCode: null,
    errorMessage: null,
    createdAt: ago(1_000),
    updatedAt: ago(1_000),
    ...overrides,
  };
}

const upload = (overrides: Partial<PendingUpload> = {}): PendingUpload => ({
  id: "u",
  filename: "hours.md",
  sizeBytes: 300,
  error: null,
  ...overrides,
});

const status = (sources: SourceSummary[], uploads: PendingUpload[] = []) =>
  previewStatus(allProgress(uploads, sources, NOW));

describe("sourceProgress", () => {
  it("explains every status in a sentence, without em dashes", () => {
    for (const value of SOURCE_STATUSES) {
      const { label, detail } = sourceProgress(source({ status: value }), NOW);
      expect(label.length, value).toBeGreaterThan(0);
      expect(detail, value).toMatch(/\.$/);
      expect(`${label}${detail}`, value).not.toContain("\u2014");
    }
  });

  it("says a retry is a retry, with the reason, instead of calling it queued", () => {
    const file = sourceProgress(
      source({ errorCode: "retrying", errorMessage: "AI Search is unavailable" }),
      NOW,
    );
    expect(file).toMatchObject({
      stage: "retrying",
      label: "Trying again",
      technical: "AI Search is unavailable",
      step: 2,
    });
  });

  it("stops promising a few seconds once a file has waited longer than that", () => {
    const fresh = sourceProgress(source(), NOW);
    const slow = sourceProgress(source({ createdAt: ago(SLOW_AFTER_MS + 1) }), NOW);
    expect(fresh.detail).toContain("a few seconds");
    expect(slow.detail).toContain("longer than usual");
    expect(slow.stage).toBe("queued");
  });

  it("gives the real upper limit for a slow read", () => {
    const slow = sourceProgress(
      source({ status: "indexing", createdAt: ago(SLOW_AFTER_MS + 1) }),
      NOW,
    );
    expect(slow.detail).toContain("up to 10 minutes");
  });

  it("turns failure codes into a cause and a next step", () => {
    const failed = (errorCode: string, errorMessage = "raw_code") =>
      sourceProgress(source({ status: "error", errorCode, errorMessage }), NOW);
    expect(failed("empty").detail).toContain("no text");
    expect(failed("unreadable").detail).toContain("password");
    expect(failed("demo_limit", "Try again tomorrow.").detail).toBe("Try again tomorrow.");
    // Unknown codes keep the raw text, which may be the only clue there is.
    expect(failed("something_new")).toMatchObject({ stage: "failed", technical: "raw_code" });
  });

  it("counts passages in English", () => {
    const ready = (chunkCount: number | null) =>
      sourceProgress(source({ status: "ready", chunkCount }), NOW).detail;
    expect(ready(1)).toBe("The chat can answer from this file, stored as 1 passage.");
    expect(ready(12)).toBe("The chat can answer from this file, stored as 12 passages.");
    expect(ready(null)).toBe("The chat can answer from this file.");
  });
});

describe("previewStatus", () => {
  it("holds sending and explains the wait while the first file is on its way", () => {
    const { preparing, hold } = status([source()]);
    expect(hold).toBe("You can send this once a file is ready");
    expect(preparing).toMatchObject({
      tone: "working",
      heading: "Getting pricing.md ready",
      step: { current: 2, total: 4, label: "Queued" },
    });
  });

  it("starts with the upload itself, before the server knows the file", () => {
    const { preparing, hold } = status([], [upload()]);
    expect(hold).not.toBeNull();
    expect(preparing).toMatchObject({
      heading: "Getting hours.md ready",
      step: { current: 1, label: "Uploading" },
    });
  });

  it("answers from what is ready while another file is added", () => {
    const { preparing, hold } = status([source({ id: "b", status: "ready" })], [upload()]);
    expect(hold).toBeNull();
    expect(preparing).toMatchObject({ tone: "working", heading: "Adding hours.md" });
  });

  it("reports the file furthest along when several are moving", () => {
    const { preparing } = status([source({ status: "indexing" })], [upload()]);
    expect(preparing).toMatchObject({
      heading: "Getting 2 files ready",
      step: { current: 3, label: "Reading" },
    });
  });

  it("does not count a file being removed as something to answer from", () => {
    const { preparing, hold } = status([source({ status: "deleting" })]);
    expect(preparing?.tone).toBe("empty");
    expect(hold).not.toBeNull();
  });

  it("says why when the only file failed", () => {
    const { preparing, hold } = status([source({ status: "error", errorCode: "empty" })]);
    expect(preparing).toMatchObject({ tone: "problem", heading: "pricing.md was not added" });
    expect(hold).not.toBeNull();
  });

  it("invites a question once a file is ready", () => {
    expect(status([source({ status: "ready" })])).toMatchObject({
      hold: null,
      preparing: { tone: "ready", heading: "Ready to try" },
    });
  });

  it("does not claim there are no files before it has looked", () => {
    expect(previewStatus(null).preparing?.heading).toBe("Checking your files");
  });
});

describe("what a page shows and says", () => {
  it("keeps a finished file on the dashboard for a while, then only counts it", () => {
    const ready = (age: number) => source({ status: "ready", updatedAt: ago(age) });
    expect(needsAttention(ready(1_000), NOW)).toBe(true);
    expect(needsAttention(ready(RECENTLY_READY_MS + 1), NOW)).toBe(false);
    expect(needsAttention(source({ status: "error" }), NOW)).toBe(true);
  });

  it("keeps checking until the server has nothing left to do", () => {
    const unsettled = SOURCE_STATUSES.filter((value) => isUnsettled(source({ status: value })));
    expect(unsettled).toEqual(["uploaded", "indexing", "deleting"]);
  });

  it("announces only what changed, and nothing on arrival", () => {
    const files = allProgress([], [source(), source({ id: "b", filename: "b.md" })], NOW);
    expect(announceChanges(null, files)).toBe("");
    const seen = new Map(files.map((file) => [file.id, file.stage]));
    expect(announceChanges(seen, files)).toBe("");
    const later = allProgress(
      [],
      [source({ status: "ready" }), source({ id: "b", filename: "b.md" })],
      NOW,
    );
    expect(announceChanges(seen, later)).toBe("pricing.md: Ready.");
  });
});
