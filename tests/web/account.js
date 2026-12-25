// A late failure stays with the account that initiated the send.
import { storedDrafts } from "./drafts-fixture.js";
import { assert, CHAT, tapSocket, until } from "./harness.js";

export async function account(h) {
  const context = await h.context({ locale: "en-US" });
  const page = await context.newPage();
  let blocked;
  const tap = await tapSocket(page, {
    client(frame) {
      if (frame.text !== "Account boundary test") return true;
      blocked = frame;
      return false;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
  await page.getByLabel("Message", { exact: true }).fill(
    "Account boundary test",
  );
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await until(() => blocked, "captured in-flight send");
  const state = await h.state();
  tap.socket.send(JSON.stringify({
    web: "state",
    state: { ...state, me: { mid: "u-other-account", displayName: "Other" } },
  }));
  await page.locator("#account-name").getByText("Other", { exact: true })
    .waitFor();
  tap.socket.send(
    JSON.stringify({ id: blocked.id, ok: false, error: "test refusal" }),
  );
  await until(async () => {
    const drafts = await page.evaluate(storedDrafts);
    return drafts["ustub-me-0000"]?.["cstub-family"]?.pending?.[0]?.status ===
      "failed";
  }, "failed send persisted");
  const drafts = await page.evaluate(storedDrafts);
  assert.equal(
    drafts["ustub-me-0000"][CHAT].pending[0].requestId,
    blocked.requestId,
  );
  assert.equal(drafts["u-other-account"]?.[CHAT]?.pending?.length || 0, 0);
  h.step("account-scoped-pending");

  // A forward picker opened for one account must not send from the next.
  const forwardPage = await context.newPage();
  const forwardTap = await tapSocket(forwardPage);
  await forwardPage.goto(h.base, { waitUntil: "domcontentloaded" });
  await forwardPage.locator("#connection.connected").waitFor();
  await forwardPage.getByRole("button", { name: /STUB 家庭群組/ }).click();
  const row = forwardPage.locator("article.message-row").filter({
    hasText: "晚上回來吃飯嗎？",
  }).first();
  await row.hover();
  await row.getByRole("button", { name: "Message actions" }).click();
  await forwardPage.getByRole("menuitem", { name: "Forward", exact: true })
    .click();
  await forwardPage.locator("dialog.forward-dialog[open]").waitFor();
  forwardTap.socket.send(JSON.stringify({
    web: "state",
    state: { ...state, me: { mid: "u-other-account", displayName: "Other" } },
  }));
  await forwardPage.locator("dialog.forward-dialog").waitFor({
    state: "hidden",
  });
  assert.equal(forwardTap.sent.some((m) => m.cmd === "send"), false);
  h.step("account-switch-closes-forward");
}
