// The sticker picker: a tab for each pack and the ones sent last. On a phone
// it takes the keyboard's place and shows a sticker before sending it, like
// the LINE app.
import { assert, until } from "./harness.js";
import { openGroup, row } from "./like-line.js";

const CDN = "https://stickershop.line-scdn.net/stickershop/v1";
const packs = Array.from({ length: 30 }, (_, i) => {
  const id = String(500 + i);
  return {
    id,
    name: `Pack ${i}`,
    version: i + 1,
    iconUrl: `${CDN}/product/${id}/android/tab_on.png`,
    // Every other pack is animated.
    stickers: Array.from({ length: 40 }, (_, n) => ({
      id: String(7000 + i * 40 + n),
      url: `${CDN}/sticker/${7000 + i * 40 + n}/android/sticker${
        i % 2 ? "_animation" : ""
      }.png`,
      animated: i % 2 > 0,
    })),
  };
});
const rows = Array.from({ length: 45 }, (_, n) => row(n));

async function openStickers(h, options = {}) {
  const opened = await openGroup(h, {
    rows,
    ...options,
    hooks: {
      client(frame, connection) {
        if (!["stickers", "sendSticker"].includes(frame.cmd)) return;
        connection.socket.send(JSON.stringify({
          id: frame.id,
          ok: true,
          data: frame.cmd === "stickers" ? { packages: packs } : {},
        }));
        return false;
      },
    },
  });
  const { page, tap } = opened;
  const picker = page.locator("#sticker-picker");
  const tab = (name) => picker.getByRole("tab", { name, exact: true });
  const cells = (name) =>
    picker.getByRole("tabpanel", { name, exact: true }).locator(
      ".sticker-cell",
    );
  return {
    ...opened,
    picker,
    tab,
    cells,
    toggle: page.locator("#stickers"),
    chosen: () =>
      picker.locator('[role="tab"][aria-selected="true"]').getAttribute(
        "aria-label",
      ),
    /** Whether the page of that pack is the one on the screen. */
    shows: (name) =>
      picker.getByRole("tabpanel", { name, exact: true }).evaluate((node) => {
        const box = node.getBoundingClientRect(),
          area = node.parentElement.getBoundingClientRect();
        return Math.abs(box.left - area.left) <= 1;
      }),
    sent: () =>
      tap.sent.filter((frame) => frame.cmd === "sendSticker").map((frame) =>
        `${frame.packageId}/${frame.stickerId}/${frame.version}`
      ),
  };
}

async function tabInView(page, tab) {
  const box = await tab.boundingBox(),
    strip = await page.locator("#sticker-tabs").boundingBox();
  assert.ok(
    box.x >= strip.x && box.x + box.width <= strip.x + strip.width,
    JSON.stringify({ box, strip }),
  );
}

/** Someone reading further up keeps their place through every swap. */
async function placeInHistory(h, keys) {
  const { context, page, keyboard, picker, toggle, log } = await openStickers(
    h,
    { phone: true, keys },
  );
  const input = page.locator("#message-input");
  await log.evaluate((list) => {
    list.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    list.scrollTop = list.scrollHeight - list.clientHeight - 700;
  });
  await page.waitForTimeout(300);
  /** How far below the visible messages the conversation still goes. */
  const below = () =>
    log.evaluate((list) =>
      Math.round(list.scrollHeight - list.scrollTop - list.clientHeight)
    );
  const near = async (what) => {
    await page.waitForTimeout(300);
    const gap = await below();
    assert.ok(Math.abs(gap - 700) <= 2, `${what}: ${gap}`);
  };
  await input.tap();
  await keyboard.settled(true);
  await near("the keyboard");
  await toggle.tap();
  await keyboard.settled(false);
  await picker.waitFor();
  await near("the stickers");
  await input.tap();
  await keyboard.settled(true);
  await picker.waitFor({ state: "hidden" });
  await near("the keyboard again");
  await toggle.tap();
  await keyboard.settled(false);
  await picker.waitFor();
  await log.click({ position: { x: 380, y: 200 } });
  await picker.waitFor({ state: "hidden" });
  await near("neither");
  h.step("the reading place stays while the keyboard and the stickers swap");
  await context.close();
}

async function onDesktop(h) {
  const { context, page, picker, tab, cells, toggle, chosen, shows, sent } =
    await openStickers(h);
  const title = page.locator("#sticker-title");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await toggle.click();
  await tab("Pack 0").waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await picker.getByRole("tab").count(), 30);
  assert.equal(await title.textContent(), "Pack 0");
  assert.equal(await picker.getByRole("tab", { name: "Recent" }).count(), 0);
  // Only the page in view and the ones beside it have pictures.
  assert.equal(await picker.locator(".sticker-cell").count(), 80);
  await tab("Pack 7").click();
  assert.equal(await title.textContent(), "Pack 7");
  assert.equal(await shows("Pack 7"), true);
  assert.equal(await cells("Pack 7").count(), 40);
  assert.equal(await cells("Pack 9").count(), 0);
  // An animated one is still here. Without a tab picture its first one is used.
  const source = (locator) => locator.locator("img").getAttribute("src");
  assert.match(await source(cells("Pack 7").first()), /\/sticker\.png$/);
  await tab("Pack 7").locator("img").evaluate((image) =>
    image.dispatchEvent(new Event("error"))
  );
  assert.match(await source(tab("Pack 7")), /\/7280\/android\/sticker\.png$/);
  await page.keyboard.press("ArrowRight");
  assert.equal(await chosen(), "Pack 8");
  assert.equal(await shows("Pack 8"), true);
  assert.equal(
    await page.evaluate(() => document.activeElement.title),
    "Pack 8",
  );
  await page.keyboard.press("End");
  assert.equal(await chosen(), "Pack 29");
  await tabInView(page, tab("Pack 29"));
  h.step("every pack has a tab, and only the pages in view are drawn");

  await tab("Pack 7").click();
  await cells("Pack 7").nth(3).click();
  assert.deepEqual(await sent(), ["507/7283/8"], "one click sends");
  assert.equal(await picker.isVisible(), false);
  await toggle.click();
  assert.equal(await chosen(), "Pack 7", "the pack last looked at");
  assert.equal(await shows("Pack 7"), true);
  await cells("Pack 7").nth(5).click();
  await toggle.click();
  // The newest first, and each only once.
  await tab("Recent").click();
  await cells("Recent").nth(1).click();
  assert.deepEqual(await sent(), ["507/7283/8", "507/7285/8", "507/7283/8"]);
  await toggle.click();
  assert.equal(await cells("Recent").count(), 2);
  assert.equal(
    await cells("Recent").first().getAttribute("aria-label"),
    "Pack 7 7283",
  );
  h.step("the stickers sent last have a tab of their own");

  await page.reload();
  await page.locator("#connection.connected").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await toggle.click();
  await cells("Recent").nth(1).waitFor();
  const kept = () =>
    page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.includes("stickers"))
        .length
    );
  assert.equal(await kept(), 1);
  await h.request({ cmd: "logout" });
  await until(async () => await kept() === 0, "the list goes with the account");
  h.step("they survive a reload and go with a logout");
  await context.close();
}

async function onPhone(h, keys) {
  const opened = await openStickers(h, { phone: true, keys });
  const { context, page, keyboard, picker, tab, cells, toggle, log } = opened;
  const { chosen, sent } = opened;
  const input = page.locator("#message-input"),
    preview = page.locator("#sticker-preview");
  /** Where the message field ends in every frame until the page settles. */
  const field = () =>
    page.evaluate(() =>
      new Promise((resolve) => {
        const seen = new Set(), start = performance.now();
        const look = () => {
          const box = document.querySelector(".composer")
            .getBoundingClientRect();
          seen.add(Math.round(box.bottom - visualViewport.offsetTop));
          if (performance.now() - start < 700) requestAnimationFrame(look);
          else resolve([...seen]);
        };
        look();
      })
    );
  await input.tap();
  await keyboard.settled(true);
  const typed = (await field()).at(-1);
  let moves = field();
  await toggle.tap();
  await tab("Pack 0").waitFor();
  const still = async (what) => {
    for (const place of await moves) {
      assert.ok(Math.abs(place - typed) <= 1, `${what}: ${place}, ${typed}`);
    }
  };
  await still("to the stickers");
  assert.equal(keyboard.open, false);
  const box = await picker.boundingBox();
  assert.ok(
    box.x === 0 && box.width === 390 && box.y >= typed && box.height > 250,
    JSON.stringify(box),
  );
  assert.ok(
    await log.evaluate((list) =>
      list.scrollHeight - list.scrollTop - list.clientHeight <= 2
    ),
    "the newest message stays in view",
  );
  h.step("the picker takes the keyboard's place without moving the field");

  await cells("Pack 0").nth(1).tap();
  assert.equal(await preview.isVisible(), true);
  const shown = () => preview.locator("img").getAttribute("src");
  assert.match(await shown(), /\/7001\//);
  await cells("Pack 0").nth(2).tap();
  assert.match(await shown(), /\/7002\//);
  assert.equal(await picker.locator('[aria-pressed="true"]').count(), 1);
  await preview.getByRole("button", { name: "Close" }).tap();
  assert.equal(await preview.isVisible(), false);
  assert.deepEqual(await sent(), [], "a tap only shows it");
  await cells("Pack 0").nth(2).tap();
  await preview.getByRole("button", { name: "Send sticker" }).tap();
  assert.deepEqual(await sent(), ["500/7002/1"]);
  assert.equal(await preview.isVisible(), false);
  assert.equal(await picker.isVisible(), true, "ready for the next one");
  await cells("Pack 0").nth(4).tap();
  await cells("Pack 0").nth(4).tap();
  assert.deepEqual(await sent(), ["500/7002/1", "500/7004/1"]);
  h.step("a sticker is shown before it is sent");

  await cells("Pack 0").nth(1).tap();
  await page.locator("#sticker-content").evaluate((node) =>
    node.scrollLeft = node.clientWidth
  );
  await until(async () => await chosen() === "Pack 1", "the next pack");
  assert.equal(await preview.isVisible(), false);
  await cells("Pack 1").nth(1).tap();
  assert.match(await shown(), /\/7041\/android\/sticker_animation\.png$/);
  h.step("a swipe goes to the next pack, which moves in the preview");

  moves = field();
  await toggle.tap();
  await still("back to the keyboard");
  assert.equal(await picker.isVisible(), false);
  assert.equal(keyboard.open, true);
  await toggle.tap();
  await tab("Recent").waitFor();
  assert.equal(await chosen(), "Pack 1");
  await input.tap();
  await until(() => keyboard.open, "the keyboard again");
  await until(async () => !await picker.isVisible(), "one or the other");
  await toggle.tap();
  await until(async () => await picker.isVisible(), "the stickers again");
  await until(() => !keyboard.open, "no keyboard");
  await page.waitForTimeout(200);
  // Opened at the pack last looked at, also after waiting for the keyboard.
  await tab("Pack 20").tap();
  await input.tap();
  await until(async () => !await picker.isVisible(), "the keyboard's turn");
  await toggle.tap();
  await until(async () => await picker.isVisible(), "the stickers' turn");
  assert.equal(await chosen(), "Pack 20");
  assert.equal(await opened.shows("Pack 20"), true);
  await tabInView(page, tab("Pack 20"));
  await until(() => !keyboard.open, "no keyboard");
  await page.waitForTimeout(200);
  await log.click({ position: { x: 380, y: 200 } });
  assert.equal(await picker.isVisible(), false);
  assert.equal(keyboard.open, false);
  h.step("the same button and the field go back; the messages close it");
  await context.close();
}

export async function likeLineStickers(h) {
  for (const iphone of h.browserName === "chromium" ? [false, true] : [true]) {
    await onPhone(h, { iphone, scrolls: true });
    await placeInHistory(h, { iphone, scrolls: true });
  }
  await placeInHistory(h, { iphone: true });
  await onDesktop(h);
}
