// Browser E2E coverage for Web Push UI & Top Layer toasts, multi-profile UI,
// mobile pull-to-sync, real IME composition guards, and Service Worker offline.
import { execFileSync } from "node:child_process";
import { assert, KEY, tapSocket, until } from "./harness.js";

function startTlsProxy(upstreamBase, certDir) {
  const upstream = new URL(upstreamBase);
  const upstreamPort = Number(upstream.port);
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
  const keyPath = `${certDir}/push-proxy.key`;
  const certPath = `${certDir}/push-proxy.crt`;
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
  ], { stdio: "ignore" });

  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      cert: Deno.readTextFileSync(certPath),
      key: Deno.readTextFileSync(keyPath),
      onListen() {},
    },
    async (req) => {
      const url = new URL(req.url);
      const upstreamUrl = `${upstreamOrigin}${url.pathname}${url.search}`;
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("accept-encoding");
      if (headers.has("origin")) headers.set("origin", upstreamOrigin);
      const body = req.method === "GET" || req.method === "HEAD"
        ? undefined
        : await req.arrayBuffer();
      const upRes = await fetch(upstreamUrl, {
        method: req.method,
        headers,
        body,
        redirect: "manual",
      });
      const resHeaders = new Headers(upRes.headers);
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
      return new Response(upRes.body, {
        status: upRes.status,
        headers: resHeaders,
      });
    },
  );
  return {
    base: `https://127.0.0.1:${server.addr.port}`,
    close: () => server.shutdown(),
  };
}

async function pushUiAndToast(h) {
  const proxy = await startTlsProxy(h.base, h.stateDir);
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
    ignoreHTTPSErrors: true,
  });
  try {
    await context.addInitScript(() => {
      let currentSub = null;
      const pushManager = {
        async getSubscription() {
          return currentSub;
        },
        async subscribe(options) {
          currentSub = {
            endpoint: "https://push.example/sub/test-1",
            options: { applicationServerKey: options?.applicationServerKey },
            toJSON() {
              return {
                endpoint: this.endpoint,
                keys: { p256dh: "k-p256dh", auth: "k-auth" },
              };
            },
            async unsubscribe() {
              currentSub = null;
              return true;
            },
          };
          return currentSub;
        },
      };
      const reg = { pushManager };
      Object.defineProperty(globalThis, "Notification", {
        configurable: true,
        value: {
          permission: "granted",
          requestPermission: async () => "granted",
        },
      });
      Object.defineProperty(globalThis, "PushManager", {
        configurable: true,
        value: function PushManager() {},
      });
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: {
          controller: null,
          register: async () => reg,
          getRegistration: async () => reg,
          addEventListener: () => {},
          removeEventListener: () => {},
          ready: Promise.resolve(reg),
        },
      });
    });

    const requests = { subscribe: [], unsubscribe: [], test: 0 };
    await context.route(`${proxy.base}/api/push/**`, async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname === "/api/push/key") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            publicKey:
              "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
          }),
        });
        return;
      }
      if (pathname === "/api/push/status") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ subscribed: false, hidePreview: false }),
        });
        return;
      }
      if (pathname === "/api/push/subscribe") {
        requests.subscribe.push(JSON.parse(req.postData() || "{}"));
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      if (pathname === "/api/push/unsubscribe") {
        requests.unsubscribe.push(JSON.parse(req.postData() || "{}"));
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      if (pathname === "/api/push/test") {
        requests.test++;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, sent: 1 }),
        });
        return;
      }
      await route.continue();
    });

    const state = await h.state();
    await context.routeWebSocket("**/api/ws", (socket) => {
      socket.send(JSON.stringify({ web: "state", state }));
      socket.onMessage((raw) => {
        try {
          const frame = JSON.parse(String(raw));
          if (frame?.id) {
            socket.send(JSON.stringify({ id: frame.id, ok: true, data: {} }));
          }
        } catch { /* ignore non-JSON test frames */ }
      });
    });

    const page = await context.newPage();
    await page.goto(proxy.base, { waitUntil: "domcontentloaded" });
    await page.getByLabel("Web key").fill(KEY);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("#connection.connected").waitFor();

    await page.locator("#settings-open").click();
    await page.locator("#settings[open]").waitFor();
    await page.locator("#push-settings:not([hidden])").waitFor();

    await page.locator("#push-toggle").check();
    await until(() => requests.subscribe.length === 1, "push subscribe");
    await page.locator("#toast:popover-open").waitFor();
    assert.deepEqual(
      await page.locator("#toast").evaluate((el) => ({
        success: el.classList.contains("success"),
        role: el.getAttribute("role"),
        popoverOpen: el.matches(":popover-open"),
      })),
      { success: true, role: "status", popoverOpen: true },
    );
    // Outside the modal the toast would be inert and never announced.
    assert.equal(await page.locator("#settings > #toast").count(), 1);

    await page.locator("#push-test").click();
    await until(() => requests.test === 1, "push test");
    await page.locator("#toast:popover-open").waitFor();
    assert.equal(await page.locator("#toast").getAttribute("role"), "status");

    await page.locator("#push-hide-preview").check();
    await until(
      () =>
        requests.subscribe.length === 2 &&
        requests.subscribe[1].hidePreview === true,
      "push hidePreview update",
    );

    await page.locator("#push-toggle").uncheck();
    await until(() => requests.unsubscribe.length === 1, "push unsubscribe");
    await page.locator("#toast:popover-open").waitFor();
    assert.equal(await page.locator("#toast").getAttribute("role"), "status");
    await page.locator("#settings-close").click();
    await page.locator("#app > #toast:popover-open").waitFor();
    await context.close();
    h.step("push-ui-and-toast");
  } finally {
    await proxy.close();
  }
}

async function multiProfileUi(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  });
  await context.route("**/api/profiles", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        profiles: [
          { name: "default", me: { displayName: "Primary" }, unread: 0 },
          { name: "work", me: { displayName: "Work" }, unread: 3 },
        ],
      }),
    }));
  const page = await context.newPage();
  await h.signIn(page);

  await page.locator("#profile-switcher-open").click();
  await page.locator("#profile-switcher[open]").waitFor();
  const quickDefault = page.locator("#quick-profile-list")
    .getByRole("button", { name: "default (Primary)", exact: true });
  await quickDefault.waitFor();
  assert.equal(await quickDefault.getAttribute("aria-current"), "page");
  await page.locator("#quick-profile-list")
    .getByRole("button", { name: "work (Work) [3]", exact: true })
    .waitFor();

  await page.keyboard.press("Escape");
  await page.locator("#profile-switcher").waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "profile-switcher-open",
  );

  await page.locator("#settings-open").click();
  await page.locator("#profile-bar:not([hidden])").waitFor();
  assert.equal(
    await page.locator("#profile-list").getAttribute("role"),
    "group",
  );
  assert.equal(
    await page.locator("#profile-list")
      .getByRole("button", { name: "default (Primary)", exact: true })
      .getAttribute("aria-current"),
    "page",
  );
  assert.equal(await page.locator("#remove-profile").isHidden(), true);

  await context.route("**/api/agent", (route) =>
    route.fulfill({
      json: {
        agent: {
          url: "https://line.example.com/mcp",
          clientId: "client-1",
          authorizeUrl: "https://example-team.example/authorization",
          tokenUrl: "https://example-team.example/token",
        },
      },
    }));
  const workState = await h.state();
  await context.route("**/p/work/api/**", (route) => {
    const rewritten = route.request().url().replace("/p/work/api/", "/api/");
    return route.continue({ url: rewritten });
  });
  await context.routeWebSocket("**/p/work/api/ws", (socket) => {
    socket.send(JSON.stringify({
      web: "state",
      state: {
        ...workState,
        me: { ...workState.me, displayName: "Work" },
      },
    }));
    socket.onMessage((raw) => {
      try {
        const frame = JSON.parse(String(raw));
        if (frame?.id) {
          socket.send(JSON.stringify({ id: frame.id, ok: true, data: {} }));
        }
      } catch { /* ignore non-JSON test frames */ }
    });
  });

  await page.goto(`${h.base}/?profile=work`, { waitUntil: "domcontentloaded" });
  await page.locator("#connection.connected").waitFor();
  await page.locator("#settings-open").click();
  await page.locator("#profile-bar:not([hidden])").waitFor();
  const activeWork = page.locator("#profile-list")
    .getByRole("button", { name: "work (Work) [3]", exact: true });
  await activeWork.waitFor();
  assert.equal(await activeWork.getAttribute("aria-current"), "page");
  assert.equal(await page.locator("#remove-profile").isVisible(), true);
  assert.equal(
    await page.locator("#remove-profile").evaluate((el) =>
      el.classList.contains("danger-text")
    ),
    true,
  );
  await page.evaluate(() => {
    document.addEventListener("copy", (event) => {
      globalThis.copiedText = event.target.value;
    });
  });
  await page.locator("#agent-connect-copy").click();
  await page.waitForFunction(() => globalThis.copiedText);
  assert.match(
    await page.evaluate(() => globalThis.copiedText),
    /profile: "work"/,
  );

  await Promise.all([
    page.waitForURL(`${h.base}/`),
    page.locator("#profile-list")
      .getByRole("button", { name: "default (Primary)", exact: true })
      .click(),
  ]);
  await page.locator("#connection.connected").waitFor();
  await context.close();
  h.step("multi-profile-ui");
}

async function pullToSync(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const tap = await tapSocket(page);
  await h.signIn(page);
  await page.locator("#chat-list .chat-row").first().waitFor();
  await page.locator("#chat-list").evaluate((el) => el.scrollTop = 0);
  const syncBefore = tap.sent.filter((frame) => frame.cmd === "sync").length;
  const listBox = await page.locator("#chat-list").boundingBox();
  assert.ok(listBox, "chat-list box");
  const x = Math.round(listBox.x + listBox.width / 2);
  const fromY = Math.round(listBox.y + 40);
  const toY = Math.round(listBox.y + 180);

  if (h.browserName === "chromium") {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y: fromY, id: 1 }],
    });
    for (let step = 1; step <= 4; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{
          x,
          y: Math.round(fromY + (toY - fromY) * (step / 4)),
          id: 1,
        }],
      });
    }
    await page.locator("#pull-sync:not([hidden])").waitFor();
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } else {
    await page.locator("#chat-list").evaluate(
      (target, { x, fromY, toY }) => {
        const dispatch = (type, y, hasTouch) => {
          const ev = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, "touches", {
            value: hasTouch ? [{ clientX: x, clientY: y }] : [],
          });
          target.dispatchEvent(ev);
        };
        dispatch("touchstart", fromY, true);
        for (let step = 1; step <= 4; step++) {
          dispatch(
            "touchmove",
            Math.round(fromY + (toY - fromY) * (step / 4)),
            true,
          );
        }
        if (document.getElementById("pull-sync").hidden) {
          throw new Error("#pull-sync remained hidden during pull");
        }
        dispatch("touchend", toY, false);
      },
      { x, fromY, toY },
    );
  }
  await until(
    () => tap.sent.filter((frame) => frame.cmd === "sync").length > syncBefore,
    "pull-to-sync sends sync",
  );
  await context.close();
  h.step("pull-to-sync");
}

async function imeComposition(h) {
  const context = await h.context({
    locale: "zh-TW",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  const sends = [];
  await tapSocket(page, {
    client(frame) {
      if (frame.cmd === "send") sends.push(frame);
      return true;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.locator("article.message-row").first().waitFor();

  const input = page.locator("#message-input");
  await input.focus();
  await input.evaluate((node) => {
    node.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    node.value = "測試中";
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  assert.equal(sends.length, 0, "Enter during IME composition does not send");

  await page.getByRole("button", { name: /STUB Alice/ }).click();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  assert.equal(await input.inputValue(), "測試中");

  await input.focus();
  await input.evaluate((node) => {
    node.dispatchEvent(
      new CompositionEvent("compositionend", { data: "測試中", bubbles: true }),
    );
  });
  await input.press("Enter");
  await until(() => sends.length === 1, "post-IME Enter sends message");
  assert.equal(sends[0].text, "測試中");
  await context.close();
  h.step("ime-composition");
}

async function serviceWorkerOffline(h) {
  if (h.browserName !== "chromium") return;
  const secureBase = h.base.replace("[::ffff:7f00:1]", "127.0.0.1");
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  await page.goto(secureBase, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Web key").fill(KEY);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("#connection.connected").waitFor();

  // app.js auto-registers sw.js only on https:, whereas 127.0.0.1 is a Chromium
  // SecureContext where registering sw.js exercises the real Service Worker.
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  await page.reload({ waitUntil: "load" });
  await page.locator("#connection.connected").waitFor();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    await fetch("/manifest.webmanifest");
  });

  const scriptURL = await page.evaluate(() =>
    navigator.serviceWorker.controller?.scriptURL ?? ""
  );
  assert.ok(scriptURL.endsWith("/sw.js"), `unexpected SW URL: ${scriptURL}`);

  const readCaches = () =>
    page.evaluate(async () => {
      const names = await caches.keys();
      const shellName = names.find((name) => name.startsWith("enil-shell-"));
      const assetsName = names.find((name) => name.startsWith("enil-assets-"));
      const shell = shellName ? await caches.open(shellName) : null;
      const assets = assetsName ? await caches.open(assetsName) : null;
      const shellPaths = shell
        ? (await shell.keys()).map((req) => new URL(req.url).pathname)
        : [];
      const assetPaths = assets
        ? (await assets.keys()).map((req) => new URL(req.url).pathname)
        : [];
      return {
        hasRoot: shellPaths.includes("/"),
        hasManifest: shellPaths.includes("/manifest.webmanifest"),
        hasAssetCss: assetPaths.some((path) => path.endsWith("/app.css")),
      };
    });
  let cachesState;
  await until(async () => {
    cachesState = await readCaches();
    return cachesState.hasRoot && cachesState.hasManifest &&
      cachesState.hasAssetCss;
  }, "/, the manifest and app.css in the SW caches").catch((error) => {
    throw new Error(`${error.message}: ${JSON.stringify(cachesState)}`);
  });

  await context.setOffline(true);
  const offlineResult = await page.evaluate(async () => {
    const res = await fetch("/manifest.webmanifest", { cache: "no-store" });
    const data = await res.json();
    return { status: res.status, name: data.name };
  });
  assert.deepEqual(offlineResult, { status: 200, name: "Line Web" });
  await context.setOffline(false);
  await context.close();
  h.step("service-worker-offline");
}

export async function coverageGaps(h) {
  await pushUiAndToast(h);
  await multiProfileUi(h);
  await pullToSync(h);
  await imeComposition(h);
  await serviceWorkerOffline(h);
}
