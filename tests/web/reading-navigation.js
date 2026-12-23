// Reading older messages must not lose the route back to live following.
import { assert, farRow } from "./harness.js";

/** One earlier day and 61 rows a minute apart, shown at the bottom. */
async function installReadingRows(page) {
  await page.waitForFunction(() => !globalThis.__followModel.loading);
  await page.evaluate(() => {
    const model = globalThis.__followModel, ctx = globalThis.__followCtx;
    globalThis.__readingMessage = (index) => ({
      id: String(900000 + index),
      chat: model.active,
      from: "u-reading",
      fromName: "Reader",
      contentType: "NONE",
      text: `Reading ${index}`,
      time: Date.now() + (index - 60) * 60000,
    });
    model.messages = [
      { ...globalThis.__readingMessage(-1), time: Date.now() - 86400000 },
      ...Array.from(
        { length: 61 },
        (_, index) => globalThis.__readingMessage(index),
      ),
    ];
    model.noOlder = true;
    model.unreadMarkId = "";
    ctx.renderMessages("bottom");
  });
}

/** Rows `from` to 361 arrive in one frame while the first row is selected. */
function burstWhileReading(page, from) {
  return page.evaluate(async (from) => {
    const model = globalThis.__followModel, ctx = globalThis.__followCtx;
    const list = document.getElementById("messages");
    const first = list.querySelector(".message-text");
    const range = document.createRange();
    range.selectNodeContents(first);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    const top = first.getBoundingClientRect().top;
    for (let i = from; i <= 361; i++) {
      const message = globalThis.__readingMessage(i);
      // The fixture normally spaces rows a minute apart. Keep this burst
      // on the same day so a new day heading does not require a full render.
      message.time = globalThis.__readingMessage(from - 1).time + i;
      if (i === 361) message.text = "Tall live message ".repeat(50);
      ctx.onFrame({
        boot: model.boot,
        event: {
          seq: model.seq + 1,
          kind: "message",
          chat: model.active,
          message,
        },
      });
    }
    await new Promise(requestAnimationFrame);
    const shift = first.getBoundingClientRect().top - top;
    const selected = getSelection().toString() === first.textContent;
    const tail = list.lastElementChild;
    const deferred = getComputedStyle(tail).contentVisibility;
    getSelection().removeAllRanges();
    // Jump in the same frame, before the quiet interval can expire. Check
    // the initial bottom too: a late correction can otherwise hide a jump.
    document.getElementById("jump-latest").click();
    const gap = list.scrollHeight - list.clientHeight - list.scrollTop;
    return { shift, selected, last: tail.dataset.messageId, deferred, gap };
  }, from);
}

/** Words can be selected with a mouse; a held finger opens the menu instead. */
export async function selectionWhileReading(h, exposeFollowContext) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1000, height: 700 },
  });
  await exposeFollowContext(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date("2026-06-15T12:00:00Z"));
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await installReadingRows(page);
  await page.locator("#messages").evaluate((list) => list.scrollTop = 0);
  await page.locator("#jump-latest").waitFor();
  const reading = await burstWhileReading(page, 61);
  assert.ok(
    Math.abs(reading.shift) <= 1 && reading.selected,
    JSON.stringify(reading),
  );
  assert.equal(reading.last, "900361");
  assert.ok(Math.abs(reading.gap) <= 2, JSON.stringify(reading));
  await context.close();
  h.step("a selection survives a burst of new messages while reading");
}

export async function readingNavigation(h, exposeFollowContext) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await exposeFollowContext(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date("2026-06-15T12:00:00Z"));
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await installReadingRows(page);
  const jump = page.getByRole("button", {
    name: "Jump to latest",
    exact: true,
  });
  assert.equal(await jump.isVisible(), false);
  assert.equal(
    await page.locator(".day-divider").filter({ hasText: "Today" }).count(),
    1,
  );
  assert.equal(
    await page.locator(".day-divider").filter({ hasText: "Yesterday" }).count(),
    1,
  );
  const viewport = await page.locator("#messages").boundingBox();
  await page.locator("#messages").evaluate((list) => {
    list.scrollTop -= 500;
  });
  await jump.waitFor();
  const day = page.locator("#reading-day");
  await day.waitFor();
  assert.equal(await day.textContent(), "Today");
  assert.deepEqual(await page.locator("#messages").boundingBox(), viewport);
  const arrival = page.locator("#latest-arrival");
  assert.equal(await arrival.isVisible(), false);
  const receive = (index) =>
    page.evaluate((index) => {
      const model = globalThis.__followModel, ctx = globalThis.__followCtx;
      ctx.onFrame({
        boot: model.boot,
        event: {
          seq: model.seq + 1,
          kind: "message",
          chat: model.active,
          message: globalThis.__readingMessage(index),
        },
      });
    }, index);
  await receive(61);
  assert.equal(await jump.isVisible(), true);
  await arrival.waitFor();
  assert.equal(await jump.getAttribute("aria-describedby"), "latest-arrival");
  const bounds = await jump.boundingBox();
  assert.ok(bounds.width >= 44 && bounds.height >= 44);
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
  await jump.press("Enter");
  await page.waitForFunction(() => {
    const list = document.getElementById("messages");
    return list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
  });
  assert.equal(await jump.isVisible(), false);
  assert.equal(
    await page.locator("#jump-latest").getAttribute("aria-describedby"),
    null,
  );
  assert.equal(await day.isVisible(), false);
  assert.equal(
    await page.locator("#messages").evaluate((node) =>
      node === document.activeElement
    ),
    true,
  );
  await receive(62);
  await page.waitForFunction(() => {
    const list = document.getElementById("messages");
    return list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
  });
  await page.clock.setFixedTime(new Date("2026-06-16T12:00:00Z"));
  await page.evaluate(() => globalThis.__followCtx.renderMessages("preserve"));
  assert.equal(
    await page.locator(".day-divider").filter({ hasText: "Today" }).count(),
    0,
  );
  assert.equal(
    await page.locator(".day-divider").filter({ hasText: "Yesterday" }).count(),
    1,
  );
  await page.locator("#messages").evaluate((list) => list.scrollTop -= 500);
  await day.waitFor();
  assert.equal(await day.textContent(), "Yesterday");
  await jump.click();
  await day.waitFor({ state: "hidden" });
  h.step(
    "history keeps its position and can return to live following; day captions update across midnight",
  );

  await page.evaluate(() => {
    const model = globalThis.__followModel, ctx = globalThis.__followCtx;
    model.messages = Array.from(
      { length: 199 },
      (_, i) => globalThis.__readingMessage(i),
    );
    model.messages[150].text = "Long quote ".repeat(40);
    model.noOlder = true;
    ctx.renderMessages("preserve");
    const list = document.getElementById("messages");
    list.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
    list.scrollTop = 0;
  });
  const settle = () =>
    page.evaluate(() =>
      new Promise((resolve) => {
        let frames = 3;
        function tick() {
          if (--frames) requestAnimationFrame(tick);
          else resolve();
        }
        requestAnimationFrame(tick);
      })
    );
  await settle();
  // WebKit can still replace estimated heights near the top after jumping
  // from the bottom. Settle that layout before measuring the two appends.
  await page.evaluate(async () => {
    await document.fonts.ready;
    const list = document.getElementById("messages");
    let previous = -1, stable = 0;
    for (let n = 0; n < 60; n++) {
      await new Promise(requestAnimationFrame);
      const height = list.scrollHeight;
      stable = height === previous ? stable + 1 : 0;
      if (stable === 5) return;
      previous = height;
    }
    throw new Error("message list did not settle before append");
  });
  // Both deliveries occur before a paint can remember the first tail's size.
  const { before, after } = await page.evaluate(async () => {
    const model = globalThis.__followModel, ctx = globalThis.__followCtx;
    const deliver = (message) =>
      ctx.onFrame({
        boot: model.boot,
        event: {
          seq: model.seq + 1,
          kind: "message",
          chat: model.active,
          message,
        },
      });
    const measure = () => ({
      height: document.querySelector('[data-message-id="900199"]')
        .getBoundingClientRect().height,
      scrollHeight: document.getElementById("messages").scrollHeight,
    });
    deliver({
      ...globalThis.__readingMessage(199),
      text: "Long tail ".repeat(40),
    });
    const before = measure();
    deliver(globalThis.__readingMessage(200));
    await new Promise(requestAnimationFrame);
    if (!document.querySelector('[data-message-id="900200"]')) {
      throw new Error("trailing row not painted");
    }
    return { before, after: measure() };
  });
  assert.ok(before.height > 150);
  assert.ok(
    Math.abs(after.height - before.height) <= 1,
    JSON.stringify({ before, after }),
  );
  assert.ok(
    after.scrollHeight >= before.scrollHeight,
    JSON.stringify({ before, after }),
  );
  await jump.click();
  await settle();
  await receive(201);
  await settle();
  assert.ok(
    await page.locator("#messages").evaluate((list) =>
      list.scrollHeight - list.scrollTop - list.clientHeight <= 2
    ),
  );
  h.step(
    "a former tail keeps its measured height and live following remains stable",
  );

  const quote = page.locator('[data-message-id="900150"]');
  await page.evaluate(() => globalThis.__followCtx.scrollToMessage("900150"));
  await settle();
  const quoteHeight = await quote.evaluate((node) =>
    node.getBoundingClientRect().height
  );
  await jump.click();
  await settle();
  assert.equal(
    await quote.evaluate((node) => node.classList.contains("quote-target")),
    true,
  );
  await page.waitForFunction(() =>
    !document.querySelector('[data-message-id="900150"]').classList.contains(
      "quote-target",
    )
  );
  const releasedHeight = await quote.evaluate((node) =>
    node.getBoundingClientRect().height
  );
  assert.ok(
    Math.abs(quoteHeight - releasedHeight) <= 1,
    JSON.stringify({ quoteHeight, releasedHeight }),
  );
  h.step("an offscreen quote retains its height when its highlight expires");

  await page.locator("#messages").evaluate((list) => list.scrollTop = 0);
  await jump.waitFor();
  await settle();
  const reading = await burstWhileReading(page, 202);
  assert.ok(Math.abs(reading.shift) <= 1, JSON.stringify(reading));
  assert.equal(reading.last, "900361");
  assert.ok(Math.abs(reading.gap) <= 2, JSON.stringify(reading));
  if (reading.deferred) assert.equal(reading.deferred, farRow);
  await settle();
  await page.waitForFunction(() => {
    const list = document.getElementById("messages"),
      tail = list.lastElementChild;
    return tail.getBoundingClientRect().height > 150 &&
      list.scrollHeight - list.clientHeight - list.scrollTop <= 2;
  });
  await receive(362);
  await settle();
  assert.equal(await jump.isVisible(), false);
  assert.ok(
    await page.locator("#messages").evaluate((list) =>
      list.scrollHeight - list.clientHeight - list.scrollTop <= 2
    ),
  );
  await page.locator("#messages").evaluate((list) => list.scrollTop = 0);
  await jump.waitFor();
  await page.evaluate(() => {
    const model = globalThis.__followModel, ctx = globalThis.__followCtx;
    for (let i = 363; i <= 370; i++) {
      ctx.onFrame({
        boot: model.boot,
        event: {
          seq: model.seq + 1,
          kind: "message",
          chat: model.active,
          message: globalThis.__readingMessage(i),
        },
      });
    }
  });
  await page.waitForFunction(() => {
    const tail = document.getElementById("messages").lastElementChild;
    const visibility = getComputedStyle(tail).contentVisibility;
    return tail.dataset.messageId === "900370" &&
      (!visibility || visibility === "visible");
  });
  assert.equal(
    await page.locator("#messages").evaluate((list) => list.scrollTop),
    0,
  );
  await jump.click();
  await settle();
  assert.equal(await jump.isVisible(), false);
  h.step(
    "offscreen bursts preserve selection and restore measured live following",
  );
  await context.close();
}
