// Chat categories: sections in the list, the per-chat picker, the section menu
// (rename, move, delete), the daemon's refusals in the toast, a second page,
// the keyboard, contrast, English and a narrow touch screen.
import axe from "npm:axe-core@4.10.3";
import { assert, oldIphoneTap, until } from "./harness.js";

export async function categories(h) {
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

async function desktop(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 1280, height: 800 },
    // Lets the test inject axe; the app's headers are unchanged.
    bypassCSP: true,
  });
  const page = await context.newPage();
  await h.signIn(page);
  const layout = () => layoutOf(page);
  const row = (mid) => page.locator(`.chat-row[data-chat-id="${mid}"]`);
  const header = (name) =>
    page.locator(".chat-section", {
      has: page.locator("h2", { hasText: new RegExp(`^${name}$`) }),
    });
  const stateRow = async (mid) =>
    (await h.state()).chats.find((chat) => chat.mid === mid);
  const stateNames = async () => (await h.state()).categories ?? [];
  const layoutIs = (expected, message) =>
    until(
      async () => (await layout()).join() === expected.join(),
      `${message}: ${expected.join(" ")}`,
    );
  const recency = (await h.state()).chats.map((chat) => chat.mid);
  const byRecency = (mids) => recency.filter((mid) => mids.includes(mid));
  const dialog = page.locator("#category-dialog");
  const choices = () =>
    page.locator("#category-choices .category-choice").evaluateAll((nodes) =>
      nodes.map((node) => [
        node.textContent,
        node.getAttribute("aria-pressed"),
      ])
    );
  // Opens the chat, then its options, then the category picker.
  const openPicker = async (mid) => {
    await row(mid).click();
    await page.locator("#chat-options > summary").click();
    await page.locator("#category-chat").click();
    await dialog.waitFor();
  };

  // No categories: no headers, today's order.
  const plain = await layout();
  assert.equal(plain.length, 5);
  assert.ok(plain.every((entry) => !entry.startsWith("#")));
  assert.equal(await page.locator(".chat-section").count(), 0);
  h.step("without categories the list has no section header");

  // A new category from the picker. The daemon trims the name.
  await openPicker("ustub-alice");
  assert.equal(await page.locator("#category-title").textContent(), "分類");
  assert.deepEqual(await choices(), [["不分類", "true"]]);
  assert.equal(
    await page.evaluate(() => document.activeElement.className),
    "category-choice",
  );
  await page.locator("#category-name").fill("  家人 ");
  await page.locator("#category-name").press("Enter");
  await dialog.waitFor({ state: "hidden" });
  await until(async () => (await stateNames()).join() === "家人", "家人");
  assert.equal((await stateRow("ustub-alice")).category, "家人");
  await layoutIs(
    [
      "# 家人",
      "ustub-alice",
      "# 未分類",
      ...plain.filter((mid) => mid !== "ustub-alice"),
    ],
    "alice under its category, the rest under 未分類",
  );
  h.step("typing a name creates a category and moves the chat into it");

  // A second category with the button, then an existing one by its choice.
  await openPicker("cstub-work");
  assert.deepEqual(await choices(), [["家人", "false"], ["不分類", "true"]]);
  await page.locator("#category-name").fill("工作");
  await page.locator("#category-submit").click();
  await dialog.waitFor({ state: "hidden" });
  await until(async () => (await stateNames()).join() === "家人,工作", "工作");
  await header("工作").waitFor();
  await openPicker("rstub-lunch");
  assert.deepEqual(await choices(), [
    ["家人", "false"],
    ["工作", "false"],
    ["不分類", "true"],
  ]);
  await page.locator("#category-choices .category-choice", {
    hasText: "家人",
  }).click();
  await dialog.waitFor({ state: "hidden" });
  await until(
    async () => (await stateRow("rstub-lunch")).category === "家人",
    "lunch in 家人",
  );
  const sectioned = [
    "# 家人",
    ...byRecency(["ustub-alice", "rstub-lunch"]),
    "# 工作",
    "cstub-work",
    "# 未分類",
    "cstub-family",
    "ustub-notes",
  ];
  await layoutIs(sectioned, "sections in the daemon's order");
  h.step("sections follow the category order, then the uncategorized rest");

  // Pinned chats stay first, and a pinned chat in a category is not repeated.
  await h.request({ id: 1, cmd: "pin", chat: "cstub-family" });
  await h.request({ id: 2, cmd: "pin", chat: "rstub-lunch" });
  const pinned = byRecency(["cstub-family", "rstub-lunch"]);
  await layoutIs(
    [
      ...pinned,
      "# 家人",
      "ustub-alice",
      "# 工作",
      "cstub-work",
      "# 未分類",
      "ustub-notes",
    ],
    "pinned first",
  );
  assert.equal(await row("rstub-lunch").count(), 1);
  await h.request({ id: 3, cmd: "unpin", chat: "cstub-family" });
  await h.request({ id: 4, cmd: "unpin", chat: "rstub-lunch" });
  await layoutIs(sectioned, "unpinned");
  h.step("pinned chats lead and are not listed twice");

  // Hidden chats: out of the list, still in a search, last.
  await h.request({ id: 5, cmd: "hide", chat: "cstub-work" });
  await layoutIs(
    [
      "# 家人",
      ...byRecency(["ustub-alice", "rstub-lunch"]),
      "# 工作",
      "# 未分類",
      "cstub-family",
      "ustub-notes",
    ],
    "hidden chat gone, its empty category stays",
  );
  await page.locator("#search").fill("STUB");
  await until(
    async () => (await layout()).at(-1) === "cstub-work",
    "hidden last",
  );
  assert.ok(!(await layout()).includes("# 工作"), "empty section hidden");
  assert.match(await row("cstub-work").textContent(), /已隱藏/);
  await page.locator("#search").fill("Deploy");
  await layoutIs(["cstub-work"], "only the hidden match");
  await page.locator("#search").fill("");
  await h.request({ id: 6, cmd: "unhide", chat: "cstub-work" });
  await layoutIs(sectioned, "unhidden");
  h.step("hidden chats behave as before");

  // The section menu shows on hover and leaves the list order alone.
  await page.mouse.move(0, 0);
  const menuButton = (name) => header(name).locator(".chat-section-menu");
  const opacity = (name) =>
    menuButton(name).evaluate((node) => getComputedStyle(node).opacity);
  assert.equal(await opacity("家人"), "0");
  await header("家人").hover();
  assert.equal(await opacity("家人"), "1");
  assert.equal(await header("未分類").locator("button").count(), 0);
  assert.equal(
    await menuButton("家人").getAttribute("aria-label"),
    "分類選項：家人",
  );
  h.step("the section menu button appears on hover");

  // Rename: the dialog starts with the current name.
  const menu = page.locator(".category-menu");
  const menuItems = () =>
    menu.locator("button").evaluateAll((nodes) =>
      nodes.map((node) => [node.textContent, node.disabled])
    );
  await menuButton("家人").click();
  await menu.waitFor();
  assert.deepEqual(await menuItems(), [
    ["重新命名", false],
    ["上移", true],
    ["下移", false],
    ["刪除分類", false],
  ]);
  await menu.getByRole("menuitem", { name: "重新命名" }).click();
  await dialog.waitFor();
  assert.equal(
    await page.locator("#category-title").textContent(),
    "重新命名分類",
  );
  assert.equal(await page.locator("#category-name").inputValue(), "家人");
  assert.equal(await page.locator("#category-choices").isHidden(), true);
  await page.locator("#category-name").fill("親友");
  await page.locator("#category-name").press("Enter");
  await until(
    async () => (await stateNames()).join() === "親友,工作",
    "renamed",
  );
  assert.equal((await stateRow("ustub-alice")).category, "親友");
  await layoutIs(
    sectioned.map((entry) => entry === "# 家人" ? "# 親友" : entry),
    "renamed header",
  );
  h.step("rename changes the header and the chats' category");

  // Move: up on the second, down on the first again.
  await header("工作").hover();
  await menuButton("工作").click();
  await menu.waitFor();
  assert.deepEqual((await menuItems()).map((item) => item[1]), [
    false,
    false,
    true,
    false,
  ]);
  await menu.getByRole("menuitem", { name: "上移" }).click();
  await until(
    async () => (await stateNames()).join() === "工作,親友",
    "moved up",
  );
  await layoutIs(
    [
      "# 工作",
      "cstub-work",
      "# 親友",
      ...byRecency(["ustub-alice", "rstub-lunch"]),
      "# 未分類",
      "cstub-family",
      "ustub-notes",
    ],
    "sections moved",
  );
  await header("工作").hover();
  await menuButton("工作").click();
  await menu.getByRole("menuitem", { name: "下移" }).click();
  await until(
    async () => (await stateNames()).join() === "親友,工作",
    "moved down",
  );
  await layoutIs(
    sectioned.map((entry) => entry === "# 家人" ? "# 親友" : entry),
    "sections moved back",
  );
  h.step("up and down reorder the sections");

  // Escape closes the menu only: the chat stays open and the trigger has focus.
  await menuButton("親友").focus();
  await page.keyboard.press("Enter");
  await menu.waitFor();
  assert.equal(
    await page.evaluate(() => document.activeElement.textContent),
    "重新命名",
  );
  await page.keyboard.press("ArrowDown");
  assert.equal(
    await page.evaluate(() => document.activeElement.textContent),
    "下移",
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#chat-view").isVisible(), true);
  assert.equal(
    await menuButton("親友").evaluate((node) =>
      node === document.activeElement
    ),
    true,
  );
  h.step("the section menu works with the keyboard");

  // The daemon's refusals show as they are, in the toast.
  await openPicker("ustub-notes");
  await page.locator("#category-name").fill("釘選");
  await page.locator("#category-submit").click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#toast", { hasText: "「釘選」是保留的分區名稱" })
    .waitFor();
  assert.equal(await row("ustub-notes").count(), 1);
  assert.equal((await stateRow("ustub-notes")).category, undefined);
  await menuButton("親友").click();
  await menu.getByRole("menuitem", { name: "重新命名" }).click();
  await page.locator("#category-name").fill("工作");
  await page.locator("#category-name").press("Enter");
  await page.locator("#toast", { hasText: "已經有「工作」這個分類" }).waitFor();
  assert.deepEqual(await stateNames(), ["親友", "工作"]);
  h.step("daemon errors appear in the toast");

  // Another page and an outside change: the sections follow the daemon.
  const other = await context.newPage();
  await other.goto(h.base, { waitUntil: "domcontentloaded" });
  await other.locator("#connection.connected").waitFor();
  await until(
    async () =>
      (await layoutOf(other)).join() ===
        [
          "# 親友",
          ...byRecency(["ustub-alice", "rstub-lunch"]),
          "# 工作",
          "cstub-work",
          "# 未分類",
          "cstub-family",
          "ustub-notes",
        ].join(),
    "the second page shows the same sections",
  );
  await h.request({
    id: 7,
    cmd: "setCategory",
    chat: "ustub-notes",
    category: "工作",
  });
  await until(
    async () =>
      (await layoutOf(other)).join() ===
        [
          "# 親友",
          ...byRecency(["ustub-alice", "rstub-lunch"]),
          "# 工作",
          ...byRecency(["cstub-work", "ustub-notes"]),
          "# 未分類",
          "cstub-family",
        ].join(),
    "an outside setCategory reaches the page",
  );
  await other.close();
  h.step("another page and outside changes share the sections");

  // "No category" takes the chat out; Escape closes the picker, not the chat.
  await openPicker("ustub-alice");
  assert.deepEqual(await choices(), [
    ["親友", "true"],
    ["工作", "false"],
    ["不分類", "false"],
  ]);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#chat-view").isVisible(), true);
  assert.equal(
    await page.locator("#chat-options > summary").evaluate((node) =>
      node === document.activeElement
    ),
    true,
  );
  assert.equal((await stateRow("ustub-alice")).category, "親友");
  await page.locator("#chat-options > summary").click();
  await page.locator("#category-chat").focus();
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  await page.locator("#category-choices .category-choice", {
    hasText: "不分類",
  }).click();
  await dialog.waitFor({ state: "hidden" });
  await until(
    async () => (await stateRow("ustub-alice")).category === undefined,
    "alice without a category",
  );
  await until(async () => {
    const rows = await layout();
    return rows.indexOf("ustub-alice") > rows.indexOf("# 未分類");
  }, "alice under 未分類");
  h.step("no category takes the chat out of its section");

  // Contrast with sections, the open dialog and the open menu.
  await page.addScriptTag({ content: axe.source });
  for (const scheme of ["dark", "light"]) {
    assert.deepEqual(await contrast(page, scheme), [], `${scheme} list`);
  }
  await page.locator("#chat-options > summary").click();
  await page.locator("#category-chat").click();
  await dialog.waitFor();
  for (const scheme of ["dark", "light"]) {
    assert.deepEqual(await contrast(page, scheme), [], `${scheme} dialog`);
  }
  await page.keyboard.press("Escape");
  await header("親友").hover();
  await menuButton("親友").click();
  await menu.waitFor();
  for (const scheme of ["dark", "light"]) {
    assert.deepEqual(await contrast(page, scheme), [], `${scheme} menu`);
  }
  await page.keyboard.press("Escape");
  h.step("sections, picker and menu pass contrast");

  // Delete: the confirm names the category; its chats stay, uncategorized.
  await header("工作").hover();
  await menuButton("工作").click();
  await menu.getByRole("menuitem", { name: "刪除分類" }).click();
  await until(async () => (await stateNames()).join() === "親友", "deleted");
  const confirmed = h.dialogs.at(-1);
  assert.equal(confirmed.type, "confirm");
  assert.match(confirmed.message, /「工作」/);
  assert.equal((await stateRow("cstub-work")).category, undefined);
  assert.equal((await stateRow("ustub-notes")).category, undefined);
  await until(async () => {
    const rows = await layout();
    return !rows.includes("# 工作") && rows.indexOf("cstub-work") >
        rows.indexOf("# 未分類");
  }, "work chat uncategorized");
  h.step("deleting a category keeps its chats");

  // Deleting the last one brings the plain list back.
  await h.request({ id: 8, cmd: "deleteCategory", name: "親友" });
  await until(
    async () => (await layout()).every((e) => !e.startsWith("#")),
    "plain",
  );
  assert.equal((await h.state()).categories, undefined);
  h.step("without categories the headers go away");
  await context.close();
}

async function english(h) {
  await h.request({
    id: 20,
    cmd: "setCategory",
    chat: "ustub-alice",
    category: "Friends",
  });
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  await h.signIn(page);
  await until(
    async () =>
      (await layoutOf(page)).join().startsWith(
        "# Friends,ustub-alice,# Uncategorized",
      ),
    "English headers",
  );
  assert.equal(
    await page.locator(".chat-section-menu").getAttribute("aria-label"),
    "Options for Friends",
  );
  await page.locator('.chat-row[data-chat-id="ustub-alice"]').click();
  await page.locator("#chat-options > summary").click();
  await page.locator("#category-chat", { hasText: "Category" }).click();
  await page.locator("#category-dialog").waitFor();
  assert.deepEqual(
    await page.locator("#category-choices .category-choice").allTextContents(),
    ["Friends", "No category"],
  );
  assert.equal(
    await page.locator("#category-name").getAttribute("placeholder"),
    "New category name",
  );
  assert.equal(await page.locator("#category-submit").textContent(), "Add");
  await page.keyboard.press("Escape");
  await page.locator("#category-dialog").waitFor({ state: "hidden" });
  h.step("English strings");
  await context.close();
  await h.request({ id: 21, cmd: "deleteCategory", name: "Friends" });
}

async function phone(h) {
  await h.request({
    id: 30,
    cmd: "setCategory",
    chat: "cstub-work",
    category: "工作",
  });
  await h.request({
    id: 31,
    cmd: "setCategory",
    chat: "rstub-lunch",
    category: "家人和朋友的長長長長分類名稱",
  });
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 320, height: 640 },
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(() => {
    if (location.protocol !== "http:") return;
    localStorage["enil.settings"] = JSON.stringify({
      theme: "system",
      textSize: 150,
      sound: false,
    });
  });
  const page = await context.newPage();
  await h.signIn(page);
  await page.locator(".chat-section").nth(1).waitFor();
  // Touch screens always show the menu button, in a 44 px target.
  const boxes = await page.locator(".chat-section-menu").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return [
        getComputedStyle(node).opacity,
        Math.round(box.width),
        Math.round(box.height),
      ];
    })
  );
  assert.equal(boxes.length, 2);
  for (const [opacity, width, height] of boxes) {
    assert.equal(opacity, "1");
    assert.ok(width >= 44 && height >= 44, `${width}x${height}`);
  }
  const overflow = await page.locator("#chat-list").evaluate((list) =>
    [list, ...list.querySelectorAll(".chat-section")]
      .flatMap((node) =>
        node.scrollWidth > node.clientWidth + 1
          ? [`${node.className} ${node.scrollWidth}`]
          : []
      )
  );
  assert.deepEqual(overflow, []);
  // The long name is cut with an ellipsis and keeps its menu button.
  const long = page.locator(".chat-section", { hasText: "家人和朋友" });
  const nameBox = await long.locator("h2").boundingBox();
  const buttonBox = await long.locator("button").boundingBox();
  assert.equal(
    await long.locator("h2").evaluate((node) =>
      getComputedStyle(node).textOverflow
    ),
    "ellipsis",
  );
  assert.ok(
    nameBox.x + nameBox.width <= buttonBox.x + 1,
    "name ends before menu",
  );

  const menu = page.locator(".category-menu");
  await menu.evaluate((node) => node.popover = "manual");
  await long.locator("button").tap();
  await menu.waitFor();
  await oldIphoneTap(page);
  await menu.waitFor({ state: "hidden" });

  // The picker fits the screen, and every choice is a 44 px target.
  await page.getByRole("button", { name: /STUB 工作/ }).click();
  await page.locator("#chat-options > summary").click();
  await page.locator("#category-chat").click();
  await page.locator("#category-dialog").waitFor();
  const fit = await page.evaluate(() => {
    const box = document.getElementById("category-dialog")
      .getBoundingClientRect();
    const parts = [...document.querySelectorAll(
      "#category-dialog .category-choice, #category-dialog input, #category-submit, #category-close",
    )].map((node) => node.getBoundingClientRect());
    return {
      inside: box.left >= 0 && box.right <= innerWidth &&
        box.bottom <= innerHeight,
      contained: parts.every((part) =>
        part.left >= box.left && part.right <= box.right + 1
      ),
      targets: parts.map((part) => Math.round(part.height)),
    };
  });
  assert.equal(fit.inside, true);
  assert.equal(fit.contained, true, "dialog controls stay inside the dialog");
  assert.ok(fit.targets.every((height) => height >= 44), fit.targets.join());
  h.step("categories fit a 320 px touch screen at 150% text");
  await context.close();
  await h.request({ id: 32, cmd: "deleteCategory", name: "工作" });
  await h.request({
    id: 33,
    cmd: "deleteCategory",
    name: "家人和朋友的長長長長分類名稱",
  });
}
