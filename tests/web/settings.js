// Settings dialog: independent saved font sizes without a flash, AA contrast
// in every theme, narrow layouts, the new-message sound, and keyboard use.
import axe from "npm:axe-core@4.10.3";
import { assert, tapSocket, until } from "./harness.js";

const THEMES = [
  "system",
  "catppuccin",
  "catppuccin-latte",
  "everforest",
  "flexoki-light",
  "gruvbox",
  "kanagawa",
  "matte-black",
  "nord",
  "rose-pine",
  "tokyo-night",
];

// WebKit can serialize a computed 18.2px size as 18.200001px.
const roundedFontSize = (size) =>
  `${Math.round(Number.parseFloat(size) * 1000) / 1000}px`;

// Count started tones instead of playing them, and record the background of
// the first frame before any page script runs.
function instrument() {
  if (location.protocol !== "http:") return;
  globalThis.__tones = 0;
  class FakeParam {
    setValueAtTime() {}
    exponentialRampToValueAtTime() {}
  }
  class FakeNode {
    constructor() {
      this.frequency = new FakeParam();
      this.gain = new FakeParam();
    }
    connect(node) {
      return node;
    }
    start() {
      globalThis.__tones++;
    }
    stop() {}
  }
  globalThis.AudioContext = class {
    currentTime = 0;
    destination = {};
    resume() {
      return Promise.resolve();
    }
    createOscillator() {
      return new FakeNode();
    }
    createGain() {
      return new FakeNode();
    }
  };
  let first;
  requestAnimationFrame(function record() {
    if (document.body) {
      first ??= {
        theme: document.documentElement.dataset.theme || "",
        size: document.documentElement.dataset.textSize || "",
        messageSize: document.documentElement.dataset.messageTextSize || "",
        background: getComputedStyle(document.body).backgroundColor,
        fontSize: getComputedStyle(document.documentElement).fontSize,
      };
    }
    // A slow machine can draw a frame before the parser reaches the composer.
    // Only its own size waits, so a flash of the wrong theme is still seen.
    const composer = document.querySelector("#message-input");
    if (!composer) {
      requestAnimationFrame(record);
      return;
    }
    globalThis.__firstFrame = {
      ...first,
      composerFontSize: getComputedStyle(composer).fontSize,
    };
  });
}

export async function settings(h) {
  await sidebarResize(h);
  await keyboardAndSound(h);
  await independentSizes(h);
  await connectAgent(h);
  await contrast(h);
  await narrow(h);
}

async function keyboardAndSound(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  });
  await context.addInitScript(instrument);
  const page = await context.newPage();
  let boot = "", account = "";
  const tap = await tapSocket(page, {
    server(frame) {
      if (frame.web === "state" && frame.state) {
        boot = String(frame.state.bootId || boot);
        account = String(frame.state.me?.mid || account);
      }
      return true;
    },
  });
  await h.signIn(page);

  // Keyboard: open, change every setting, close with Escape.
  const opener = page.locator("#settings-open");
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor();
  assert.deepEqual(
    await page.evaluate(() => [
      document.activeElement?.name,
      document.activeElement?.value,
    ]),
    ["text-size", "100"],
  );
  await page.keyboard.press("ArrowRight");
  await until(
    () =>
      page.evaluate(() => document.documentElement.dataset.textSize === "115"),
    "text size 115",
  );
  await page.keyboard.press("Tab");
  assert.deepEqual(
    await page.evaluate(() => [
      document.activeElement?.name,
      document.activeElement?.value,
    ]),
    ["message-text-size", "100"],
  );
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await until(
    () =>
      page.evaluate(() =>
        document.documentElement.dataset.messageTextSize === "130"
      ),
    "message text size 130",
  );
  // The theme radios start at "system"; arrow keys choose a theme.
  await page.keyboard.press("Tab");
  assert.deepEqual(
    await page.evaluate(() => [
      document.activeElement?.name,
      document.activeElement?.value,
    ]),
    ["theme", "system"],
  );
  for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowDown");
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.theme),
    "nord",
  );
  // The page creates no <select>: WebKit reports a CSP violation for one.
  assert.equal(await page.locator("select").count(), 0);
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "sound-toggle",
  );
  await page.keyboard.press("Space");
  assert.equal(await page.locator("#sound-toggle").isChecked(), true);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "settings-close",
  );
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "settings-open",
  );
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage["enil.settings"])),
    { theme: "nord", textSize: 115, messageTextSize: 130, sound: true },
  );
  h.step("keyboard changes and saves every setting");

  await page.reload({ waitUntil: "load" });
  await page.locator("#connection.connected").waitFor();
  // WebKit can lay out the page and connect before its first rendering
  // update runs the requestAnimationFrame callback that records the frame.
  await until(
    () => page.evaluate(() => globalThis.__firstFrame !== undefined),
    "first frame",
  );
  const first = await page.evaluate(() => globalThis.__firstFrame);
  first.composerFontSize = roundedFontSize(first.composerFontSize);
  assert.deepEqual(first, {
    theme: "nord",
    size: "115",
    messageSize: "130",
    background: "rgb(34, 39, 48)",
    fontSize: "16.1px",
    composerFontSize: "18.2px",
  });
  assert.equal(
    await page.locator('meta[name="theme-color"]').getAttribute("content"),
    "#2e3440",
  );
  assert.equal(
    await page.locator('meta[name="color-scheme"]').getAttribute("content"),
    "dark",
  );
  await opener.click();
  assert.equal(
    await page.locator("#text-sizes input:checked").inputValue(),
    "115",
  );
  assert.equal(
    await page.locator("#message-text-sizes input:checked").inputValue(),
    "130",
  );
  await page.keyboard.press("Escape");
  h.step("reload paints the saved theme and both sizes in the first frame");

  // Sound: hide one chat, then view another.
  await page.getByRole("button", { name: /STUB Alice/ }).click();
  await page.getByLabel("Chat options", { exact: true }).click();
  await page.locator("#hide-chat").click();
  await page.locator("#hide-chat", { hasText: "Unhide" }).waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.locator("#active-name", { hasText: "STUB 家庭群組" }).waitFor();
  await until(() => boot && account, "state frame");
  let seq = 1_000_000;
  const inject = (chat, from) => {
    seq++;
    tap.socket.send(JSON.stringify({
      boot,
      event: {
        seq,
        kind: "message",
        chat,
        message: {
          id: String(9_000_000 + seq),
          chat,
          from,
          fromName: "Peer",
          time: Date.now(),
          text: `sound ${seq}`,
          contentType: "NONE",
        },
      },
    }));
  };
  const tones = () => page.evaluate(() => globalThis.__tones);
  const settle = () => page.waitForTimeout(150);
  await page.bringToFront();
  inject("cstub-family", "upeer-sound");
  await settle();
  assert.equal(await tones(), 0, "the chat in view stays quiet");
  inject("cstub-work", "upeer-sound");
  await until(async () => await tones() === 1, "first tone");
  inject("cstub-work", "upeer-sound");
  await settle();
  assert.equal(await tones(), 1, "a second tone within 2 s is dropped");
  inject("rstub-lunch", account);
  await settle();
  assert.equal(await tones(), 1, "own messages stay quiet");
  inject("ustub-alice", "upeer-sound");
  await settle();
  assert.equal(await tones(), 1, "hidden chats stay quiet");
  await page.waitForTimeout(2100);
  inject("cstub-work", "upeer-sound");
  await until(async () => await tones() === 2, "tone after the gap");
  await opener.click();
  await page.locator("#sound-toggle").uncheck();
  await page.keyboard.press("Escape");
  inject("rstub-lunch", "upeer-sound");
  await settle();
  assert.equal(await tones(), 2, "the sound is off");
  h.step("sound plays only for new messages in other visible chats");
  await context.close();
}

async function connectAgent(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  let agent = null;
  await page.route("**/api/agent", (route) =>
    route.fulfill({
      json: { agent },
    }));
  await h.signIn(page);
  await page.evaluate(() => {
    globalThis.copiedText = [];
    document.addEventListener("copy", (event) => {
      const area = event.target;
      globalThis.copiedText.push(
        area.value.slice(area.selectionStart, area.selectionEnd),
      );
    });
  });
  const settings = page.locator("#settings");
  const button = settings.getByRole("button", { name: "Connect an AI" });
  const open = async () => {
    const answered = page.waitForResponse("**/api/agent");
    await page.locator("#settings-open").click();
    await answered;
  };
  await open();
  await settings.locator("#text-sizes input").first().waitFor();
  assert.equal(await button.isVisible(), false);
  await page.keyboard.press("Escape");

  agent = {
    url: "https://line.example.com/mcp",
    clientId: "client-1",
    authorizeUrl: "https://example-team.example/authorization",
    tokenUrl: "https://example-team.example/token",
  };
  await open();
  await button.click();
  await page.locator("#toast:not([hidden])").filter({ hasText: "Copied" })
    .waitFor();
  const copied = await page.evaluate(() => globalThis.copiedText);
  assert.equal(copied.length, 1);
  for (const value of Object.values(agent)) {
    assert.ok(copied[0].includes(value));
  }
  assert.doesNotMatch(copied[0], /[{}]|undefined|profile:/);
  assert.equal(
    await button.evaluate((node) => {
      const probe = document.createElement("i");
      probe.style.color = "var(--text)";
      node.after(probe);
      const primary = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(node).color === primary;
    }),
    true,
  );

  await page.evaluate(() => {
    document.execCommand = () => false;
  });
  await button.focus();
  await page.keyboard.press("Enter");
  const manual = page.locator("dialog.copy-dialog[open]");
  await manual.waitFor();
  assert.equal(await manual.locator("textarea").inputValue(), copied[0]);
  await page.keyboard.press("Escape");
  await manual.waitFor({ state: "hidden" });
  assert.equal(await settings.evaluate((node) => node.open), true);
  assert.equal(
    await button.evaluate((node) => document.activeElement === node),
    true,
  );
  h.step("connect an AI copies its sign-in details from inside the dialog");
  await context.close();
}

async function independentSizes(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 工作/ }).click();
  await page.locator(".bubble .quote").first().waitFor();
  const sizes = () =>
    page.evaluate(() => {
      const selectors = {
        root: "html",
        bubble: ".bubble",
        text: ".message-text",
        composer: "#message-input",
        quote: ".bubble .quote",
        sender: ".sender",
        time: ".message-footer time",
        sidebar: "#sync",
        chatName: ".row-name",
        chatHeading: "#active-name",
        chatPreview: ".row-preview",
        chatTime: ".row-time",
      };
      return Object.fromEntries(
        Object.entries(selectors).map(([name, selector]) => [
          name,
          getComputedStyle(document.querySelector(selector)).fontSize,
        ]),
      );
    }).then((sizes) =>
      Object.fromEntries(
        Object.entries(sizes).map((
          [name, size],
        ) => [name, roundedFontSize(size)]),
      )
    );
  const defaults = await sizes();
  assert.deepEqual(
    [
      defaults.root,
      defaults.bubble,
      defaults.text,
      defaults.composer,
      defaults.quote,
      defaults.chatName,
      defaults.chatPreview,
      defaults.chatTime,
    ],
    ["14px", "14px", "14px", "14px", "12px", "16px", "14px", "12px"],
  );
  await page.locator("#settings-open").click();
  assert.equal(
    await page.getByRole("group", { name: "Interface text", exact: true })
      .count(),
    1,
  );
  assert.equal(
    await page.getByRole("group", { name: "Reading text", exact: true })
      .count(),
    1,
  );
  for (const group of ["#text-sizes", "#message-text-sizes"]) {
    assert.deepEqual(
      await page.locator(`${group} input`).evaluateAll((inputs) =>
        inputs.map((input) => input.value)
      ),
      ["85", "100", "115", "130", "150"],
    );
  }
  await page.locator('#text-sizes input[value="85"]').check();
  const smallUI = await sizes();
  assert.equal(smallUI.root, "11.9px");
  assert.deepEqual(
    [
      smallUI.bubble,
      smallUI.text,
      smallUI.composer,
      smallUI.quote,
      smallUI.chatPreview,
      smallUI.chatName,
      smallUI.chatHeading,
    ],
    ["14px", "14px", "14px", "12px", "14px", "16px", "18px"],
    "interface size leaves reading text unchanged",
  );
  await page.locator('#message-text-sizes input[value="150"]').check();
  const largeMessages = await sizes();
  assert.deepEqual(
    [
      largeMessages.bubble,
      largeMessages.text,
      largeMessages.composer,
      largeMessages.quote,
      largeMessages.chatPreview,
      largeMessages.chatName,
      largeMessages.chatHeading,
    ],
    ["21px", "21px", "21px", "18px", "21px", "24px", "27px"],
  );
  for (const name of ["root", "sender", "time", "sidebar", "chatTime"]) {
    assert.equal(
      largeMessages[name],
      smallUI[name],
      `${name} keeps its interface size`,
    );
  }
  await page.locator('#text-sizes input[value="150"]').check();
  await page.locator('#message-text-sizes input[value="85"]').check();
  const smallMessages = await sizes();
  assert.deepEqual(
    [
      smallMessages.root,
      smallMessages.bubble,
      smallMessages.text,
      smallMessages.composer,
      smallMessages.quote,
      smallMessages.chatName,
      smallMessages.chatHeading,
      smallMessages.chatPreview,
      smallMessages.chatTime,
    ],
    [
      "21px",
      "11.9px",
      "11.9px",
      "11.9px",
      "10.2px",
      "13.6px",
      "15.3px",
      "11.9px",
      "18px",
    ],
  );
  for (const size of [85, 100, 115, 130, 150]) {
    await page.locator(`#message-text-sizes input[value="${size}"]`).check();
    const reading = await sizes();
    // DESIGN.md: chat names are 16/14 and the heading 18/14 of the reading
    // size, so both follow it.
    const ratio = (name) =>
      Number.parseFloat(reading[name]) / Number.parseFloat(reading.bubble);
    assert(Math.abs(ratio("chatName") - 16 / 14) < 0.01, reading.chatName);
    assert(
      Math.abs(ratio("chatHeading") - 18 / 14) < 0.01,
      reading.chatHeading,
    );
    assert(
      Number.parseFloat(reading.chatName) >
        Number.parseFloat(reading.chatPreview),
    );
    assert.equal(reading.root, smallMessages.root);
    assert.equal(reading.chatTime, smallMessages.chatTime);
  }
  h.step(
    "reading sizes keep chat names larger than previews and leave controls unchanged",
  );
  await context.close();
}

async function contrast(h) {
  for (const colorScheme of ["dark", "light"]) {
    const context = await h.context({
      locale: "en-US",
      viewport: { width: 1280, height: 800 },
      colorScheme,
      // This context bypasses CSP to inject axe; the app's headers are
      // unchanged.
      bypassCSP: true,
    });
    const page = await context.newPage();
    const histories = new Set();
    let meMid = "ustub-me";
    await tapSocket(page, {
      client(frame) {
        if (frame.cmd === "history" && frame.chat === "cstub-family") {
          histories.add(frame.id);
        }
        return true;
      },
      server(frame) {
        if (frame.web === "state" && frame.state.me?.mid) {
          meMid = frame.state.me.mid;
        }
        if (histories.delete(frame.id)) {
          frame.data.push({
            id: "contrast-incoming",
            chat: "cstub-family",
            from: "fixture-peer",
            fromName: "Peer",
            time: Date.now() + 4000,
            contentType: "NONE",
            text: "Incoming https://example.com",
            replyTo: { id: "fixture", fromName: "Peer", text: "Quoted text" },
          });
          frame.data.push({
            id: "contrast-own-link",
            chat: "cstub-family",
            from: meMid,
            fromName: "Me",
            own: true,
            time: Date.now() + 5000,
            contentType: "NONE",
            text: "@STUB Alice https://example.com",
            mentions: [{ start: 0, end: 11, mid: "u-alice" }],
          });
        }
        return true;
      },
    });
    await h.signIn(page);
    await page.addScriptTag({ content: axe.source });
    await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
    await page.locator("article.message-row").first().waitFor();
    await page.locator('article[data-message-id="contrast-own-link"] a')
      .waitFor();
    await page.evaluate(() => {
      const bubble = document.querySelector(".message-row.own .bubble");
      if (!bubble || bubble.querySelector(".media-upload-wrap")) return;
      const wrap = document.createElement("div");
      wrap.className = "media-upload-wrap";
      const placeholder = document.createElement("div");
      placeholder.className = "media-placeholder";
      placeholder.textContent = "Uploading preview";
      const progress = document.createElement("div");
      progress.className = "media-upload-progress";
      const bar = document.createElement("div");
      bar.className = "media-upload-bar";
      bar.style.width = "65%";
      const pct = document.createElement("span");
      pct.className = "media-upload-pct";
      pct.textContent = "65%";
      progress.append(bar, pct);
      wrap.append(placeholder, progress);
      bubble.append(wrap);
    });
    // The system theme only differs by scheme; named themes need one pass.
    const themes = colorScheme === "dark" ? THEMES : ["system"];
    // Capture previews before switching themes: inheriting the active palette
    // would otherwise pass when checking the currently selected swatch.
    const previews = await page.locator("#themes .theme-swatch").evaluateAll(
      (nodes) =>
        Object.fromEntries(nodes.map((node) => [node.dataset.theme, [
          getComputedStyle(node).backgroundColor,
          getComputedStyle(node, "::before").backgroundColor,
          getComputedStyle(node, "::after").backgroundColor,
        ]])),
    );
    for (const theme of themes) {
      await page.evaluate((theme) => {
        globalThis.enilSettings.apply({
          theme,
          textSize: 100,
          messageTextSize: 100,
          sound: false,
        });
      }, theme);
      const contrast = await page.evaluate(() => {
        const incoming = document.querySelector(
          '[data-message-id="contrast-incoming"] .bubble',
        );
        const luminance = (color) => {
          const [r, g, b] = color.match(/\d+/g).map((value) => {
            const c = Number(value) / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const fill = luminance(getComputedStyle(incoming).backgroundColor);
        function ratio(color) {
          const other = luminance(color);
          return (Math.max(fill, other) + 0.05) /
            (Math.min(fill, other) + 0.05);
        }
        return {
          background: ratio(
            getComputedStyle(document.querySelector(".conversation"))
              .backgroundColor,
          ),
          text: [".message-text", ".quote-excerpt", "a"].map((selector) =>
            ratio(getComputedStyle(incoming.querySelector(selector)).color)
          ),
        };
      });
      const detail = `${theme} ${colorScheme} ${JSON.stringify(contrast)}`;
      assert.ok(contrast.background >= 1.3, detail);
      assert.ok(contrast.text.every((ratio) => ratio >= 4.5), detail);
      if (theme !== "system") {
        const palette = await page.evaluate(() => [
          getComputedStyle(document.querySelector(".sidebar")).backgroundColor,
          getComputedStyle(document.body).color,
          getComputedStyle(document.querySelector(".sidebar-mark")).color,
        ]);
        assert.deepEqual(previews[theme], palette, `${theme} preview`);
      }
      // Settings, and the quick switcher with its tinted choice.
      for (const open of [null, "#settings-open", "#switcher-open"]) {
        if (open) await page.locator(open).click();
        if (open === "#switcher-open") {
          await page.locator("#switcher-list [aria-selected=true]").waitFor();
          // Typing must reach the filter, however the switcher opened.
          await page.waitForFunction(() =>
            document.activeElement?.id === "switcher-input"
          );
          await page.keyboard.press("ArrowDown");
        }
        const violations = await page.evaluate(async () => {
          const scan = await globalThis.axe.run(document, {
            runOnly: { type: "rule", values: ["color-contrast"] },
          });
          return scan.violations.flatMap((rule) =>
            rule.nodes.map((node) => ({
              target: node.target,
              failure: node.failureSummary,
            }))
          );
        });
        assert.deepEqual(
          violations,
          [],
          `${theme} ${colorScheme} ${open ?? ""}`,
        );
        if (open) {
          await page.keyboard.press("Escape");
          const dialog = open === "#switcher-open" ? "#switcher" : "#settings";
          await page.locator(dialog).waitFor({ state: "hidden" });
        }
      }
      h.step(
        `axe contrast ${theme}${theme === "system" ? ` ${colorScheme}` : ""}`,
      );
    }
    await context.close();
  }
}

async function narrow(h) {
  for (
    const {
      locale,
      textSizesLabel,
      messageSizesLabel,
    } of [
      {
        locale: "zh-TW",
        textSizesLabel: "介面字體",
        messageSizesLabel: "閱讀字體",
      },
      {
        locale: "en-US",
        textSizesLabel: "Interface text",
        messageSizesLabel: "Reading text",
      },
    ]
  ) {
    const context = await h.context({
      locale,
      viewport: { width: 320, height: 640 },
      isMobile: true,
      hasTouch: true,
    });
    await context.addInitScript(instrument);
    await context.addInitScript(() => {
      // about:blank denies storage; only the app origin needs the setting.
      if (location.protocol !== "http:") return;
      localStorage["enil.settings"] = JSON.stringify({
        theme: "gruvbox",
        textSize: 150,
        sound: false,
      });
    });
    const page = await context.newPage();
    await h.signIn(page);
    const overflow = () =>
      page.evaluate(() =>
        [
          document.scrollingElement,
          ...document.querySelectorAll(
            ".sidebar, .sidebar-bottom, .chat-header, .messages, " +
              ".media-placeholder, .composer, .settings, #switcher[open], " +
              "#message-search[open]",
          ),
        ].flatMap((node) =>
          node && node.getClientRects().length &&
            node.scrollWidth > node.clientWidth + 1
            ? [
              `${
                node.id || node.className || node.tagName
              } ${node.scrollWidth}`,
            ]
            : []
        )
      );
    await until(
      () => page.evaluate(() => globalThis.__firstFrame !== undefined),
      `legacy first frame (${locale})`,
    );
    const first = await page.evaluate(() => globalThis.__firstFrame);
    assert.deepEqual(
      [first.size, first.messageSize, first.fontSize, first.composerFontSize],
      ["150", "150", "21px", "21px"],
      `legacy size applies to both controls before the first frame (${locale})`,
    );
    assert.deepEqual(await overflow(), [], `chat list (${locale})`);
    assert.equal(await page.locator("#sidebar-tools").isVisible(), false);
    await page.locator("#mobile-search-toggle").tap();
    assert.equal(await page.locator("#sidebar-tools").isVisible(), true);
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      "search",
    );
    const shortcuts = await page.locator(".nav-actions button:not([hidden])")
      .evaluateAll((buttons) => {
        const rects = buttons.map((node) => node.getBoundingClientRect());
        return {
          rows: new Set(rects.map((rect) => rect.top)).size,
          inBounds: rects.every((rect) => rect.left >= 0 && rect.right <= 320),
        };
      });
    assert.ok(
      shortcuts.inBounds &&
        (locale === "zh-TW" ? shortcuts.rows === 1 : shortcuts.rows <= 2),
      `list shortcuts fit cleanly at 320 px and 150% text (${locale}): ${
        JSON.stringify(shortcuts)
      }`,
    );
    assert.deepEqual(
      await overflow(),
      [],
      `chat list tools expanded (${locale})`,
    );
    await page.locator("#switcher-open").tap();
    await page.locator("#switcher[open]").waitFor();
    assert.deepEqual(await overflow(), [], `switcher (${locale})`);
    await page.keyboard.press("Escape");
    await page.locator("#switcher").waitFor({ state: "hidden" });
    await page.locator("#message-search-open").tap();
    await page.locator("#message-search[open]").waitFor();
    assert.deepEqual(await overflow(), [], `message-search (${locale})`);
    await page.keyboard.press("Escape");
    await page.locator("#message-search").waitFor({ state: "hidden" });
    await page.locator("#mobile-search-toggle").tap();
    assert.equal(await page.locator("#sidebar-tools").isVisible(), false);
    await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
    await page.locator("article.message-row").first().waitFor();
    assert.deepEqual(await overflow(), [], `chat (${locale})`);
    await page.locator("#back").click();
    await page.locator("#settings-open").click();
    await page.locator("#settings").waitFor();
    assert.deepEqual(await overflow(), [], `settings (${locale})`);
    for (const group of ["#text-sizes", "#message-text-sizes"]) {
      assert.equal(
        await page.locator(`${group} input:checked`).inputValue(),
        "150",
      );
    }
    assert.equal(
      await page.getByRole("group", { name: textSizesLabel, exact: true })
        .count(),
      1,
    );
    assert.equal(
      await page.getByRole("group", { name: messageSizesLabel, exact: true })
        .count(),
      1,
    );
    if (locale === "zh-TW") {
      h.step("legacy text size preserves both saved sizes at 320 px");
    }
    for (
      const [
        textSize,
        messageTextSize,
        bubbleSize,
        composerSize,
        previewSize,
        nameSize,
        headingSize,
      ] of [
        [85, 150, "21px", "21px", "21px", "24px", "27px"],
        [150, 85, "11.9px", "16px", "11.9px", "13.6px", "15.3px"],
      ]
    ) {
      await page.locator(`#text-sizes input[value="${textSize}"]`).check();
      await page.locator(
        `#message-text-sizes input[value="${messageTextSize}"]`,
      )
        .check();
      assert.deepEqual(
        await overflow(),
        [],
        `settings ${textSize}/${messageTextSize} (${locale})`,
      );
      assert.deepEqual(
        await page.evaluate(() => JSON.parse(localStorage["enil.settings"])),
        { theme: "gruvbox", textSize, messageTextSize, sound: false },
      );
      await page.keyboard.press("Escape");
      assert.deepEqual(
        await overflow(),
        [],
        `chat list ${textSize}/${messageTextSize} (${locale})`,
      );
      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      await page.locator("article.message-row").first().waitFor();
      assert.deepEqual(
        await page.evaluate(() => [
          getComputedStyle(document.querySelector(".bubble")).fontSize,
          getComputedStyle(document.querySelector("#message-input")).fontSize,
          getComputedStyle(document.querySelector(".row-preview")).fontSize,
          getComputedStyle(document.querySelector(".row-name")).fontSize,
          getComputedStyle(document.querySelector("#active-name")).fontSize,
        ]).then((sizes) => sizes.map(roundedFontSize)),
        [bubbleSize, composerSize, previewSize, nameSize, headingSize],
      );
      assert.deepEqual(
        await overflow(),
        [],
        `chat ${textSize}/${messageTextSize} (${locale})`,
      );
      await page.locator("#back").click();
      await page.locator("#settings-open").click();
    }
    if (locale === "zh-TW") {
      h.step(
        "independent sizes at 320 px avoid overflow and keep the mobile input minimum",
      );
    } else {
      h.step("narrow-en-US-dialogs-and-messages-320-150");
    }
    await context.close();
  }
}

// Dragging the sidebar edge or its arrow keys sets a saved width that survives
// a reload and a later settings change; a double-click restores 350 px.
async function sidebarResize(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  });
  try {
    const page = await context.newPage();
    await h.signIn(page);
    const width = () =>
      page.locator("#sidebar").evaluate((node) =>
        Math.round(node.getBoundingClientRect().width)
      );
    assert.equal(await width(), 350);
    const handle = page.getByRole("separator", { name: "Resize chat list" });
    const box = await handle.boundingBox();
    assert.ok(box);
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + 150, y, { steps: 5 });
    await page.mouse.up();
    const dragged = await width();
    assert.ok(Math.abs(dragged - 500) <= 4, `dragged to ${dragged}`);
    // Never wider than leaves 360 px for the conversation.
    await page.mouse.move(box.x + box.width / 2 + 150, y);
    await page.mouse.down();
    await page.mouse.move(1270, y, { steps: 5 });
    await page.mouse.up();
    assert.equal(await width(), 1280 - 360);
    await handle.focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(await width(), 1280 - 360 - 16);
    assert.equal(await handle.getAttribute("aria-valuenow"), "904");
    // Another setting saved afterwards keeps the width.
    await page.locator("#settings-open").click();
    await page.getByRole("dialog", { name: "Settings" }).waitFor();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Escape");
    await page.reload();
    await page.locator("#workspace").waitFor();
    assert.equal(await width(), 904);
    await handle.dblclick();
    assert.equal(await width(), 350);
    await page.reload();
    await page.locator("#workspace").waitFor();
    assert.equal(await width(), 350);
    // Phones keep the full-width list and no handle.
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await handle.isVisible(), false);
    assert.equal(await width(), 390);
    h.step("sidebar width drags, steps by keyboard, persists and resets");
  } finally {
    await context.close();
  }
}
