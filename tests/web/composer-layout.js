import { assert, CHAT, tapSocket } from "./harness.js";

export async function composerLayout(h) {
  const context = await h.context({
    viewport: { width: 390, height: 844 },
    locale: "en-US",
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const longText = "請確認下週的會議時間。".repeat(120);
  const members = Array.from({ length: 21 }, (_, i) => ({
    mid: "u" + (i + 1).toString(16).padStart(32, "0"),
    name: `Member ${i + 1}`,
  }));
  const tap = await tapSocket(page, {
    client(frame, { socket }) {
      if (frame.cmd === "members" || frame.cmd === "draftDismiss") {
        socket.send(JSON.stringify({
          id: frame.id,
          ok: true,
          data: frame.cmd === "members" ? members : {},
        }));
        return false;
      }
      return true;
    },
  });
  await h.signIn(page);
  await page.locator(`[data-chat-id="${CHAT}"]`).click();
  const input = page.locator("#message-input");
  const picker = page.locator("#mention-picker");
  const offCentre = await input.evaluate((node) => {
    const style = getComputedStyle(node), box = node.getBoundingClientRect();
    const button = document.getElementById("stickers").getBoundingClientRect();
    return box.top + parseFloat(style.paddingTop) +
      parseFloat(style.lineHeight) / 2 - (button.top + button.height / 2);
  });
  assert.ok(
    Math.abs(offCentre) <= 0.5,
    `the words are level with the buttons: ${offCentre}`,
  );
  await input.fill("@");
  await picker.getByRole("option", { name: "@Member 19" }).waitFor();
  assert.equal(await picker.getByRole("option").count(), 20);
  const firstOption = await picker.getByRole("option").first().elementHandle();
  // selectionchange is queued, so a slow machine delivers the one from fill()
  // after the next key. The caret has not moved, so the list stays as it is.
  const lateSelectionChange = () =>
    input.evaluate(() => document.dispatchEvent(new Event("selectionchange")));
  await input.press("ArrowUp");
  await lateSelectionChange();
  assert.ok(await firstOption.evaluate((button) => button.isConnected));
  assert.ok(await input.evaluate((node) => document.activeElement === node));
  const selectedInView = () =>
    picker.evaluate((node) => {
      const item = node.querySelector(".selected").getBoundingClientRect();
      const bounds = node.getBoundingClientRect();
      return item.top >= bounds.top && item.bottom <= bounds.bottom;
    });
  assert.ok(await picker.evaluate((node) => node.scrollTop > 0));
  assert.ok(await selectedInView());
  await input.press("Enter");
  assert.equal(await input.inputValue(), "@Member 19 ");
  // The next "@" shows the same list again: its buttons and scroll position
  // stay, but the selection is back on the first one, which must be in view.
  await input.press("@");
  await picker.waitFor();
  assert.ok(await firstOption.evaluate((button) => button.isConnected));
  assert.equal(
    await firstOption.evaluate((button) =>
      button.getAttribute("aria-selected")
    ),
    "true",
  );
  assert.ok(await selectedInView(), "a reopened picker shows the selection");
  // While open, the user's own scrolling stays.
  const scrolled = await picker.evaluate((node) => {
    node.scrollTop = 100;
    return node.scrollTop;
  });
  assert.ok(scrolled > 0);
  await lateSelectionChange();
  assert.equal(await picker.evaluate((node) => node.scrollTop), scrolled);
  await input.press("Backspace");
  await picker.waitFor({ state: "hidden" });
  assert.equal(await input.inputValue(), "@Member 19 ");
  await input.fill("before @Member");
  await input.press("Home");
  await picker.waitFor({ state: "hidden" });
  await input.press("End");
  await picker.getByRole("option", { name: "@Member 20" }).waitFor();
  await input.press("Shift+ArrowLeft");
  await picker.waitFor({ state: "hidden" });
  await input.press("ArrowRight");
  await picker.waitFor();
  await input.press("Escape");
  await picker.waitFor({ state: "hidden" });
  await lateSelectionChange();
  assert.equal(
    await picker.isHidden(),
    true,
    "Escape holds until the caret moves",
  );
  await input.fill("");

  const state = await h.state();
  let seq = Math.max(
    0,
    ...tap.received.map((frame) => frame.event?.seq || 0),
    ...(state.events || []).map((event) => event.seq),
  ) + 1;
  const emit = (event) =>
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: { seq: seq++, chat: CHAT, ...event },
    }));
  emit({
    kind: "message",
    message: {
      id: "long-layout-fixture",
      chat: CHAT,
      from: "u-other",
      text: longText,
      time: Date.now(),
      contentType: "NONE",
    },
  });
  await page.locator('[data-message-id="long-layout-fixture"] .message-more')
    .click({ force: true });
  await page.getByRole("menuitem", { name: "Reply", exact: true }).click();
  const header = await page.locator(".chat-header").boundingBox();
  const messages = await page.locator("#messages").boundingBox();
  assert.ok(header.y >= 0 && messages.height > header.height);

  emit({
    kind: "draft",
    draftAction: "suggest",
    draftId: "long-suggestion",
    suggestion: { id: "long-suggestion", chat: CHAT, text: longText },
  });
  const suggestions = page.locator("#draft-suggestions");
  await suggestions.waitFor();
  const box = await input.boundingBox();
  assert.ok(box.y + box.height <= page.viewportSize().height);
  const dismiss = suggestions.getByRole("button").last();
  const controls = await dismiss.boundingBox();
  assert.ok(controls.y >= 0 && controls.y + controls.height <= box.y);
  assert.ok(
    await suggestions.evaluate((node) => node.scrollHeight > node.clientHeight),
  );
  await suggestions.focus();
  await suggestions.press("ArrowDown");
  await page.waitForFunction(() =>
    document.querySelector("#draft-suggestions").scrollTop > 0
  );
  // A keyboard can shorten the chat while the quote and suggestion are open.
  await page.setViewportSize({ width: 390, height: 340 });
  await input.fill("Another line\n".repeat(20));
  const shortInput = await input.boundingBox();
  assert.ok(shortInput.y + shortInput.height <= page.viewportSize().height);
  await dismiss.click();
  await suggestions.waitFor({ state: "hidden" });
  await page.locator("#cancel-reply").click();
  await input.fill("");

  await page.setViewportSize({ width: 667, height: 375 });
  await page.locator("#stickers").click();
  const sticker = page.locator("#sticker-picker");
  await sticker.locator(".sticker-cell").first().waitFor();
  const panel = await sticker.boundingBox();
  assert.ok(
    panel.y >= 0 && panel.y + panel.height <= page.viewportSize().height,
  );
  const firstSticker = sticker.locator(".sticker-cell").first();
  assert.ok(
    await firstSticker.locator("img").evaluate(async (img) => {
      await img.decode();
      return img.naturalWidth > 0;
    }),
  );
  // On a phone the first tap only shows the sticker.
  await firstSticker.click();
  const shown = await page.locator("#sticker-preview").boundingBox();
  assert.ok(shown.y >= 0, JSON.stringify(shown));
  await firstSticker.click();
  await page.locator(".message-row.own .sticker-image").first().waitFor();
  await context.close();
  h.step("keyboard mentions and bounded mobile composer panels");
}
