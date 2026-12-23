import { Buffer } from "node:buffer";
import { assert, CHAT, tapSocket, until } from "./harness.js";

async function readingDuringHistory(h) {
  const context = await h.context({ viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    let hold = false, refresh;
    const tap = await tapSocket(page, {
      client(frame) {
        if (hold && frame.cmd === "history" && !frame.before) {
          refresh = frame;
          return false;
        }
      },
    });
    await h.signIn(page);
    await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
    const list = page.getByRole("log");
    await list.getByText("Scroll row 39", { exact: true }).waitFor();
    const anchor = list.getByText("Scroll row 20", { exact: true });
    await anchor.evaluate((node) => node.scrollIntoView({ block: "center" }));
    await page.locator("#jump-latest").waitFor();
    const top = () =>
      anchor.evaluate((node) => node.getBoundingClientRect().top);
    const before = await top();

    hold = true;
    await tap.socket.close({ code: 4001, reason: "test reconnect" });
    await until(() => refresh, "reconnected history request");
    assert.ok(Math.abs(await top() - before) <= 2, "refresh starts in place");
    hold = false;
    tap.server.send(JSON.stringify(refresh));
    await until(
      () => tap.received.some((frame) => frame.id === refresh.id && frame.ok),
      "reconnected history reply",
    );

    const state = await h.state();
    const seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) +
      1;
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: {
        seq,
        kind: "history",
        chat: CHAT,
        messages: Array.from({ length: 12 }, (_, i) => ({
          id: String(770000 + i),
          chat: CHAT,
          from: "u-test",
          contentType: "NONE",
          time: 1 + i,
          text: `Background page ${i}`,
        })),
      },
    }));
    await list.getByText("Background page 0", { exact: true }).waitFor({
      state: "attached",
    });
    await page.evaluate(() =>
      new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
      )
    );
    assert.ok(
      Math.abs(await top() - before) <= 2,
      "visible message stays in place",
    );
  } finally {
    await context.close();
  }
  h.step("reconnection and unsolicited history retain the visible message");
}

async function earlyEchoRefusal(h, uncertain) {
  const context = await h.context({ locale: "en-US" });
  try {
    const page = await context.newPage();
    let held;
    const tap = await tapSocket(page, {
      client(frame) {
        if (
          uncertain && held && frame.cmd === "history" && frame.chat === CHAT
        ) return false;
        if (frame.cmd !== "send") return;
        held = frame;
        return false;
      },
    });
    await h.signIn(page);
    await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
    const log = page.getByRole("log");
    await log.getByText("Scroll row 39", { exact: true }).waitFor();
    await page.getByLabel("Message", { exact: true }).fill("early claim");
    await page.locator("#send").click();
    await until(() => !!held, "outgoing send held");
    const state = await h.state();
    const message = {
      id: "99000001",
      chat: CHAT,
      from: state.me.mid,
      contentType: "NONE",
      text: "early claim",
      time: Date.now(),
      requestId: held.requestId,
    };
    const echo = (seq) =>
      tap.socket.send(
        JSON.stringify({
          boot: state.bootId,
          event: { seq, kind: "message", chat: CHAT, message },
        }),
      );
    echo(900001);
    await page.locator('[data-message-id="99000001"]').first().waitFor({
      state: "attached",
      timeout: 4000,
    });
    tap.socket.send(
      JSON.stringify({
        id: held.id,
        ok: false,
        error: "synthetic refusal",
        ...(uncertain ? { code: "SEND_FAILED" } : {}),
      }),
    );
    const status = uncertain
      ? log.getByText("Delivery unconfirmed", { exact: true })
      : log.locator(".message-state.failed");
    await status.waitFor({ timeout: 4000 });
    if (!uncertain) echo(900002);
    await page.getByRole("button", { name: /STUB Alice/ }).click();
    await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
    await status.waitFor({ timeout: 4000 });
    assert.equal(tap.sent.filter((frame) => frame.cmd === "send").length, 1);
    h.step(
      uncertain
        ? "cached-echo-cannot-hide-unconfirmed-delivery"
        : "early-echo-cannot-hide-a-refused-send",
    );
  } finally {
    await context.close();
  }
}

export async function sendScroll(h) {
  for (let i = 0; i < 40; i++) {
    await h.request({
      id: i,
      cmd: "poke",
      chat: CHAT,
      text: `Scroll row ${i}`,
    });
  }
  await earlyEchoRefusal(h, false);
  await earlyEchoRefusal(h, true);
  await readingDuringHistory(h);
  const image = Buffer.from(
    await Deno.readFile(
      new URL("../../docs/images/demo/sticker.png", import.meta.url),
    ),
  );
  for (
    const { outcome, scrollAway } of [
      { outcome: "load", scrollAway: false },
      { outcome: "load", scrollAway: true },
      { outcome: "error", scrollAway: false },
      { outcome: "error", scrollAway: true },
    ]
  ) {
    const context = await h.context({
      locale: "en-US",
      viewport: { width: 390, height: 640 },
    });
    const page = await context.newPage();
    const url = "https://stickershop.line-scdn.net/late-scroll.png";
    let release;
    const held = new Promise((resolve) => release = resolve);
    let requested = false;
    await page.route(url, async (route) => {
      requested = true;
      await held;
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        body: outcome === "load" ? image : Buffer.from("invalid image"),
      });
    });
    await tapSocket(page, {
      client(frame, connection) {
        if (frame.cmd === "stickers") {
          connection.socket.send(JSON.stringify({
            id: frame.id,
            ok: true,
            data: {
              packages: [{
                id: "1",
                name: "Delayed",
                version: 1,
                stickers: [{ id: "4", url }],
              }],
            },
          }));
          return false;
        }
        if (frame.cmd === "sendSticker") {
          connection.socket.send(JSON.stringify({ id: frame.id, ok: true }));
          return false;
        }
        return true;
      },
    });
    try {
      await h.signIn(page);
      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      await page.getByText("Scroll row 39", { exact: true }).waitFor();
      await page.locator("#stickers").click();
      const sticker = page.locator("#sticker-content .sticker-cell").first();
      await sticker.waitFor();
      await until(() => requested, "delayed sticker request");
      await sticker.click();
      const sentImage = page.locator(".message-row.own .sticker-image").last();
      await sentImage.waitFor({ state: "attached" });
      // A sticker has a fixed box. Grow this one after the event, as a card
      // picture or a broken image's fallback can.
      await sentImage.evaluate((img, type) => {
        img.addEventListener(type, () => img.style.height = "270px", {
          once: true,
        });
      }, outcome);
      await page.waitForFunction(() => {
        const list = document.getElementById("messages");
        return list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
      });
      await page.evaluate(() =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
      );
      if (scrollAway) {
        await page.locator("#messages").evaluate((list) => {
          list.dispatchEvent(
            new WheelEvent("wheel", { deltaY: -10, bubbles: true }),
          );
          list.scrollTop -= 200;
          list.dispatchEvent(new Event("scroll"));
        });
        // Allow offscreen row sizing to settle before the held image loads.
        await page.evaluate(() =>
          new Promise((resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => requestAnimationFrame(resolve))
            )
          )
        );
      }
      const before = await page.locator("#messages").evaluate((list) => ({
        top: list.scrollTop,
        height: list.scrollHeight,
        gap: list.scrollHeight - list.scrollTop - list.clientHeight,
      }));
      if (scrollAway) {
        assert.ok(before.gap > 50, "reader moved away from the bottom");
      }
      release();
      if (outcome === "load") await sentImage.evaluate((img) => img.decode());
      else {
        await sentImage.evaluate((img) =>
          new Promise((resolve) => {
            if (img.complete && img.naturalWidth === 0) resolve();
            else img.addEventListener("error", () => resolve(), { once: true });
          })
        );
      }
      await page.evaluate(() =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
      );
      const after = await page.locator("#messages").evaluate((list) => ({
        top: list.scrollTop,
        height: list.scrollHeight,
        gap: list.scrollHeight - list.scrollTop - list.clientHeight,
      }));
      assert.ok(
        after.height - before.height > 40,
        `late ${outcome} grows the list (${
          scrollAway ? "scrolled away" : "following"
        }): ` +
          `${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
      );
      if (scrollAway) {
        assert.ok(
          after.gap >= before.gap - 2,
          `reader who scrolled away keeps their place: ${
            JSON.stringify(before)
          } -> ${JSON.stringify(after)}`,
        );
      } else {
        assert.ok(
          after.gap <= 2,
          `delayed sticker ${outcome} leaves ${after.gap}px below`,
        );
      }
    } finally {
      release();
      await context.close();
    }
  }
  h.step(
    "late sticker load or error follows only while the reader stays at the bottom",
  );

  // Android resizes the window for the keyboard. The shorter list must keep
  // the newest message in view, but not pull back a reader who scrolled up.
  for (const scrollAway of [false, true]) {
    const context = await h.context({
      locale: "en-US",
      viewport: { width: 412, height: 860 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const page = await context.newPage();
      await h.signIn(page);
      await page.locator("#chat-list").getByText("Scroll row 39").first()
        .click();
      await page.getByRole("log").getByText("Scroll row 39", { exact: true })
        .waitFor();
      const gap = () =>
        page.locator("#messages").evaluate((list) =>
          Math.round(list.scrollHeight - list.scrollTop - list.clientHeight)
        );
      // Opening the chat can run a short programmatic scroll that pauses
      // following. Start only once the list has stayed at the bottom.
      let last = Infinity;
      await until(async () => {
        const now = await gap();
        const settled = now <= 2 && last <= 2;
        last = now;
        if (!settled) await page.waitForTimeout(250);
        return settled;
      }, "settled at bottom");
      if (scrollAway) {
        await page.locator("#messages").evaluate((list) => {
          list.dispatchEvent(
            new WheelEvent("wheel", { deltaY: -10, bubbles: true }),
          );
          list.scrollTop -= 200;
          list.dispatchEvent(new Event("scroll"));
        });
      }
      const before = await gap();
      if (scrollAway) {
        // Rows far above get their real height in the frame the keyboard
        // opens. Where the browser keeps the words in place, so must we.
        await page.locator("#messages").evaluate((list) => {
          if (!CSS.supports("overflow-anchor", "auto")) return;
          const row = list.querySelectorAll(".message-row")[2];
          row.style.contentVisibility = "visible";
          row.style.minHeight = "160px";
          void list.scrollHeight;
          addEventListener("resize", () => row.style.minHeight = "", {
            once: true,
          });
        });
        await page.waitForTimeout(100);
        assert.equal(await gap(), before, "the taller row is far above");
      }
      await page.getByLabel("Message", { exact: true }).focus();
      await page.setViewportSize({ width: 412, height: 500 });
      if (scrollAway) {
        await page.waitForTimeout(300);
        assert.ok(
          Math.abs(await gap() - before) <= 2,
          `keyboard moved a scrolled-up reader: ${before} -> ${await gap()}`,
        );
      } else {
        await until(
          async () => await gap() <= 2,
          "newest message above keyboard",
        );
      }
    } finally {
      await context.close();
    }
  }
  h.step("keyboard keeps the newest message in view only while following");

  // Thumbnails that arrive after the chat opened redraw their rows taller.
  // A reader at the bottom stays there, including for the next message; a
  // reader who scrolled up is not pulled down.
  const shot = `${h.stateDir}/media/stub-shot1.png`;
  for (const scrollAway of [false, true]) {
    const context = await h.context({
      locale: "en-US",
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      const histories = new Set();
      const ids = Array.from({ length: 8 }, (_, i) => `late-preview-${i}`);
      let release;
      const held = new Promise((resolve) => release = resolve);
      const requested = new Set();
      await tapSocket(page, {
        client(frame, connection) {
          if (frame.cmd === "history" && frame.chat === CHAT) {
            histories.add(frame.id);
          }
          if (frame.cmd === "preview" && ids.includes(frame.messageId)) {
            requested.add(frame.messageId);
            held.then(() =>
              connection.socket.send(JSON.stringify({
                id: frame.id,
                ok: true,
                data: { path: shot },
              }))
            );
            return false;
          }
          return true;
        },
        server(frame) {
          if (histories.delete(frame.id)) {
            const now = Date.now();
            ids.forEach((id, i) =>
              frame.data.push({
                id,
                chat: CHAT,
                from: "peer",
                fromName: "Peer",
                text: "",
                time: now + i * 1000,
                contentType: "IMAGE",
                hasMedia: true,
                previewable: true,
                mediaState: "ok",
              })
            );
          }
          return true;
        },
      });
      await h.signIn(page);
      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      await page.locator(`article[data-message-id="${ids[7]}"]`).waitFor();
      const gap = () =>
        page.locator("#messages").evaluate((list) =>
          Math.round(list.scrollHeight - list.scrollTop - list.clientHeight)
        );
      await until(async () => await gap() <= 2, "opened at the bottom");
      await until(() => requested.size > 0, "previews requested");
      if (scrollAway) {
        await page.locator("#messages").evaluate((list) => {
          list.dispatchEvent(
            new WheelEvent("wheel", { deltaY: -10, bubbles: true }),
          );
          list.scrollTop = 0;
          list.dispatchEvent(new Event("scroll"));
        });
      }
      release();
      await until(
        () =>
          page.locator('article[data-message-id^="late-preview-"] img')
            .count().then((count) => count >= requested.size),
        "late previews drawn",
      );
      await page.waitForTimeout(300);
      if (scrollAway) {
        assert.ok(
          await page.locator("#messages").evaluate((list) => list.scrollTop) <
            100,
          "late previews pulled a scrolled-up reader down",
        );
        continue;
      }
      assert.ok(await gap() <= 2, `late previews left ${await gap()}px below`);
      await h.request({
        id: 900,
        cmd: "poke",
        chat: CHAT,
        text: "After late previews",
      });
      await page.getByRole("log").getByText("After late previews").waitFor();
      await until(async () => await gap() <= 2, "next message followed");
    } finally {
      await context.close();
    }
  }
  h.step("late previews keep a reader at the bottom only while following");

  // A late preview can grow the last row while Chrome's scroll anchoring
  // moves the offset down. That is not the reader leaving the bottom.
  {
    const context = await h.context({
      locale: "en-US",
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      await h.signIn(page);
      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      await page.getByRole("log").getByText("After late previews").waitFor();
      const gap = () =>
        page.locator("#messages").evaluate((list) =>
          Math.round(list.scrollHeight - list.scrollTop - list.clientHeight)
        );
      await until(async () => await gap() <= 2, "opened at the bottom");
      await page.waitForTimeout(300);
      await page.locator("#messages").evaluate(async (list) => {
        const grown = document.createElement("div");
        grown.style.height = "150px";
        list.lastElementChild.querySelector(".bubble").append(grown);
        const scrolled = new Promise((resolve) =>
          list.addEventListener("scroll", resolve, { once: true })
        );
        list.scrollTop += 20;
        await scrolled;
        list.dispatchEvent(new Event("load"));
      });
      await until(async () => await gap() <= 2, "followed the grown row");
    } finally {
      await context.close();
    }
  }
  h.step("an anchoring nudge down keeps following the newest message");

  // Tapping send must not take focus from the composer: a blur closes the
  // phone keyboard and the refocus after sending opens it again.
  {
    const context = await h.context({
      locale: "en-US",
      viewport: { width: 412, height: 860 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const page = await context.newPage();
      await h.signIn(page);
      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      const input = page.getByLabel("Message", { exact: true });
      await input.tap();
      await input.fill("Keeps the keyboard");
      await input.evaluate((node) => {
        globalThis.__blurs = 0;
        node.addEventListener("blur", () => globalThis.__blurs++);
      });
      await page.locator("#send").tap();
      await page.getByRole("log").getByText("Keeps the keyboard").waitFor();
      assert.equal(await input.inputValue(), "");
      assert.equal(await page.evaluate(() => globalThis.__blurs), 0);
      assert.ok(
        await input.evaluate((node) => document.activeElement === node),
      );
    } finally {
      await context.close();
    }
  }
  h.step("tapping send keeps focus in the composer");

  // A picture that cannot load keeps only a small box: nothing will fill it,
  // and old LINE pictures expire, so long histories can hold many.
  {
    const context = await h.context({
      locale: "en-US",
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      const histories = new Set();
      await tapSocket(page, {
        client(frame, connection) {
          if (frame.cmd === "history" && frame.chat === CHAT) {
            histories.add(frame.id);
          }
          if (frame.cmd === "preview" && frame.messageId === "gone-picture") {
            connection.socket.send(JSON.stringify({
              id: frame.id,
              ok: false,
              error: "expired",
            }));
            return false;
          }
          return true;
        },
        server(frame) {
          if (histories.delete(frame.id)) {
            frame.data.push({
              id: "gone-picture",
              chat: CHAT,
              from: "peer",
              fromName: "Peer",
              text: "",
              time: Date.now(),
              contentType: "IMAGE",
              hasMedia: true,
              previewable: true,
              mediaState: "ok",
            });
          }
          return true;
        },
      });
      await h.signIn(page);
      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      const box = page.locator(
        'article[data-message-id="gone-picture"] .media-placeholder',
      );
      await box.filter({ hasText: "Could not load attachment" }).waitFor();
      assert.equal(
        await box.evaluate((node) => node.getBoundingClientRect().height),
        72,
      );
    } finally {
      await context.close();
    }
  }
  h.step("a picture that cannot load keeps only a small box");
}
