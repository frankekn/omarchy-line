// Pictures, the opening place and the words around messages follow the LINE app.
import { assert, CHAT, tapSocket, until } from "./harness.js";

const ANN = "u" + "a".repeat(32), BOB = "u" + "b".repeat(32);
const FIRST = 810000;
const family = /STUB 家庭群組/;
const START = Date.now() - 3600_000;
const row = (n, extra = {}) => ({
  id: String(FIRST + n),
  chat: CHAT,
  from: ANN,
  fromName: "Ann Lee",
  text: `Row ${n}`,
  contentType: "NONE",
  time: START + n * 60_000,
  mediaState: "ok",
  ...extra,
});

async function openWith(
  h,
  rows,
  { phone = false, locale = "en-US", now } = {},
) {
  const context = await h.context({
    locale,
    ...(phone
      ? {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      }
      : { viewport: { width: 1200, height: 900 } }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  if (now) await page.clock.setFixedTime(now);
  const state = await h.state();
  const tap = await tapSocket(page, {
    client(frame, connection) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      connection.socket.send(JSON.stringify({
        id: frame.id,
        ok: true,
        data: frame.before ? [] : rows,
      }));
      return false;
    },
  });
  await h.signIn(page);
  let seq = Math.max(0, ...(state.events || []).map((event) => event.seq));
  return {
    context,
    page,
    tap,
    log: page.locator("#messages"),
    message: (n) => page.locator(`article[data-message-id="${FIRST + n}"]`),
    openGroup: () => page.getByRole("button", { name: family }).click(),
    push: (event) =>
      tap.socket.send(JSON.stringify({
        boot: state.bootId,
        event: { seq: ++seq, at: Date.now(), chat: CHAT, ...event },
      })),
  };
}
const nextFrame = (page) =>
  page.evaluate(() =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  );

async function pictureBlocks(h) {
  const { me } = await h.state();
  const file = (n) => `${h.stateDir}/media/stub-shot${n}.png`;
  const picture = (n, seconds, extra = {}) =>
    row(n, {
      contentType: "IMAGE",
      text: "",
      hasMedia: true,
      previewable: true,
      mediaPath: file(1 + n % 3),
      time: START + seconds * 1000,
      ...extra,
    });
  const mine = { from: me.mid, fromName: me.name || "Me" };
  const rows = [
    row(0, { from: BOB, fromName: "Bob 林" }),
    picture(1, 120),
    picture(2, 121),
    picture(3, 122),
    picture(4, 200, mine),
    picture(5, 201, mine),
    // Too long after the others: a picture of its own.
    picture(6, 240, mine),
  ];
  for (const phone of [false, true]) {
    const { context, page, log, message, openGroup, push } = await openWith(
      h,
      rows,
      { phone },
    );
    await openGroup();
    await message(6).locator("img.media-image").waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll("img.media-image")].every((image) =>
        image.complete
      )
    );
    const boxOf = (n) => message(n).locator(".bubble").boundingBox();
    const near = (a, b) => Math.abs(a - b) <= 1;
    const three = [await boxOf(1), await boxOf(2), await boxOf(3)];
    for (const [i, box] of three.entries()) {
      assert.ok(near(box.width, box.height), JSON.stringify(box));
      assert.ok(near(box.y, three[0].y), "one line");
      if (i) {
        assert.ok(near(box.x - three[i - 1].x - three[i - 1].width, 4), "gap");
      }
    }
    assert.ok(three[2].x + three[2].width - three[0].x <= 361);
    const list = await log.boundingBox();
    const own = [await boxOf(4), await boxOf(5)];
    assert.ok(near(own[0].y, own[1].y) && own[0].width > three[0].width);
    const alone = await boxOf(6);
    assert.ok(alone.y >= own[1].y + own[1].height, "a later picture is apart");
    assert.ok(near(own[1].x + own[1].width, alone.x + alone.width));
    assert.ok(own[1].x + own[1].width <= list.x + list.width);
    // One name and one time for the block.
    assert.equal(await message(1).locator(".sender").isVisible(), true);
    const name = await message(1).locator(".sender").boundingBox();
    assert.ok(name.y + name.height <= three[0].y + 1, "the name is above");
    const shown = (n) =>
      message(n).locator("time").evaluate((node) =>
        Number(getComputedStyle(node).opacity)
      );
    assert.deepEqual([await shown(1), await shown(2), await shown(3)], [
      0,
      0,
      1,
    ]);
    // Every corner belongs to the picture, also under the hidden "…".
    if (phone) {
      for (const n of [1, 2, 3, 6]) {
        assert.equal(
          await message(n).locator("img.media-image").evaluate((image) => {
            image.scrollIntoView({ block: "center" });
            const box = image.getBoundingClientRect();
            return [[4, 8], [box.width - 5, 8], [4, box.height - 9]].every((
              [x, y],
            ) =>
              document.elementFromPoint(box.left + x, box.top + y) === image
            );
          }),
          true,
          `picture ${n}`,
        );
      }
    }
    h.step(`pictures sent together share a block at ${phone ? 390 : 1200}px`);

    // A fourth picture makes it two by two, without replacing the others.
    const kept = await message(1).locator("img.media-image").elementHandle();
    rows.splice(4, 0, picture(7, 123));
    push({ kind: "message", message: rows[4] });
    await message(7).locator("img.media-image").waitFor({ state: "attached" });
    await nextFrame(page);
    const four = [
      await boxOf(1),
      await boxOf(2),
      await boxOf(3),
      await boxOf(7),
    ];
    assert.ok(near(four[0].y, four[1].y) && near(four[2].y, four[3].y));
    assert.ok(near(four[2].y - four[0].y - four[0].height, 4));
    assert.ok(near(four[0].x, four[2].x) && four[0].width > three[0].width);
    assert.equal(await kept.evaluate((node) => node.isConnected), true);
    // Taking one back leaves a notice, and the rest regroup around it.
    push({ kind: "unsend", messageId: String(FIRST + 2) });
    await message(2).getByText("Message unsent").waitFor();
    await nextFrame(page);
    const notice = await message(2).boundingBox();
    const first = await boxOf(1), rest = [await boxOf(3), await boxOf(7)];
    assert.ok(first.y + first.height <= notice.y + 1);
    assert.ok(rest[0].y >= notice.y + notice.height - 1);
    assert.ok(near(rest[0].y, rest[1].y));
    assert.equal(
      await log.evaluate((node) => node.scrollWidth <= node.clientWidth),
      true,
    );
    rows.splice(4, 1);
    await message(3).locator("img.media-image").click();
    await page.locator("#lightbox[open]").waitFor();
    await context.close();
    h.step(`a block follows its pictures at ${phone ? 390 : 1200}px`);
  }

  // A picture that cannot load keeps its place in the block.
  const { context, page, message, openGroup, tap } = await openWith(h, [
    picture(1, 0),
    picture(2, 1, { mediaPath: undefined }),
    picture(3, 2),
  ]);
  tap.client = undefined;
  await openGroup();
  await message(2).locator(".media-placeholder.failed").waitFor();
  await nextFrame(page);
  const boxes = await Promise.all(
    [1, 2, 3].map((n) => message(n).locator(".bubble").boundingBox()),
  );
  assert.ok(
    boxes.every((box) =>
      Math.abs(box.y - boxes[0].y) <= 1 &&
      Math.abs(box.height - boxes[0].height) <= 1
    ),
    JSON.stringify(boxes),
  );
  await context.close();
  h.step("a picture that fails keeps its place in the block");
}

async function richPictures(h) {
  const rich = (n, image) =>
    row(n, {
      contentType: "RICH",
      text: "",
      altText: "Anniversary sale",
      richImage: {
        image,
        width: 1040,
        height: 520,
        areas: [
          {
            label: "See the sale",
            url: "https://shop.example.test/a",
            x: 0,
            y: 0,
            width: 520,
            height: 520,
          },
          {
            label: "Get a coupon",
            url: "https://shop.example.test/b",
            x: 520,
            y: 0,
            width: 520,
            height: 520,
          },
          {
            label: "Unsafe",
            url: "javascript:alert(1)",
            x: 0,
            y: 0,
            width: 1040,
            height: 520,
          },
        ],
      },
    });
  const { context, page, message, openGroup } = await openWith(h, [
    rich(0, "https://pics.example.test/good.png"),
    rich(1, "https://pics.example.test/broken.png"),
    rich(2, "http://pics.example.test/plain.png"),
  ]);
  let release;
  const held = new Promise((resolve) => release = resolve);
  await context.route("https://pics.example.test/**", async (route) => {
    if (route.request().url().endsWith("good.png")) {
      await held;
      return route.fulfill({ path: `${h.stateDir}/media/stub-shot1.png` });
    }
    // Not an image; a refused request would be reported as a page error.
    return route.fulfill({ contentType: "image/png", body: "broken" });
  });
  await openGroup();
  const box = message(0).locator(".rich-image");
  await box.waitFor();
  const before = await box.boundingBox();
  assert.ok(
    Math.abs(before.width / before.height - 2) < 0.05,
    JSON.stringify(before),
  );
  release();
  await page.waitForFunction(
    (id) =>
      document.querySelector(`article[data-message-id="${id}"] .rich-image img`)
        .naturalWidth > 0,
    String(FIRST),
  );
  assert.deepEqual(
    await box.boundingBox(),
    before,
    "the picture moves nothing",
  );
  assert.equal(await message(0).locator(".message-text").count(), 0);
  const links = message(0).getByRole("link");
  assert.equal(await links.count(), 2);
  const right = message(0).getByRole("link", { name: "Get a coupon" });
  const area = await right.boundingBox();
  assert.ok(
    Math.abs(area.x - before.x - before.width / 2) <= 1 &&
      Math.abs(area.height - before.height) <= 1,
    JSON.stringify({ area, before }),
  );
  assert.equal(await right.getAttribute("href"), "https://shop.example.test/b");
  assert.equal(await right.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await right.getAttribute("target"), "_blank");
  h.step("an official account's picture keeps its box and its links");

  const fallback = message(1).locator(".rich-words");
  await fallback.waitFor();
  assert.equal(await fallback.textContent(), "Anniversary sale");
  assert.deepEqual(await message(1).getByRole("link").allTextContents(), [
    "See the sale",
    "Get a coupon",
  ]);
  assert.equal(await message(2).locator("img").count(), 0);
  await context.close();
  h.step("its words and links stand in for a picture that does not load");
}

async function firstUnread(h) {
  async function poke(from, count) {
    for (let i = from; i < from + count; i++) {
      const text = `Unread fixture ${i}`;
      await h.request({ id: i, cmd: "poke", chat: CHAT, text });
    }
  }
  await poke(0, 70);
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const held = [];
  let hold = false;
  const tap = await tapSocket(page, {
    client(frame) {
      if (!hold || frame.cmd !== "history" || frame.before) return true;
      held.push(frame);
      return false;
    },
  });
  await h.signIn(page);
  const listed = page.locator(".chat-row", { hasText: "家庭群組" });
  const open = () => listed.click();
  const unread = (count) =>
    listed.locator(".badge").filter({ hasText: new RegExp(`^${count}$`) })
      .waitFor();
  const log = page.locator("#messages"),
    divider = page.locator(".unread-divider");
  const fromTop = async () =>
    (await divider.boundingBox()).y - (await log.boundingBox()).y;
  await open();
  await divider.waitFor();
  await page.waitForTimeout(200);
  const top = await fromTop();
  assert.ok(top >= 40 && top <= 72, `the divider sits at ${top}`);
  const next = await divider.evaluate((node) =>
    node.nextElementSibling.querySelector(".message-text").textContent
  );
  assert.equal(next, "Unread fixture 0");
  assert.equal(await page.locator("#jump-latest").isVisible(), true);
  assert.ok(
    tap.sent.find((frame) => frame.cmd === "history" && frame.chat === CHAT)
      .count >= 70,
  );
  h.step("a chat opens at its first unread message");

  // Nothing new since: the next visit is at the newest message.
  await page.locator("#back").click();
  await listed.locator(".badge").waitFor({ state: "hidden" });
  await open();
  await page.getByText("Unread fixture 69", { exact: true }).waitFor();
  const atBottom = () =>
    log.evaluate((list) =>
      list.scrollHeight - list.scrollTop - list.clientHeight <= 2
    );
  await until(atBottom, "the newest message");
  assert.equal(await divider.count(), 0);
  // What fits on the screen needs no scrolling away from the newest message.
  await page.locator("#back").click();
  await poke(70, 2);
  await unread(2);
  await open();
  await divider.waitFor();
  await page.waitForTimeout(200);
  assert.equal(await atBottom(), true);
  h.step("a chat with nothing or little unread opens at the newest message");

  // Whoever scrolls the saved rows first is not moved when the page arrives.
  await page.locator("#back").click();
  await poke(72, 40);
  await unread(40);
  hold = true;
  await open();
  await until(() => held.length, "the held first page");
  await page.getByText("Unread fixture 71", { exact: true }).waitFor();
  await log.evaluate((list) => {
    list.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -400, bubbles: true }),
    );
    list.scrollTop -= 400;
    list.dispatchEvent(new Event("scroll"));
  });
  await nextFrame(page);
  const seen = await page.evaluate(() => {
    const area = document.getElementById("messages").getBoundingClientRect();
    const node = [...document.querySelectorAll("article.message-row")].find((
      item,
    ) => item.getBoundingClientRect().top > area.top);
    return {
      id: node.dataset.messageId,
      top: node.getBoundingClientRect().top,
    };
  });
  hold = false;
  const late = held.shift();
  const data = await h.request({ ...late, id: 1, markRead: false });
  tap.socket.send(JSON.stringify({ id: late.id, ok: true, data }));
  await page.getByText("Unread fixture 111", { exact: true }).waitFor({
    state: "attached",
  });
  await nextFrame(page);
  const moved = await page.locator(`article[data-message-id="${seen.id}"]`)
    .evaluate((node) => node.getBoundingClientRect().top) - seen.top;
  assert.ok(Math.abs(moved) <= 2, `moved by ${moved}`);
  await context.close();
  h.step("a reader who scrolls first keeps their place");
}

async function words(h) {
  const event = (n, chatEvent) =>
    row(n, { contentType: "CHATEVENT", text: "", chatEvent });
  const people = ["Amy", "Ben", "Cat", "Dan", "Eve"];
  const rows = [
    event(0, { kind: "join", actor: "Ann" }),
    event(1, { kind: "leave", actor: "Ann" }),
    event(2, { kind: "invite", actor: "Ann", members: ["Bob"], count: 1 }),
    event(3, { kind: "invite", actor: "Ann", members: people, count: 8 }),
    event(4, { kind: "invite", actor: "", members: [""], count: 1 }),
    event(5, { kind: "cancelInvite", actor: "Ann", members: [], count: 3 }),
    event(6, {
      kind: "remove",
      actor: "Ann",
      members: ["Bob", "Cat"],
      count: 2,
    }),
    event(7, { kind: "rename", actor: "Ann", name: "Trip $& {actor}" }),
    ...Array.from({ length: 30 }, (_, i) => row(10 + i)),
  ];
  const expected = {
    "en-US": [
      "Ann joined the group",
      "Ann left the group",
      "Ann invited Bob",
      "Ann invited Amy, Ben, Cat, Dan, Eve and 3 more",
      "A member invited a member",
      "Ann cancelled the invitation to 3 members",
      "Ann removed Bob, Cat from the group",
      "Ann renamed the group to “Trip $& {actor}”",
    ],
    "zh-TW": [
      "Ann加入了群組",
      "Ann退出了群組",
      "Ann邀請Bob加入群組",
      "Ann邀請Amy、Ben、Cat、Dan、Eve等 8 人加入群組",
      "成員邀請一位成員加入群組",
      "Ann取消了對3 位成員的邀請",
      "Ann將Bob、Cat移出了群組",
      "Ann將群組名稱改為「Trip $& {actor}」",
    ],
  };
  // The room's last message has a fixed age. Whether that is yesterday would
  // depend on the hour, so the page looks at it from the noon after.
  const { chats } = await h.state();
  const now = new Date(
    chats.find((chat) => chat.mid === "rstub-lunch").lastTime,
  );
  now.setDate(now.getDate() + 1);
  now.setHours(12, 0, 0, 0);
  for (const locale of ["en-US", "zh-TW"]) {
    const english = locale === "en-US";
    const { context, page, log, message, openGroup, push } = await openWith(
      h,
      rows,
      { locale, now },
    );
    const listed = (name) => page.locator(".chat-row", { hasText: name });
    // A 1:1 row does not repeat its name; one's own words say so.
    assert.equal(
      await listed("Alice").locator(".row-preview").textContent(),
      "[貼圖]",
    );
    assert.equal(
      await listed("Keep memo").locator(".row-preview").textContent(),
      `${english ? "You" : "我"}: 記得續約網域`,
    );
    assert.equal(
      await listed("午餐揪團").locator(".row-time").textContent(),
      english ? "Yesterday" : "昨天",
    );
    await openGroup();
    for (const [n, text] of expected[locale].entries()) {
      assert.equal(
        await message(n).locator(".message-text").textContent(),
        text,
      );
      assert.equal(await message(n).locator("button").count(), 0);
    }
    // Who wrote what, while reading further up.
    await log.evaluate((list) => {
      list.scrollTop = 0;
      list.dispatchEvent(new Event("scroll"));
    });
    const arrival = page.locator("#latest-arrival");
    await page.locator("#jump-latest:not([hidden])").waitFor();
    push({
      kind: "message",
      message: row(60, { text: "Dinner\nat seven?", time: Date.now() }),
    });
    await until(
      async () => await arrival.textContent() === "Ann Lee: Dinner at seven?",
      "the arrival's words",
    );
    push({
      kind: "message",
      message: row(61, {
        text: "",
        contentType: "STICKER",
        time: Date.now() + 1,
      }),
    });
    await until(
      async () =>
        await arrival.textContent() ===
          `Ann Lee: ${english ? "Stickers" : "貼圖"}`,
      "a sticker's name",
    );
    await context.close();
    h.step(`the words around messages in ${locale}`);
  }
}

export async function likeLineView(h) {
  // The words need the stub's own chat list, so they come before any change.
  await words(h);
  await pictureBlocks(h);
  await richPictures(h);
  await firstUnread(h);
}
