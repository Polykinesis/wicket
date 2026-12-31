import { TENANT_NAME } from "../env.ts";
import { expect, source, test } from "./owner.ts";

const QUESTION = "What does the Team plan cost?";

test("a first file goes from upload to a chat that answers from it", async ({ owner }) => {
  const { page } = owner;
  const chat = page.getByRole("region", { name: "Try your chat" });
  const send = page.getByRole("button", { name: "Send question" });
  const letUploadsThrough = owner.holdUploads();
  await owner.openSources();
  await expect(page.getByText("Nothing to answer from yet")).toBeVisible();

  await test.step("each stage is shown as it happens", async () => {
    await owner.upload("pricing.md");
    await expect(page.getByRole("heading", { name: "Getting pricing.md ready" })).toBeVisible();
    await expect(chat.getByText("Step 1 of 4: Uploading")).toBeVisible();
    letUploadsThrough();
    await expect(chat.getByText("Step 2 of 4: Queued")).toBeVisible();
  });

  await test.step("a question can be typed but not sent, and nothing connects", async () => {
    await page.getByLabel("Ask a question").fill(QUESTION);
    await expect(send).toBeDisabled();
    expect(owner.sockets).toBe(0);
  });

  await test.step("the typed question is still there once the file is ready", async () => {
    owner.sources = [source("pricing.md", "indexing")];
    await expect(chat.getByText("Step 3 of 4: Reading")).toBeVisible();
    owner.sources = [source("pricing.md", "ready")];
    await expect(chat.getByText("Ready to try")).toBeVisible();
    await expect(page.locator("main p[role=status].visually-hidden")).toContainText("Ready");
    await expect(page.getByLabel("Ask a question")).toHaveValue(QUESTION);
  });

  await test.step("it is answered over the real connection", async () => {
    await send.click();
    await expect(page.getByText("Questions remembered: 1.")).toBeVisible();
  });

  await test.step("the conversation carries on to the dashboard and through a reload", async () => {
    await page.getByRole("link", { name: "Back to the dashboard" }).click();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await expect(page.getByText("Questions remembered: 1.")).toBeVisible();
    await page.reload();
    await expect(page.getByText("Questions remembered: 1.")).toBeVisible();
  });
});

test("an upload is followed from one page to the next, and through a failed check", async ({
  owner,
}) => {
  const { page } = owner;
  const letUploadsThrough = owner.holdUploads();
  await owner.openSources();
  await expect(page.getByText("No files yet")).toBeVisible();
  await owner.upload("handbook.md");
  await page.getByRole("link", { name: "Back to the dashboard" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(owner.file("uploading")).toBeVisible();

  letUploadsThrough();
  await expect(owner.file("queued")).toBeVisible();
  owner.offline = true;
  await expect(page.getByText("Could not check for updates")).toBeVisible();

  owner.offline = false;
  owner.sources = [source("handbook.md", "ready")];
  await expect(owner.file("ready")).toBeVisible();
  await expect(page.getByText("Could not check for updates")).toBeHidden();
});

test.describe("on a phone, in dark mode", () => {
  test.use({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });

  test("files in every kind of trouble fit the screen", async ({ owner }) => {
    const { page } = owner;
    owner.refusal = "You have reached the demo's upload limit for today.";
    owner.sources = [
      source("opening-hours-and-holiday-closures-for-every-branch-2026-final.md", "uploaded", {
        errorCode: "retrying",
        errorMessage: "AI Search is unavailable",
      }),
      source("scan.txt", "error", { errorCode: "empty", errorMessage: "file_content_empty" }),
      source("old.md", "deleting"),
      source("slow.md", "indexing", {
        createdAt: new Date(Date.now() - 180_000).toISOString(),
      }),
    ];
    await owner.openSources();
    await expect(owner.file("retrying")).toBeVisible();
    await owner.upload("extra.md");
    await expect(owner.file("upload_failed")).toContainText(owner.refusal);
    await expect(owner.file("failed")).toBeVisible();
    await expect(page.getByRole("region", { name: `Ask ${TENANT_NAME}` })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, "sideways scroll, in pixels").toBeLessThanOrEqual(0);
  });
});
