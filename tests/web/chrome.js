// Page chrome without a top bar: the settings button and the connection status
// sit at the bottom left, leaving the page and signing out of LINE are in the
// settings dialog, the LINE sign-in screen keeps both, and the tab title is
// "Line Web". Axe and no horizontal scroll at 1280, 390 and 320 px.
import axe from "npm:axe-core@4.10.3";
import { assert, KEY, tapSocket, until } from "./harness.js";

async function axeScan(page, label) {
  const violations = await page.evaluate(async () => {
    const scan = await globalThis.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });
    return scan.violations.flatMap((rule) =>
      rule.nodes.map((node) => `${rule.id} ${node.target.join(" ")}`)
    );
  });
  assert.deepEqual(violations, [], `axe ${label}`);
}

async function overflow(page) {
  return await page.evaluate(() =>
    [
      document.scrollingElement,
      ...document.querySelectorAll(
        ".sidebar, .sidebar-bottom, .app-corner, .line-login, .chat-header, " +
          ".settings",
      ),
    ].flatMap((node) =>
      node && node.getClientRects().length &&
        node.scrollWidth > node.clientWidth + 1
        ? [`${node.className || node.tagName} ${node.scrollWidth}`]
        : []
    )
  );
}

// The button sits in the bottom row: the account row of the sidebar, which
// spans the screen on a phone, or the corner row without a sidebar.
async function bottomLeft(page, selector) {
  const box = await page.locator(selector).boundingBox();
  const { width, height } = page.viewportSize();
  assert.ok(box, `${selector} has a box`);
  assert.ok(box.width >= 44 && box.height >= 44, `${selector} target size`);
  assert.ok(box.y + box.height <= height, `${selector} inside the viewport`);
  assert.ok(box.y + box.height > height - 72, `${selector} at the bottom`);
  const sidebar = await page.locator("#sidebar").boundingBox();
  const right = sidebar ? sidebar.x + sidebar.width : width;
  assert.ok(box.x >= 0 && box.x + box.width <= right, `${selector} x`);
  return box;
}

async function topLeft(page, selector, topInset = 0) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, `${selector} has a box`);
  assert.ok(box.width >= 44 && box.height >= 44, `${selector} target size`);
  assert.ok(box.x >= 0 && box.x + box.width <= 64, `${selector} top-left x`);
  assert.ok(box.y >= topInset, `${selector} clears top inset: ${box.y}`);
  return box;
}

export async function chrome(h) {
  await desktop(h);
  await phone(h);
  await phoneGestures(h);
  await focusedRowMoves(h);
  await crossBreakpoint(h);
  await narrow(h);
  await modalsAxe(h);
}

async function desktop(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
    // This context bypasses CSP to inject axe; the app's headers are
    // unchanged.
    bypassCSP: true,
  });
  const page = await context.newPage();
  let block = false, live = null;
  // Pass traffic through; `block` refuses new sockets to hold an outage.
  await page.routeWebSocket("**/api/ws", (socket) => {
    if (block) return socket.close({ code: 4001, reason: "test outage" });
    live = socket;
    socket.connectToServer();
  });
  await page.goto(h.base, { waitUntil: "domcontentloaded" });
  await until(
    async () => (await page.title()) === "Line Web · Sign-in required",
    "signed-out title",
  );
  for (const name of ["application-name", "apple-mobile-web-app-title"]) {
    assert.equal(
      await page.locator(`meta[name="${name}"]`).getAttribute("content"),
      "Line Web",
    );
  }
  await page.getByLabel("Web key").fill(KEY);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("#connection.connected").waitFor();
  await until(
    async () => /^\(\d+\) Line Web$/.test(await page.title()),
    "unread title",
  );
  assert.equal(
    await page.locator(".app-bar, .brand, #app > header").count(),
    0,
  );
  assert.equal(await page.locator(".app-corner").isVisible(), false);
  // The sidebar starts at the top of the page.
  const sidebar = await page.locator("#sidebar").boundingBox();
  assert.equal(sidebar?.y, 0);
  h.step("no-top-bar-and-title");

  // The list shortcuts and Sync are filled buttons on one row, lined up
  // with the search box. On touch the fill is painted by ::before.
  await page.locator("#next-unread").waitFor();
  const header = await page.evaluate(() => {
    const box = (node) => node.getBoundingClientRect();
    const search = box(document.querySelector(".search-wrap"));
    const buttons = [
      ...document.querySelectorAll(".nav-actions button:not([hidden])"),
    ];
    const sync = document.getElementById("sync");
    return {
      filled: [...buttons, sync].every((node) =>
        [getComputedStyle(node), getComputedStyle(node, "::before")].some(
          (style) => style.backgroundColor !== "rgba(0, 0, 0, 0)",
        )
      ),
      rows: new Set(buttons.map((node) => box(node).top)).size,
      left: box(buttons[0]).left - search.left,
      right: box(sync).right - search.right,
    };
  });
  assert.deepEqual(header, { filled: true, rows: 1, left: 0, right: 0 });
  // The empty pane exposes the platform shortcuts as working controls.
  const emptySwitch = page.locator("#empty-switch");
  assert.match(await emptySwitch.textContent(), /Switch chat\s*(Ctrl\+K|⌘K)/);
  assert.match(
    await page.locator("#empty-unread").textContent(),
    /Open unread chat\s*(Alt\+↓|⌥↓)/,
  );
  const finePointer = await page.evaluate(() =>
    matchMedia("(hover: hover) and (pointer: fine)").matches
  );
  if (finePointer) {
    await emptySwitch.hover();
    await page.waitForFunction(() =>
      getComputedStyle(document.querySelector(".art-search")).opacity === "1"
    );
    h.step("empty-search-pointer-feedback");
  }
  await emptySwitch.click();
  await page.locator("#switcher-input:focus").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#empty-switch:focus").waitFor();
  await page.mouse.move(0, 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.press("Tab");
  await page.locator("#empty-unread:focus-visible").waitFor();
  assert.deepEqual(
    await page.locator(".art-next").evaluate((node) => {
      const style = getComputedStyle(node);
      return [style.opacity, style.transitionDuration];
    }),
    ["1", "0s"],
  );
  await page.emulateMedia({ reducedMotion: null });
  h.step("list-header-buttons-and-empty-pane");

  const opener = await bottomLeft(page, "#settings-open");
  const status = await page.locator("#connection").boundingBox();
  assert.ok(status && status.x < opener.x, "status left of the button");
  assert.equal(
    await page.locator("#connection-text").textContent(),
    "Connected",
  );
  await page.locator("#settings-open").click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor();
  const account = dialog.getByRole("region", { name: "Account" });
  await account.waitFor();
  const leave = account.getByRole("button", { name: "Leave web page" });
  const logout = account.getByRole("button", { name: "Sign out of LINE" });
  await leave.waitFor();
  await logout.waitFor();
  assert.match(
    await leave.evaluate((node) =>
      document.getElementById(node.getAttribute("aria-describedby"))
        .textContent
    ),
    /this browser only/,
  );
  assert.match(
    await logout.evaluate((node) =>
      document.getElementById(node.getAttribute("aria-describedby"))
        .textContent
    ),
    /daemon out of LINE/,
  );
  await page.addScriptTag({ content: axe.source });
  await axeScan(page, "1280 settings");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "settings-open",
  );
  await axeScan(page, "1280 list");
  h.step("settings-from-bottom-left-1280");

  // A dropped connection shows in the account row, in the warning color.
  const color = () =>
    page.locator("#connection").evaluate((node) =>
      getComputedStyle(node).color
    );
  const calm = await color();
  block = true;
  await live.close({ code: 4001, reason: "test outage" });
  await page.locator("#connection:not(.connected)").waitFor();
  assert.equal(
    await page.locator("#connection-text").textContent(),
    "Disconnected, reconnecting",
  );
  assert.equal(await page.locator("#connection").isVisible(), true);
  assert.notEqual(await color(), calm, "disconnected status stands out");
  await until(
    async () => / · Offline$/.test(await page.title()),
    "offline title",
  );
  block = false;
  await page.locator("#connection.connected").waitFor({ timeout: 20000 });
  assert.equal(await color(), calm);
  h.step("disconnected-status-visible");

  // Sign out of LINE from the dialog: confirm, close, send `logout`.
  await page.close();
  const outPage = await context.newPage();
  let logoutId = null;
  const tap = await tapSocket(outPage, {
    client(frame) {
      if (frame.cmd !== "logout") return true;
      logoutId = frame.id;
      return false;
    },
  });
  await outPage.goto(h.base, { waitUntil: "domcontentloaded" });
  await outPage.locator("#connection.connected").waitFor();
  await outPage.locator("#settings-open").click();
  const before = h.dialogs.length;
  await outPage.locator("#line-logout").click();
  await until(() => logoutId !== null, "logout command");
  assert.deepEqual(h.dialogs.slice(before), [
    { type: "confirm", message: "Sign out of LINE?" },
  ]);
  await outPage.locator("#settings").waitFor({ state: "hidden" });
  tap.socket.send(JSON.stringify({ id: logoutId, ok: true, data: null }));
  h.step("line-logout-from-settings");

  // The LINE sign-in screen keeps settings and the status in the corner.
  const state = await h.state();
  tap.socket.send(JSON.stringify({
    web: "state",
    state: {
      ...state,
      me: {},
      login: { status: "qr", qrPng: `${h.stateDir}/media/stub-shot1.png` },
    },
  }));
  await outPage.getByAltText("LINE login QR code").waitFor();
  assert.equal(await outPage.locator("#workspace").isHidden(), true);
  await bottomLeft(outPage, "#corner-settings");
  assert.equal(
    await outPage.evaluate(() => document.activeElement?.id),
    "corner-settings",
  );
  assert.equal(
    await outPage.locator("#corner-connection-text").textContent(),
    "Connected",
  );
  await outPage.addScriptTag({ content: axe.source });
  await axeScan(outPage, "1280 LINE sign-in");
  await outPage.locator("#corner-settings").click();
  await outPage.getByRole("dialog", { name: "Settings" }).waitFor();
  assert.equal(await outPage.locator("#line-logout").isVisible(), false);
  await outPage.getByRole("radio", { name: "Nord" }).check();
  assert.equal(
    await outPage.evaluate(() => document.documentElement.dataset.theme),
    "nord",
  );
  await axeScan(outPage, "1280 LINE sign-in settings");
  await outPage.keyboard.press("Escape");
  assert.equal(
    await outPage.evaluate(() => document.activeElement?.id),
    "corner-settings",
  );
  // Back to signed in: the focus follows the button to the sidebar.
  tap.socket.send(JSON.stringify({ web: "state", state }));
  await outPage.locator("#workspace:not([hidden])").waitFor();
  assert.equal(await outPage.locator(".app-corner").isVisible(), false);
  assert.equal(
    await outPage.evaluate(() => document.activeElement?.id),
    "settings-open",
  );
  h.step("line-sign-in-screen-settings");

  // Leave the web page from the dialog.
  await outPage.locator("#settings-open").click();
  await outPage.locator("#web-signout").click();
  await outPage.locator("#signin-screen").waitFor();
  assert.deepEqual(
    await outPage.evaluate(async () => (await fetch("/api/session")).json()),
    { signedIn: false },
  );
  assert.equal(
    await outPage.locator("#attach").getAttribute("aria-controls"),
    null,
  );
  assert.equal(
    await outPage.locator("#attach").getAttribute("aria-expanded"),
    null,
  );
  h.step("leave-web-page-from-settings");
  await context.close();
}

async function phoneGestures(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    const tap = await tapSocket(page, {
      server(frame) {
        if (
          frame.web === "state" && Array.isArray(frame.state?.chats) &&
          !frame.state.chats.some((chat) => chat.mid === "c-scroll-0")
        ) {
          const base = Date.now();
          const fillers = Array.from({ length: 24 }, (_, i) => ({
            mid: `c-scroll-${i}`,
            name: `Scroll fixture ${i}`,
            lastTime: base + (30 - i) * 1000,
            unread: 0,
          }));
          frame.state.chats.unshift(...fillers);
        }
        return true;
      },
    });
    const cdp = h.browserName === "chromium"
      ? await context.newCDPSession(page)
      : null;
    async function touchDrag(selector, fromX, fromY, toX, toY) {
      if (cdp) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: fromX, y: fromY, id: 1 }],
        });
        for (let step = 1; step <= 4; step++) {
          const ratio = step / 4;
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{
              x: Math.round(fromX + (toX - fromX) * ratio),
              y: Math.round(fromY + (toY - fromY) * ratio),
              id: 1,
            }],
          });
        }
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        return;
      }
      await page.locator(selector).evaluate(
        (target, { fromX, fromY, toX, toY }) => {
          const dispatch = (type, x, y, hasTouch) => {
            const ev = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(ev, "touches", {
              value: hasTouch ? [{ clientX: x, clientY: y }] : [],
            });
            target.dispatchEvent(ev);
          };
          dispatch("touchstart", fromX, fromY, true);
          for (let step = 1; step <= 4; step++) {
            const ratio = step / 4;
            dispatch(
              "touchmove",
              Math.round(fromX + (toX - fromX) * ratio),
              Math.round(fromY + (toY - fromY) * ratio),
              true,
            );
          }
          dispatch("touchend", toX, toY, false);
        },
        { fromX, fromY, toX, toY },
      );
    }

    await h.signIn(page);
    await page.getByRole("button", { name: /Scroll fixture 23/ }).waitFor();
    const family = page.getByRole("button", { name: /STUB 家庭群組/ });
    await family.scrollIntoViewIfNeeded();
    const beforeScrollTop = await page.locator("#chat-list").evaluate((el) =>
      el.scrollTop
    );
    assert.ok(
      beforeScrollTop >= 200,
      `chat list scrolled before open: ${beforeScrollTop}`,
    );

    await family.tap();
    await page.locator("#workspace.chat-open").waitFor();
    const attach = page.locator("#attach");
    assert.equal(await attach.getAttribute("aria-controls"), "attach-menu");
    assert.equal(await attach.getAttribute("aria-expanded"), "false");
    await attach.tap();
    await page.locator("#attach-menu:not([hidden])").waitFor();
    assert.equal(await attach.getAttribute("aria-expanded"), "true");

    await page.locator("#back").tap();
    await page.locator("#workspace:not(.chat-open)").waitFor();
    assert.equal(await page.locator("#attach-menu").isVisible(), false);
    assert.equal(await attach.getAttribute("aria-expanded"), "false");
    const afterBackScrollTop = await page.locator("#chat-list").evaluate((el) =>
      el.scrollTop
    );
    assert.ok(
      Math.abs(afterBackScrollTop - beforeScrollTop) <= 2,
      `scroll preserved across back: ${beforeScrollTop} -> ${afterBackScrollTop}`,
    );
    h.step("mobile-list-scroll-restore-390");

    await family.tap();
    await page.locator("#workspace.chat-open").waitFor();
    const convBox = await page.locator("#conversation").boundingBox();
    assert.ok(convBox, "conversation box");
    const midY = Math.round(convBox.y + convBox.height / 2);
    // Swiping from x > 28 must not trigger left-edge back navigation.
    await touchDrag("#conversation", 80, midY, 220, midY);
    assert.equal(
      await page.locator("#workspace").evaluate((el) =>
        el.classList.contains("chat-open")
      ),
      true,
      "swipe outside left edge stays in chat",
    );
    // Swiping from x <= 28 with dx >= 64 returns to list and preserves scroll.
    await touchDrag("#conversation", 12, midY, 130, midY);
    await page.locator("#workspace:not(.chat-open)").waitFor();
    const afterSwipeScrollTop = await page.locator("#chat-list").evaluate((
      el,
    ) => el.scrollTop);
    assert.ok(
      Math.abs(afterSwipeScrollTop - beforeScrollTop) <= 2,
      `scroll preserved across swipe: ${beforeScrollTop} -> ${afterSwipeScrollTop}`,
    );
    h.step("mobile-edge-swipe-back-390");
    // One pane at a time: the list does not mark the chat that was open, as
    // a phone app does not, but a press on its row still shows. Beside the
    // open chat the list marks it.
    const activeRow = page.locator(".chat-row.active");
    const activeBackground = () =>
      activeRow.evaluate((row) => getComputedStyle(row).backgroundColor);
    assert.equal(await activeBackground(), "rgba(0, 0, 0, 0)");
    const rowBox = await activeRow.boundingBox();
    assert.ok(rowBox, "open chat row box");
    await page.mouse.move(rowBox.x + 40, rowBox.y + rowBox.height / 2);
    await page.mouse.down();
    assert.notEqual(await activeBackground(), "rgba(0, 0, 0, 0)");
    await page.mouse.move(rowBox.x + 40, rowBox.y + rowBox.height * 3);
    await page.mouse.up();
    assert.equal(await page.locator("#workspace.chat-open").count(), 0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator("#conversation").waitFor();
    assert.notEqual(await activeBackground(), "rgba(0, 0, 0, 0)");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#conversation").waitFor({ state: "hidden" });
    h.step("mobile-list-no-open-chat-mark-390");

    await page.locator("#chat-list").evaluate((el) => el.scrollTop = 0);
    const syncBefore = tap.sent.filter((frame) => frame.cmd === "sync").length;
    const listBox = await page.locator("#chat-list").boundingBox();
    assert.ok(listBox, "chat-list box");
    const centerX = Math.round(listBox.x + listBox.width / 2);
    await touchDrag(
      "#chat-list",
      centerX,
      Math.round(listBox.y + 40),
      centerX,
      Math.round(listBox.y + 180),
    );
    await until(
      () =>
        tap.sent.filter((frame) => frame.cmd === "sync").length > syncBefore,
      "pull-to-sync sends sync",
    );
    h.step("mobile-pull-to-sync-390");
  } finally {
    await context.close();
  }
}

/** A new message moves the row that has the focus to the top. The list must
    stay where the reader scrolled it. */
async function focusedRowMoves(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 1200, height: 800 },
  });
  const page = await context.newPage();
  let latest = Date.now() + 100_000;
  let state = null;
  const tap = await tapSocket(page, {
    server(frame) {
      if (frame.web === "state" && Array.isArray(frame.state?.chats)) {
        frame.state.chats.unshift(...Array.from({ length: 60 }, (_, i) => ({
          mid: `c-moves-${i}`,
          name: `Moving fixture ${i}`,
          lastTime: latest - i * 1000,
          unread: 0,
        })));
        state = frame.state;
      }
      return true;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: /Moving fixture 59/ }).waitFor();
  const list = page.locator("#chat-list");
  const look = () =>
    list.evaluate((node) => {
      const area = node.getBoundingClientRect();
      const inView = [...node.querySelectorAll(".chat-row")].filter((row) => {
        const box = row.getBoundingClientRect();
        return box.bottom > area.top + 1 && box.top < area.bottom - 1;
      });
      return {
        top: node.scrollTop,
        first: node.querySelector(".chat-row").dataset.chatId,
        focused: document.activeElement?.dataset.chatId,
        ring: document.activeElement?.matches(":focus-visible"),
        blank: inView.filter((row) =>
          !row.lastChild.checkVisibility({ contentVisibilityAuto: true })
        ).length,
      };
    });
  // Ahead of the stub, so its own list cannot undo these messages.
  let revision = (state.chatsRevision || 0) + 1000;
  async function newMessage(mid) {
    const chat = state.chats.find((row) => row.mid === mid);
    latest += 1000;
    tap.socket.send(JSON.stringify({
      // Unread chats come first in the list.
      chat: { ...chat, lastTime: latest, lastText: "new message", unread: 1 },
      chatsRevision: ++revision,
      boot: state.bootId,
    }));
    await until(async () => (await look()).first === mid, `${mid} moved up`);
    // Long enough for the browser to scroll and draw again by itself.
    await page.waitForTimeout(400);
  }

  // Closing the menu of a row leaves the focus on it.
  await page.locator('.chat-row[data-chat-id="c-moves-50"]').click({
    button: "right",
  });
  await page.locator("#chat-row-menu").waitFor();
  await page.keyboard.press("Escape");
  await list.evaluate((node) => node.scrollTop = 2000);
  await page.waitForTimeout(200);
  const before = await look();
  assert.equal(before.focused, "c-moves-50");
  await newMessage("c-moves-50");
  const after = await look();
  assert.ok(
    Math.abs(after.top - before.top) <= 100,
    `the list jumped from ${before.top} to ${after.top}`,
  );
  assert.equal(after.blank, 0, "every row in view is drawn");
  assert.equal(after.focused, "c-moves-50", "the row keeps the focus");

  // The same with the keyboard, which also draws a ring.
  await page.locator('.chat-row[data-chat-id="c-moves-30"]').focus();
  await page.keyboard.press("ArrowDown");
  const byKey = await look();
  assert.equal(byKey.focused, "c-moves-31");
  assert.equal(byKey.ring, true);
  await list.evaluate((node) => node.scrollTop = 1000);
  await page.waitForTimeout(200);
  await newMessage("c-moves-31");
  const moved = await look();
  assert.ok(Math.abs(moved.top - 1000) <= 100, `jumped to ${moved.top}`);
  assert.equal(moved.blank, 0);
  assert.equal(moved.focused, "c-moves-31");
  assert.equal(moved.ring, true, "the keyboard ring stays");
  await context.close();
  h.step("a new message in the focused chat does not move the list");
}

async function phone(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    bypassCSP: true,
  });
  const page = await context.newPage();
  let suppressServerState = false;
  const tap = await tapSocket(page, {
    server(frame) {
      return !(
        suppressServerState &&
        (frame.web === "state" || frame.web === "state-delta")
      );
    },
  });
  // The account row clears the iOS home indicator, and the top bar sits cleanly
  // under the status bar inset without an extra gap. Chromium can emulate the
  // safe area; WebKit here has no API for it.
  const topInset = 54;
  const inset = 34;
  if (h.browserName === "chromium") {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", {
      insets: { top: topInset, bottom: inset, left: 0, right: 0 },
    });
  }
  await h.signIn(page);
  await topLeft(
    page,
    "#settings-open",
    h.browserName === "chromium" ? topInset : 0,
  );
  assert.equal(await page.locator("#sidebar-tools").isVisible(), false);
  assert.equal(await page.locator("#sync").isVisible(), false);
  const topBox = await page.locator(".sidebar-top").boundingBox();
  const firstRowBox = await page.locator("#chat-list .chat-row").first()
    .boundingBox();
  const filterBox = await page.locator("#filter-unread").boundingBox();
  const toggleBox = await page.locator("#mobile-search-toggle").boundingBox();
  assert.equal(topBox?.y, 0);
  assert.ok(toggleBox && toggleBox.width >= 44 && toggleBox.height >= 44);
  if (h.browserName === "chromium") {
    assert.ok(filterBox && filterBox.y >= topInset, "heading clears notch");
    assert.ok(toggleBox && toggleBox.y >= topInset, "toggle clears notch");
    assert.ok(
      firstRowBox && firstRowBox.y <= 110,
      `first chat starts directly under single-row header: ${firstRowBox?.y}`,
    );
  }
  await page.locator("#mobile-search-toggle").tap();
  assert.equal(await page.locator("#sidebar-tools").isVisible(), true);
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "search",
  );
  const initialCount = await page.locator("#chat-list .chat-row").count();
  await page.locator("#search").fill("Alice");
  assert.equal(await page.locator("#chat-list .chat-row").count(), 1);
  await page.locator("#mobile-search-toggle").tap();
  assert.equal(await page.locator("#sidebar-tools").isVisible(), false);
  assert.equal(await page.locator("#search").inputValue(), "");
  assert.equal(
    await page.locator("#chat-list .chat-row").count(),
    initialCount,
  );
  await page.addScriptTag({ content: axe.source });
  await axeScan(page, "390 list");
  await page.locator("#settings-open").tap();
  await page.getByRole("dialog", { name: "設定" }).waitFor();
  await page.getByRole("button", { name: "離開網頁" }).scrollIntoViewIfNeeded();
  await page.getByRole("button", { name: "登出 LINE" }).waitFor();
  await axeScan(page, "390 settings");
  await page.locator("#settings-close").tap();
  h.step("settings-from-bottom-left-390");

  // In a chat only the chat's own header is at the top.
  await page.getByRole("button", { name: /STUB 家庭群組/ }).tap();
  await page.locator("article.message-row").first().waitFor();
  const header = await page.locator("#chat-view .chat-header").boundingBox();
  const backBox = await page.locator("#back").boundingBox();
  assert.equal(header?.y, 0);
  if (h.browserName === "chromium") {
    assert.ok(backBox && backBox.y >= topInset, "back button clears notch");
  }
  assert.equal(await page.locator("#settings-open").isVisible(), false);
  assert.equal(await page.locator(".app-corner").isVisible(), false);
  // Group messages show sender avatar and side-aligned metadata, and mobile
  // composer folds photo + file pickers into the + menu.
  const incomingRow = page.locator(
    "#messages article.message-row:not(.own):not(.unsent):not(.event-notice)",
  ).first();
  const msgAvatar = await incomingRow.locator(".message-avatar").boundingBox();
  const msgBubble = await incomingRow.locator(".bubble").boundingBox();
  const msgMeta = await incomingRow.locator(".message-meta").boundingBox();
  assert.ok(msgAvatar && msgAvatar.width === 36, "group sender avatar shown");
  assert.ok(
    msgBubble && msgMeta && msgMeta.x >= msgBubble.x + msgBubble.width,
    "message metadata sits beside the bubble",
  );
  assert.equal(await page.locator("#attach-photo").isVisible(), false);
  await page.locator("#attach").tap();
  await page.locator("#attach-menu:not([hidden])").waitFor();
  assert.equal(await page.locator("#attach-menu-photo").isVisible(), true);
  assert.equal(await page.locator("#attach-menu-file").isVisible(), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#attach-menu").isVisible(), false);
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "attach",
  );
  assert.deepEqual(await overflow(page), [], "390 chat");
  await axeScan(page, "390 chat");
  h.step("chat-has-only-its-header-390");

  // Visible #notices absorbs --safe-top once; neither header doubles it.
  if (h.browserName === "chromium") {
    const baseState = await h.state();
    suppressServerState = true;
    tap.socket.send(JSON.stringify({
      web: "state",
      state: {
        ...baseState,
        link: { push: "down", reason: "restricted", code: "BANNED" },
      },
    }));
    await page.locator("#notices:not([hidden])").waitFor();
    assert.equal(
      await page.locator("#notices").evaluate((n) =>
        getComputedStyle(n).paddingTop
      ),
      `${8 + topInset}px`,
    );
    assert.equal(
      await page.locator("#chat-view .chat-header").evaluate((n) =>
        getComputedStyle(n).paddingTop
      ),
      "0px",
    );
    await page.locator("#back").tap();
    assert.equal(
      await page.locator(".sidebar-top").evaluate((n) =>
        getComputedStyle(n).paddingTop
      ),
      "4px",
    );
    suppressServerState = false;
    tap.socket.send(JSON.stringify({ web: "state", state: baseState }));
    await page.locator("#notices").waitFor({ state: "hidden" });
  }
  await context.close();
}

async function crossBreakpoint(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  await h.signIn(page);
  await page.locator("#chat-list .chat-row").first().waitFor();

  // Desktop search filter stays visible when narrowed into mobile width.
  await page.locator("#search").fill("Alice");
  assert.equal(await page.locator("#chat-list .chat-row").count(), 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#sidebar-tools").waitFor({ state: "visible" });
  assert.equal(
    await page.locator("#mobile-search-toggle").getAttribute("aria-expanded"),
    "true",
  );
  assert.equal(await page.locator("#search").inputValue(), "Alice");

  // Widening back clears tools-open without erasing the active filter.
  await page.setViewportSize({ width: 1280, height: 800 });
  await until(
    async () =>
      (await page.locator("#mobile-search-toggle").getAttribute(
        "aria-expanded",
      )) === "false",
    "mobile-search-toggle aria-expanded resets on desktop",
  );
  assert.equal(await page.locator("#search").inputValue(), "Alice");
  assert.equal(await page.locator("#chat-list .chat-row").count(), 1);

  // Opening mobile tools with empty search and widening to desktop must not
  // let Escape move focus to the hidden mobile toggle (dropping to BODY).
  await page.locator("#search").fill("");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#sidebar-tools").waitFor({ state: "hidden" });
  await page.locator("#mobile-search-toggle").click();
  await page.locator("#sidebar-tools").waitFor({ state: "visible" });
  assert.equal(
    await page.locator("#mobile-search-toggle").getAttribute("aria-expanded"),
    "true",
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await until(
    async () =>
      (await page.locator("#mobile-search-toggle").getAttribute(
        "aria-expanded",
      )) === "false",
    "mobile-search-toggle aria-expanded clears after empty mobile open",
  );
  await page.locator("#search").focus();
  await page.keyboard.press("Escape");
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "search",
  );
  h.step("cross-breakpoint-tools-state");
  // A narrow window with a mouse: back on the list, the row of the chat that
  // was open shows hover like any other row.
  await page.locator("#chat-list .chat-row").first().click();
  await page.setViewportSize({ width: 600, height: 800 });
  await page.locator("#workspace.chat-open").waitFor();
  await page.locator("#back").click();
  await page.locator("#workspace:not(.chat-open)").waitFor();
  const lastOpen = page.locator(".chat-row.active");
  const lastOpenBackground = () =>
    lastOpen.evaluate((row) => getComputedStyle(row).backgroundColor);
  await page.mouse.move(0, 0);
  assert.equal(await lastOpenBackground(), "rgba(0, 0, 0, 0)");
  // The list can still reorder under the mouse after the resize, so hover
  // the row where it is now on each try.
  await until(async () => {
    await lastOpen.hover();
    return (await lastOpenBackground()) !== "rgba(0, 0, 0, 0)";
  }, "hover on the last open row");
  h.step("narrow-window-hover-on-last-open-600");
  await context.close();
}

async function narrow(h) {
  for (const locale of ["zh-TW", "en-US"]) {
    const context = await h.context({
      locale,
      viewport: { width: 320, height: 640 },
      isMobile: true,
      hasTouch: true,
      bypassCSP: true,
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
    const tap = await tapSocket(page);
    await h.signIn(page);
    await page.addScriptTag({ content: axe.source });
    await topLeft(page, "#settings-open");
    const narrowToggle = await page.locator("#mobile-search-toggle")
      .boundingBox();
    assert.ok(
      narrowToggle && narrowToggle.width >= 44 && narrowToggle.height >= 44,
      `320 toggle target size (${locale})`,
    );
    assert.deepEqual(await overflow(page), [], `320 list (${locale})`);
    await axeScan(page, `320 150% list (${locale})`);
    if (locale === "en-US") {
      await page.locator("#mobile-search-toggle").tap();
      await page.locator("#sidebar-tools").waitFor({ state: "visible" });
      assert.deepEqual(await overflow(page), [], "320 list tools (en-US)");
      await page.locator("#mobile-search-toggle").tap();
    }
    await page.locator("#settings-open").tap();
    await page.locator("#web-signout").scrollIntoViewIfNeeded();
    assert.deepEqual(await overflow(page), [], `320 settings (${locale})`);
    await axeScan(page, `320 150% settings (${locale})`);
    await page.locator("#settings-close").tap();
    await page.getByRole("button", { name: /STUB 家庭群組/ }).tap();
    await page.locator(`#messages article.message-row`).first().waitFor();
    assert.equal(
      await page.locator("#active-name").textContent(),
      "STUB 家庭群組",
    );
    assert.deepEqual(await overflow(page), [], `320 chat (${locale})`);
    await axeScan(page, `320 150% chat (${locale})`);
    await page.locator("#back").tap();

    if (locale === "zh-TW") {
      const state = await h.state();
      tap.socket.send(JSON.stringify({
        web: "state",
        state: {
          ...state,
          me: {},
          login: { status: "qr", qrPng: `${h.stateDir}/media/stub-shot1.png` },
        },
      }));
      await page.getByAltText("LINE 登入 QR code").waitFor();
      await bottomLeft(page, "#corner-settings");
      assert.deepEqual(await overflow(page), [], "320 LINE sign-in");
      await axeScan(page, "320 150% LINE sign-in");
      tap.socket.send(JSON.stringify({ web: "state", state }));
      await page.locator("#workspace:not([hidden])").waitFor();
    }
    await context.close();
  }
  h.step("no-overflow-320-150");
}

async function modalsAxe(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
    bypassCSP: true,
  });
  await context.route("**/api/profiles", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        profiles: [
          { name: "default", me: { displayName: "Stub User" }, unread: 0 },
          { name: "work", me: { displayName: "Work" }, unread: 2 },
        ],
      }),
    }));
  const page = await context.newPage();
  await tapSocket(page, {
    client(frame, { socket }) {
      if (frame.cmd === "albums") {
        socket.send(JSON.stringify({
          id: frame.id,
          ok: true,
          data: {
            albums: [{
              id: "alb-axe",
              title: "Team Photos",
              photoCount: 1,
              updatedAt: Date.now(),
              photos: [],
            }],
          },
        }));
        return false;
      }
      return true;
    },
  });
  await page.goto(h.base, { waitUntil: "domcontentloaded" });
  await page.addScriptTag({ content: axe.source });
  await axeScan(page, "signin-screen");

  await page.getByLabel("Web key").fill(KEY);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("#connection.connected").waitFor();

  await page.locator("#switcher-open").click();
  await page.locator("#switcher[open]").waitFor();
  await axeScan(page, "switcher");
  await page.keyboard.press("Escape");

  await page.locator("#message-search-open").click();
  await page.locator("#message-search[open]").waitFor();
  await axeScan(page, "message-search");
  await page.keyboard.press("Escape");

  await page.locator("#profile-switcher-open").click();
  await page.locator("#profile-switcher[open]").waitFor();
  await axeScan(page, "profile-switcher");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.locator("article.message-row").first().waitFor();

  await page.locator("#chat-options > summary").click();
  await page.locator("#category-chat").click();
  await page.locator("#category-dialog[open]").waitFor();
  await axeScan(page, "category-dialog");
  await page.keyboard.press("Escape");

  await page.locator("#chat-options > summary").click();
  await page.locator("#chat-albums").click();
  await page.locator("#album-dialog[open]").waitFor();
  await axeScan(page, "album-dialog");
  await page.keyboard.press("Escape");

  const img = page.locator("article.message-row img.media-image").first();
  if (await img.count()) {
    await img.scrollIntoViewIfNeeded();
    await img.click();
    await page.locator("#lightbox[open]").waitFor();
    await axeScan(page, "lightbox");
    await page.keyboard.press("Escape");
  }
  await context.close();
  h.step("modals-wcag-axe");
}
