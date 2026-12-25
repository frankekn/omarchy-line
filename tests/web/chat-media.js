// The photos and videos page of a chat, its lightbox over the whole list, and
// the way from a picture back to its message.
import { assert, tapSocket, until } from "./harness.js";

const CHAT = "cstub-photos";
const ID = (i) => String(570000000000001000n + BigInt(i));

async function openPage(page) {
  await page.locator("#chat-options > summary").click();
  await page.locator("#chat-media").click();
  await page.locator("#chat-media-dialog[open]").waitFor();
}
const tile = (page, i) =>
  page.locator(`#chat-media-grid .album-tile[data-message-id="${ID(i)}"]`);
const highlighted = (page, i) =>
  page.locator(`article.quote-target[data-message-id="${ID(i)}"]`).waitFor();
const loaded = (page, i) =>
  page.locator(`#messages article[data-message-id="${ID(i)}"]`).count();
const position = async (page) =>
  (await page.locator("#lightbox-name").textContent()).split("  ").at(-1);

async function browse(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1200, height: 800 },
  });
  const page = await context.newPage();
  let refuse = "", holdPage = false;
  const held = [];
  const tap = await tapSocket(page, {
    client(frame, { socket, server }) {
      if (frame.cmd !== "chatMedia") return true;
      if (refuse) {
        socket.send(
          JSON.stringify({ id: frame.id, ok: false, error: refuse }),
        );
        return false;
      }
      if (holdPage) {
        held.push(() => server.send(JSON.stringify(frame)));
        return false;
      }
      return true;
    },
  });
  const asked = (cmd) => tap.sent.filter((frame) => frame.cmd === cmd);
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 相片群組/ }).click();
  await page.locator(`article[data-message-id="${ID(299)}"]`).waitFor();

  // A failure offers a retry, which loads the first page.
  refuse = "no media today";
  await openPage(page);
  await page.getByText("no media today").waitFor();
  refuse = "";
  await page.locator("#chat-media-retry").click();
  await tile(page, 298).locator("img.album-thumb").waitFor();
  assert.equal(await page.getByText("no media today").count(), 0);
  assert.equal(await page.locator("#chat-media-retry").isVisible(), false);
  // The next page may already be loading, as the first one ends near by.
  await page.locator("#chat-media-status").waitFor({ state: "hidden" });
  h.step("first-page-after-retry");

  // Months, a video's play mark, an expired picture, and no recalled one.
  const months = await page.locator(".media-month > h3").allTextContents();
  assert.ok(months.length >= 2, months.join());
  assert.equal(new Set(months).size, months.length);
  assert.equal(await tile(page, 296).count(), 0);
  assert.equal(await tile(page, 290).locator(".video-play-mark").count(), 1);
  assert.equal(await tile(page, 288).textContent(), "Attachment unavailable");
  const box = await tile(page, 298).boundingBox();
  assert.ok(Math.abs(box.width - box.height) < 1, "square");
  // Only the tiles near the screen asked for a thumbnail.
  const tiles = await page.locator("#chat-media-grid .album-tile").count();
  assert.ok(asked("preview").length < tiles, `${tiles} tiles`);
  h.step("grid-by-month-with-lazy-thumbnails");

  // Scrolling reaches the oldest picture; equal times are neither lost nor
  // repeated between pages.
  const body = page.locator("#chat-media-body");
  await until(async () => {
    await body.evaluate((node) => node.scrollTop = node.scrollHeight);
    return await tile(page, 0).count() === 1;
  }, "the last page");
  const ids = await page.locator("#chat-media-grid .album-tile").evaluateAll(
    (nodes) => nodes.map((node) => node.dataset.messageId),
  );
  assert.deepEqual(
    ids,
    Array.from({ length: 150 }, (_, i) => 298 - i * 2)
      .filter((i) => i !== 296).map(ID),
  );
  assert.equal(await loaded(page, 100), 0, "no old message was loaded");
  h.step("scrolling-loads-every-page-once");

  // An old picture opens over the whole list, with its sender and date.
  await tile(page, 104).scrollIntoViewIfNeeded();
  await tile(page, 104).locator("img.album-thumb").waitFor();
  const top = await body.evaluate((node) => node.scrollTop);
  await tile(page, 104).click();
  const viewer = page.locator("#lightbox[open]"),
    image = page.locator("#lightbox-image");
  await viewer.waitFor();
  assert.equal(
    await page.locator("#lightbox-sender").textContent(),
    "我",
  );
  assert.match(await page.locator("#lightbox-date").textContent(), /\d{4}/);
  await until(
    async () => (await image.getAttribute("src"))?.includes("-full.png"),
    "the original",
  );
  // Past the video, straight to the next older picture.
  await page.keyboard.press("ArrowRight");
  assert.equal(
    await page.locator("#lightbox-sender").textContent(),
    "STUB 媽",
  );
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#chat-media-dialog").isVisible(), true);
  assert.equal(await body.evaluate((node) => node.scrollTop), top);
  await until(
    () => tile(page, 104).evaluate((node) => node === document.activeElement),
    "the tile has the focus again",
  );
  h.step("old-picture-in-the-lightbox-and-back");

  // The date closes both and pages back to the message.
  await tile(page, 104).click();
  await page.keyboard.press("ArrowRight");
  assert.equal(asked("markRead").length, 0, "no receipt behind a dialog");
  await page.locator("#lightbox-date").click();
  await viewer.waitFor({ state: "hidden" });
  await page.locator("#chat-media-dialog").waitFor({ state: "hidden" });
  await highlighted(page, 102);
  h.step("date-leads-to-the-message");

  // A video goes to its message too.
  await openPage(page);
  await tile(page, 290).click();
  await page.locator("#chat-media-dialog").waitFor({ state: "hidden" });
  await highlighted(page, 290);
  h.step("video-leads-to-its-message");

  // Stepping past the loaded end waits for the next page and goes on.
  holdPage = true;
  await openPage(page);
  await until(() => held.length === 1, "the first page");
  held.shift()();
  await tile(page, 200).waitFor();
  const count = await page.locator("#chat-media-grid .album-tile").count();
  assert.equal(count, 60);
  await tile(page, 180).click();
  await viewer.waitFor();
  assert.match(await position(page), /\+$/, "more to come");
  for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowRight");
  const last = await position(page);
  const [at, of] = last.match(/\d+/g);
  assert.equal(at, of, "the last loaded picture");
  assert.equal(await page.locator("#lightbox-next").isDisabled(), false);
  assert.equal(held.length, 1, "one request, however often one steps");
  holdPage = false;
  held.shift()();
  await until(
    async () => Number.parseInt(await position(page)) === Number(at) + 1,
    "the step into the next page",
  );
  await until(
    async () => (await image.getAttribute("src"))?.includes("-full.png"),
    "its original",
  );
  h.step("lightbox-loads-further-pages");

  // A recall and a local delete take the open picture away.
  const shown = async () =>
    decodeURIComponent(await image.getAttribute("src") ?? "");
  await page.keyboard.press("Escape");
  const before = asked("chatMedia").length;
  await body.evaluate((node) => node.scrollTop = 0);
  await tile(page, 278).click();
  await viewer.waitFor();
  const [first, total] = (await position(page)).match(/\d+/g).map(Number);
  // 278 is someone else's; 272 is the account's own, and can be recalled.
  await h.request({
    id: 1,
    cmd: "deleteMessage",
    chat: CHAT,
    messageId: ID(278),
  });
  await until(
    async () => (await position(page)).startsWith(`${first} / ${total - 1}`),
    "the next picture takes its place",
  );
  assert.equal(await tile(page, 278).count(), 0);
  assert.ok(await shown());
  await h.request({ id: 2, cmd: "unsend", chat: CHAT, messageId: ID(272) });
  await until(async () => await tile(page, 272).count() === 0, "the recall");
  assert.match(await position(page), new RegExp(`/ ${total - 2}`));
  assert.ok(asked("chatMedia").length <= before + 1);
  h.step("recall-and-delete-leave-the-list");

  // Another chat closes everything.
  await page.evaluate(() =>
    [...document.querySelectorAll("#chat-list button")].find((node) =>
      node.textContent.includes("STUB Alice")
    ).click()
  );
  await viewer.waitFor({ state: "hidden" });
  await page.locator("#chat-media-dialog").waitFor({ state: "hidden" });
  await until(
    async () =>
      (await page.locator("#active-name").textContent()) === "STUB Alice",
    "Alice",
  );
  await openPage(page);
  await page.getByText("No photos or videos in this chat yet.").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#chat-media-dialog").waitFor({ state: "hidden" });
  assert.equal(
    await page.locator("#active-name").textContent(),
    "STUB Alice",
    "Escape leaves the chat open",
  );
  h.step("chat-change-and-empty-chat");

  // From the conversation the lightbox has the same sender and date.
  await page.getByRole("button", { name: /STUB 相片群組/ }).click();
  const row = page.locator(`#messages article[data-message-id="${ID(298)}"]`);
  await row.locator("img.media-image").click();
  await viewer.waitFor();
  assert.equal(
    await page.locator("#lightbox-sender").textContent(),
    "STUB 妹",
  );
  await page.locator("#lightbox-date").click();
  await viewer.waitFor({ state: "hidden" });
  await highlighted(page, 298);
  h.step("conversation-lightbox-has-sender-and-date");
  await context.close();
}

/** Events were missed: what they recalled may still be on the screen. */
async function missedEvents(h) {
  const context = await h.context({ locale: "zh-TW" });
  const page = await context.newPage();
  let dropped = false;
  const tap = await tapSocket(page, {
    server(frame) {
      // The socket is up, but this recall never reaches the page. The state
      // that follows a moment later names it too.
      if (dropped && (frame.event || frame.web)) return false;
      return true;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 相片群組/ }).click();
  await openPage(page);
  // Older than the open conversation, which reads its own messages again.
  assert.equal(await loaded(page, 218), 0);
  await tile(page, 218).waitFor();
  dropped = true;
  await h.request({ id: 3, cmd: "unsend", chat: CHAT, messageId: ID(218) });
  const recall = () =>
    tap.received.findLast((frame) => frame.event?.kind === "unsend");
  await until(() => recall()?.event.messageId === ID(218), "the recall");
  await until(
    () =>
      tap.received.indexOf(recall()) <
        tap.received.findLastIndex((frame) => frame.web === "state"),
    "the state after it",
  );
  assert.equal(await tile(page, 218).count(), 1);
  const cursor = recall();
  tap.socket.send(JSON.stringify({
    web: "events",
    events: {
      bootId: cursor.boot,
      truncated: true,
      reason: "gap",
      seq: cursor.event.seq,
      events: [],
    },
  }));
  await until(async () => await tile(page, 218).count() === 0, "a fresh list");
  assert.ok(await tile(page, 216).count());
  h.step("a-gap-in-the-events-reads-the-list-again");
  await context.close();
}

async function phone(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 相片群組/ }).tap();
  await page.locator("#chat-options > summary").tap();
  await page.locator("#chat-media").tap();
  await tile(page, 298).locator("img.album-thumb").waitFor();
  await tile(page, 298).tap();
  await page.locator("#lightbox[open]").waitFor();
  const date = await page.locator("#lightbox-date").boundingBox();
  assert.ok(date.height >= 44 && date.width >= 44, "touch target");
  assert.ok(date.x >= 0 && date.x + date.width <= 390);
  await page.locator("#lightbox-date").tap();
  await highlighted(page, 298);
  assert.equal(await page.locator("#chat-view").isVisible(), true);
  h.step("phone-goes-from-picture-to-message");
  await context.close();
}

export async function chatMedia(h) {
  await browse(h);
  await missedEvents(h);
  await phone(h);
}
