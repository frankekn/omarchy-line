// Reactions with LINE emoji: their pictures wherever a reaction shows, and the
// dialog that picks one.
import {
  assert,
  CHAT,
  phoneKeyboard,
  tapSocket,
  touches,
  until,
} from "./harness.js";

const LUNCH = "rstub-lunch", ALICE = "ustub-alice", NOTES = "ustub-notes";
const BASIC = "670e0cce840a8236ddd4ee4c", FACES = "5ac1bfd5040ab15980c9b435";
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

async function openPage(
  h,
  { phone = false, hooks = {}, broken = () => false, ...options } = {},
) {
  const context = await h.context({
    locale: "en-US",
    ...(phone
      ? {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      }
      : { viewport: { width: 1200, height: 800 } }),
    ...options,
  });
  const pictures = [];
  // Not an image, rather than a 404: that would be an error on the console.
  await context.route(
    "https://stickershop.line-scdn.net/sticonshop/**",
    (route) => {
      const url = route.request().url();
      pictures.push(url);
      return route.fulfill({
        contentType: "image/png",
        body: broken(url) ? "broken" : Buffer.from(PNG),
      });
    },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const keyboard = phone ? await phoneKeyboard(page) : null;
  const tap = await tapSocket(page, hooks);
  await h.signIn(page);
  const message = (id) => page.locator(`article[data-message-id="${id}"]`);
  const picker = page.locator("#reaction-picker");
  return {
    context,
    page,
    tap,
    keyboard,
    pictures,
    message,
    picker,
    title: page.locator("#reaction-picker-title"),
    tab: (name) => picker.getByRole("tab", { name, exact: true }),
    cell: (name) => picker.getByRole("button", { name, exact: true }),
    async open(chat) {
      const back = page.locator("#back");
      if (phone && await back.isVisible()) await back.tap();
      await page.locator(`.chat-row[data-chat-id="${chat}"]`).click();
      await message(`${chat}-m1`).waitFor();
    },
    async more(id) {
      await message(id).locator(".message-text").click({ button: "right" });
      await page.getByRole("menuitem", { name: "More reactions" }).click();
      await picker.waitFor();
    },
    pills: (id) =>
      message(id).locator(".reaction-pill").evaluateAll((nodes) =>
        nodes.map((node) =>
          `${node.dataset.reactionType} ${node.textContent.trim()}${
            node.classList.contains("mine") ? " mine" : ""
          }`
        )
      ),
    reacts: () =>
      tap.sent.filter((frame) => frame.cmd === "react").map((frame) =>
        frame.type
      ),
  };
}

async function shown(h) {
  const { context, page, message, open } = await openPage(h, {
    broken: (url) => url.includes(`/${FACES}/android/002.png`),
  });
  await open(LUNCH);
  const id = `${LUNCH}-m1`;
  const pill = (type) =>
    message(id).locator(`.reaction-pill[data-reaction-type="${type}"]`);
  const nice = pill("NICE"),
    moon = pill(`sticon:${BASIC}:001`),
    lost = pill(`sticon:${FACES}:002`);
  await moon.locator("img").waitFor();
  assert.equal((await moon.textContent()).trim(), "2");
  assert.match(
    await moon.getAttribute("aria-label"),
    /^LINE emoji 2, including you/,
  );
  await lost.locator("svg").waitFor();
  assert.equal(await lost.locator("img").count(), 0);
  const height = async (node) => (await node.boundingBox()).height;
  assert.equal(await height(moon), await height(nice), "as high as before");
  assert.equal(await height(lost), await height(nice));
  h.step("a pill shows the emoji, or a glyph without its picture");

  await moon.click();
  const people = page.locator("#reactions-list .reaction-person");
  await until(async () => await people.count() === 4, "everyone");
  // The pressed reaction's people come first.
  const faces = await people.locator(".reaction-person-face").evaluateAll((
    nodes,
  ) =>
    nodes.map((node) =>
      node.querySelector("img")
        ? "picture"
        : node.querySelector("svg")
        ? "glyph"
        : node.textContent
    )
  );
  assert.deepEqual(faces, ["picture", "picture", "👍", "glyph"]);
  await page.keyboard.press("Escape");
  h.step("the list of who reacted shows it as well");
  await context.close();
}

async function picks(h) {
  let refuse = false;
  const { context, page, message, picker, title, tab, cell, ...on } =
    await openPage(h, {
      hooks: {
        client(frame, connection) {
          if (frame.cmd !== "react" || !refuse) return true;
          connection.socket.send(JSON.stringify({
            id: frame.id,
            ok: false,
            code: "STICON_PACK_NOT_OWNED",
            error: "你沒有這組 LINE 表情貼",
          }));
          return false;
        },
      },
    });
  await on.open(LUNCH);
  const id = `${LUNCH}-m1`, moon = `sticon:${BASIC}:001`;
  const focused = () =>
    page.evaluate(() => document.activeElement.getAttribute("aria-label"));
  await on.more(id);
  await tab("LINE Basic Emoji").waitFor();
  assert.equal(await picker.getByRole("tab").count(), 3);
  assert.equal(await title.textContent(), "LINE Basic Emoji");
  assert.equal(
    await cell("heart eyes Moon").getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(await picker.locator('[aria-pressed="true"]').count(), 1);
  assert.equal(
    on.pictures.some((url) => url.includes(`/${FACES}/android/003.png`)),
    false,
    "another tab's pictures wait for it",
  );
  h.step("the dialog has a tab for each pack and marks one's own reaction");

  assert.equal(await focused(), "LINE Basic Emoji");
  await page.keyboard.press("ArrowRight");
  assert.equal(await focused(), "Face Body & Emotion");
  assert.equal(await title.textContent(), "Face Body & Emotion");
  await page.keyboard.press("End");
  assert.equal(await focused(), "STUB 會動的表情貼");
  await page.keyboard.press("ArrowRight");
  assert.equal(await focused(), "LINE Basic Emoji");
  await cell("heart eyes Moon").focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await focused(), "pleading Moon");
  await page.keyboard.press("ArrowDown");
  assert.notEqual(await focused(), "pleading Moon", "a row further down");
  await page.keyboard.press("Home");
  assert.equal(await focused(), "heart eyes Moon");
  await page.keyboard.press("Escape");
  assert.equal(await picker.isVisible(), false);
  assert.equal(await focused(), "Message actions");
  assert.equal(await message(id).isVisible(), true, "the chat stays open");
  assert.deepEqual(on.reacts(), []);
  h.step("arrow keys move in it, and Escape leads back to the message");

  await on.more(id);
  await cell("heart eyes Moon").click();
  assert.equal(await picker.isVisible(), false);
  assert.deepEqual(on.reacts(), ["UNDO"]);
  await until(
    async () => (await on.pills(id)).join().includes(`${moon} 1`),
    "one's own taken back",
  );
  await on.more(id);
  await cell("smirk Moon").click();
  const smirk = `sticon:${BASIC}:004`;
  assert.ok((await on.pills(id)).includes(`${smirk} 1 mine`));
  assert.equal(
    await message(id).locator(".reaction-pill.mine img").count(),
    1,
  );
  assert.deepEqual(on.reacts(), ["UNDO", smirk]);
  h.step("one tap reacts and closes; one's own is taken back");

  await on.more(id);
  assert.equal(
    await page.evaluate(() =>
      document.querySelector('[role="tab"][id="sticon-tab-recent"]').title
    ),
    "Recent",
  );
  assert.equal(
    await picker.getByRole("tab").first().getAttribute("title"),
    "Recent",
  );
  await tab("Recent").click();
  assert.equal(await picker.locator(".sticon-cell").count(), 1);
  await page.keyboard.press("Escape");
  const before = await on.pills(id);
  refuse = true;
  await on.more(id);
  await tab("LINE Basic Emoji").click();
  await cell("mad Moon").click();
  await page.getByText("You don't have this LINE emoji pack").waitFor();
  assert.deepEqual(await on.pills(id), before);
  assert.equal(on.reacts().length, 3, "never sent again");
  refuse = false;
  h.step("a refused one goes back to what LINE last said");

  // Someone recalls the message while the dialog is up.
  await on.open(ALICE);
  await on.more(`${ALICE}-m2`);
  await h.request({ cmd: "unsend", chat: ALICE, messageId: `${ALICE}-m2` });
  await picker.waitFor({ state: "hidden" });
  h.step("a recall closes the dialog");

  await page.reload();
  await page.locator("#connection.connected").waitFor();
  await on.open(LUNCH);
  await on.more(id);
  await tab("Recent").waitFor();
  assert.equal(await tab("Recent").getAttribute("aria-selected"), "true");
  await page.keyboard.press("Escape");
  const kept = () =>
    page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.includes("sticons")).length
    );
  assert.equal(await kept(), 1);
  await h.request({ cmd: "logout" });
  await until(async () => await kept() === 0, "the list goes with the account");
  h.step("the ones used last survive a reload and go with a logout");
  await context.close();
}

async function waits(h) {
  let mode = "hold", refusing = false;
  const held = [];
  const { context, page, tap, picker, tab, cell, open, more, reacts } =
    await openPage(h, {
      hooks: {
        refuse: () => refusing,
        client(frame, connection) {
          if (frame.cmd !== "sticons" || mode === "pass") return true;
          const answer = (reply) =>
            connection.socket.send(JSON.stringify({ id: frame.id, ...reply }));
          if (mode === "fail") answer({ ok: false, error: "LINE said no" });
          else held.push(answer);
          return false;
        },
      },
    });
  const packs = {
    ok: true,
    data: {
      packages: [{
        id: BASIC,
        name: "Late",
        version: 3,
        animated: false,
        iconUrl: "",
        sticons: Array.from({ length: 211 }, (_, i) => ({
          id: String(i + 1).padStart(3, "0"),
          url:
            `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${BASIC}/android/${
              String(i + 1).padStart(3, "0")
            }.png`,
          alt: `Emoji ${i + 1}`,
        })),
      }],
    },
  };
  const status = page.locator("#reaction-picker-status"),
    retry = picker.getByRole("button", { name: "Retry" });
  await open(LUNCH);
  await more(`${LUNCH}-m1`);
  await until(() => held.length === 1, "the first request");
  assert.equal(await status.textContent(), "Loading…");
  // Another chat, whose dialog the first answer must not fill.
  await page.keyboard.press("Escape");
  await open(CHAT);
  await more(`${CHAT}-m1`);
  await until(() => held.length === 2, "the second request");
  mode = "fail";
  held[1]({ ok: false, error: "LINE said no" });
  await retry.waitFor();
  assert.equal(await status.textContent(), "LINE said no");
  held[0](packs);
  await page.waitForTimeout(100);
  assert.equal(await retry.isVisible(), true, "a late answer changes nothing");
  mode = "hold";
  await retry.click();
  await until(() => held.length === 3, "asked again");
  held[2](packs);
  await cell("Emoji 1").waitFor();
  assert.equal(await picker.locator(".sticon-cell").count(), 211);
  assert.equal(
    await page.evaluate(() =>
      document.getElementById("reaction-picker").contains(
        document.activeElement,
      )
    ),
    true,
  );
  h.step("loading, a failure with Retry, and a late answer");

  await page.keyboard.press("Escape");
  await more(`${CHAT}-m1`);
  refusing = true;
  tap.socket.close({ code: 4001, reason: "test offline" });
  await page.locator("#connection:not(.connected)").waitFor({
    state: "attached",
  });
  await picker.getByRole("button", { name: "Refresh" }).click();
  await retry.waitFor();
  assert.match(await status.textContent(), /offline|connect/i);
  assert.equal(await cell("Emoji 1").isVisible(), true, "still to be used");
  mode = "pass";
  refusing = false;
  await tab("LINE Basic Emoji").waitFor({ timeout: 15000 });
  h.step("offline says so, and the list comes with the connection");
  await page.keyboard.press("Escape");
  assert.deepEqual(reacts(), []);
  await context.close();
}

/** The daemon could not ask the shop, or not read a pack. */
async function incomplete(h) {
  const pack = (id, name, alts) => ({
    id,
    name,
    version: 1,
    animated: false,
    iconUrl: "",
    sticons: alts.map((alt, i) => ({
      id: `00${i + 1}`,
      url:
        `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${id}/android/00${
          i + 1
        }.png`,
      alt,
    })),
  });
  const basic = pack(BASIC, "Basic", ["one", "two"]),
    owned = pack("5f01", "Owned", ["mine", "yours"]);
  const down = {
    error: "LINE 表情貼清單讀不到：連不上 LINE，稍後重試",
    code: "STICONS_LOAD_FAILED",
    params: { detail: "連不上 LINE，稍後重試" },
  };
  let reply = { packages: [basic], ...down };
  const asked = [];
  const { context, page, picker, tab, cell, open, more } = await openPage(h, {
    hooks: {
      client(frame, connection) {
        if (frame.cmd !== "sticons") return true;
        asked.push(Boolean(frame.refresh));
        connection.socket.send(
          JSON.stringify({ id: frame.id, ok: true, data: reply }),
        );
        return false;
      },
    },
  });
  const id = `${LUNCH}-m1`;
  const status = page.locator("#reaction-picker-status"),
    retry = picker.getByRole("button", { name: "Retry" });
  const said = async () => {
    await retry.waitFor();
    assert.equal(
      await status.textContent(),
      "Couldn't load your LINE emoji: Can't reach LINE — try again later",
    );
  };
  await open(LUNCH);
  await more(id);
  await said();
  assert.equal(await cell("one").isVisible(), true, "what there is works");
  await page.keyboard.press("Escape");
  await more(id);
  await said();
  await until(() => asked.length === 2, "asked again when it opens");
  assert.deepEqual(asked, [false, false]);
  h.step("a first load without the shop offers LINE's packs, and Retry");

  reply = { packages: [basic, owned] };
  await retry.click();
  await tab("Owned").click();
  assert.equal(await retry.isVisible(), false);
  assert.equal(await status.isVisible(), false);
  await cell("yours").click();
  await more(id);
  await tab("Recent").click();
  await cell("yours").waitFor();
  assert.equal(asked.length, 3, "a complete list is not asked for again");
  // A daemon that has just restarted knows nothing but LINE's own.
  reply = { packages: [basic], ...down };
  await picker.getByRole("button", { name: "Refresh" }).click();
  await said();
  assert.equal(await cell("yours").isVisible(), true, "the recent ones stay");
  await tab("Owned").click();
  await cell("mine").focus();
  reply = { packages: [basic, { ...owned, sticons: [] }] };
  await picker.getByRole("button", { name: "Refresh" }).click();
  await until(async () => !await status.isVisible(), "whole again");
  assert.equal(await cell("mine").isVisible(), true, "nor does a pack empty");
  h.step("a failed refresh keeps the emoji there were and says so");

  // One pack that was never read is no reason to warn about the others.
  const lost = pack("5f02", "Lost", []);
  reply = { packages: [basic, owned, lost] };
  await picker.getByRole("button", { name: "Refresh" }).click();
  await tab("Lost").waitFor();
  await until(async () => !await status.isVisible(), "nothing on this tab");
  await tab("Lost").click();
  await retry.waitFor();
  assert.equal(
    await status.textContent(),
    "This LINE emoji pack could not be loaded",
  );
  await tab("Owned").click();
  assert.equal(await status.isVisible(), false);
  assert.equal(await retry.isVisible(), false);
  await page.keyboard.press("Escape");
  const before = asked.length;
  await more(id);
  await until(() => asked.length === before + 1, "asked again, quietly");
  await page.waitForTimeout(100);
  assert.equal(await status.isVisible(), false);
  await tab("Lost").click();
  reply = { packages: [basic, owned, pack("5f02", "Lost", ["found"])] };
  await retry.click();
  await cell("found").waitFor();
  assert.equal(await status.isVisible(), false);
  assert.deepEqual(asked.slice(before), [false, false], "not the whole shop");
  h.step("a pack that cannot be read says so on its own tab only");
  await context.close();
}

async function onPhone(h) {
  const { context, page, keyboard, message, picker, cell, open, reacts } =
    await openPage(h, { phone: true });
  await open(NOTES);
  const id = `${NOTES}-m1`;
  await page.locator("#message-input").tap();
  await keyboard.settled(true);
  await touches(message(id).locator(".message-text"), [
    ["touchstart"],
    600,
    ["touchend"],
  ]);
  const more = page.getByRole("menuitem", { name: "More reactions" });
  const target = await more.boundingBox();
  assert.ok(target.width >= 44 && target.height >= 44, JSON.stringify(target));
  await more.tap();
  await cell("laugh Moon").waitFor();
  await keyboard.settled(false);
  const box = await picker.boundingBox(), size = page.viewportSize();
  assert.ok(
    box.x === 0 && box.width === size.width &&
      Math.abs(box.y + box.height - size.height) <= 1,
    JSON.stringify(box),
  );
  for (const node of await picker.getByRole("button").all()) {
    if (!await node.isVisible()) continue;
    const { width, height } = await node.boundingBox();
    assert.ok(width >= 44 && height >= 44, `${width}x${height}`);
  }
  await cell("laugh Moon").tap();
  assert.deepEqual(reacts(), [`sticon:${BASIC}:005`]);
  await message(id).locator(".reaction-pill.mine img").waitFor();
  await page.waitForTimeout(100);
  assert.equal(keyboard.open, false, "the keyboard stays away");
  h.step("on a phone it rises from the lower edge");
  await context.close();
}

/** A narrow phone with the largest text. */
async function onNarrow(h) {
  const { context, page, message, picker, open, more } = await openPage(h, {
    viewport: { width: 320, height: 640 },
  });
  await page.evaluate(() => document.documentElement.style.fontSize = "28px");
  await open(LUNCH);
  const id = `${LUNCH}-m1`;
  await message(id).locator(".message-text").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Message actions" });
  await menu.waitFor();
  const wide = await menu.evaluate((node) =>
    node.scrollWidth > node.clientWidth
  );
  assert.equal(wide, false, "all seven faces fit");
  const faces = await menu.locator(".message-menu-face").evaluateAll((nodes) =>
    nodes.map((node) => node.getBoundingClientRect().width)
  );
  assert.equal(faces.length, 7);
  assert.ok(Math.min(...faces) >= 44, faces.join());
  await page.keyboard.press("Escape");
  await more(id);
  await picker.locator(".sticon-cell").first().waitFor();
  assert.equal(
    await picker.evaluate((node) => node.scrollWidth <= node.clientWidth),
    true,
  );
  h.step("the menu and the dialog fit 320px with 200% text");
  await context.close();
}

export async function reactionEmoji(h) {
  await shown(h);
  await waits(h);
  await incomplete(h);
  await onPhone(h);
  await onNarrow(h);
  await picks(h);
}
