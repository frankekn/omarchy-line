// A peer's read event updates an outgoing message, and a group keeps its
// count once everyone has read: the plain 已讀 is a 1:1's.
import { assert } from "./harness.js";

export async function read(h) {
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

  const label = async (chat, text) => {
    await page.getByRole("button", { name: chat }).click();
    const own = page.locator("article.message-row").filter({ hasText: text });
    const meta = own.locator(".message-meta span", { hasText: /^已讀/ });
    await meta.waitFor({ timeout: 10000 });
    return await meta.textContent();
  };
  assert.equal(await label(/STUB 工作/, "看到了，謝謝"), "已讀 3");
  assert.equal(await label(/STUB Alice/, "收到"), "已讀");
  h.step("group-read-keeps-count");
}
