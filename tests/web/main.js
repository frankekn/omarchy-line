// Core desktop and mobile conversation flows.
import { assert, CHAT, tapSocket, until } from "./harness.js";
import { Buffer } from "node:buffer";

export async function main(h) {
  let blocked = "";
  const desktop = await h.context({
    viewport: { width: 1400, height: 900 },
    locale: "zh-TW",
    colorScheme: "dark",
    acceptDownloads: true,
  });
  const page = await desktop.newPage();
  const tap = await tapSocket(page, {
    client: (frame) => !blocked || frame.text !== blocked,
    server(frame) {
      if (frame.web === "state" && frame.state.me?.mid) {
        frame.state.me.displayName = "👩‍👧‍👦 Family";
        frame.state.chats.push(...Array.from({ length: 36 }, (_, i) => ({
          mid: `c-visibility-${i}`,
          name: `Visibility fixture ${i}`,
          lastTime: 0,
        })));
      }
      return true;
    },
  });
  await h.signIn(page);
  assert.equal(await page.evaluate(() => globalThis.isSecureContext), false);
  const grapheme = await page.evaluate(() =>
    typeof Intl.Segmenter === "function" ? "👩‍👧‍👦" : "👩"
  );
  await until(
    async () =>
      await page.locator("#account-avatar").textContent() === grapheme,
    "account avatar grapheme",
  );
  h.step("account-avatar-grapheme");
  const lastChat = page.getByRole("button", { name: /Visibility fixture 35/ });
  await lastChat.scrollIntoViewIfNeeded();
  assert.equal(
    await lastChat.evaluate((row) => {
      const rect = row.getBoundingClientRect();
      const list = document.getElementById("chat-list").getBoundingClientRect();
      return rect.bottom > list.top && rect.top < list.bottom;
    }),
    true,
  );
  await page.locator("#chat-list").evaluate((list) => list.scrollTop = 0);
  h.step("offscreen-chat-row");
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  const log = page.getByRole("log");
  const input = page.getByLabel("訊息", { exact: true });
  await log.getByText("晚上回來吃飯嗎？").waitFor();
  await input.fill("桌面測試文字 http://example.com/path");
  await input.press("Enter");
  const sentRow = page.locator("article.message-row").filter({
    hasText: "桌面測試文字",
  });
  await sentRow.getByRole("link", { name: "http://example.com/path" })
    .waitFor();
  await sentRow.getByRole("button", { name: "訊息動作" }).waitFor();
  const sent = tap.sent.find((frame) =>
    frame.cmd === "send" &&
    frame.text?.startsWith("桌面測試文字")
  );
  assert.match(sent.requestId, /^[0-9a-f]{8}-[0-9a-f-]{27}$/);
  h.step("login-history-send-link");

  await h.request({ id: 1, cmd: "poke", chat: CHAT, text: "即時測試：新訊息" });
  await log.getByText("即時測試：新訊息", { exact: true }).waitFor();
  await h.request({
    id: 2,
    cmd: "poke",
    chat: CHAT,
    text: "<img src=x onerror=alert(1)>",
  });
  await log.getByText("<img src=x onerror=alert(1)>", { exact: true })
    .waitFor();
  assert.equal(await page.locator('img[src="x"]').count(), 0);
  assert.equal(h.dialogs.filter((dialog) => dialog.type === "alert").length, 0);
  h.step("incoming-text-xss");
  const incoming = page.locator("article.message-row").filter({
    hasText: "即時測試：新訊息",
  });
  await incoming.getByRole("button", { name: "訊息動作" }).click();
  await page.getByRole("menuitemradio", { name: "喜愛", exact: true }).click();
  await incoming.getByRole("button", { name: "喜愛 1", exact: true }).waitFor();
  await incoming.getByRole("button", { name: "訊息動作" }).click();
  await page.getByRole("menuitem", { name: "回覆", exact: true }).click();
  await input.fill("測試回覆");
  await page.getByRole("button", { name: "送出", exact: true }).click();
  await page.locator("article.message-row").filter({ hasText: "測試回覆" })
    .locator(".quote").waitFor();
  h.step("reaction-reply");
  await page.getByRole("button", { name: "貼圖", exact: true }).click();
  const pickerBox = await page.locator("#sticker-picker").boundingBox();
  const composerBox = await page.locator(".composer").boundingBox();
  assert.ok(pickerBox && composerBox);
  assert.ok(
    Math.abs(
      pickerBox.x + pickerBox.width - composerBox.x - composerBox.width,
    ) < 1,
    "sticker picker aligns with the composer",
  );
  await page.locator("#sticker-content .sticker-cell").first().click();
  const sticker = page.locator(".message-row.own .sticker-image").first();
  await sticker.waitFor();
  assert.match(
    await sticker.getAttribute("src"),
    /^https:\/\/stickershop\.line-scdn\.net\//,
  );
  await sticker.evaluate((image) => image.decode());
  assert.ok(tap.sent.some((frame) => frame.cmd === "sendSticker"));
  h.step("sticker");
  await page.locator("#file-input").setInputFiles({
    name: "ui-test.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      await Deno.readFile(`${h.stateDir}/media/stub-shot1.png`),
    ),
  });
  const uploaded = page.locator("article.message-row.own").filter({
    has: page.locator("img.media-image"),
  }).last();
  await uploaded.getByRole("button", { name: "訊息動作" }).waitFor();
  // The picture is enough; its file name is not a caption.
  assert.equal((await uploaded.innerText()).includes("ui-test.png"), false);
  assert.ok(tap.sent.some((frame) => frame.cmd === "sendFile"));
  h.step("file-upload");
  const sentId = await sentRow.getAttribute("data-message-id");
  await sentRow.getByRole("button", { name: "訊息動作" }).click();
  await page.getByRole("menuitem", { name: "收回", exact: true }).click();
  await page.locator(`article[data-message-id="${sentId}"]`)
    .getByText("已收回訊息").waitFor();
  assert.ok(
    h.dialogs.some((d) => d.type === "confirm" && d.message.includes("收回")),
  );
  assert.equal(
    await log.evaluate((node) => document.activeElement === node),
    true,
    await page.evaluate(() => document.activeElement.outerHTML.slice(0, 500)),
  );
  h.step("unsend-confirmation");

  await input.fill("切換後保留的草稿");
  await page.getByRole("button", { name: /STUB 工作/ }).click();
  await page.getByText("STUB deploy #4821 succeeded").first().waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  assert.equal(await input.inputValue(), "切換後保留的草稿");
  await page.reload();
  await page.locator("#connection.connected").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  assert.equal(await input.inputValue(), "切換後保留的草稿");
  await input.fill("");
  h.step("draft-switch-reload");

  blocked = "尚未確認送達的測試";
  // A slow machine can save the draft first, with the same text.
  const sendsOf = (text) =>
    tap.sent.filter((frame) => frame.cmd === "send" && frame.text === text)
      .length;
  await input.fill(blocked);
  await page.getByRole("button", { name: "送出", exact: true }).click();
  await log.getByText(blocked, { exact: true }).waitFor();
  const beforeReconnect = tap.sent.length;
  await tap.socket.close({ code: 4001, reason: "test disconnect" });
  await page.getByText("尚未確認送達", { exact: true }).waitFor();
  await page.locator("#connection.connected").waitFor({ timeout: 10000 });
  await until(
    () =>
      tap.sent.slice(beforeReconnect).some((frame) =>
        frame.cmd === "history" && frame.chat === CHAT
      ),
    "history after reconnect",
  );
  assert.equal(sendsOf(blocked), 1);
  await page.reload();
  await page.locator("#connection.connected").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await log.getByText("晚上回來吃飯嗎？").waitFor();
  const ambiguous = page.locator("article.message-row").filter({
    hasText: blocked,
  });
  await ambiguous.getByRole("button", { name: "重送" }).waitFor();
  assert.equal(sendsOf(blocked), 1);
  blocked = "";
  await ambiguous.getByRole("button", { name: "重送" }).click();
  await ambiguous.getByRole("button", { name: "訊息動作" }).waitFor();
  assert.ok(
    h.dialogs.some((d) => d.type === "confirm" && d.message.includes("重送")),
  );
  h.step("disconnect-manual-retry");
  await desktop.close();

  const mobile = await h.context({
    viewport: { width: 390, height: 844 },
    locale: "zh-TW",
    colorScheme: "light",
    isMobile: true,
    hasTouch: true,
  });
  const phone = await mobile.newPage();
  const phoneTap = await tapSocket(phone);
  await h.signIn(phone);
  if (h.browserName === "webkit") {
    assert.match(await phone.evaluate(() => navigator.userAgent), /iPhone/);
  }
  // WebKit's emulation can report zero maxTouchPoints; observe the tap itself.
  await phone.evaluate(() => {
    globalThis.__testTouchCount = 0;
    document.addEventListener("touchstart", (event) => {
      globalThis.__testTouchCount = event.touches.length;
    }, { once: true });
  });
  await phone.getByRole("button", { name: /STUB 工作/ }).tap();
  assert.equal(await phone.evaluate(() => globalThis.__testTouchCount), 1);
  await phone.getByText("STUB deploy #4821 succeeded").first().waitFor();
  assert.equal(await phone.locator("#sidebar").isVisible(), false);
  await phone.getByRole("button", { name: "返回" }).tap();
  assert.equal(await phone.locator("#sidebar").isVisible(), true);
  h.step("mobile-navigation");
  // The phone's back gesture (and the Android app's back key) closes the chat
  // instead of leaving the page; the 返回 button drops that entry itself, so
  // going in and out does not pile up history.
  const work = phone.getByRole("button", { name: /STUB 工作/ });
  const listShown = () =>
    until(
      () =>
        phone.evaluate(() =>
          !history.state?.chat &&
          document.getElementById("sidebar").checkVisibility()
        ),
      "back on the list",
    );
  await work.tap();
  await phone.getByText("STUB deploy #4821 succeeded").first().waitFor();
  const depth = await phone.evaluate(() => history.length);
  await phone.goBack();
  await listShown();
  assert.equal(await phone.locator("#active-name").isVisible(), false);
  for (let i = 0; i < 2; i++) {
    await work.tap();
    await phone.getByText("STUB deploy #4821 succeeded").first().waitFor();
    await phone.getByRole("button", { name: "返回" }).tap();
    await listShown();
  }
  assert.equal(await phone.evaluate(() => history.length), depth);
  h.step("mobile-back-gesture");
  await phone.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await phone.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
  const composer = phone.getByLabel("訊息", { exact: true });
  await composer.focus();
  assert.ok(await phone.evaluate(() => !!globalThis.visualViewport));
  await phone.setViewportSize({ width: 390, height: 600 });
  await until(
    () =>
      phone.evaluate(() => {
        const viewport = globalThis.visualViewport;
        const input = document.getElementById("message-input");
        return input.getBoundingClientRect().bottom <=
          viewport.offsetTop + viewport.height + 1;
      }),
    "composer inside resized visual viewport",
  );
  await phone.setViewportSize({ width: 390, height: 844 });
  await composer.blur();
  h.step("mobile-visual-viewport");
  await phone.getByRole("button", { name: "返回" }).click();
  const start = phoneTap.sent.length;
  await h.request({ id: 3, cmd: "poke", chat: CHAT, text: "未開啟時的訊息" });
  await phone.locator("#chat-list").getByText("未開啟時的訊息").waitFor();
  await phoneTap.socket.close({ code: 4001, reason: "test disconnect" });
  await phone.locator("#sidebar")
    .getByText("連線中斷，準備重連", { exact: true }).waitFor();
  await phone.locator("#connection.connected").waitFor({ timeout: 10000 });
  await until(
    () =>
      phoneTap.sent.slice(start).some((frame) =>
        frame.cmd === "history" && frame.chat === CHAT &&
        frame.markRead === false
      ),
    "background history after reconnect",
  );
  const afterBack = phoneTap.sent.slice(start);
  assert.equal(afterBack.some((frame) => frame.cmd === "markRead"), false);
  assert.ok(afterBack.some((frame) =>
    frame.cmd === "history" &&
    frame.chat === CHAT && frame.markRead === false
  ));
  h.step("mobile-background-unread");
}
