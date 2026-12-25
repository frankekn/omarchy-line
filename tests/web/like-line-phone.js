// A phone's keyboard comes and goes without disturbing the conversation, like
// in the LINE app.
import { assert, oldIphoneTap, touches, until } from "./harness.js";
import { openGroup, row, title } from "./like-line.js";

const hold = [["touchstart"], 560, ["touchend"]];
const answer = [["touchstart"], ["touchmove", -20, 2], ["touchmove", -90, 4], [
  "touchend",
]];

/** Taps the message field and waits for the keyboard. */
async function type({ page, keyboard }, text = "") {
  await page.locator("#message-input").tap();
  await keyboard.settled(true);
  if (text) await page.keyboard.type(text);
}
const typing = (page) =>
  page.evaluate(() => document.activeElement.id === "message-input");

async function menuWhileTyping(h) {
  const opened = await openGroup(h, {
    phone: true,
    rows: [
      ...Array.from({ length: 42 }, (_, n) => row(n)),
      row(42, {
        contentType: "IMAGE",
        text: "",
        hasMedia: true,
        previewable: true,
        mediaPath: `${h.stateDir}/media/stub-shot1.png`,
      }),
      row(43),
      row(44),
    ],
  });
  const { context, page, tap, keyboard, menu, message } = opened;
  const input = page.locator("#message-input"),
    text = (n) => message(n).locator(".message-text");
  await type(opened, "Hello");
  const still = async (what) => {
    // Long enough for a keyboard that did close.
    await page.waitForTimeout(250);
    assert.deepEqual([keyboard.open, keyboard.changes], [true, 1], what);
    assert.equal(await typing(page), true, what);
  };
  /** The keyboard leaves little room, but the held words can still be read. */
  const beside = async (n) => {
    const held = await text(n).boundingBox(), box = await menu.boundingBox();
    const covered = Math.min(box.y + box.height, held.y + held.height) -
      Math.max(box.y, held.y);
    const top = box.y - await keyboard.offset();
    assert.ok(
      top >= 8 && top + box.height <= 500 && covered <= held.height / 4,
      JSON.stringify({ top, held, box }),
    );
  };
  await touches(text(44), hold);
  await still("the held message");
  assert.equal(await menu.isVisible(), true);
  await beside(44);
  await menu.getByRole("menuitem", { name: "Reply", exact: true }).tap();
  assert.match(await page.locator("#reply-target").textContent(), /Row 44/);
  await still("a reply");
  await touches(text(43), hold);
  await beside(43);
  await menu.getByRole("menuitemradio", { name: "Love", exact: true }).tap();
  await message(43).locator(".reaction-pill.mine").waitFor();
  await still("a reaction");
  h.step("the message menu leaves the keyboard open");

  // Another person's picture is right beside the menu.
  await touches(text(44), hold);
  const group = await title(page);
  await message(44).locator(".sender-open").tap();
  await until(async () => !await menu.isVisible(), "the menu closed");
  await still("a tap beside the menu");
  assert.equal(await title(page), group);
  await touches(text(44), hold);
  await beside(44);
  await text(44).tap();
  await until(async () => !await menu.isVisible(), "the same message");
  await still("a tap on the held message");
  const popover = page.locator("#message-action-menu");
  await popover.evaluate((node) => node.popover = "manual");
  await touches(text(44), hold);
  await menu.waitFor();
  await oldIphoneTap(page);
  await until(async () => !await menu.isVisible(), "on an older iPhone");
  await popover.evaluate((node) => node.popover = "auto");
  h.step("a tap beside the menu only closes it");

  await message(43).locator(".sender").tap();
  assert.equal(await input.inputValue(), "Hello @Bob 林 ");
  await still("a mention");
  assert.equal(tap.sent.some((frame) => frame.cmd === "send"), false);
  h.step("a tap on a name leaves the keyboard open");

  // The viewer closes the keyboard, and closing it does not open it again.
  const viewer = page.locator("#lightbox");
  await message(42).locator("img.media-image").tap();
  await viewer.waitFor();
  await until(() => !keyboard.open, "no keyboard over the picture");
  await page.locator("#lightbox-close").tap();
  await viewer.waitFor({ state: "hidden" });
  await page.waitForTimeout(250);
  assert.deepEqual([keyboard.open, keyboard.changes], [false, 2]);
  assert.equal(await input.inputValue(), "Hello @Bob 林 ");
  h.step("a picture opens from the keyboard and returns without it");

  // So does the list of who reacted.
  await type(opened);
  const pill = message(43).locator(".reaction-pill.mine"),
    people = page.locator("#reactions-dialog");
  await pill.tap();
  await people.waitFor();
  await until(() => !keyboard.open, "no keyboard over the list");
  const changes = keyboard.changes;
  await page.locator("#reactions-close").tap();
  await people.waitFor({ state: "hidden" });
  await page.waitForTimeout(250);
  assert.deepEqual([keyboard.open, keyboard.changes], [false, changes]);
  assert.equal(
    await pill.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await input.inputValue(), "Hello @Bob 林 ");
  assert.deepEqual(
    tap.sent.filter((frame) => frame.cmd === "react").map((frame) =>
      frame.type
    ),
    ["LOVE"],
  );
  h.step("the list of who reacted returns without the keyboard");
  await context.close();
}

async function placeWhileTyping(h) {
  const opened = await openGroup(h, {
    phone: true,
    rows: Array.from({ length: 45 }, (_, n) => row(n)),
  });
  const { context, page, keyboard, log, message } = opened;
  const scrollTo = async (gap) => {
    await log.evaluate((list, gap) => {
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
      list.scrollTop = list.scrollHeight - list.clientHeight - gap;
    }, gap);
    await page.waitForTimeout(300);
  };
  const gap = () =>
    log.evaluate((list) =>
      Math.round(list.scrollHeight - list.scrollTop - list.clientHeight)
    );
  /** How far a message ends above the end of the visible part. */
  const above = (n) =>
    message(n).evaluate((node) =>
      Math.round(
        document.getElementById("messages").getBoundingClientRect().bottom -
          node.getBoundingClientRect().bottom,
      )
    );
  const near = (value, expected, what) =>
    assert.ok(
      Math.abs(value - expected) <= 2,
      `${what}: ${value}, ${expected}`,
    );
  await scrollTo(700);
  const n = await page.evaluate(() => {
    const end = document.getElementById("messages").getBoundingClientRect()
      .bottom;
    const rows = [...document.querySelectorAll("article.message-row")];
    return rows.findLastIndex((node) =>
      node.getBoundingClientRect().bottom <= end
    );
  });
  const before = await above(n);
  assert.ok(before >= 0 && before < 100, String(before));
  await touches(message(n).locator(".message-text"), answer);
  await keyboard.settled(true);
  await page.waitForTimeout(200);
  assert.match(
    await page.locator("#reply-target").textContent(),
    new RegExp(`Row ${n}$`),
  );
  near(await above(n), before, "the message being answered");
  await page.locator("#cancel-reply").tap();
  await page.locator("#message-input").blur();
  await keyboard.settled(false);
  await page.waitForTimeout(200);
  near(await above(n), before, "after the keyboard closed");
  h.step("the message being answered stays above the keyboard");

  // The browser pulls a list back that would scroll past its end.
  await scrollTo(150);
  await type(opened);
  await page.waitForTimeout(200);
  near(await gap(), 150, "near the end, with the keyboard");
  await scrollTo(40);
  await page.locator("#message-input").blur();
  await keyboard.settled(false);
  await page.waitForTimeout(200);
  near(await gap(), 40, "near the end, without it");
  h.step("opening and closing the keyboard keeps the reading place");
  await context.close();
}

/** An iPhone moves the page up for the keyboard, and the header with it. */
async function headerWhileTyping(h) {
  for (const scrolls of [false, true]) {
    const opened = await openGroup(h, {
      phone: true,
      keys: { iphone: true, scrolls },
      rows: Array.from({ length: 45 }, (_, n) => row(n)),
    });
    const { context, page, keyboard, message } = opened;
    /** Where things are on the screen, not on the page. */
    const places = () =>
      page.evaluate(() => {
        const { offsetTop } = globalThis.visualViewport;
        const box = (selector) =>
          document.querySelector(selector).getBoundingClientRect();
        const app = document.getElementById("app");
        return {
          offsetTop,
          header: box(".chat-header").top - offsetTop,
          field: box(".composer").bottom - offsetTop,
          safe: getComputedStyle(app).getPropertyValue("--safe-bottom"),
          toast: parseFloat(
            getComputedStyle(document.getElementById("toast")).top,
          ) - offsetTop,
        };
      });
    const before = await places();
    assert.deepEqual(
      [before.header, before.field, before.toast],
      [0, 836, 12],
    );
    await type(opened, "Hello");
    await page.waitForTimeout(100);
    const typing = await places();
    // What the iPhone scrolled is put back; what it only moved is followed.
    assert.ok(scrolls ? typing.offsetTop === 0 : typing.offsetTop > 300);
    assert.deepEqual(
      [typing.header, typing.field, typing.toast, typing.safe],
      [0, 500, 12, "0px"],
    );
    const last = await message(44).boundingBox();
    const top = last.y - typing.offsetTop;
    assert.ok(top > 300 && top + last.height <= 456, JSON.stringify(last));
    await page.locator("#message-input").blur();
    await keyboard.settled(false);
    assert.deepEqual(await places(), before);
    // It would zoom into a field with letters under 16px, and stay zoomed.
    const small = await page.locator("input, textarea").evaluateAll((nodes) =>
      nodes.filter((node) =>
        !["file", "radio"].includes(node.type) &&
        parseFloat(getComputedStyle(node).fontSize) < 16
      ).map((node) => node.id)
    );
    assert.deepEqual(small, []);
    await context.close();
  }
  h.step("the header stays on an iPhone's screen while its keyboard is open");
}

async function backButton(h) {
  const { context, page, back } = await openGroup(h, {
    phone: true,
    rows: Array.from({ length: 45 }, (_, n) => row(n)),
  });
  const group = await title(page),
    chat = page.locator("#workspace.chat-open"),
    stickers = page.locator("#sticker-picker");
  const closesFirst = async (trigger, panel) => {
    await page.locator(trigger).tap();
    await panel.waitFor();
    await until(back.closes, trigger);
    await back.press();
    await panel.waitFor({ state: "hidden" });
    assert.equal(await chat.isVisible(), true, trigger);
    assert.equal(await title(page), group);
  };
  await closesFirst("#stickers", stickers);
  await closesFirst("#attach", page.locator("#attach-menu"));
  await closesFirst("#chat-options summary", page.locator("#mute-chat"));
  await page.locator("#message-input").tap();
  await page.keyboard.type("@");
  const people = page.locator("#mention-picker");
  await people.waitFor();
  await until(back.closes, "the names");
  await back.press();
  await people.waitFor({ state: "hidden" });
  assert.equal(await chat.isVisible(), true);
  await page.locator("#message-input").fill("");
  h.step("back closes what is open before it leaves the chat");

  // Leaving by the arrow leaves nothing behind for the list to close.
  await page.locator("#stickers").tap();
  await stickers.waitFor();
  await page.locator("#back").tap();
  await chat.waitFor({ state: "detached" });
  const search = page.locator("#search");
  await page.locator("#mobile-search-toggle").tap();
  await page.keyboard.type("STUB");
  await page.getByRole("button", { name: /STUB 家庭群組/ }).tap();
  await chat.waitFor();
  assert.equal(await stickers.isVisible(), false);
  assert.equal(await back.closes(), false, "the search is behind the chat");
  await back.press();
  await chat.waitFor({ state: "detached" });
  assert.equal(await search.inputValue(), "STUB", "back to the search");
  await until(back.closes, "the search");
  await back.press();
  await search.waitFor({ state: "hidden" });
  assert.equal(await search.inputValue(), "");
  assert.equal(await back.closes(), false, "nothing is left to close");
  h.step("back returns to a search, and closes it before leaving the list");
  await context.close();
}

export async function likeLinePhone(h) {
  await menuWhileTyping(h);
  await placeWhileTyping(h);
  await headerWhileTyping(h);
  await backButton(h);
}
