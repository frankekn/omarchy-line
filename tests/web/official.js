// The automatic 官方帳號 section: uncategorized, unpinned official chats sit in
// their own section after 未分類 (which now shows whenever another section is
// drawn), with no header menu. A pinned or categorized official chat stays in
// its place, and a list without official chats looks as before. The stub's
// default fixture has no official chat, so the state frames are marked here.
import axe from "npm:axe-core@4.10.3";
import { assert, tapSocket, until } from "./harness.js";

export async function official(h) {
  await desktop(h);
  await english(h);
  await phone(h);
}

// "# name" for a section header, the chat id for a row.
const layoutOf = (page) =>
  page.locator("#chat-list").evaluate((list) =>
    [...list.children].map((node) =>
      node.classList.contains("chat-section")
        ? `# ${node.querySelector("h2").textContent}`
        : node.dataset.chatId ?? node.textContent
    )
  );

async function contrast(page, scheme) {
  await page.emulateMedia({ colorScheme: scheme });
  return await page.evaluate(async () => {
    const scan = await globalThis.axe.run(document, {
      runOnly: { type: "rule", values: ["color-contrast"] },
    });
    return scan.violations.flatMap((rule) =>
      rule.nodes.map((node) => node.target)
    );
  });
}

// A signed-in page for a state where the mids in `marked` are official chats
// and `counts` overrides unread counts. The stub knows no official chats, so
// `refresh` writes the flags into state.json the way the state-wire suite
// crafts a state, and the server sends the rows that changed. The stub drops
// them whenever it writes the file, so call `refresh` after each command. The
// revision stays: an equal one is accepted, and the stub keeps counting from
// its own.
async function open(h, options, { official = [], unread = {} } = {}) {
  const marked = new Set(official);
  const counts = new Map(Object.entries(unread));
  const original = new Map(
    (await h.state()).chats.map((chat) => [chat.mid, chat.unread]),
  );
  const refresh = async () => {
    const state = await h.state();
    for (const chat of state.chats) {
      if (marked.has(chat.mid)) chat.official = true;
      else delete chat.official;
      chat.unread = counts.get(chat.mid) ?? original.get(chat.mid);
    }
    const temp = `${h.stateDir}/official-test.tmp`;
    await Deno.writeTextFile(temp, JSON.stringify(state, null, 2));
    await Deno.rename(temp, `${h.stateDir}/state.json`);
  };
  await refresh();
  const context = await h.context(options);
  const page = await context.newPage();
  const tap = await tapSocket(page);
  await h.signIn(page);
  return { context, page, tap, marked, counts, refresh };
}

async function desktop(h) {
  const session = await open(h, {
    locale: "zh-TW",
    viewport: { width: 1280, height: 800 },
    // Lets the test inject axe; the app's headers are unchanged.
    bypassCSP: true,
  });
  const { page, marked, counts, refresh, tap } = session;
  const layout = () => layoutOf(page);
  const row = (mid) => page.locator(`.chat-row[data-chat-id="${mid}"]`);
  const header = (name) =>
    page.locator(".chat-section", {
      has: page.locator("h2", { hasText: new RegExp(`^${name}$`) }),
    });
  const layoutIs = (expected, message) =>
    until(
      async () => (await layout()).join() === expected.join(),
      `${message}: ${expected.join(" ")}`,
    );
  let id = 100;
  const request = async (cmd, args) => {
    await h.request({ id: id++, cmd, ...args });
    await refresh();
  };

  // The list as it is today. Every other layout is a reordering of it.
  const plain = await layout();
  assert.equal(plain.length, 5);
  assert.ok(plain.every((entry) => !entry.startsWith("#")));
  const without = (...mids) => plain.filter((mid) => !mids.includes(mid));
  const only = (...mids) => plain.filter((mid) => mids.includes(mid));
  const [notes, alice] = ["ustub-notes", "ustub-alice"];

  // No official row: no header, with or without a category.
  assert.equal(await page.locator(".chat-section").count(), 0);
  await request("setCategory", { chat: alice, category: "家人" });
  await layoutIs(
    ["# 家人", alice, "# 未分類", ...without(alice)],
    "a category alone",
  );
  assert.equal(await header("官方帳號").count(), 0);
  await request("deleteCategory", { name: "家人" });
  await layoutIs(plain, "the plain list is back");
  assert.equal(await page.locator(".chat-section").count(), 0);
  h.step("without an official chat the list does not change");

  // An official chat appears while the page runs, then goes away again.
  marked.add(notes);
  await refresh();
  await layoutIs(
    ["# 未分類", ...without(notes), "# 官方帳號", notes],
    "未分類 shows because 官方帳號 is drawn",
  );
  assert.equal(await page.locator("#chat-count").textContent(), "5");
  marked.delete(notes);
  await refresh();
  await layoutIs(plain, "no longer official");
  h.step("an official chat moves to 官方帳號 and back");

  // Automatic sections have no menu, not even on hover or focus.
  marked.add(notes);
  await refresh();
  await layoutIs(
    ["# 未分類", ...without(notes), "# 官方帳號", notes],
    "official again",
  );
  for (const name of ["未分類", "官方帳號"]) {
    await header(name).hover();
    assert.equal(await header(name).locator("button").count(), 0, name);
  }
  h.step("官方帳號 has no header menu");

  // A pinned official chat stays pinned: nothing else draws a header.
  await request("pin", { chat: notes });
  await layoutIs([notes, ...without(notes)], "pinned official chat leads");
  assert.equal(await page.locator(".chat-section").count(), 0);
  // With a second, unpinned official chat the section is back, without the
  // pinned one.
  marked.add(alice);
  await refresh();
  await layoutIs(
    [notes, "# 未分類", ...without(notes, alice), "# 官方帳號", alice],
    "the pinned one is not repeated",
  );
  assert.equal(await row(notes).count(), 1);
  await request("unpin", { chat: notes });
  h.step("a pinned official chat stays in the pinned group");

  // A categorized official chat stays in its category.
  await request("setCategory", { chat: alice, category: "家人" });
  await layoutIs(
    [
      "# 家人",
      alice,
      "# 未分類",
      ...without(alice, notes),
      "# 官方帳號",
      notes,
    ],
    "categorized official chat stays in its category",
  );
  assert.equal(await row(alice).count(), 1);
  assert.equal(await header("家人").locator("button").count(), 1);
  assert.equal(await header("官方帳號").locator("button").count(), 0);
  // Only a category section: 官方帳號 goes away with its last chat.
  marked.delete(notes);
  await refresh();
  await layoutIs(
    ["# 家人", alice, "# 未分類", ...without(alice, notes), notes],
    "the category is all that is left",
  );
  marked.add(notes);
  await refresh();
  // Leaving the category sends the chat to 官方帳號.
  await request("deleteCategory", { name: "家人" });
  await layoutIs(
    [
      "# 未分類",
      ...without(alice, notes),
      "# 官方帳號",
      ...only(alice, notes),
    ],
    "uncategorized official chats share the section",
  );
  h.step("a categorized official chat stays in its category");

  // Unread: listed with the other unread chats, where it can be seen.
  const [first, second] = only(alice, notes);
  counts.set(second, 2);
  counts.set("rstub-lunch", 0);
  await refresh();
  // The state lists chats by recent activity.
  const others = (await h.state()).chats.filter((chat) => chat.mid !== first);
  const waiting = others.filter((chat) => chat.unread > 0);
  const quiet = others.filter((chat) => !(chat.unread > 0));
  assert.ok(waiting.length > 1 && quiet.length > 0);
  await layoutIs(
    [
      "# 未分類",
      ...[...waiting, ...quiet].map((chat) => chat.mid),
      "# 官方帳號",
      first,
    ],
    "unread official chat among the unread ones",
  );
  // Opening it marks it read. The row stays in the upper part while the chat
  // is open and goes back to 官方帳號 after another one is opened.
  await row(second).click();
  await page.locator(`.chat-row.active[data-chat-id="${second}"]`).waitFor();
  counts.set(second, 0);
  await refresh();
  await row(second).locator(".badge").waitFor({ state: "detached" });
  const opened = await layout();
  assert.ok(
    opened.indexOf(second) < opened.indexOf("# 官方帳號"),
    `the open chat keeps its place: ${opened.join(" ")}`,
  );
  await row(first).click();
  await page.locator(`.chat-row.active[data-chat-id="${first}"]`).waitFor();
  counts.clear();
  await refresh();
  await layoutIs(
    ["# 未分類", ...without(alice, notes), "# 官方帳號", first, second],
    "back to the list's order",
  );
  h.step("an unread official chat is listed with the other unread chats");

  // Hidden chats leave the list, even a hidden official one, and come back
  // last in a search: with the uncategorized rows, ahead of 官方帳號.
  await request("hide", { chat: notes });
  await layoutIs(
    ["# 未分類", ...without(alice, notes), "# 官方帳號", alice],
    "hidden official chat gone",
  );
  await page.locator("#search").fill("STUB");
  await layoutIs(
    ["# 未分類", ...without(alice, notes), notes, "# 官方帳號", alice],
    "hidden chat last among the rest",
  );
  assert.match(await row(notes).textContent(), /已隱藏/);
  await page.locator("#search").fill("Keep memo");
  await layoutIs([notes], "only the hidden match");
  await request("unhide", { chat: notes });
  // A search keeps the official section for what it finds.
  await layoutIs(["# 官方帳號", notes], "a search keeps 官方帳號");
  await page.locator("#search").fill("");
  await layoutIs(
    ["# 未分類", ...without(alice, notes), "# 官方帳號", ...only(alice, notes)],
    "unhidden",
  );
  h.step("hidden and search behave as before");

  // The keyboard walks the rows in the order they are drawn.
  const drawn = (await layout()).filter((entry) => !entry.startsWith("#"));
  await row(drawn[0]).focus();
  for (let i = 1; i < drawn.length; i++) {
    await page.keyboard.press("j");
    assert.equal(
      await page.evaluate(() => document.activeElement.dataset.chatId),
      drawn[i],
    );
  }
  assert.equal(drawn.at(-1), only(alice, notes).at(-1));
  h.step("the keyboard follows the drawn order");

  // Contrast of the section headers and the rows under them.
  await page.addScriptTag({ content: axe.source });
  for (const scheme of ["dark", "light"]) {
    assert.deepEqual(await contrast(page, scheme), [], `${scheme} list`);
  }
  h.step("the official section passes contrast");

  // A single chat-row push carries the flag too.
  marked.clear();
  await refresh();
  await layoutIs(plain, "nothing official");
  const state = await h.state();
  const push = (chat, revision) =>
    tap.socket.send(
      JSON.stringify({ boot: state.bootId, chat, chatsRevision: revision }),
    );
  const stored = (await h.state()).chats.find((chat) => chat.mid === notes);
  push({ ...stored, official: true }, state.chatsRevision + 1);
  await layoutIs(
    ["# 未分類", ...without(notes), "# 官方帳號", notes],
    "a pushed official row",
  );
  push(stored, state.chatsRevision + 2);
  await layoutIs(plain, "a pushed row without the flag");
  h.step("a chat-row push moves the chat in and out of 官方帳號");
}

async function english(h) {
  const session = await open(h, {
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  }, { official: ["ustub-notes"] });
  const { page } = session;
  await until(async () => {
    const layout = await layoutOf(page);
    return layout.length === 7 && layout[0] === "# Uncategorized" &&
      layout.slice(-2).join() === "# Official accounts,ustub-notes";
  }, "English headers");
  assert.equal(
    await page.locator(".chat-section button").count(),
    0,
    "no menu on automatic sections",
  );
  h.step("English strings");
  await session.context.close();
}

async function phone(h) {
  const session = await open(h, {
    locale: "zh-TW",
    viewport: { width: 320, height: 640 },
    isMobile: true,
    hasTouch: true,
  }, { official: ["ustub-notes", "ustub-alice"] });
  const { page } = session;
  await page.locator(".chat-section").nth(1).waitFor();
  assert.deepEqual(await page.locator(".chat-section h2").allTextContents(), [
    "未分類",
    "官方帳號",
  ]);
  assert.equal(await page.locator(".chat-section button").count(), 0);
  // The header keeps the 44 px target height and nothing overflows.
  const fit = await page.locator("#chat-list").evaluate((list) => ({
    heights: [...list.querySelectorAll(".chat-section")].map((node) =>
      Math.round(node.getBoundingClientRect().height)
    ),
    overflow: [list, ...list.querySelectorAll(".chat-section")].flatMap((
      node,
    ) => node.scrollWidth > node.clientWidth + 1 ? [node.className] : []),
  }));
  assert.ok(fit.heights.every((height) => height >= 44), fit.heights.join());
  assert.deepEqual(fit.overflow, []);
  h.step("the section fits a 320 px touch screen");
  await session.context.close();
}
