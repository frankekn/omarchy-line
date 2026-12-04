// Mentions, hidden chats, and the stub's LINE login flow.
import { assert, tapSocket, until } from "./harness.js";
import { composerLayout } from "./composer-layout.js";

export async function mentions(h) {
  await composerLayout(h);
  const context = await h.context({ locale: "zh-TW", colorScheme: "dark" });
  const page = await context.newPage();
  // A person with no chat row yet: the stub has no such chat, so intercept sends.
  let newPeer = "";
  const tap = await tapSocket(page, {
    client(frame, { socket }) {
      if (!newPeer || frame.chat !== newPeer || frame.cmd !== "send") {
        return true;
      }
      socket.send(JSON.stringify({ id: frame.id, ok: true }));
      return false;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
  const input = page.getByLabel("訊息", { exact: true });
  await input.fill("😀 @ST");
  const picker = page.locator("#mention-picker");
  await picker.getByRole("option", { name: "@STUB 媽" }).waitFor();
  const mentionBox = await page.locator("#mention-picker").boundingBox();
  const composerBox = await page.locator(".composer").boundingBox();
  assert.ok(mentionBox && composerBox);
  assert.ok(
    Math.abs(mentionBox.x - composerBox.x) < 1,
    "mention picker aligns with the composer",
  );
  await picker.getByRole("option", { name: "@STUB 媽" }).click();
  await input.press("Home");
  await page.keyboard.insertText("hi ");
  await input.press("End");
  await page.keyboard.insertText("@Al");
  await picker.getByRole("option", { name: "@All" }).click();
  const expected = "hi 😀 @STUB 媽 @All ";
  assert.equal(await input.inputValue(), expected);
  await page.getByRole("button", { name: /STUB Alice/ }).click();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  assert.equal(await input.inputValue(), expected);
  await page.getByRole("button", { name: "送出", exact: true }).click();
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".message-text")].some((node) =>
        node.textContent === text
      ),
    expected,
  );
  const request = tap.sent.find((m) => m.cmd === "send" && m.text === expected);
  assert.equal(request.mentions.length, 2);
  assert.equal(
    request.text.slice(request.mentions[0].start, request.mentions[0].end),
    "@STUB 媽",
  );
  assert.equal(request.mentions[0].start, 6);
  assert.equal(
    request.text.slice(request.mentions[1].start, request.mentions[1].end),
    "@All",
  );
  assert.equal(request.mentions[1].all, true);
  await page.locator("article.message-row").filter({
    hasText: "hi 😀 @STUB 媽 @All",
  })
    .locator(".mention").first().waitFor();
  h.step("mention-utf16-draft");
  // A person's mention opens the 1:1 chat with them; @All and the reader's own
  // mention stay plain text.
  const log = page.getByRole("log");
  const fixture = log.locator("article.message-row").filter({
    hasText: "明天聚餐",
  });
  assert.equal(await fixture.locator("button.mention").count(), 1);
  assert.equal(
    await fixture.locator("strong.mention").textContent(),
    "@All",
  );
  newPeer = request.mentions[0].mid;
  await fixture.getByRole("button", { name: "@STUB 媽" }).click();
  await page.locator("#active-name").getByText("STUB 媽", { exact: true })
    .waitFor();
  assert.equal(await page.locator("#active-subtitle").textContent(), "聊天室");
  assert.equal(await page.locator("#chat-options").isVisible(), false);
  // Clicking a mention with no chat row still queries history; the daemon/stub
  // answers an empty page (no error toast) when there is no cursor or store.
  await until(
    () => tap.sent.some((m) => m.cmd === "history" && m.chat === newPeer),
    "history requested for mention-opened chat",
  );
  const historyReq = tap.sent.find((m) =>
    m.cmd === "history" && m.chat === newPeer
  );
  await until(
    () => tap.received.some((m) => m.id === historyReq.id),
    "empty history reply for mention-opened chat",
  );
  const historyRes = tap.received.find((m) => m.id === historyReq.id);
  assert.equal(historyRes.ok, true);
  assert.deepEqual(historyRes.data, []);
  assert.equal(await page.locator("#toast").isVisible(), false);
  await input.fill("第一則");
  await page.getByRole("button", { name: "送出", exact: true }).click();
  await until(
    () =>
      tap.sent.some((m) =>
        m.cmd === "send" && m.chat === newPeer && m.text === "第一則"
      ),
    "first message to the new chat",
  );
  // The daemon's refresh after that send brings the real row into this chat.
  const state = await h.state();
  tap.socket.send(JSON.stringify({
    chat: { mid: newPeer, name: "STUB 媽媽", lastTime: Date.now() },
    chatsRevision: state.chatsRevision + 1,
    boot: state.bootId,
  }));
  await page.locator("#active-name").getByText("STUB 媽媽").waitFor();
  assert.equal(await page.locator("#chat-options").isVisible(), true);
  newPeer = "";
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.locator("#active-name").getByText("STUB 家庭群組").waitFor();
  assert.equal(await page.locator("#chat-options").isVisible(), true);
  const text = "@STUB Alice @STUB User 看一下";
  await h.request({
    id: 90,
    cmd: "poke",
    chat: "cstub-family",
    text,
    mentions: [
      { start: 0, end: 11, mid: "ustub-alice", name: "STUB Alice" },
      { start: 12, end: 22, mid: "ustub-me-0000", name: "STUB User" },
    ],
  });
  const poked = log.locator("article.message-row").filter({ hasText: text });
  await poked.waitFor();
  assert.equal(await poked.locator("button.mention").count(), 1);
  assert.equal(
    await poked.locator("strong.mention").textContent(),
    "@STUB User",
  );
  await poked.getByRole("button", { name: "@STUB Alice" }).click();
  await page.locator("#active-name").getByText("STUB Alice", { exact: true })
    .waitFor();
  await log.getByText("明天的會議改十點").first().waitFor();
  // Inside Alice's own chat, her mention would reopen the same chat.
  const inAlice = "@STUB Alice 在嗎";
  await h.request({
    id: 91,
    cmd: "poke",
    chat: "ustub-alice",
    text: inAlice,
    mentions: [{ start: 0, end: 11, mid: "ustub-alice", name: "STUB Alice" }],
  });
  const own = log.locator("article.message-row").filter({ hasText: inAlice });
  await own.waitFor();
  assert.equal(await own.locator("button.mention").count(), 0);
  assert.equal(
    await own.locator("strong.mention").textContent(),
    "@STUB Alice",
  );
  // LINE emoji: the stand-in text becomes an inline image with that text as
  // its alt, and goes back to text when the CDN does not give an image.
  const sticonBase =
    "https://stickershop.line-scdn.net/sticonshop/v1/sticon/5ac1bfd5040ab15980c9b435/android";
  let brokenFetches = 0;
  await page.route(`${sticonBase}/099.png`, (route) => {
    brokenFetches++;
    return route.fulfill({ contentType: "image/png", body: "not a png" });
  });
  const withEmoji = "😀 好 (brown) 和 (sally)";
  await h.request({
    id: 92,
    cmd: "poke",
    chat: "ustub-alice",
    text: withEmoji,
    sticons: [
      { start: 5, end: 12, url: `${sticonBase}/001.png` },
      { start: 15, end: 22, url: `${sticonBase}/099.png` },
    ],
  });
  const emojiRow = log.locator("article.message-row").filter({
    has: page.locator("img.sticon"),
  });
  await emojiRow.waitFor();
  const shown = emojiRow.locator("img.sticon");
  await page.waitForFunction(() =>
    [...document.querySelectorAll("img.sticon")].some((image) =>
      image.complete && image.naturalWidth > 0
    )
  );
  assert.equal(await shown.count(), 1);
  assert.equal(await shown.getAttribute("alt"), "(brown)");
  assert.equal(await shown.getAttribute("src"), `${sticonBase}/001.png`);
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll(".message-text")].some((node) =>
        node.querySelector("img.sticon") &&
        node.textContent === "😀 好  和 (sally)"
      ),
  );
  const box = await shown.boundingBox();
  assert.ok(box && box.width >= 16 && box.height >= 16, "emoji is visible");
  // A failed emoji is drawn as text from then on, not fetched again.
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.locator("#active-name").getByText("STUB 家庭群組").waitFor();
  await page.locator("#chat-list").getByRole("button", { name: /^STUB Alice/ })
    .click();
  await emojiRow.waitFor();
  await emojiRow.locator("img.sticon").waitFor();
  assert.equal(await emojiRow.locator("img.sticon").count(), 1);
  assert.equal(brokenFetches, 1);
  h.step("sticon-inline-image");
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  h.step("mention-opens-chat");
  await page.locator("#chat-options > summary").click();
  await page.getByRole("button", { name: "隱藏", exact: true }).click();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).waitFor({
    state: "hidden",
  });
  await page.getByLabel("搜尋聊天").fill("STUB 家庭");
  await page.getByRole("button", { name: /STUB 家庭群組.*已隱藏/ }).click();
  await page.locator("#chat-options > summary").click();
  await page.getByRole("button", { name: "取消隱藏", exact: true }).click();
  await page.getByLabel("搜尋聊天").fill("");
  await page.getByRole("button", { name: /STUB 家庭群組/ }).waitFor();
  h.step("hide-search-unhide");
  await page.getByRole("button", { name: "設定" }).click();
  await page.getByRole("button", { name: "登出 LINE" }).click();
  await page.getByRole("button", { name: "登入 LINE" }).click();
  await page.getByAltText("LINE login QR code").waitFor({ timeout: 10000 });
  await page.locator("#login-pin").waitFor({ timeout: 12000 });
  await page.locator("#workspace").waitFor({ timeout: 12000 });
  assert.equal(
    await page.getByRole("button", { name: /STUB 家庭群組/ }).count(),
    0,
  );
  h.step("line-logout-qr-pin-login");
}
