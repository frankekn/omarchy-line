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

  await context.close();
}
