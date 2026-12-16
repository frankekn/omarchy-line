// Local-only deleteMessage & deleteChat (preserving unsend) and revival on incoming message.
import { assert } from "./harness.js";

const CHAT = "cstub-family";

export async function deletes(h) {
  const context = await h.context({ locale: "zh-TW" });
  const page = await context.newPage();

  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();

  const peerMsg = page.locator(
    'article[data-message-id="cstub-family-m1"]',
  );
  await peerMsg.waitFor();
  assert.equal(await peerMsg.locator(".message-action").count(), 0);
  const more = peerMsg.getByRole("button", { name: "訊息動作" });
  assert.equal(await more.locator("svg").count(), 0);
  await more.focus();
  assert.equal(await more.locator("svg use").getAttribute("href"), "#i-more");
  await more.press("Enter");
  assert.equal(await peerMsg.locator('[data-action="unsend"]').count(), 0);
  const peerDelete = peerMsg.locator('[data-action="deleteMessage"]');
  assert.equal(await peerDelete.count(), 1);
  await page.keyboard.press("Escape");

  const ownMsg = page.locator(
    'article[data-message-id="cstub-family-m2"]',
  );
  await ownMsg.waitFor();
  assert.equal(await ownMsg.locator(".message-action").count(), 0);
  await ownMsg.getByRole("button", { name: "訊息動作" }).click();
  await page.keyboard.press("Escape");
  assert.equal(await ownMsg.locator('[data-action="unsend"]').count(), 1);
  assert.equal(
    await ownMsg.locator('[data-action="deleteMessage"]').count(),
    1,
  );

  // Delete peer message via message action menu; unsend remains untouched on own message.
  await peerMsg.getByRole("button", { name: "訊息動作" }).click();
  await page.getByRole("menuitem", { name: "刪除", exact: true }).click();
  await peerMsg.waitFor({ state: "detached" });
  assert.equal(await ownMsg.isVisible(), true);
  h.step("delete-single-message");

  // Reload and reopen chat: deleted message stays gone.
  await page.reload();
  await page.locator("#chat-list").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await ownMsg.waitFor();
  assert.equal(await peerMsg.count(), 0);
  h.step("delete-message-persists");

  // Delete the entire chat locally from #chat-options.
  await page.locator("#chat-options > summary").click();
  await page.locator("#delete-chat").click();
  await page.locator("#empty-chat").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).waitFor({
    state: "detached",
  });
  h.step("delete-chat-removes-row");

  // Incoming new message revives the deleted chat without resurrecting old messages.
  await h.request({
    id: 99,
    cmd: "poke",
    chat: CHAT,
    text: "相約週末爬山嗎？",
  });
  const revivedRow = page.getByRole("button", { name: /STUB 家庭群組/ });
  await revivedRow.waitFor();
  await revivedRow.click();
  await page.locator("#messages").getByText("相約週末爬山嗎？", {
    exact: true,
  }).waitFor();
  assert.equal(await ownMsg.count(), 0);
  h.step("delete-chat-revives-on-incoming");
}
