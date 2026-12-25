// A peer's read event updates an outgoing message, and a group keeps its
// count once everyone has read: the plain 已讀 is a 1:1's.
import { assert, CHAT, tapSocket, until } from "./harness.js";

/** A sender is not told "read" about a message that Settings covers. */
async function behindSettings(h) {
  const context = await h.context({ locale: "en-US" });
  const page = await context.newPage();
  const tap = await tapSocket(page);
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.locator("article.message-row").first().waitFor();
  await page.locator("#settings-open").click();
  await page.locator("#settings[open]").waitFor();
  const start = tap.sent.length;
  const receipts = () =>
    tap.sent.slice(start).filter((frame) => frame.cmd === "markRead");
  await h.request({ id: 1, cmd: "poke", chat: CHAT, text: "behind settings" });
  const row = page.locator("article.message-row").filter({
    hasText: "behind settings",
  });
  await row.waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual(receipts(), []);
  const id = await row.getAttribute("data-message-id");
  await page.locator("#settings-close").click();
  await until(
    () => receipts().some((frame) => frame.upTo === id),
    "read once Settings closed",
  );
  h.step("settings-hold-back-the-read-receipt");
  await context.close();
}

export async function read(h) {
  await behindSettings(h);
  const context = await h.context({ locale: "zh-TW" });
  const page = await context.newPage();
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.getByLabel("訊息", { exact: true }).fill("read receipt test");
  await page.getByRole("button", { name: "送出", exact: true }).click();
  const row = page.locator("article.message-row").filter({
    hasText: "read receipt test",
  });
  await row.getByText("已讀 1", { exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await row.getByText("已讀 1", { exact: true }).count(), 1);
  h.step("peer-read");

  const openReadRow = async (chat, text) => {
    await page.getByRole("button", { name: chat }).click();
    const own = page.locator("article.message-row").filter({ hasText: text });
    const meta = own.locator(".message-meta .message-read", {
      hasText: /^已讀/,
    });
    await meta.waitFor({ timeout: 10000 });
    return { own, meta, label: await meta.textContent() };
  };
  const work = await openReadRow(/STUB 工作/, "看到了，謝謝");
  assert.equal(work.label, "已讀 3");
  assert.equal(
    await work.meta.evaluate((node) => node.getClientRects().length),
    1,
  );
  const alice = await openReadRow(/STUB Alice/, "收到");
  assert.equal(alice.label, "已讀");
  h.step("group-read-keeps-count");

  const more = alice.own.locator(".message-more");
  const time = alice.own.locator(".message-meta time");
  const opacities = async () => ({
    more: await more.evaluate((node) => getComputedStyle(node).opacity),
    read: await alice.meta.evaluate((node) => getComputedStyle(node).opacity),
    time: await time.evaluate((node) => getComputedStyle(node).opacity),
  });

  await page.mouse.move(0, 0);
  assert.deepEqual(await opacities(), { more: "0", read: "1", time: "1" });

  await alice.own.hover();
  assert.deepEqual(await opacities(), { more: "1", read: "0", time: "0" });
  assert.equal(await more.locator("svg use").getAttribute("href"), "#i-more");

  await more.click();
  await page.mouse.move(0, 0);
  assert.equal(await more.getAttribute("aria-expanded"), "true");
  assert.deepEqual(await opacities(), { more: "1", read: "0", time: "0" });

  await page.keyboard.press("Escape");
  await page.evaluate(() => document.activeElement?.blur());
  await page.mouse.move(0, 0);
  assert.equal(await more.getAttribute("aria-expanded"), "false");
  assert.deepEqual(await opacities(), { more: "0", read: "1", time: "1" });
  await more.focus();
  assert.equal(await more.locator("svg").count(), 1);
  assert.deepEqual(await opacities(), { more: "1", read: "0", time: "0" });
  h.step("read-meta-hides-under-more");
}
