// Verify Phase 2 IndexedDB instant hydration after /api/session, FIFO queue,
// and reload degradation of never-dispatched queued drafts in a real browser.
import { assert, CHAT, until } from "./harness.js";

async function waitIndexedDbSeeded(page, chat) {
  await until(async () => {
    return await page.evaluate(async (targetChat) => {
      const dbs = await indexedDB.databases?.().catch(() => []) ?? [];
      if (!dbs.some((d) => d.name === "enil-cache-v1")) return false;
      return await new Promise((resolve) => {
        const req = indexedDB.open("enil-cache-v1", 1);
        req.onerror = () => resolve(false);
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction(
              ["meta", "snapshots", "histories"],
              "readonly",
            );
            const metaReq = tx.objectStore("meta").get("lastAccount:default");
            metaReq.onerror = () => {
              db.close();
              resolve(false);
            };
            metaReq.onsuccess = () => {
              const acct = metaReq.result?.account;
              if (!acct) {
                db.close();
                resolve(false);
                return;
              }
              const hReq = tx.objectStore("histories").get(
                `default\0${acct}\0${targetChat}`,
              );
              hReq.onerror = () => {
                db.close();
                resolve(false);
              };
              hReq.onsuccess = () => {
                const ok = Array.isArray(hReq.result?.messages) &&
                  hReq.result.messages.length > 0;
                db.close();
                resolve(ok);
              };
            };
          } catch {
            db.close();
            resolve(false);
          }
        };
      });
    }, chat);
  }, "IndexedDB snapshot and chat history persistence");
}

// Leave copies of a second account in this profile, as a page that missed
// the switch would, and drop the last-account pointer so the next load has
// nothing to hydrate before live state arrives.
async function seedOtherAccount(page) {
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("enil-cache-v1", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(["meta", "snapshots", "histories"], "readwrite");
    const meta = tx.objectStore("meta");
    meta.delete("lastAccount:default");
    meta.put({
      key: "lru:default\0u-other",
      profile: "default",
      account: "u-other",
      chats: ["c-other"],
    });
    tx.objectStore("snapshots").put({
      key: "default\0u-other",
      profile: "default",
      account: "u-other",
      me: { mid: "u-other" },
      chats: [],
    });
    tx.objectStore("histories").put({
      key: "default\0u-other\0c-other",
      profile: "default",
      account: "u-other",
      chat: "c-other",
      messages: [{ id: "o1", text: "other" }],
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
}

async function inspectCache(page) {
  return await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("enil-cache-v1", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(["meta", "snapshots", "histories"], "readonly");
    const read = (req) =>
      new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const [last, metaKeys, snapKeys, histKeys] = await Promise.all([
      read(tx.objectStore("meta").get("lastAccount:default")),
      read(tx.objectStore("meta").getAllKeys()),
      read(tx.objectStore("snapshots").getAllKeys()),
      read(tx.objectStore("histories").getAllKeys()),
    ]);
    db.close();
    const keys = [...metaKeys, ...snapKeys, ...histKeys].map(String);
    return {
      last: last?.account || "",
      other: keys.filter((k) => k.includes("u-other")).length,
      own: snapKeys.length,
      mediaCleared: globalThis.__mediaCacheDeletes.includes("enil-media-v1"),
    };
  });
}

export async function phase2Cache(h) {
  const context = await h.context({ locale: "en-US" });
  await context.addInitScript(() => {
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.__phase2Metrics = { sessionAt: 0, chatsAt: 0 };
    globalThis.fetch = async (...args) => {
      const res = await origFetch(...args);
      const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
      if (url.endsWith("/api/session") && res.ok) {
        globalThis.__phase2Metrics.sessionAt = performance.now();
        const check = () => {
          const list = document.getElementById("chat-list");
          if (list?.querySelector(".chat-row")) {
            globalThis.__phase2Metrics.chatsAt = performance.now();
            return;
          }
          if (list) {
            const obs = new MutationObserver(() => {
              if (list.querySelector(".chat-row")) {
                if (!globalThis.__phase2Metrics.chatsAt) {
                  globalThis.__phase2Metrics.chatsAt = performance.now();
                }
                obs.disconnect();
              }
            });
            obs.observe(list, { childList: true, subtree: true });
          } else {
            queueMicrotask(check);
          }
        };
        queueMicrotask(check);
      }
      return res;
    };
  });

  const page = await context.newPage();
  let holdStarting = false;
  let heldSocket = null;
  let heldLiveState = null;
  let dropReconnects = false;
  let activeSocket = null;
  const sentFrames = [];
  const historyRequestsDuringHold = [];

  await page.routeWebSocket("**/api/ws", (socket) => {
    if (dropReconnects) {
      socket.close();
      return;
    }
    const isReloadHoldSocket = holdStarting;
    const server = socket.connectToServer();
    activeSocket = socket;
    if (isReloadHoldSocket) heldSocket = socket;
    socket.onMessage((raw) => {
      const frame = JSON.parse(String(raw));
      sentFrames.push(frame);
      if (isReloadHoldSocket && holdStarting && frame.cmd === "history") {
        historyRequestsDuringHold.push(frame);
      }
      server.send(String(raw));
    });
    server.onMessage((raw) => {
      const frame = JSON.parse(String(raw));
      if (isReloadHoldSocket && holdStarting) {
        if (frame.web === "state" && !heldLiveState) {
          heldLiveState = frame;
          return;
        }
        if (frame.web === "state" || frame.web === "state-delta") return;
      }
      socket.send(String(raw));
    });
  });

  // 1. Sign in cleanly and persist snapshot + CHAT history to IndexedDB.
  await h.signIn(page);
  const family = page.getByRole("button", { name: /STUB 家庭群組/ });
  await family.click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
  await waitIndexedDbSeeded(page, CHAT);
  // A browser restart loses the live command. Its persisted 'sending' row
  // must stay visible even if the offline page contains a tentative echo.
  await page.evaluate(async ({ chat, account }) => {
    const requestId = "early-cache-fixture";
    const row = {
      id: "early-id",
      chat,
      from: account,
      text: "provisional",
      time: Date.now(),
      contentType: "NONE",
      requestId,
    };
    localStorage.setItem(
      `enil.web.draft.v2:${account}:${chat}:${requestId}`,
      JSON.stringify({
        ...row,
        id: `pending-${requestId}`,
        pending: true,
        status: "sending",
        cmd: "send",
        payload: { text: row.text },
      }),
    );
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("enil-cache-v1", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("histories", "readwrite"),
      store = tx.objectStore("histories");
    const read = store.get(`default\0${account}\0${chat}`);
    read.onsuccess = () =>
      store.put({ ...read.result, messages: [...read.result.messages, row] });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, { chat: CHAT, account: (await h.state()).me.mid });

  // 2. Reload behind a held "starting" WS frame -> instant hydration after /api/session.
  heldSocket = null;
  heldLiveState = null;
  historyRequestsDuringHold.length = 0;
  holdStarting = true;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".chat-row").first().waitFor({ state: "visible" });
  await page.waitForFunction(() => globalThis.__phase2Metrics?.chatsAt > 0);
  const hydrateMs = await page.evaluate(() =>
    globalThis.__phase2Metrics.chatsAt - globalThis.__phase2Metrics.sessionAt
  );
  console.log(
    `  INFO phase2 hydration after /api/session: ${hydrateMs.toFixed(1)}ms`,
  );
  await until(() => heldLiveState && heldSocket, "held initial live state");
  heldSocket.send(JSON.stringify({
    web: "state",
    state: {
      bootId: heldLiveState.state?.bootId || "boot-hold",
      login: { status: "starting" },
      me: null,
      chats: [],
    },
  }));
  await page.waitForFunction(() =>
    document.querySelectorAll(".chat-row").length > 0 &&
    document.getElementById("workspace")?.hidden === false
  );
  await page.locator("#connection.connected").waitFor();

  // Cached chat list and cached chat history render before live "ok", with 0 history RPCs.
  await family.waitFor({ state: "visible" });
  await family.click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
  assert.equal(historyRequestsDuringHold.length, 0);
  await page.getByRole("log").getByText("Delivery unconfirmed", { exact: true })
    .waitFor({ timeout: 4000 });
  h.step("cached-claim-cannot-hide-reloaded-send");

  // Releasing live "ok" replaces the cached view with live state.
  const afterOkStart = sentFrames.length;
  holdStarting = false;
  const liveUpdated = structuredClone(heldLiveState);
  liveUpdated.state.chats[0].name = "STUB 家庭群組 (LIVE)";
  heldSocket.send(JSON.stringify(liveUpdated));
  await page.getByRole("button", { name: /STUB 家庭群組 \(LIVE\)/ }).waitFor();
  await until(
    () =>
      sentFrames.slice(afterOkStart).some((f) =>
        f.cmd === "history" && f.chat === CHAT
      ),
    "live history RPC after starting -> ok",
  );
  h.step("phase2-session-hydration-before-starting-and-live-replace");

  // 3. Disconnected FIFO queue displays "Queued" with 0 sends, then drains FIFO on reconnect.
  const sendStart = sentFrames.length;
  dropReconnects = true;
  activeSocket.close();
  await page.locator("#connection:not(.connected)").waitFor();
  const input = page.getByLabel("Message", { exact: true });
  await input.fill("queued-1");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await input.fill("queued-2");
  await page.getByRole("button", { name: "Send", exact: true }).click();

  const row1 = page.locator("article.message-row").filter({
    hasText: "queued-1",
  });
  const row2 = page.locator("article.message-row").filter({
    hasText: "queued-2",
  });
  await row1.locator(".message-state", { hasText: "Queued" }).waitFor();
  await row2.locator(".message-state", { hasText: "Queued" }).waitFor();
  assert.equal(
    sentFrames.slice(sendStart).filter((f) => f.cmd === "send").length,
    0,
  );

  // A text taken back while it waits returns to the field and never goes out.
  await input.fill("queued-cancelled");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const cancelled = page.locator("article.message-row").filter({
    hasText: "queued-cancelled",
  });
  await cancelled.getByRole("button", { name: "Cancel", exact: true }).click();
  await cancelled.waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "queued-cancelled");
  await input.fill("");

  dropReconnects = false;
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  await page.locator("#connection.connected").waitFor();
  await until(
    () =>
      sentFrames.slice(sendStart).filter((f) => f.cmd === "send").length >= 2,
    "FIFO queued sends after reconnect",
  );
  const drained = sentFrames.slice(sendStart).filter((f) => f.cmd === "send")
    .map((f) => f.text);
  assert.deepEqual(drained, ["queued-1", "queued-2"]);
  h.step("phase2-disconnected-fifo-queue-and-reconnect-drain");

  // 4. Reloading never-dispatched queued draft renders Failed (not unconfirmed) & retries with 0 dialogs.
  const draftStart = sentFrames.length;
  dropReconnects = true;
  activeSocket.close();
  await page.locator("#connection:not(.connected)").waitFor();
  await input.fill("never-dispatched");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const rowNever = page.locator("article.message-row").filter({
    hasText: "never-dispatched",
  });
  await rowNever.locator(".message-state", { hasText: "Queued" }).waitFor();
  assert.equal(
    sentFrames.slice(draftStart).filter((f) => f.cmd === "send").length,
    0,
  );

  dropReconnects = false;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#connection.connected").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  const rowReloaded = page.locator("article.message-row").filter({
    hasText: "never-dispatched",
  });
  await rowReloaded.locator(".message-state", { hasText: "Failed" }).waitFor();
  assert.equal(
    await rowReloaded.getByText("Delivery unconfirmed").count(),
    0,
  );
  const retrySendStart = sentFrames.length;
  await rowReloaded.getByRole("button", { name: "Retry" }).click();
  await until(
    () =>
      sentFrames.slice(retrySendStart).some((f) =>
        f.cmd === "send" && f.text === "never-dispatched"
      ),
    "reloaded failed draft retry dispatch",
  );
  assert.equal(h.dialogs.length, 0);
  h.step("phase2-reload-queued-degrades-to-failed-no-confirm");

  // 5. Another account's copies left behind are cleared when live state
  // arrives with no cached account to hydrate, and a same-account reload
  // keeps the media cache. The test origin is not a secure context and has
  // no CacheStorage, so a stand-in records which caches the page deletes.
  await context.addInitScript(() => {
    const deleted = [];
    globalThis.__mediaCacheDeletes = deleted;
    globalThis.caches = {
      delete: (name) => {
        deleted.push(String(name));
        return Promise.resolve(true);
      },
    };
  });
  dropReconnects = true;
  activeSocket.close();
  await page.locator("#connection:not(.connected)").waitFor();
  await seedOtherAccount(page);
  dropReconnects = false;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#connection.connected").waitFor();
  await until(async () => {
    const seen = await inspectCache(page);
    return seen.other === 0 && seen.mediaCleared && seen.own > 0 &&
      seen.last && seen.last !== "u-other";
  }, "other account's copies and media cache cleared");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#connection.connected").waitFor();
  await page.locator(".chat-row").first().waitFor({ state: "visible" });
  await page.waitForTimeout(500);
  const kept = await inspectCache(page);
  assert.equal(kept.mediaCleared, false);
  assert.ok(kept.own > 0);
  h.step("phase2-other-account-copies-cleared-on-load");

  await context.close();
}
