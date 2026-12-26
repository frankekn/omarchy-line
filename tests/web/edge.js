// Push ordering, failures, login states and reconnect backoff.
import { assert, CHAT, KEY, tapSocket, until } from "./harness.js";
import { Buffer } from "node:buffer";

export async function edge(h) {
  const context = await h.context({ locale: "en-US", colorScheme: "dark" });
  const page = await context.newPage();
  let observedBoot = "";
  let failFile = true;
  const filePaths = [];
  let ringingCall = null;
  let suppressServerState = false;
  const tap = await tapSocket(page, {
    client(frame, channel) {
      if (frame.cmd === "sendFile") {
        filePaths.push(frame.path);
        if (failFile) {
          failFile = false;
          channel.socket.send(
            JSON.stringify({ id: frame.id, ok: false, error: "test refusal" }),
          );
          return false;
        }
      }
      return true;
    },
    server(frame) {
      if (frame.web === "state") {
        observedBoot = String(frame.state.bootId || "");
        if (suppressServerState) return false;
      }
      // The stub keeps writing state; a ringing call must ride every frame.
      if (ringingCall && frame.state) frame.state.call = ringingCall;
      return true;
    },
  });
  await h.signIn(page);
  assert.equal(
    await page.getByLabel("Search chats").getAttribute("placeholder"),
    "Search chats",
  );
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
  const state = await h.state();
  await until(() => observedBoot === state.bootId, "current state boot ID");
  const chat = state.chats.find((row) => row.mid === CHAT);
  tap.socket.send(JSON.stringify({
    chat: { ...chat, name: "Pushed chat row" },
    chatsRevision: state.chatsRevision + 100,
    boot: state.bootId,
  }));
  tap.socket.send(JSON.stringify({
    web: "state",
    state: {
      ...state,
      chatList: { complete: false },
      chatsRevision: state.chatsRevision,
    },
  }));
  await page.getByRole("button", { name: /Pushed chat row/ }).waitFor();
  assert.equal(await page.locator("#list-warning").isVisible(), false);
  h.step("chat-revision-watermark");
  let seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) + 1;
  const message = {
    id: "ui-edge-message",
    chat: CHAT,
    from: "u-other",
    fromName: "Other",
    text: "Push once",
    time: Date.now(),
    contentType: "NONE",
    hasMedia: false,
    unsent: false,
    decryptFailed: false,
    mediaState: "ok",
  };
  const event = {
    seq: seq++,
    at: Date.now(),
    kind: "message",
    chat: CHAT,
    message,
  };
  tap.socket.send(JSON.stringify({ event, boot: state.bootId }));
  tap.socket.send(
    JSON.stringify({
      web: "events",
      events: { bootId: state.bootId, events: [event] },
    }),
  );
  const log = page.getByRole("log");
  await log.getByText("Push once", { exact: true }).waitFor();
  assert.equal(await log.getByText("Push once", { exact: true }).count(), 1);
  tap.socket.send(JSON.stringify({
    event: {
      seq: seq++,
      at: Date.now(),
      kind: "edit",
      chat: CHAT,
      message: { ...message, text: "Edited safely" },
    },
    boot: state.bootId,
  }));
  await log.getByText("Edited safely", { exact: true }).waitFor();
  tap.socket.send(JSON.stringify({
    event: {
      seq: seq++,
      at: Date.now(),
      kind: "reaction",
      chat: CHAT,
      messageId: message.id,
      reactions: [{ type: "LOVE", count: 2, mine: false }],
    },
    boot: state.bootId,
  }));
  const row = page.locator('article[data-message-id="ui-edge-message"]');
  await row.getByRole("button", { name: /^Love 2,/ }).waitFor();
  tap.socket.send(JSON.stringify({
    event: {
      seq: seq++,
      at: Date.now(),
      kind: "unsend",
      chat: CHAT,
      messageId: message.id,
    },
    boot: state.bootId,
  }));
  await row.getByText("Message unsent").waitFor();
  h.step("push-ring-dedup-edit-reaction-unsend");

  await page.reload();
  await page.locator("#connection.connected").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await log.getByText("晚上回來吃飯嗎？").waitFor();
  const fileName = `retry-${Date.now()}.png`;
  await page.locator("#file-input").setInputFiles({
    name: fileName,
    mimeType: "image/png",
    buffer: Buffer.from(
      await Deno.readFile(`${h.stateDir}/media/stub-shot1.png`),
    ),
  });
  const pending = page.locator("article.message-row.own").filter({
    has: page.locator("img.media-image"),
  }).last();
  await pending.getByRole("button", { name: "Retry" }).click();
  await pending.getByRole("button", { name: "Message actions" }).waitFor();
  assert.equal(filePaths.length, 2);
  assert.notEqual(filePaths[0], filePaths[1]);
  h.step("upload-retry-fresh-copy");
  // A ringing call shows over the list, opens its chat, and goes with `call`.
  ringingCall = { chat: "ustub-alice", at: Date.now() };
  tap.socket.send(JSON.stringify({
    web: "state",
    state: { ...state, call: ringingCall },
  }));
  const ringing = page.getByRole("button", { name: "STUB Alice is calling" });
  await ringing.click();
  await until(
    async () =>
      (await page.locator("#active-name").textContent()) === "STUB Alice",
    "the caller's chat open",
  );
  ringingCall = null;
  tap.socket.send(JSON.stringify({ web: "state", state }));
  await ringing.waitFor({ state: "detached" });
  h.step("incoming-call-notice");
  suppressServerState = true;
  tap.socket.send(JSON.stringify({
    web: "state",
    ageMs: 181000,
    state: {
      ...state,
      link: { push: "down", reason: "restricted", code: "BANNED" },
      refresh: { failures: 2 },
      updatedAt: Date.now() - 181000,
    },
  }));
  await page.getByText(/account is restricted/).waitFor();
  const notices = await page.locator("#notices").textContent();
  assert.equal(notices.includes("chat list may be stale"), false);
  assert.equal(notices.includes("Can't reach enil"), false);
  await page.locator("#connection-pill:not([hidden])").waitFor();
  const pillRestricted = await page.locator("#connection-pill-text")
    .textContent();
  assert.ok(pillRestricted.includes("Can't reach enil"));
  tap.socket.send(JSON.stringify({
    web: "state",
    state: {
      ...state,
      link: { push: "ok" },
      refresh: { failures: 2 },
      updatedAt: Date.now(),
    },
  }));
  await page.locator("#notices").waitFor({ state: "hidden" });
  await until(
    async () =>
      (await page.locator("#connection-pill-text").textContent())
        ?.includes("chat list may be stale"),
    "stale fallback in connection pill",
  );
  h.step("offline-restricted-stale-notices");
  const loginState = (status, fields = {}) =>
    tap.socket.send(JSON.stringify({
      web: "state",
      state: { ...state, me: {}, login: { status, ...fields } },
    }));
  loginState("idle");
  await page.getByRole("button", { name: "Sign in to LINE" }).waitFor();
  loginState("qr", { qrPng: `${h.stateDir}/media/stub-shot1.png` });
  await page.getByAltText("LINE login QR code").waitFor();
  loginState("pin", { pin: "123456" });
  await page.getByText("123456", { exact: true }).waitFor();
  loginState("error", { error: "test error" });
  await page.getByRole("button", { name: "Try again" }).waitFor();
  loginState("ok");
  suppressServerState = false;
  h.step("line-login-states-english");

  const backoff = await context.newPage();
  const attempts = [];
  await backoff.routeWebSocket("**/api/ws", async (socket) => {
    attempts.push(Date.now());
    if (attempts.length <= 3) {
      await socket.close({ code: 4001, reason: "daemon offline" });
    } else socket.connectToServer();
  });
  await backoff.goto(h.base);
  await backoff.locator("#connection.connected").waitFor({ timeout: 20000 });
  assert.equal(attempts.length, 4);
  const intervals = attempts.slice(1).map((time, i) => time - attempts[i]);
  assert.ok(
    intervals[0] >= 900 && intervals[1] >= 1800 && intervals[2] >= 3600,
    `intervals ${intervals}`,
  );
  h.step("reconnect-backoff");

  // A live drop recovers without an online event. Hold the following
  // outage open to test that wake events still skip a pending backoff.
  const quick = await context.newPage();
  const quickAttempts = [];
  let liveRoute;
  await quick.routeWebSocket("**/api/ws", (socket) => {
    quickAttempts.push(Date.now());
    liveRoute = socket;
    socket.connectToServer();
  });
  await quick.goto(h.base);
  await quick.locator("#connection.connected").waitFor();
  const lost = Date.now();
  await liveRoute.close({ code: 4001, reason: "daemon offline" });
  await until(() => quickAttempts.length === 2, "immediate live reconnect");
  await quick.locator("#connection.connected").waitFor();
  const elapsed = Date.now() - lost;
  assert.ok(elapsed < 800, `foreground reconnect took ${elapsed} ms`);
  h.step("reconnect-live-foreground");

  const dropped = Date.now();
  await liveRoute.close({ code: 4001, reason: "second drop" });
  await quick.locator("#connection:not(.connected)").waitFor();
  await quick.evaluate(() => {
    dispatchEvent(new Event("online"));
    dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await quick.locator("#connection.connected").waitFor();
  const recovered = Date.now() - dropped;
  assert.ok(recovered < 800, `reconnect took ${recovered} ms`);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(quickAttempts.length, 3);
  console.log(`  reconnect after online: ${recovered} ms`);
  await quick.close();
  h.step("reconnect-online-skips-backoff");

  // Staged floating pill: brief drops stay hidden (2.5s grace), sustained drops float without layout shift, Retry stays visible, and recovery fades after Back online.
  const pillPage = await context.newPage();
  let pillMode = "live";
  let pillSocket = null;
  let heldRetrySocket = null;
  await pillPage.routeWebSocket("**/api/ws", async (socket) => {
    if (pillMode === "drop") {
      await socket.close({ code: 4001, reason: "offline" });
      return;
    }
    if (pillMode === "hold") {
      heldRetrySocket = socket;
      return;
    }
    pillSocket = socket;
    socket.connectToServer();
  });
  await pillPage.goto(h.base);
  await pillPage.locator("#connection.connected").waitFor();
  await pillPage.locator("#chat-list .chat-row").first().click();
  await pillPage.locator("#messages .message-row").first().waitFor();
  assert.equal(await pillPage.locator("#connection-pill").isHidden(), true);

  const beforeRects = await pillPage.evaluate(() => ({
    listTop: document.getElementById("chat-list").getBoundingClientRect().top,
    messagesTop:
      document.getElementById("messages").getBoundingClientRect().top,
  }));

  // Brief foreground drop recovers before 2.5s without showing the pill.
  await pillSocket.close({ code: 4001, reason: "brief glitch" });
  await pillPage.locator("#connection.connected").waitFor();
  assert.equal(await pillPage.locator("#connection-pill").isHidden(), true);

  // Sustained drop shows floating pill after grace without moving #chat-list or #messages.
  pillMode = "drop";
  await pillSocket.close({ code: 4001, reason: "sustained outage" });
  await pillPage.locator("#connection:not(.connected)").waitFor();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await pillPage.locator("#connection-pill").isHidden(), true);

  await pillPage.locator("#connection-pill:not([hidden])").waitFor({
    timeout: 6000,
  });
  assert.equal(
    await pillPage.locator("#connection-pill-text").textContent(),
    "Reconnecting…",
  );
  assert.equal(
    await pillPage.locator("#connection-pill-action").textContent(),
    "Retry",
  );
  const duringRects = await pillPage.evaluate(() => {
    const pill = document.getElementById("connection-pill")
      .getBoundingClientRect();
    const hdr = document.querySelector("#chat-view .chat-header")
      .getBoundingClientRect();
    return {
      listTop: document.getElementById("chat-list").getBoundingClientRect().top,
      messagesTop:
        document.getElementById("messages").getBoundingClientRect().top,
      clearsHeader: pill.top >= hdr.bottom,
    };
  });
  assert.equal(duringRects.listTop, beforeRects.listTop);
  assert.equal(duringRects.messagesTop, beforeRects.messagesTop);
  assert.equal(duringRects.clearsHeader, true);

  // Clicking Retry keeps the pill visible with disabled Connecting button until connected.
  pillMode = "hold";
  await pillPage.locator("#connection-pill-action").click();
  await until(() => heldRetrySocket !== null, "held manual retry socket");
  assert.equal(await pillPage.locator("#connection-pill").isVisible(), true);
  assert.equal(
    await pillPage.locator("#connection-pill-action").textContent(),
    "Connecting",
  );
  assert.equal(
    await pillPage.locator("#connection-pill-action").isDisabled(),
    true,
  );

  pillMode = "live";
  heldRetrySocket.connectToServer();
  await pillPage.locator("#connection.connected").waitFor();
  await pillPage.getByText("Back online").waitFor({ timeout: 2000 });
  assert.equal(
    await pillPage.locator("#connection-pill-action").isHidden(),
    true,
  );
  await pillPage.locator("#connection-pill").waitFor({
    state: "hidden",
    timeout: 4000,
  });
  await pillPage.close();
  h.step("connection-pill-grace-retry-recovery");

  for (let i = 0; i < 10; i++) {
    const response = await fetch(`${h.base}/?key=wrong-${i}`);
    assert.equal(response.status, 401);
    await response.body?.cancel();
  }
  for (
    const [locale, message, noHistory] of [
      [
        "en-US",
        "Link sign-in is temporarily locked. Enter your web key below.",
      ],
      ["zh-TW", "連結登入暫時被鎖定，請在下方輸入 web key。"],
      [
        "en-US",
        "Link sign-in is temporarily locked. Enter your web key below.",
        true,
      ],
    ]
  ) {
    const blockedContext = await h.context({ locale });
    if (noHistory) {
      await blockedContext.addInitScript(() => {
        History.prototype.replaceState = () => {
          throw new DOMException("unavailable", "SecurityError");
        };
      });
    }
    const blockedPage = await blockedContext.newPage();
    const endExpected429 = h.allowBlockedLink429(blockedPage);
    const response = await blockedPage.goto(`${h.base}/?key=${KEY}`);
    assert.equal(response.status(), 429);
    await blockedPage.locator("#signin-screen").waitFor({ state: "visible" });
    assert.equal(
      await blockedPage.locator("#signin-error").textContent(),
      message,
    );
    assert.equal(await blockedPage.locator("#signin-error").isVisible(), true);
    assert.equal(
      new URL(blockedPage.url()).searchParams.has("key"),
      !!noHistory,
    );
    await blockedPage.getByLabel("Web key").fill(KEY);
    await blockedPage.locator('#signin-form button[type="submit"]').click();
    await blockedPage.locator("#connection.connected").waitFor();
    await blockedPage.waitForLoadState("networkidle");
    endExpected429();
    await blockedContext.close();
  }
  h.step("blocked-link-keeps-manual-signin-available");
  await groupKeyWarning(h);
}

async function groupKeyWarning(h) {
  const expected = {
    "en-US": {
      legacy: "Legacy group key detected",
      mixed: "Two encryption methods",
      missing: "Group key unavailable",
      retry: "Retry",
    },
    "zh-TW": {
      legacy: "偵測到舊版群組金鑰",
      mixed: "同一把群組金鑰出現兩種加密方式",
      missing: "無法取得群組金鑰",
      retry: "重送",
    },
  };
  for (const locale of ["en-US", "zh-TW"]) {
    const copy = expected[locale];
    const context = await h.context({ locale });
    try {
      const page = await context.newPage();
      let observedBoot = "";
      let suppressServerState = false;
      let sendAttempts = 0;
      const tap = await tapSocket(page, {
        client(frame, channel) {
          if (frame.cmd === "send" && frame.text === "Recheck send") {
            sendAttempts++;
            channel.socket.send(JSON.stringify({
              id: frame.id,
              ok: false,
              code: "GROUP_KEY_UNSAFE",
              error: "群組加密金鑰無法安全使用，未送出。請改用官方 LINE 確認。",
            }));
            return false;
          }
          return true;
        },
        server(frame) {
          if (frame.web === "state") {
            observedBoot = String(frame.state.bootId || "");
            if (suppressServerState) return false;
          }
          if (
            suppressServerState && (frame.web === "state-delta" || frame.chat)
          ) {
            return false;
          }
          return true;
        },
      });
      await h.signIn(page);
      const state = await h.state();
      await until(() => observedBoot === state.bootId, "group key boot ID");
      suppressServerState = true;
      let revision = Number(state.chatsRevision || 0);
      const withChats = (mutate, extra = {}) => {
        revision++;
        tap.socket.send(JSON.stringify({
          web: "state",
          state: {
            ...state,
            ...extra,
            chatsRevision: revision,
            chats: state.chats.map((row) => mutate(row)),
          },
        }));
      };
      const warning = page.locator("#group-key-warning");
      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
      assert.equal(await warning.getAttribute("role"), "status");
      assert.equal(await warning.textContent(), "");
      assert.equal(await warning.isVisible(), false);

      withChats((row) =>
        row.mid === CHAT || row.mid === "ustub-alice"
          ? { ...row, groupKeyWarning: "legacy" }
          : row
      );
      await warning.filter({ hasText: copy.legacy }).waitFor();
      assert.equal(await warning.isVisible(), true);
      assert.equal(await page.locator("#message-input").isDisabled(), false);
      assert.equal(await page.locator("#send").isDisabled(), false);

      await page.locator("#message-input").fill("Recheck send");
      await page.locator("#send").click();
      await page.getByRole("button", { name: copy.retry, exact: true })
        .waitFor();
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(sendAttempts, 1);
      assert((await warning.textContent()).includes(copy.legacy));
      assert.equal(await warning.isVisible(), true);

      withChats((row) =>
        row.mid === CHAT
          ? { ...row, groupKeyWarning: "mixed" }
          : row.mid === "ustub-alice"
          ? { ...row, groupKeyWarning: "legacy" }
          : row
      );
      await warning.filter({ hasText: copy.mixed }).waitFor();

      const groupRow = state.chats.find((row) => row.mid === CHAT);
      revision++;
      tap.socket.send(JSON.stringify({
        chat: { ...groupRow, groupKeyWarning: "missing" },
        chatsRevision: revision,
        boot: state.bootId,
      }));
      await warning.filter({ hasText: copy.missing }).waitFor();

      await page.getByRole("button", { name: /STUB 工作 \/ Deploy/ }).click();
      await page.locator("#active-name", { hasText: "STUB 工作 / Deploy" })
        .waitFor();
      assert.equal(await warning.textContent(), "");
      assert.equal(await warning.isVisible(), false);

      await page.getByRole("button", { name: /STUB Alice/ }).click();
      await page.locator("#active-name", { hasText: "STUB Alice" }).waitFor();
      assert.equal(await warning.textContent(), "");
      assert.equal(await warning.isVisible(), false);

      await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
      await warning.filter({ hasText: copy.missing }).waitFor();

      withChats((row) => row);
      await until(
        async () => (await warning.textContent()) === "",
        "warning cleared by updated state",
      );
      assert.equal(await warning.isVisible(), false);

      withChats((row) =>
        row.mid === CHAT ? { ...row, groupKeyWarning: "legacy" } : row
      );
      await warning.filter({ hasText: copy.legacy }).waitFor();
      withChats(
        (row) => row.mid === CHAT ? { ...row, groupKeyWarning: "legacy" } : row,
        { me: { mid: "u-other-account", displayName: "Other" } },
      );
      await page.locator("#account-name").getByText("Other", { exact: true })
        .waitFor();
      assert.equal(await warning.textContent(), "");
      assert.equal(await warning.isVisible(), false);
      h.step(`group-key-warning-${locale}`);
    } finally {
      await context.close();
    }
  }
}
