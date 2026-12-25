// Stickers with a sound, received and in the picker, like the LINE app.
import { Buffer } from "node:buffer";
import { assert, touches, until } from "./harness.js";
import { openGroup, row } from "./like-line.js";

const CDN = "https://stickershop.line-scdn.net/stickershop/v1/sticker";
const picture = (id) => `${CDN}/${id}/android/sticker_animation.png`;
const sound = (id) => `${CDN}/${id}/android/sticker_sound.m4a`;
const sticker = (id, extra = {}) => ({
  contentType: "STICKER",
  text: "",
  stickerUrl: picture(id),
  stickerSoundUrl: sound(id),
  stickerPackageId: "90000100",
  ...extra,
});
const PLAY = "Play sticker sound", STORE = "Open in LINE STORE";
const PACK = "https://store.line.me/stickershop/product/90000100/en";

// Two seconds of red, then blue for good, 16x16.
const ANIMATION =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJc" +
  "TWAAAACGFjVEwAAAACAAAAAYSKo+YAAAAaZmNUTAAAAAAAAAAQAAAAEAAAAAAAAAAAAAIA" +
  "AQAAKLNaFAAAABdJREFUeJxj/MtAGmAhUf2ohlENQ0gDAGgAATv1oCkCAAAAGmZjVEwAAA" +
  "ABAAAAEAAAABAAAAAAAAAAAAACAAEAALPAsMAAAAAdZmRBVAAAAAJ4nGNkYPjHQApgIUn1" +
  "qIZRDUNKAwBpEwE8GdbA9wAAAABJRU5ErkJggg==";

/** Ten seconds of silence, 8 kHz mono. */
function silence() {
  const length = 80_000, bytes = Buffer.alloc(44 + length, 128);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(36 + length, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(8000, 28);
  bytes.writeUInt16LE(1, 32);
  bytes.writeUInt16LE(8, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(length, 40);
  return bytes;
}

/** Opens the group with the CDN's sounds answered here. */
async function openSounds(h, options) {
  const opened = await openGroup(h, options);
  const { context, page } = opened;
  const body = silence();
  await context.route(
    /\/sticker_sound\.m4a$/,
    (route) =>
      route.fulfill({
        body,
        contentType: "audio/wav",
        headers: { "access-control-allow-origin": "*" },
      }),
  );
  await context.route(
    "https://store.line.me/**",
    (route) => route.fulfill({ body: "store", contentType: "text/html" }),
  );
  // A video without a picture gives up quietly.
  await context.route(
    "**/api/open?**",
    (route) => route.fulfill({ body, contentType: "audio/wav" }),
  );
  // Every player the page starts, and whether the tap itself started it.
  await page.evaluate(() => {
    const played = globalThis.__played = [];
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      played.push({
        player: this,
        inTap: globalThis.event?.type === "click",
      });
      return play.call(this);
    };
  });
  return {
    ...opened,
    /** The sticker of every sound started so far. */
    started: () =>
      page.evaluate(() =>
        globalThis.__played.map(({ player }) =>
          player.src.match(/\/sticker\/(\d+)\//)?.[1] ?? player.localName
        )
      ),
    /** What can be heard now. */
    heard: () =>
      page.evaluate(() =>
        globalThis.__played.filter(({ player }) =>
          !player.paused && !player.error
        ).map((
          { player },
        ) => player.src.match(/\/sticker\/(\d+)\//)?.[1] ?? player.localName)
      ),
  };
}

/** The colour in the middle of a picture as the reader sees it. */
async function colour(page, locator) {
  const shot = (await locator.screenshot()).toString("base64");
  return await page.evaluate(async (shot) => {
    const image = new Image();
    image.src = `data:image/png;base64,${shot}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const pen = canvas.getContext("2d");
    pen.drawImage(image, -image.width / 2, -image.height / 2);
    const [red, , blue] = pen.getImageData(0, 0, 1, 1).data;
    return red > blue ? "red" : "blue";
  }, shot);
}

async function inTheChat(h) {
  const rows = [
    row(0, sticker("90000101")),
    row(1, sticker("90000102")),
    row(2, sticker("90000103", { stickerSoundUrl: undefined })),
    row(3, { contentType: "VIDEO", text: "", hasMedia: true }),
  ];
  const { context, page, tap, menu, message, started, heard } =
    await openSounds(h, { rows, phone: true });
  const play = (n) => message(n).getByRole("button", { name: PLAY });
  assert.equal(await page.getByRole("button", { name: PLAY }).count(), 2);
  assert.equal(await message(2).locator("a.sticker-link").count(), 1);
  const box = await play(0).boundingBox();
  assert.deepEqual([box.width, box.height], [150, 150]);
  assert.equal(
    await message(0).locator(".bubble").evaluate((node) =>
      getComputedStyle(node).backgroundColor
    ),
    "rgba(0, 0, 0, 0)",
  );
  h.step("a sound sticker says so, and one without still opens its pack");

  const address = page.url(), pages = context.pages().length;
  await play(0).tap();
  await until(
    () => page.evaluate(() => globalThis.__played[0]?.player.currentTime > 0),
    "the sound",
  );
  assert.deepEqual(await heard(), ["90000101"]);
  assert.equal(
    await page.evaluate(() => globalThis.__played[0].inTap),
    true,
    "an iPhone plays nothing that starts after the tap",
  );
  assert.equal(page.url(), address);
  assert.equal(context.pages().length, pages);
  h.step("a tap plays it and stays in the chat");

  await play(0).tap();
  assert.deepEqual(await started(), ["90000101", "90000101"]);
  assert.deepEqual(await heard(), ["90000101"]);
  await play(1).tap();
  assert.deepEqual(await heard(), ["90000102"]);
  h.step("a second tap starts over, and another sticker takes over");

  await message(3).getByRole("button", { name: "Play video" }).tap();
  await until(
    async () => !(await heard()).includes("90000102"),
    "the video takes over",
  );
  h.step("a video stops it");

  // One that arrives stays silent.
  const before = (await started()).length;
  tap.socket.send(JSON.stringify({
    event: {
      seq: Math.max(...(await h.state()).events.map((event) => event.seq), 0) +
        1,
      at: Date.now(),
      kind: "message",
      chat: rows[0].chat,
      message: row(4, sticker("90000104")),
    },
    boot: (await h.state()).bootId,
  }));
  await play(4).waitFor();
  await page.waitForTimeout(200);
  assert.equal((await started()).length, before);
  h.step("nothing plays by itself");

  const held = await touches(play(0), [["touchstart"], 560, ["touchend"]]);
  assert.deepEqual(held, [false, true], "the release plays nothing");
  assert.equal(await menu.isVisible(), true);
  assert.equal((await started()).length, before);
  const opening = context.waitForEvent("page");
  await menu.getByRole("menuitem", { name: STORE }).tap();
  const store = await opening;
  await until(() => store.url() === PACK, "the pack");
  await store.close();
  await play(1).click({ button: "right" });
  assert.equal(await menu.isVisible(), true);
  await page.keyboard.press("Escape");
  await message(2).locator("a.sticker-link").click({ button: "right" });
  assert.equal(await menu.isVisible(), true);
  assert.equal(
    await menu.getByRole("menuitem", { name: STORE }).count(),
    0,
    "its own tap already does that",
  );
  await page.keyboard.press("Escape");
  h.step("holding or right-clicking it opens the menu, which has its pack");

  await play(0).focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await heard(), ["90000101"]);
  await page.locator("#back").tap();
  assert.deepEqual(await heard(), []);
  h.step("the keyboard plays it, and leaving the chat stops it");
  await context.close();
}

async function animation(h) {
  const { context, page, message } = await openSounds({
    ...h,
    // Playwright's WebKit adds a style to the page for a screenshot. The
    // other tests here run under the page's own policy.
    async context(options) {
      const context = await h.context({ ...options, bypassCSP: true });
      await context.route(
        picture("90000101"),
        (route) =>
          route.fulfill({
            body: Buffer.from(ANIMATION, "base64"),
            contentType: "image/png",
          }),
      );
      return context;
    },
  }, { rows: [row(0, sticker("90000101"))] });
  const play = message(0).getByRole("button", { name: PLAY });
  const shown = () => colour(page, play);
  for (let i = 0; i < 2; i++) {
    await until(async () => await shown() === "blue", "the end of it");
    await play.click();
    await until(async () => await shown() === "red", "the start again", 1500);
  }
  h.step("a tap starts the animation over");
  await context.close();
}

async function endings(h) {
  const { context, page, message, heard } = await openSounds(h, {
    rows: [row(0, sticker("90000101")), row(1, sticker("90000102"))],
  });
  const play = (n) => message(n).getByRole("button", { name: PLAY });
  await play(0).click();
  assert.deepEqual(await heard(), ["90000101"]);
  await page.locator('.chat-row[data-chat-id="ustub-alice"]').click();
  await until(async () => (await heard()).length === 0, "silence");
  h.step("another chat stops it");

  // The stub's own sound sticker.
  await page.getByRole("button", { name: PLAY }).click();
  assert.deepEqual(await heard(), ["90000101"]);
  await page.locator('.chat-row[data-chat-id="cstub-family"]').click();
  await play(1).waitFor();
  await context.unroute(/\/sticker_sound\.m4a$/);
  await context.route(
    /\/sticker_sound\.m4a$/,
    (route) => route.fulfill({ contentType: "audio/m4a", body: "not audio" }),
  );
  await play(1).click();
  await page.locator("#toast").getByText("Couldn't play the sticker sound")
    .waitFor();
  const image = message(1).locator("img.sticker-image");
  await until(
    () => image.evaluate((node) => node.complete && node.naturalWidth > 0),
    "the picture",
  );
  h.step("a sound that does not load says so and leaves the picture");

  await context.unroute(/\/sticker_sound\.m4a$/);
  const body = silence();
  await context.route(
    /\/sticker_sound\.m4a$/,
    (route) => route.fulfill({ contentType: "audio/wav", body }),
  );
  await play(0).click();
  assert.deepEqual(await heard(), ["90000101"]);
  await h.request({ cmd: "logout" });
  await until(async () => (await heard()).length === 0, "silence");
  h.step("a logout stops it");
  await context.close();
}

async function inThePicker(h, phone) {
  const { context, page, tap, started, heard } = await openSounds(h, {
    rows: [row(0)],
    phone,
  });
  const picker = page.locator("#sticker-picker"),
    preview = page.locator("#sticker-preview");
  const sent = () =>
    tap.sent.filter((frame) => frame.cmd === "sendSticker").length;
  await page.locator("#stickers").click();
  await picker.getByRole("tab", { name: "STUB 有聲貼圖" }).click();
  const cells = picker.getByRole("tabpanel", { name: "STUB 有聲貼圖" })
    .locator(".sticker-cell");
  if (!phone) {
    await cells.first().click();
    await until(() => sent() === 1, "the sticker");
    await page.locator(".message-row.own .sticker-play").waitFor();
    assert.deepEqual(await started(), []);
    h.step("with a mouse a click sends it and plays nothing");
    await context.close();
    return;
  }
  await cells.first().tap();
  assert.equal(await preview.locator(".sticker-sound-mark").isVisible(), true);
  assert.deepEqual(await heard(), ["90000101"]);
  await cells.nth(1).tap();
  assert.deepEqual(await heard(), ["90000102"]);
  await preview.getByRole("button", { name: "Close" }).tap();
  assert.deepEqual(await heard(), []);
  assert.equal(sent(), 0);
  await picker.getByRole("tab", { name: "STUB 動起來的貼圖" }).tap();
  await picker.getByRole("tabpanel", { name: "STUB 動起來的貼圖" })
    .locator(".sticker-cell").first().tap();
  assert.equal(await preview.isVisible(), true);
  assert.equal(await preview.locator(".sticker-sound-mark").count(), 0);
  assert.equal((await started()).length, 2);
  h.step("on a phone the preview of a sound sticker plays it");
  await context.close();
}

export async function likeLineSound(h) {
  await inTheChat(h);
  await animation(h);
  await inThePicker(h, true);
  await inThePicker(h, false);
  await endings(h);
}
