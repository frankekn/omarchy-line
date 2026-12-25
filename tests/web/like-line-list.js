// The chat list offers a chat's actions in place, and a reaction shows the
// moment it is picked, like the LINE app.
import {
  assert,
  CHAT,
  KEY,
  phoneKeyboard,
  tapSocket,
  touches,
  until,
} from "./harness.js";

const ALICE = "ustub-alice", WORK = "cstub-work", LUNCH = "rstub-lunch";

async function openPage(h, { phone = false, hooks = {} } = {}) {
  const context = await h.context({
    locale: "en-US",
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
  const keyboard = phone ? await phoneKeyboard(page) : null;
  const tap = await tapSocket(page, hooks);
  await h.signIn(page);
  const menu = page.getByRole("menu", { name: "Chat actions" });
  return {
    context,
    page,
    tap,
    keyboard,
    menu,
    row: (chat) => page.locator(`.chat-row[data-chat-id="${chat}"]`),
    item: (name) => menu.getByRole("menuitem", { name, exact: true }),
    labels: () => menu.getByRole("menuitem").allTextContents(),
    title: () => page.locator("#active-name").textContent(),
    /** What the page asked of one chat, without its own bookkeeping. */
    asked: (chat) =>
      tap.sent.filter((frame) => frame.chat === chat && frame.cmd !== "focus"),
    focused: () =>
      page.evaluate(() =>
        document.activeElement.dataset.chatId ?? document.activeElement.id
      ),
  };
}

async function listMenu(h) {
  const opened = await openPage(h);
  const { context, page, menu, row, item, labels, title, asked, focused } =
    opened;
  await row(ALICE).click();
  await until(async () => await title() === "STUB Alice", "Alice's chat");
  const family = row(CHAT);
  await family.click({ button: "right", position: { x: 60, y: 20 } });
  await menu.waitFor();
  const box = await menu.boundingBox(), at = await family.boundingBox();
  assert.ok(
    Math.abs(box.x - at.x - 60) <= 1 && Math.abs(box.y - at.y - 20) <= 1,
    JSON.stringify({ box, at }),
  );
  assert.deepEqual(await labels(), [
    "Pin",
    "Mute",
    "Mark as read",
    "Category",
    "Hide",
    "Delete chat",
  ]);
  // The row stays marked while the pointer is on its menu.
  await item("Delete chat").hover();
  assert.match(await family.getAttribute("class"), /menu-open/);
  assert.notEqual(
    await family.evaluate((node) => getComputedStyle(node).backgroundColor),
    await row(WORK).evaluate((node) => getComputedStyle(node).backgroundColor),
  );
  assert.deepEqual(asked(CHAT), [], "opening the menu asks nothing");
  assert.equal(await title(), "STUB Alice");
  h.step("a right click on a chat offers its actions");

  await item("Mark as read").click();
  await family.locator(".badge").waitFor({ state: "detached" });
  const [page1, read, ...more] = asked(CHAT);
  assert.deepEqual([page1.cmd, page1.markRead], ["history", false]);
  // Up to the newest message from someone else that is still there.
  assert.deepEqual(
    [read.cmd, read.upTo, read.force],
    ["markRead", `${CHAT}-m6`, true],
  );
  assert.deepEqual(more, []);
  assert.equal(await title(), "STUB Alice");
  await family.click({ button: "right" });
  assert.equal((await labels()).includes("Mark as read"), false);
  h.step("mark as read works without opening the chat");

  await item("Pin").click();
  await family.locator(".row-mark-icon.pinned").waitFor();
  assert.equal(
    await page.locator(".chat-row").first().getAttribute("data-chat-id"),
    CHAT,
  );
  assert.equal(await focused(), CHAT);
  assert.equal(
    await page.locator(".menu-open").count(),
    0,
    "a closed menu leaves no mark",
  );
  // From the keyboard the browser names no pointer.
  const byKey = () =>
    family.evaluate((node) =>
      node.dispatchEvent(
        new PointerEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          pointerType: "",
          clientX: 40,
          clientY: 120,
        }),
      )
    );
  await byKey();
  assert.equal(await menu.locator(":focus").textContent(), "Unpin");
  await page.keyboard.press("ArrowDown");
  assert.equal(await menu.locator(":focus").textContent(), "Mute");
  await page.keyboard.press("Enter");
  await family.locator(".row-mark-icon.muted").waitFor();
  assert.equal(await menu.isVisible(), false);
  assert.equal(await title(), "STUB Alice", "Enter reached only the menu");
  h.step("pin and mute, also from the keyboard");

  await family.click({ button: "right" });
  await item("Category").click();
  await page.locator("#category-dialog[open]").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await focused(), CHAT);
  // Shift keeps the browser's own menu.
  assert.equal(
    await family.evaluate((node) =>
      node.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          shiftKey: true,
        }),
      )
    ),
    true,
  );
  assert.equal(await menu.isVisible(), false);
  h.step(
    "the category picker gives the focus back; Shift keeps the browser menu",
  );

  await row(WORK).click({ button: "right" });
  await item("Hide").click();
  await row(WORK).waitFor({ state: "detached" });
  await until(async () => await focused() === "chat-list", "focus in the list");
  let asks = "", accept = false;
  page.removeAllListeners("dialog");
  page.on("dialog", (dialog) => {
    asks = dialog.message();
    return accept ? dialog.accept() : dialog.dismiss();
  });
  await family.click({ button: "right" });
  await item("Delete chat").click();
  await until(() => asks !== "", "the question");
  assert.match(asks, /“STUB 家庭群組”/);
  assert.equal(asked(CHAT).some((frame) => frame.cmd === "deleteChat"), false);
  accept = true;
  await family.click({ button: "right" });
  await item("Delete chat").click();
  await family.waitFor({ state: "detached" });
  assert.equal(await title(), "STUB Alice");
  h.step("hiding and deleting a chat from the list");
  await context.close();
}

async function listHold(h) {
  const { context, page, keyboard, menu, row, item, tap, title } =
    await openPage(h, { phone: true });
  const lunch = row(LUNCH);
  const inChat = () =>
    page.locator("#workspace").evaluate((node) =>
      node.classList.contains("chat-open")
    );
  // A scroll is not a hold.
  await touches(lunch, [["touchstart"], ["touchmove", 2, 30], 560, [
    "touchend",
  ]]);
  assert.equal(await menu.isVisible(), false);
  // Nor does a hold turn into a pull to sync, or a tap.
  const cancelled = await touches(lunch, [["touchstart"], 560, [
    "touchmove",
    0,
    200,
  ], ["touchend"]]);
  // Only the release is claimed: scrolling must not wait for the page.
  assert.deepEqual(cancelled, [false, false, true]);
  assert.equal(await menu.isVisible(), true);
  assert.equal(await page.locator("#pull-sync").isVisible(), false);
  assert.equal(tap.sent.some((frame) => frame.cmd === "sync"), false);
  assert.equal(await inChat(), false);
  const box = await menu.boundingBox(), at = await lunch.boundingBox();
  assert.ok(
    box.y >= at.y + at.height || box.y + box.height <= at.y,
    JSON.stringify({ box, at }),
  );
  assert.ok(box.x >= 0 && box.x + box.width <= 390);
  await item("Mute").tap();
  await lunch.locator(".row-mark-icon.muted").waitFor();
  assert.equal(await inChat(), false);

  // A tap on the held chat only closes its menu.
  await touches(lunch, [["touchstart"], 560, ["touchend"]]);
  await menu.waitFor();
  await lunch.tap();
  await menu.waitFor({ state: "hidden" });
  assert.equal(await inChat(), false);

  // From a search the keyboard is open, and stays so.
  await page.locator("#mobile-search-toggle").tap();
  await page.keyboard.type("STUB");
  await keyboard.settled(true);
  const before = keyboard.changes;
  await touches(lunch, [["touchstart"], 560, ["touchend"]]);
  await page.waitForTimeout(250);
  assert.equal(await menu.isVisible(), true, "a menu over the keyboard");
  await item("Unmute").tap();
  await lunch.locator(".row-mark-icon.muted").waitFor({ state: "detached" });
  await page.waitForTimeout(250);
  assert.equal(keyboard.changes, before);
  assert.equal(await page.locator("#search").inputValue(), "STUB");
  await page.locator("#search").fill("");
  await page.locator("#search").blur();
  await keyboard.settled(false);
  await row(WORK).tap();
  await until(inChat, "a tap still opens the chat");
  assert.match(await title(), /Deploy/);
  h.step("holding a chat opens its actions beside it");
  await context.close();
}

async function reactions(h) {
  let holding = true;
  const held = [];
  const { context, page, tap, row, title } = await openPage(h, {
    hooks: {
      client(frame, connection) {
        if (frame.cmd !== "react" || !holding) return true;
        held.push({ frame, connection });
        return false;
      },
    },
  });
  const refuse = (index) =>
    held[index].connection.socket.send(JSON.stringify({
      id: held[index].frame.id,
      ok: false,
      error: "LINE said no",
    }));
  await row(WORK).click();
  const id = `${WORK}-m2`;
  const message = page.locator(`article[data-message-id="${id}"]`);
  await message.waitFor();
  const pills = () =>
    message.locator(".reaction-pill").evaluateAll((nodes) =>
      nodes.map((node) =>
        `${node.dataset.reactionType} ${node.textContent.split(" ").at(-1)}${
          node.classList.contains("mine") ? " mine" : ""
        }`
      )
    );
  async function pick(name) {
    await message.locator(".message-text").click({ button: "right" });
    await page.getByRole("menuitemradio", { name, exact: true }).click();
  }
  await pick("Love");
  assert.deepEqual(await pills(), ["LOVE 1 mine"]);
  assert.equal(held.length, 1, "LINE has not answered");
  // Everyone has one: another replaces it, and choosing it again takes it back.
  await pick("Laugh");
  assert.deepEqual(await pills(), ["FUN 1 mine"]);
  await pick("Laugh");
  assert.deepEqual(await pills(), []);
  assert.deepEqual(held.map(({ frame }) => frame.type), [
    "LOVE",
    "FUN",
    "UNDO",
  ]);
  h.step("a reaction shows before LINE answers");

  const state = tap.received.findLast((frame) => frame.state)?.state ??
    await h.state();
  let seq = 3_000_000;
  const deliver = (reactions) =>
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: {
        seq: ++seq,
        at: Date.now(),
        kind: "reaction",
        chat: WORK,
        messageId: id,
        reactions,
      },
    }));
  deliver([{ type: "NICE", count: 1, mine: false }]);
  await until(async () => (await pills()).join() === "NICE 1", "LINE's list");
  await pick("Like");
  assert.deepEqual(await pills(), ["NICE 2 mine"]);
  refuse(3);
  await page.getByText("LINE said no").waitFor();
  assert.deepEqual(await pills(), ["NICE 1"], "a refused one is taken back");
  // Once LINE's list arrived, a late refusal changes nothing.
  await pick("Sad");
  assert.deepEqual(await pills(), ["NICE 1", "SAD 1 mine"]);
  deliver([{ type: "SAD", count: 3, mine: true }]);
  await until(async () => (await pills()).join() === "SAD 3 mine", "the event");
  refuse(4);
  await page.waitForTimeout(100);
  assert.deepEqual(await pills(), ["SAD 3 mine"]);
  // Two choices, both refused: the first must not come back with the second.
  await pick("Love");
  await pick("Laugh");
  refuse(5);
  refuse(6);
  await until(
    async () => (await pills()).join() === "SAD 3 mine",
    "both taken back",
  );
  h.step("a refused reaction goes back to what LINE last said");

  // The answer belongs to the chat it was sent from.
  await pick("Love");
  await row(ALICE).click();
  await until(async () => await title() === "STUB Alice", "Alice's chat");
  refuse(7);
  await page.waitForTimeout(100);
  assert.equal(await page.locator("#messages .reaction-pill.mine").count(), 0);
  holding = false;
  await row(WORK).click();
  await message.waitFor();
  await until(async () => (await pills()).length === 0, "the daemon's rows");
  await pick("Shocked");
  await until(
    async () => (await pills()).join() === "OMG 1 mine",
    "one of ours",
  );
  h.step("a late answer leaves the next chat alone");
  await context.close();
}

/** Like LINE: a tap on a reaction shows who reacted, and sends nothing. */
async function whoReacted(h, phone) {
  const asked = [];
  const { context, page, tap, row, title } = await openPage(h, {
    phone,
    hooks: {
      client(frame, connection) {
        // The menu test needs this group unread.
        if (frame.cmd === "markRead") return false;
        if (frame.cmd === "history") frame.markRead = false;
        if (frame.cmd !== "reactions") return true;
        asked.push({ frame, connection });
        return false;
      },
    },
  });
  const answer = (index, reply) =>
    asked[index].connection.socket.send(
      JSON.stringify({ id: asked[index].frame.id, ...reply }),
    );
  const people = [
    { mid: "u-ann", name: "Ann Lee", type: "NICE", mine: false },
    { mid: "u-gone", name: "", type: "NICE", mine: false },
    { mid: "u-me", name: "Reader", type: "LOVE", mine: true },
  ];
  await (phone ? row(CHAT).tap() : row(CHAT).click());
  const id = `${CHAT}-m2`;
  const message = page.locator(`article[data-message-id="${id}"]`);
  const pill = (type) =>
    message.locator(`.reaction-pill[data-reaction-type="${type}"]`);
  await pill("LOVE").waitFor();
  const press = (type) => phone ? pill(type).tap() : pill(type).click();
  const dialog = page.getByRole("dialog", { name: "Reactions", exact: true });
  const status = dialog.getByRole("status");
  const rows = () =>
    dialog.getByRole("listitem").evaluateAll((nodes) =>
      nodes.map((node) =>
        [
          node.querySelector(".reaction-person-name").textContent,
          node.querySelector(".reaction-person-me")?.textContent,
          node.querySelector('[role="img"]').getAttribute("aria-label"),
        ].filter(Boolean).join(" / ")
      )
    );
  const pillFocused = (type) =>
    pill(type).evaluate((node) => node === document.activeElement);

  assert.equal(
    await pill("LOVE").getAttribute("aria-label"),
    "Love 1, including you, see who reacted",
  );
  await press("LOVE");
  await dialog.waitFor();
  await until(() => asked.length === 1, "the list is asked for");
  assert.deepEqual(
    [asked[0].frame.chat, asked[0].frame.messageId],
    [CHAT, id],
  );
  await until(
    () => status.evaluate((node) => getComputedStyle(node).opacity === "1"),
    "a slow list says it is loading",
  );
  answer(0, { ok: true, data: people });
  await until(async () => (await rows()).length === 3, "the people");
  // The pressed reaction's people come first.
  assert.deepEqual(await rows(), [
    "Reader / You / Love",
    "Ann Lee / Like",
    "A member / Like",
  ]);
  assert.equal(await status.isVisible(), false);

  // One's own choice can reach LINE after the list was asked for: the event
  // asks once more, and the people on show stay until the answer.
  const state = await h.state();
  let seq = Math.max(0, ...state.events.map((event) => event.seq));
  const reacted = (messageId) =>
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: {
        seq: ++seq,
        at: Date.now(),
        kind: "reaction",
        chat: CHAT,
        messageId,
        reactions: [
          { type: "NICE", count: 2, mine: false },
          { type: "LOVE", count: 1, mine: true },
        ],
      },
    }));
  const ann = await dialog.getByRole("listitem").nth(1).elementHandle();
  reacted(`${CHAT}-m1`);
  reacted(id);
  await until(() => asked.length === 2, "the list is asked for again");
  await page.waitForTimeout(100);
  assert.equal(asked.length, 2, "once, and only for this message");
  assert.equal((await rows()).length, 3);
  assert.equal(await status.isVisible(), false);
  answer(1, {
    ok: true,
    data: [people[0], { ...people[2], type: "LOVE" }],
  });
  await until(async () => (await rows()).length === 2, "the new list");
  assert.equal(await ann.evaluate((node) => node.isConnected), true);
  reacted(id);
  await until(() => asked.length === 3, "a third time");
  answer(2, { ok: false, error: "LINE said no" });
  await page.waitForTimeout(100);
  assert.equal((await rows()).length, 2, "a failed renewal keeps the list");
  asked.length = 1;

  if (phone) await page.locator("#reactions-close").tap();
  else await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await pillFocused("LOVE"), true, "back on the pill");
  assert.match(await title(), /家庭群組/, "the chat stays open");

  // An answer for a list already closed does not fill the next one.
  await press("LOVE");
  await until(() => asked.length === 2, "the second list");
  await page.locator("#reactions-close").click();
  await press("NICE");
  await until(() => asked.length === 3, "the third list");
  answer(1, { ok: true, data: people });
  await page.waitForTimeout(100);
  assert.deepEqual(await rows(), []);
  answer(2, { ok: false, error: "LINE said no" });
  await status.getByText("LINE said no").waitFor();
  await page.locator("#reactions-close").click();
  assert.equal(await pillFocused("NICE"), true);

  // A notification can open another chat while the list is up.
  await press("NICE");
  await until(() => asked.length === 4, "the fourth list");
  await row(ALICE).evaluate((node) => node.click());
  await dialog.waitFor({ state: "hidden" });
  answer(3, { ok: true, data: people });
  await until(async () => await title() === "STUB Alice", "Alice's chat");
  await page.waitForTimeout(100);
  assert.equal(await dialog.isVisible(), false);
  assert.equal(
    tap.sent.some((frame) => frame.cmd === "react"),
    false,
    "looking sends no reaction",
  );
  await context.close();
  h.step(`a ${phone ? "tap" : "click"} on a reaction shows who reacted`);
}

async function focusRing(h) {
  const { context, page, focused } = await openPage(h);
  const ringOn = (page) =>
    page.evaluate(() => {
      const { outlineStyle, outlineOffset } = getComputedStyle(
        document.activeElement,
      );
      return outlineStyle === "none" ? "none" : outlineOffset;
    });
  const ring = () => ringOn(page);
  await until(async () => await focused() === "chat-list", "the list's focus");
  await page.keyboard.press("Shift");
  assert.equal(await ring(), "none", "Shift after loading");
  const box = await page.locator("#chat-list").boundingBox();
  await page.mouse.click(box.x + 100, box.y + box.height - 10);
  assert.equal(await focused(), "chat-list");
  await page.keyboard.press("Shift");
  assert.equal(await ring(), "none", "Shift after a click between rows");
  // Another window had the focus for a while.
  await page.locator("#chat-list").evaluate((list) => {
    list.dispatchEvent(new FocusEvent("blur"));
    list.dispatchEvent(new FocusEvent("focus"));
  });
  assert.equal(await ring(), "none", "back from another window");
  await page.keyboard.press("Control+k");
  await page.locator("#switcher-input:focus").waitFor();
  await page.keyboard.press("Escape");
  await until(async () => await focused() === "chat-list", "back in the list");
  assert.equal(await ring(), "-2px", "a dialog closed by keyboard");
  // Inside the row: the list cuts off whatever is drawn around it.
  await page.keyboard.press("ArrowDown");
  assert.equal(await ring(), "-2px", "a row reached by an arrow key");
  await page.locator("#chat-list").evaluate((list) => {
    const before = document.createElement("button");
    before.id = "before-list";
    list.before(before);
    before.focus();
  });
  await page.keyboard.press("Tab");
  assert.equal(await focused(), "chat-list");
  assert.equal(await ring(), "-2px", "the list reached by Tab");
  await context.close();
  // Signing in with the keyboard does not move the focus to the list itself.
  const fresh = await h.context({
    locale: "en-US",
    viewport: { width: 1200, height: 800 },
  });
  const signin = await fresh.newPage();
  await signin.goto(h.base, { waitUntil: "domcontentloaded" });
  await signin.getByLabel("Web key").fill(KEY);
  await signin.keyboard.press("Tab");
  await signin.getByRole("button", { name: "Sign in", exact: true }).focus();
  await signin.keyboard.press("Enter");
  await signin.locator("#connection.connected").waitFor();
  await signin.locator("#chat-list:focus").waitFor();
  assert.equal(await ringOn(signin), "none", "a sign-in by keyboard");
  await signin.keyboard.press("Shift");
  assert.equal(await ringOn(signin), "none", "Shift after that sign-in");
  await fresh.close();
  h.step("the chat list draws a focus ring only for keyboard moves");
}

// They share one daemon, so each keeps to a chat of its own.
export async function likeLineList(h) {
  await focusRing(h);
  await whoReacted(h, false);
  await whoReacted(h, true);
  await reactions(h);
  await listHold(h);
  await listMenu(h);
}
