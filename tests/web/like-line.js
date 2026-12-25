// People, gestures and menus in a conversation behave like the LINE app.
import {
  assert,
  CHAT,
  phoneBackButton,
  phoneKeyboard,
  tapSocket,
  touches,
  until,
} from "./harness.js";

const ANN = "u" + "a".repeat(32), BOB = "u" + "b".repeat(32);
const FIRST = 800000;
const family = /STUB 家庭群組/;
export const row = (n, extra = {}) => ({
  id: String(FIRST + n),
  chat: CHAT,
  from: n % 2 ? BOB : ANN,
  fromName: n % 2 ? "Bob 林" : "Ann Lee",
  text: `Row ${n}`,
  contentType: "NONE",
  time: Date.now() - 3600_000 + n * 60_000,
  mediaState: "ok",
  ...extra,
});

/** Opens the group with the given rows. Older pages and Ann's chat are served
    from here too; anything else reaches the stub. */
export async function openGroup(
  h,
  { rows, phone = false, keys, locale = "en-US", personal = [], hooks = {} },
) {
  const context = await h.context({
    locale,
    ...(phone
      ? {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      }
      : { viewport: { width: 1200, height: 800 } }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const keyboard = phone ? await phoneKeyboard(page, keys) : null;
  const back = phone ? await phoneBackButton(page) : null;
  const tap = await tapSocket(page, {
    client(frame, connection) {
      const answer = (data) => {
        connection.socket.send(
          JSON.stringify({ id: frame.id, ok: true, data }),
        );
        return false;
      };
      if (frame.cmd === "history" && frame.chat === CHAT) {
        const end = frame.before
          ? rows.findIndex((item) => item.id === frame.before)
          : rows.length;
        return answer(rows.slice(Math.max(0, end - frame.count), end));
      }
      if (frame.cmd === "history" && frame.chat === ANN) {
        return answer(personal);
      }
      if (["markRead", "react"].includes(frame.cmd)) return answer({});
      return hooks.client?.(frame, connection);
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: family }).click();
  await page.locator(`article[data-message-id="${rows.at(-1).id}"]`).waitFor();
  await page.locator("#active-count:not(:empty)").waitFor();
  return {
    context,
    page,
    tap,
    keyboard,
    back,
    log: page.locator("#messages"),
    menu: page.getByRole("menu", { name: /^(Message actions|訊息動作)$/ }),
    message: (n) => page.locator(`article[data-message-id="${FIRST + n}"]`),
  };
}
export const title = (page) => page.locator("#active-name").textContent();

async function personOnPhone(h) {
  const avatar = `${h.stateDir}/media/avatars/stub-ustub-mom.png`;
  const rows = Array.from(
    { length: 45 },
    (_, n) => row(n, n % 2 ? {} : { fromAvatar: avatar }),
  );
  const { context, page, tap, keyboard, log, message } = await openGroup(h, {
    rows,
    phone: true,
    keys: { closing: 250 },
    personal: [{ ...row(0), id: "1:1", chat: ANN, text: "Only for you" }],
  });
  const group = await title(page);
  await log.evaluate((list) => {
    list.scrollTop = 900;
  });
  await page.locator("#jump-latest:not([hidden])").waitFor();
  const n = await page.evaluate((first) => {
    const area = document.getElementById("messages").getBoundingClientRect();
    const found = [...document.querySelectorAll(".sender-open")].find(
      (node) => {
        const box = node.getBoundingClientRect();
        return node.title.includes("Ann") && box.top > area.top + 60;
      },
    );
    return Number(found.closest("article").dataset.messageId) - first;
  }, FIRST);
  const settled = () =>
    page.evaluate(() =>
      new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
      )
    );
  await settled();
  const before = await message(n).boundingBox();
  await message(n).getByRole("button", { name: "Chat with Ann Lee" }).tap();
  await until(async () => await title(page) === "Ann Lee", "Ann's chat");
  await page.getByText("Only for you").waitFor();
  assert.equal(await page.locator("#active-count").textContent(), "");
  // She has no row in the chat list, so the picture comes from her message.
  assert.match(
    await page.locator("#active-avatar img").getAttribute("src"),
    /stub-ustub-mom\.png/,
  );
  await page.locator("#message-input").fill("Hi Ann");
  await page.locator("#send").tap();
  await until(
    () =>
      tap.sent.some((frame) =>
        frame.cmd === "send" && frame.chat === ANN && frame.text === "Hi Ann"
      ),
    "a message to Ann",
  );
  h.step("a sender's picture opens the 1:1 chat, also without a chat row");

  // Back goes to the group first, to the place that was being read, and puts
  // the keyboard away.
  const atPlace = async (what) => {
    await until(async () => await title(page) === group, what);
    await message(n).waitFor();
    await keyboard.settled(false);
    await page.waitForTimeout(200);
    const after = await message(n).boundingBox();
    assert.ok(
      Math.abs(after.y - before.y) <= 2,
      JSON.stringify({ what, before, after }),
    );
  };
  assert.equal(keyboard.open, true);
  await page.goBack();
  await atPlace("the group again");
  await message(n).getByRole("button", { name: "Chat with Ann Lee" }).tap();
  await until(async () => await title(page) === "Ann Lee", "Ann once more");
  await page.locator("#message-input").tap();
  await keyboard.settled(true);
  await page.locator("#back").tap();
  await atPlace("by the header, while typing");
  await page.goBack();
  await page.locator("#workspace:not(.chat-open)").waitFor();
  h.step("back returns to the reading place in the group, then to the list");

  // The header's back button takes the same two steps.
  await page.getByRole("button", { name: family }).tap();
  await message(44).waitFor();
  await message(44).getByRole("button", { name: "Chat with Ann Lee" }).tap();
  await until(async () => await title(page) === "Ann Lee", "Ann's chat again");
  await page.locator("#back").tap();
  await until(async () => await title(page) === group, "the group by button");
  assert.equal(await page.locator("#workspace.chat-open").count(), 1);
  await page.locator("#back").tap();
  await page.locator("#workspace:not(.chat-open)").waitFor();
  // Every entry is gone: the page is where it started.
  await until(
    () => page.evaluate(() => !globalThis.history.state?.chat),
    "no leftover history entries",
  );
  h.step("the back button takes the same steps and leaves nothing behind");
  await context.close();
}

async function personAndNameOnDesktop(h) {
  const { context, page, tap, message } = await openGroup(h, {
    rows: [row(0), row(1), row(2)],
  });
  assert.match(await page.locator("#active-count").textContent(), /^\(\d+\)$/);
  assert.match(
    await page.locator("#active-count").getAttribute("title"),
    /^\d+ members$/,
  );
  const input = page.locator("#message-input");
  await input.fill("Hello");
  await message(1).locator(".sender").click();
  assert.equal(await input.inputValue(), "Hello @Bob 林 ");
  assert.equal(
    await input.evaluate((node) => node === document.activeElement),
    true,
  );
  await page.keyboard.type("see you");
  await page.keyboard.press("Enter");
  await until(
    () => tap.sent.some((frame) => frame.cmd === "send"),
    "the mention sent",
  );
  const sent = tap.sent.find((frame) => frame.cmd === "send");
  assert.equal(sent.text, "Hello @Bob 林 see you");
  assert.equal(sent.mentions.length, 1);
  assert.equal(sent.mentions[0].mid, BOB);
  assert.equal(
    sent.text.slice(sent.mentions[0].start, sent.mentions[0].end),
    "@Bob 林",
  );
  h.step("a tap on a name mentions that person");

  const depth = await page.evaluate(() => globalThis.history.length);
  await message(0).locator(".sender-open").click();
  await until(async () => await title(page) === "Ann Lee", "Ann's chat");
  assert.equal(
    await page.evaluate(() => globalThis.history.length),
    depth,
    "side by side, a person adds no history entry",
  );
  const asked = (chat) =>
    tap.sent.filter((frame) => frame.cmd === "history" && frame.chat === chat);
  assert.equal(asked(ANN)[0].recent, true, "a person may not be stored yet");
  assert.ok(asked(CHAT).every((frame) => !("recent" in frame)));
  h.step("on a wide window a picture opens the chat in place");
  await context.close();
}

async function holdAndSwipe(h) {
  const { context, page, menu, log, message } = await openGroup(h, {
    phone: true,
    rows: [
      row(0),
      row(1, { text: "See https://example.test/a" }),
      row(2, {
        replyTo: { id: String(FIRST), fromName: "Bob", text: "Row 0" },
      }),
      row(3),
    ],
  });
  const text = (n) => message(n).locator(".message-text");
  const reply = page.locator("#reply-target");
  // A short tap and a scroll are neither.
  await touches(text(3), [["touchstart"], 100, ["touchend"], 500]);
  await touches(text(3), [["touchstart"], ["touchmove", 2, 30], 600, [
    "touchend",
    2,
    30,
  ]]);
  assert.equal(await menu.isVisible(), false);

  const cancelled = await touches(text(3), [["touchstart"], 560, [
    "touchmove",
    3,
    3,
  ], ["touchend"]]);
  assert.deepEqual(
    cancelled,
    [false, true, true],
    "no scroll or click follows",
  );
  assert.equal(await menu.isVisible(), true);
  // The menu leaves the held bubble in view.
  const bubble = await message(3).locator(".bubble").boundingBox();
  const box = await menu.boundingBox();
  assert.ok(
    box.y >= bubble.y + bubble.height || box.y + box.height <= bubble.y,
    JSON.stringify({ bubble, box }),
  );
  assert.equal(
    await message(3).locator(".message-more").evaluate((node) =>
      getComputedStyle(node).opacity
    ),
    "0",
    "the held message keeps its time",
  );
  // No item looks chosen yet, and the arrow keys still reach them all.
  assert.equal(await menu.locator(":focus").count(), 0);
  await page.keyboard.press("ArrowUp");
  assert.equal(await menu.locator(":focus").textContent(), "Delete");
  await menu.getByRole("menuitem", { name: "Reply", exact: true }).tap();
  assert.match(await reply.textContent(), /Row 3/);
  await page.locator("#cancel-reply").tap();
  h.step("holding a message opens its menu beside it");

  // A link keeps the browser's own hold. A quote is part of the message.
  await touches(message(1).locator("a[href]"), [["touchstart"], 560, [
    "touchend",
  ]]);
  assert.equal(await menu.isVisible(), false);
  await touches(message(2).locator(".quote"), [["touchstart"], 560, [
    "touchend",
  ]]);
  assert.equal(await menu.isVisible(), true);
  await page.keyboard.press("Escape");
  h.step("a link keeps its own hold and a quote opens the menu");

  const marker = page.locator(".swipe-reply");
  await touches(text(0), [["touchstart"], ["touchmove", -20, 2], [
    "touchmove",
    -90,
    4,
  ]]);
  assert.equal(await marker.isVisible(), true);
  assert.match(await marker.getAttribute("class"), /armed/);
  assert.notEqual(
    await message(0).evaluate((node) => getComputedStyle(node).transform),
    "none",
  );
  await touches(text(0), [["touchend"]]);
  assert.match(await reply.textContent(), /Ann Lee.*Row 0/);
  assert.equal(await marker.isVisible(), false);
  assert.equal(await message(0).getAttribute("style") || "", "");
  await page.locator("#cancel-reply").tap();
  // Too short, to the right, or mostly up and down: nothing.
  for (
    const moves of [
      [["touchmove", -20, 0], ["touchmove", -50, 0]],
      [["touchmove", 40, 0], ["touchmove", 90, 0]],
      [["touchmove", -14, 20], ["touchmove", -90, 80]],
    ]
  ) {
    await touches(text(0), [["touchstart"], ...moves, ["touchend"]]);
    assert.equal(await reply.isVisible(), false, JSON.stringify(moves));
    assert.equal(await message(0).getAttribute("style") || "", "");
  }
  // A cancelled touch puts the message back without replying.
  await touches(text(0), [["touchstart"], ["touchmove", -20, 0], [
    "touchmove",
    -90,
    0,
  ], ["touchcancel"]]);
  assert.equal(await reply.isVisible(), false);
  assert.equal(await marker.isVisible(), false);
  assert.equal(
    await log.evaluate((list) => list.scrollWidth <= list.clientWidth),
    true,
  );
  h.step("swiping a message left replies to it");
  await context.close();
}

async function rightClick(h) {
  const { context, page, menu, log, message } = await openGroup(h, {
    rows: [
      row(0, { text: "Words that can be selected" }),
      row(1, { text: "See https://example.test/a" }),
      row(2, {
        contentType: "IMAGE",
        text: "",
        hasMedia: true,
        previewable: true,
        mediaPath: `${h.stateDir}/media/stub-shot1.png`,
      }),
      row(3, { contentType: "CHATEVENT", text: "" }),
    ],
  });
  const text = message(0).locator(".message-text");
  await text.click({ button: "right", position: { x: 30, y: 10 } });
  const words = await text.boundingBox();
  await menu.waitFor();
  const box = await menu.boundingBox();
  assert.ok(
    Math.abs(box.x - words.x - 30) <= 1 && Math.abs(box.y - words.y - 10) <= 1,
    JSON.stringify({ box, words }),
  );
  // The button's own release does not close it again.
  assert.equal(await menu.locator(":focus").textContent(), "Reply");
  await page.keyboard.press("Escape");
  // Near the corner it opens towards the middle.
  await page.setViewportSize({ width: 1200, height: 420 });
  const last = message(0).locator(".message-text");
  await last.scrollIntoViewIfNeeded();
  await last.click({ button: "right" });
  const low = await menu.boundingBox();
  assert.ok(low.y >= 0 && low.y + low.height <= 420, JSON.stringify(low));
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1200, height: 800 });
  h.step("a right click opens the message menu at the pointer");

  // The browser's own menu stays for a link, a picture, a notice, a selection
  // and whenever Shift is held.
  const kept = (locator, options) =>
    locator.evaluate((node, options) => {
      node.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 2,
          pointerType: "mouse",
        }),
      );
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        ...options,
      });
      node.dispatchEvent(event);
      return !event.defaultPrevented;
    }, options);
  assert.equal(await kept(message(1).locator("a[href]")), true);
  assert.equal(await kept(message(2).locator("img.media-image")), true);
  assert.equal(await kept(message(3).locator(".message-text")), true);
  assert.equal(await kept(text, { shiftKey: true }), true);
  await text.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  assert.equal(await kept(text), true);
  assert.equal(
    await page.evaluate(() => getSelection().toString()),
    "Words that can be selected",
  );
  assert.equal(await menu.isVisible(), false);
  await page.evaluate(() => getSelection().removeAllRanges());
  assert.equal(await kept(text), false);
  assert.equal(await menu.isVisible(), true);
  await page.keyboard.press("Escape");
  assert.equal(await log.isVisible(), true);
  h.step("the browser's own menu stays for links, pictures and selections");
  await context.close();
}

async function stickersAndQuotes(h) {
  const stickerUrl =
    "https://stickershop.line-scdn.net/stickershop/v1/sticker/52002734/android/sticker.png";
  const emoji =
    "https://stickershop.line-scdn.net/sticonshop/v1/sticon/5ac1bfd5040ab15980c9b435/android/001.png";
  const photo = `${h.stateDir}/media/stub-shot1.png`;
  const sticker = { contentType: "STICKER", text: "", stickerUrl };
  const quoted = (n, extra) => ({
    replyTo: { id: String(FIRST + n), fromName: "Ann Lee", text: "", ...extra },
  });
  const { context, page, tap, menu, message } = await openGroup(h, {
    phone: true,
    rows: [
      row(0, { ...sticker, stickerPackageId: "11537" }),
      row(1, sticker),
      row(2, {
        contentType: "IMAGE",
        text: "",
        hasMedia: true,
        previewable: true,
        mediaPath: photo,
      }),
      row(3, quoted(0, { contentType: "STICKER", stickerUrl })),
      row(4, quoted(2, { contentType: "IMAGE" })),
      row(5, {
        text: "(a) (b)",
        sticons: [{ start: 0, end: 3, url: emoji }, {
          start: 4,
          end: 7,
          url: emoji,
        }],
      }),
    ],
  });
  const link = message(0).locator("a.sticker-link");
  assert.deepEqual(
    await link.evaluate((node) => [node.href, node.target, node.rel]),
    [
      "https://store.line.me/stickershop/product/11537/en",
      "_blank",
      "noopener noreferrer",
    ],
  );
  assert.equal(await message(1).locator("a").count(), 0);
  h.step("a sticker opens its pack in the shop");

  const held = await touches(link, [["touchstart"], 560, ["touchend"]]);
  assert.deepEqual(held, [false, true], "the release does not open the shop");
  assert.equal(await menu.isVisible(), true);
  await page.keyboard.press("Escape");
  await link.click({ button: "right" });
  assert.equal(await menu.isVisible(), true);
  await page.keyboard.press("Escape");
  await touches(link, [["touchstart"], ["touchmove", -20, 2], [
    "touchmove",
    -90,
    4,
  ], ["touchend"]]);
  const bar = page.locator("#reply-target");
  assert.match(await bar.textContent(), /Ann Lee: Sticker/);
  h.step("holding or swiping a sticker acts on the message");

  await page.locator("#stickers").tap();
  await page.locator("#sticker-content .sticker-cell").first().tap();
  await page.locator("#sticker-preview-send").tap();
  await until(
    () => tap.sent.some((frame) => frame.cmd === "sendSticker"),
    "the sticker",
  );
  assert.equal(
    tap.sent.find((frame) => frame.cmd === "sendSticker").replyTo,
    String(FIRST),
  );
  await page.locator(".message-row.own .quote img.quote-picture").waitFor();
  assert.equal(await bar.isVisible(), false);
  h.step("a sticker sent while replying carries the quote");

  const quote = (n) => message(n).locator(".quote");
  assert.match(await quote(3).textContent(), /Ann Lee.*Sticker/);
  assert.match(await quote(4).textContent(), /Ann Lee.*Image/);
  for (const n of [3, 4]) {
    const box = await quote(n).locator("img.quote-picture").boundingBox();
    assert.deepEqual([box.width, box.height], [36, 36]);
  }
  assert.equal(
    await message(5).locator(".bubble").evaluate((node) =>
      getComputedStyle(node).backgroundColor
    ),
    "rgba(0, 0, 0, 0)",
  );
  assert.ok(
    (await message(5).locator("img.sticon").first().boundingBox()).width >= 56,
  );
  h.step("quotes show the picture, and LINE emoji alone show large");
  await context.close();
}

// The daemon sends the id itself when it could not look a name up.
async function unresolvedName(h) {
  const id = "u" + "e".repeat(32);
  const { context, page, tap, message } = await openGroup(h, {
    rows: [row(0, { from: id, fromName: id })],
  });
  const sender = message(0).locator(".sender");
  assert.equal(await sender.textContent(), "A member");
  await sender.click();
  assert.equal(
    await page.getByLabel("Message", { exact: true }).textContent(),
    "",
    "an id is not put into the message",
  );
  await page.getByRole("button", { name: "Chat with A member" }).click();
  await until(async () => await title(page) === "A member", "their chat");
  assert.ok(
    tap.sent.some((frame) => frame.cmd === "history" && frame.chat === id),
  );
  assert.ok(!(await page.locator("body").innerText()).includes(id));
  h.step("someone without a known name is never shown as an id");
  await context.close();
}

export async function likeLine(h) {
  await unresolvedName(h);
  await personOnPhone(h);
  await personAndNameOnDesktop(h);
  await holdAndSwipe(h);
  await rightClick(h);
  await stickersAndQuotes(h);
}
