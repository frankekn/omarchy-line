// What a reader sees while a chat opens, its pictures arrive and older
// messages load.
import { assert, CHAT, tapSocket, until } from "./harness.js";

const FIRST = 700000;
const row = (n, extra = {}) => ({
  id: String(FIRST + n),
  chat: CHAT,
  from: "ustub-mom",
  fromName: "Test",
  text: `Test row ${n}`,
  contentType: "NONE",
  time: Date.now() - 86400000 + n * 1000,
  ...extra,
});
const page50 = (from, extra = {}) =>
  Array.from({ length: 50 }, (_, i) => row(from + i, extra[from + i]));

async function open(h, hooks, prepare) {
  const context = await h.context({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await prepare?.(page);
  const tap = await tapSocket(page, hooks);
  await h.signIn(page);
  return {
    page,
    tap,
    log: page.locator("#messages"),
    family: page.locator("#chat-list .chat-row", { hasText: "家庭群組" }),
    other: page.locator("#chat-list .chat-row", { hasText: "Alice" }),
  };
}
const reply = (tap, id, data) =>
  tap.socket.send(JSON.stringify({ id, ok: true, data }));

async function loadingWords(h) {
  const held = [];
  const { page, tap, log, family } = await open(h, {
    client(frame) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      held.push(frame);
      return false;
    },
  });
  await family.click();
  const words = log.locator(".loading-message");
  await words.waitFor();
  const opacity = () =>
    words.evaluate((node) => Number(getComputedStyle(node).opacity));
  assert.equal(await opacity(), 0, "a quick load shows no words");
  await until(async () => await opacity() === 1, "the slow-load words", 4000);
  await until(() => held.length, "the held history");
  reply(tap, held.shift().id, []);
  // An empty chat says so at once.
  await until(
    async () =>
      await words.evaluate((node) => !node.classList.contains("waiting")),
    "the empty chat",
  );
  assert.equal(await opacity(), 1);
  h.step("the loading words wait for a slow load");
  await page.context().close();
}

async function pictureBox(h) {
  const picture = row(47, {
    contentType: "IMAGE",
    text: "",
    hasMedia: true,
    previewable: true,
    mediaState: "ok",
  });
  const previews = [];
  const { page, tap, log, family } = await open(h, {
    client(frame, connection) {
      if (frame.cmd === "history" && frame.chat === CHAT) {
        reply(connection, frame.id, page50(0, { 47: picture }));
        return false;
      }
      if (frame.cmd !== "preview" || frame.messageId !== picture.id) {
        return true;
      }
      previews.push(frame);
      return false;
    },
  });
  let release;
  const gate = new Promise((resolve) => release = resolve);
  await page.route("**/api/file?**held-picture**", async (route) => {
    await gate;
    await route.fulfill({
      path: new URL("../../docs/images/demo/flex-status.png", import.meta.url)
        .pathname,
    });
  });
  await family.click();
  await until(() => previews.length, "the held preview");
  const box = (selector) =>
    log.locator(`[data-message-id="${picture.id}"] ${selector}`).evaluate(
      (node) => {
        const { width, height } = node.getBoundingClientRect();
        return { width, height };
      },
    );
  const row47 = `[data-message-id="${picture.id}"]`;
  const placeholder = await box(".media-placeholder");
  reply(tap, previews[0].id, { path: "/held-picture.png" });
  await log.locator(`${row47} img.media-image`).waitFor({ state: "attached" });
  assert.deepEqual(await box("img.media-image"), placeholder);
  const before = await log.locator(row47).evaluate((node) =>
    node.getBoundingClientRect().height
  );
  release();
  const image = log.locator(`${row47} img.media-image`);
  await until(
    () => image.evaluate((node) => node.complete && node.naturalWidth > 0),
    "the picture",
  );
  await until(
    () => image.evaluate((node) => !node.classList.contains("arriving")),
    "the picture's own size",
  );
  assert.notEqual((await box("img.media-image")).width, placeholder.width);
  assert.equal(
    await log.locator(row47).evaluate((node) =>
      node.getBoundingClientRect().height
    ),
    before,
  );
  h.step("a picture keeps the placeholder's box until it loads");
  await page.context().close();
}

async function stickerBox(h) {
  const url = "https://stickershop.line-scdn.net/held-sticker.png";
  const { page, log, family } = await open(h, {
    client(frame, connection) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      reply(
        connection,
        frame.id,
        page50(0, {
          46: { contentType: "STICKER", text: "", stickerUrl: url },
        }),
      );
      return false;
    },
  });
  let release;
  const gate = new Promise((resolve) => release = resolve);
  await page.route(url, async (route) => {
    await gate;
    await route.fulfill({
      path: new URL("../../docs/images/demo/sticker.png", import.meta.url)
        .pathname,
    });
  });
  await family.click();
  const sticker = log.locator(".sticker-image");
  await sticker.waitFor({ state: "attached" });
  // Offscreen rows only estimate their height, so measure from the sticker to
  // the newest message instead of the whole list.
  const layout = () =>
    log.evaluate((list) => {
      const image = list.querySelector(".sticker-image");
      const { top, width, height } = image.getBoundingClientRect();
      const last = [...list.querySelectorAll(".message-row")].at(-1);
      return {
        width,
        height,
        below: Math.round(last.getBoundingClientRect().bottom - top),
      };
    });
  const before = await layout();
  assert.deepEqual([before.width, before.height], [150, 150]);
  release();
  await until(
    () => sticker.evaluate((node) => node.complete && node.naturalWidth > 0),
    "the sticker",
  );
  assert.deepEqual(await layout(), before);
  h.step("a sticker that loads late does not push the conversation");
  await page.context().close();
}

async function pressedRow(h) {
  let hold = false;
  const { page, tap, log, family, other } = await open(h, {
    client(frame, connection) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      if (!hold) reply(connection, frame.id, page50(0));
      return false;
    },
  });
  await family.click();
  await log.getByText("Test row 49", { exact: true }).waitFor();
  await other.click();
  await until(
    () => page.locator(".chat-row.active", { hasText: "Alice" }).count(),
    "the other chat",
  );
  // The saved copy is written behind the page.
  await page.waitForTimeout(300);
  hold = true;
  await page.reload();
  await page.locator("#connection.connected").waitFor();
  await family.waitFor();
  const sent = tap.sent.length;
  const point = await family.boundingBox();
  await page.mouse.move(point.x + 80, point.y + point.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(150);
  const asked = tap.sent.slice(sent).filter((frame) =>
    ["history", "members", "preview", "markRead"].includes(frame.cmd)
  );
  assert.deepEqual(asked, [], "a press asks the daemon for nothing");
  // The first paint already holds the saved rows.
  await page.evaluate(() => {
    globalThis.sawLoading = false;
    new MutationObserver(() => {
      if (document.querySelector("#messages .loading-message")) {
        globalThis.sawLoading = true;
      }
    }).observe(document.getElementById("messages"), { childList: true });
  });
  await page.mouse.up();
  await log.getByText("Test row 49", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.sawLoading), false);
  h.step("a pressed row opens from this browser's copy without a request");
  await page.context().close();
}

async function olderPages(h) {
  const asked = [];
  let answer = "rows";
  const { page, tap, log, family } = await open(h, {
    client(frame, connection) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      if (!frame.before) {
        reply(connection, frame.id, page50(0));
        return false;
      }
      asked.push(frame);
      if (answer === "refuse") {
        connection.socket.send(
          JSON.stringify({ id: frame.id, ok: false, error: "refused page" }),
        );
      }
      return false;
    },
  });
  await family.click();
  await log.getByText("Test row 49", { exact: true }).waitFor();
  await page.waitForTimeout(400);
  assert.equal(asked.length, 0, "opening a chat reads no older page");
  const state = () =>
    log.evaluate((list) => ({
      top: list.scrollTop,
      screen: list.clientHeight,
      rows: list.querySelectorAll(".message-row").length,
    }));
  await log.hover();
  const scrollUntilAsked = async () => {
    for (let i = 0; i < 80 && !asked.length; i++) {
      await page.mouse.wheel(0, -60);
      await page.waitForTimeout(20);
    }
  };
  // A refused early page is quiet, and only the top itself asks again.
  answer = "refuse";
  await scrollUntilAsked();
  assert.equal(asked.length, 1);
  assert.ok((await state()).top > 150, "asked before the top");
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, -30);
    await page.waitForTimeout(40);
  }
  assert.ok((await state()).top > 150);
  assert.equal(asked.length, 1, "a refused early page is not repeated");
  assert.equal(await page.getByText("refused page").count(), 0);
  answer = "hold";
  asked.length = 0;
  await log.evaluate((list) => list.scrollTop = 100);
  await until(() => asked.length === 1, "the page asked for at the top");
  // Rows for the reader who is at the top go in at once.
  reply(tap, asked.shift().id, page50(-50));
  await until(async () => (await state()).rows === 100, "the older rows");
  await page.waitForTimeout(400);

  // An early page waits while the reader is still moving.
  await scrollUntilAsked();
  assert.equal(asked.length, 1);
  const early = asked.shift();
  await log.evaluate((list) => {
    globalThis.moving = setInterval(() => list.scrollTop -= 1, 30);
    return new Promise((resolve) =>
      list.addEventListener("scroll", resolve, { once: true })
    );
  });
  reply(tap, early.id, page50(-100));
  await page.waitForTimeout(300);
  assert.equal((await state()).rows, 100, "rows wait for the scroll");
  assert.ok((await state()).top > 150);
  const anchor = await log.evaluate((list) => {
    clearInterval(globalThis.moving);
    const area = list.getBoundingClientRect();
    const node = [...list.querySelectorAll(".message-row")].find((item) =>
      item.getBoundingClientRect().top >= area.top
    );
    return {
      id: node.dataset.messageId,
      top: node.getBoundingClientRect().top,
    };
  });
  await until(async () => (await state()).rows === 150, "the early rows");
  await page.waitForTimeout(200);
  const moved = await log.evaluate(
    (list, id) =>
      list.querySelector(`[data-message-id="${id}"]`).getBoundingClientRect()
        .top,
    anchor.id,
  );
  assert.ok(Math.abs(moved - anchor.top) <= 2, `moved ${moved - anchor.top}`);
  h.step("older messages arrive before the top without moving the reader");
  await page.context().close();
}

/** Messages only ever move down while the reader scrolls up. */
async function steadyScroll(h) {
  const { page, log, family } = await open(h, {
    client(frame, connection) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      const rows = Array.from({ length: 120 }, (_, i) =>
        row(i, {
          text: `Test row ${i} ${"and more words ".repeat(i * 7 % 40)}`,
        }));
      reply(connection, frame.id, frame.before ? [] : rows);
      return false;
    },
  }, (page) =>
    // Chromium stands in for Safari, which does not hold the reading place
    // when a row takes its height.
    page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "vendor", {
        get: () => "Apple Computer, Inc.",
      });
    }));
  await log.evaluate((list) => list.style.overflowAnchor = "none");
  await family.click();
  await log.getByText("Test row 119").waitFor();
  await page.waitForTimeout(400);
  await log.evaluate((list) => {
    const start = list.scrollTop, back = [];
    let last = new Map();
    const look = () => {
      const area = list.getBoundingClientRect(), tops = new Map();
      for (const node of list.querySelectorAll(".message-row")) {
        const box = node.getBoundingClientRect();
        if (box.bottom <= area.top || box.top >= area.bottom) continue;
        const id = node.dataset.messageId;
        tops.set(id, box.top);
        if (last.has(id) && box.top < last.get(id) - 1) {
          back.push(Math.round(box.top - last.get(id)));
          break;
        }
      }
      last = tops;
      globalThis.steady = { back, travelled: start - list.scrollTop };
      requestAnimationFrame(look);
    };
    look();
  });
  await log.hover();
  for (let i = 0; i < 100; i++) {
    await page.mouse.wheel(0, -40);
    await page.waitForTimeout(10);
  }
  await page.waitForTimeout(200);
  const { back, travelled } = await page.evaluate(() => globalThis.steady);
  assert.ok(travelled > 3000, `scrolled up ${travelled}`);
  assert.deepEqual(back, [], "messages jumped back");
  h.step("messages do not jump back while the reader scrolls up in Safari");
  await page.context().close();
}

export async function openFeel(h) {
  await loadingWords(h);
  await pictureBox(h);
  await stickerBox(h);
  await pressedRow(h);
  await olderPages(h);
  await steadyScroll(h);
}
