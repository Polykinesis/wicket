import { expect, test } from "./visitor.ts";

const TO_A_PERSON = "You can't reach a person from here yet";

for (const question of ["Do you have a tennis court?", "What is your refund policy?"]) {
  test(`"${question}" is answered, not sent to a person`, async ({ visitor }) => {
    await visitor.visit();
    await visitor.openChat();
    await visitor.ask(question);
    await expect(visitor.answerRemembering(1)).toBeVisible();
    await expect(visitor.text(TO_A_PERSON)).toBeHidden();
    await expect(visitor.text("This may not be the full answer")).toBeHidden();
  });
}

test('"human please" goes to a person without an answer', async ({ visitor }) => {
  await visitor.visit();
  await visitor.openChat();
  await visitor.ask("human please");
  await expect(visitor.text(TO_A_PERSON)).toBeVisible();
  await expect(visitor.page.getByText("The Team plan costs")).toBeHidden();
});

/**
 * An open tab keeps its bundle until it reloads, so a newer server will one day
 * send it a rule it has never heard of. Renamed on the way to the page, because
 * no server sends such a rule yet.
 */
test("a handoff for a reason this page does not know is still a handoff", async ({
  visitor,
  context,
}) => {
  let renamed = 0;
  await context.routeWebSocket(/\/chat\b/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const text = String(message);
      if (text.includes("asked_for_human")) {
        renamed += 1;
      }
      socket.send(text.replaceAll("asked_for_human", "rule_from_the_future"));
    });
  });
  await visitor.visit();
  await visitor.openChat();
  await visitor.ask("human please");

  await expect(visitor.text(TO_A_PERSON)).toBeVisible();
  expect(renamed, "messages carrying the renamed rule").toBeGreaterThan(0);
  // The sentence the server sends after the handoff. Shown as an answer, it
  // would look like something the business had published.
  await expect(visitor.page.getByText("Let me pass you to someone")).toBeHidden();
});
