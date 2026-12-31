import { SUGGESTED_QUESTION } from "../env.ts";
import { expect, Line, test } from "./visitor.ts";

/** The stub model takes about four and a half seconds over a "slowly" question. */
const SLOW_QUESTION = "Tell me slowly";
const SLOW_ANSWER_MS = 4_500;

test("a conversation follows the visitor to the next page and through a reload", async ({
  visitor,
}) => {
  await visitor.visit();
  await visitor.openChat();
  await visitor.ask(SUGGESTED_QUESTION);
  await expect(visitor.answerRemembering(1)).toBeVisible();

  await visitor.visit("/hours");
  await visitor.openChat();
  await expect(visitor.answerRemembering(1)).toBeVisible();
  await expect(visitor.text("Asked most often")).toBeHidden();

  await visitor.ask("And for ten people?");
  await expect(visitor.answerRemembering(2)).toBeVisible();

  await visitor.page.reload();
  await visitor.openChat();
  await expect(visitor.answerRemembering(1)).toBeVisible();
  await expect(visitor.answerRemembering(2)).toBeVisible();
  expect(visitor.sessionsMinted, "human checks").toBe(1);
});

test("a suggested question works on a first visit", async ({ visitor }) => {
  await visitor.visit();
  await visitor.openChat();
  await visitor.page.getByRole("button", { name: SUGGESTED_QUESTION }).click();
  await expect(visitor.answerRemembering(1)).toBeVisible();
});

test("an answer cut off by a reload finishes, and is shown once", async ({ visitor }) => {
  await visitor.visit();
  await visitor.openChat();
  await visitor.ask(SLOW_QUESTION);
  await expect(visitor.page.getByText("The Team plan costs")).toBeVisible();
  await expect(visitor.answerRemembering(1)).toBeHidden();

  await visitor.page.reload();
  await visitor.openChat();
  await expect(visitor.answerRemembering(1)).toHaveCount(1);
  await expect(visitor.text(SLOW_QUESTION)).toHaveCount(1);
});

test("a question asked before the chat connects is kept, below the earlier ones", async ({
  visitor,
  context,
}) => {
  await visitor.visit();
  await visitor.openChat();
  await visitor.ask(SUGGESTED_QUESTION);
  await expect(visitor.answerRemembering(1)).toBeVisible();

  await context.routeWebSocket(/\/chat\b/, async (socket) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    socket.connectToServer();
  });
  await visitor.page.reload();
  await visitor.openChat();
  // The history has not arrived, so the suggestions are still on offer.
  await visitor.page.getByRole("button", { name: SUGGESTED_QUESTION }).click();

  await expect(visitor.answerRemembering(2)).toBeVisible();
  await expect(visitor.text(SUGGESTED_QUESTION)).toHaveCount(2);
  await expect(visitor.page.getByText(/Questions remembered: \d\./)).toHaveText([
    /Questions remembered: 1\./,
    /Questions remembered: 2\./,
  ]);
});

test("an answer interrupted by a dropped connection finishes, and is shown once", async ({
  visitor,
  context,
}) => {
  const line = await Line.on(context);
  await visitor.visit();
  await visitor.openChat();
  await visitor.ask(SLOW_QUESTION);
  await expect(visitor.page.getByText("The Team plan costs")).toBeVisible();
  line.drop();

  await expect(visitor.answerRemembering(1)).toHaveCount(1);
  await expect(visitor.text(SLOW_QUESTION)).toHaveCount(1);
  await expect(visitor.page.getByText("The Team plan costs")).toHaveCount(1);
});

test("an answer that finished while the visitor was offline is filled in", async ({
  visitor,
  context,
}) => {
  const line = await Line.on(context);
  await visitor.visit();
  await visitor.openChat();
  await visitor.ask(SLOW_QUESTION);
  await expect(visitor.page.getByText("The Team plan costs")).toBeVisible();
  line.cut();
  await visitor.page.waitForTimeout(SLOW_ANSWER_MS);
  await expect(visitor.answerRemembering(1)).toBeHidden();
  line.restore();

  await expect(visitor.answerRemembering(1)).toHaveCount(1);
  await expect(visitor.text(SLOW_QUESTION)).toHaveCount(1);
  await expect(visitor.page.getByText("The Team plan costs")).toHaveCount(1);
});
