// A daemon update reloads the page by itself, but not while that would lose a
// file that has not been sent.
import { Buffer } from "node:buffer";
import { assert, tapSocket, until } from "./harness.js";

export async function updateReload(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 320, height: 640 },
  });
  const page = await context.newPage();
  const tap = await tapSocket(page);
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.evaluate(() => globalThis.__samePage = true);
  const samePage = () => page.evaluate(() => globalThis.__samePage === true);
  const announce = (version) =>
    tap.socket.send(JSON.stringify({ web: "version", version }));

  await page.route(
    "**/api/upload?*",
    (route) => route.fulfill({ status: 200, body: "not json" }),
  );
  await page.locator("#file-input").setInputFiles({
    name: "keep-me.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("keep"),
  });
  const row = page.locator("article.message-row").filter({
    hasText: "keep-me.txt",
  });
  const retry = row.getByRole("button", { name: "重送", exact: true });
  await retry.waitFor();

  announce("update-1");
  const pill = page.locator("#connection-pill");
  await pill.getByText("重新載入會移除未送出的檔案").waitFor();
  assert.equal(await samePage(), true);
  const box = await pill.boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 320, "the notice fits 320px");

  // The file is still there to send.
  await page.unroute("**/api/upload?*");
  const sends = () => tap.sent.filter((m) => m.cmd === "sendFile").length;
  const before = sends();
  await retry.click();
  await until(() => sends() === before + 1, "retried upload");
  await retry.waitFor({ state: "detached" });
  assert.equal(await samePage(), true);
  h.step("unsent-file-defers-update");

  await pill.getByRole("button", { name: "重新載入", exact: true }).click();
  await until(
    async () => !await samePage().catch(() => true),
    "reload from the notice",
  );
  await page.locator(".chat-row").first().waitFor();
  assert.equal(await pill.isVisible(), false);
  h.step("notice-reloads");

  // With nothing to lose, the next update still reloads by itself.
  await page.evaluate(() => globalThis.__samePage = true);
  announce("update-2");
  await until(
    async () => !await samePage().catch(() => true),
    "automatic reload",
  );
  h.step("clean-page-reloads-itself");
  await context.close();
}
