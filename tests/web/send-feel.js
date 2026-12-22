// What a reader sees between pressing Enter and LINE's echo, and FLEX cards.
import { assert, tapSocket, until } from "./harness.js";

export async function sendFeel(h) {
  const context = await h.context({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  let hold = false;
  const held = [];
  const tap = await tapSocket(page, {
    client(frame) {
      if (!hold || frame.cmd !== "send") return true;
      held.push(frame);
      return false;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  const log = page.getByRole("log");
  await log.locator(".message-row").first().waitFor();

  hold = true;
  const composer = page.locator("textarea").first();
  await composer.fill("feel the send");
  await composer.press("Enter");
  const row = log.locator(".message-row.own", { hasText: "feel the send" });
  await row.waitFor();
  const listRow = page.locator("#chat-list .chat-row", {
    hasText: "家庭群組",
  });
  await listRow.filter({ hasText: "feel the send" }).waitFor();
  h.step("the chat list shows a send before LINE answers");

  const opacity = () =>
    row.locator(".message-state.sending").evaluate((node) =>
      Number(getComputedStyle(node).opacity)
    );
  assert.equal(await opacity(), 0, "a normal send shows no status");
  await until(async () => await opacity() === 1, "the slow-send clock", 4000);
  h.step("the sending clock waits for a slow answer");

  await row.evaluate((node) => {
    globalThis.sentRow = node;
    globalThis.sentText = node.querySelector(".message-text");
  });
  hold = false;
  tap.server.send(JSON.stringify(held.shift()));
  await until(
    () =>
      row.evaluate((node) => !node.dataset.messageId.startsWith("pending-")),
    "the echoed message",
  );
  assert.deepEqual(
    await row.evaluate((node) => [
      node === globalThis.sentRow,
      node.querySelector(".message-text") === globalThis.sentText,
      node.querySelectorAll(".message-state").length,
      node.querySelectorAll(".message-more").length,
    ]),
    [true, true, 0, 1],
  );
  assert.equal(await row.count(), 1);
  h.step("the echo updates the sent bubble in place");

  // A refusal takes the send out of the list again.
  hold = true;
  await composer.fill("refused send");
  await composer.press("Enter");
  await listRow.filter({ hasText: "refused send" }).waitFor();
  await until(() => held.length === 1, "the held send");
  tap.socket.send(JSON.stringify({
    id: held.shift().id,
    ok: false,
    error: "refused",
    code: "MESSAGE_TOO_LONG",
    refused: true,
  }));
  await listRow.filter({ hasText: "feel the send" }).waitFor();
  h.step("a send that failed leaves the chat list");

  hold = false;
  await page.locator("#chat-list .chat-row", { hasText: "Deploy" }).first()
    .click();
  const card = log.locator(".message-row", { hasText: "All 42 checks passed" });
  await card.waitFor();
  assert.equal(await card.locator(".flex-image").count(), 2);
  const link = card.getByRole("link", { name: "Open the build" });
  assert.equal(
    await link.getAttribute("href"),
    "https://example.com/builds/4821",
  );
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  if (Deno.env.get("ENIL_WEB_SHOT")) {
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: Deno.env.get("ENIL_WEB_SHOT") });
  }
  h.step("a FLEX card shows its pictures, words and links");
}
