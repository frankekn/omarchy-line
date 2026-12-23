// Preview eviction must preserve visible media and allow it to reload later.
import { assert, CHAT, tapSocket, until } from "./harness.js";

export async function previewCache(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  // Expose the already retained model in this isolated page only.
  const source = await Deno.readTextFile(
    new URL("../../daemon/web/public/js/app.js", import.meta.url),
  );
  const marker = "model = createModel();";
  assert.ok(source.includes(marker));
  await page.route("**/js/app.js", async (route) => {
    await route.fulfill({
      contentType: "text/javascript",
      body: source.replace(
        marker,
        "model = globalThis.__previewModel = createModel();",
      ),
    });
  });
  const requests = [], histories = [];
  const tap = await tapSocket(page, {
    client(frame) {
      if (frame.cmd === "history" && frame.chat === CHAT) {
        histories.push(frame);
        return false;
      }
      if (frame.cmd === "preview") {
        requests.push(frame);
        return false;
      }
      return true;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await until(() => histories.length === 1, "held preview history");
  const path = `${h.stateDir}/media/stub-shot1.png`;
  await page.evaluate((imagePath) => {
    const cache = globalThis.__previewModel.previews;
    cache.set("visible-preview", imagePath);
    cache.set("old-preview", imagePath);
    for (let i = 0; i < 1998; i++) cache.set(`cached-${i}`, imagePath);
  }, path);
  const now = Date.now();
  const message = (id, time, image = false) => ({
    id,
    chat: CHAT,
    from: "u-preview-peer",
    fromName: "Peer",
    time,
    text: image ? "" : id,
    contentType: image ? "IMAGE" : "NONE",
    hasMedia: image,
    previewable: image,
  });
  const rows = [
    message("old-preview", now - 60000, true),
    ...Array.from(
      { length: 30 },
      (_, i) => message(`spacer-${i}`, now - 50000 + i),
    ),
    message("visible-preview", now - 2000, true),
    message("new-preview", now - 1000, true),
  ];
  tap.socket.send(
    JSON.stringify({ id: histories[0].id, ok: true, data: rows }),
  );
  const visible = page.locator(
    'article[data-message-id="visible-preview"] img.media-image',
  );
  await visible.waitFor();
  await visible.scrollIntoViewIfNeeded();
  const original = await visible.elementHandle();
  await until(
    () => requests.some((request) => request.messageId === "new-preview"),
    "new preview request",
  );
  const newRequest = requests.find((request) =>
    request.messageId === "new-preview"
  );
  tap.socket.send(
    JSON.stringify({ id: newRequest.id, ok: true, data: { path } }),
  );
  await page.locator('article[data-message-id="new-preview"] img.media-image')
    .waitFor();
  let result = await page.evaluate(() => ({
    size: globalThis.__previewModel.previews.size,
    visible: globalThis.__previewModel.previews.has("visible-preview"),
    old: globalThis.__previewModel.previews.has("old-preview"),
  }));
  assert.deepEqual(result, { size: 2000, visible: true, old: false });
  assert.equal(await original.evaluate((node) => node.isConnected), true);
  assert.equal(
    await visible.evaluate((node, old) => node === old, original),
    true,
  );

  await page.evaluate(() => {
    const row = document.querySelector(
      'article[data-message-id="old-preview"]',
    );
    row.scrollIntoView({ block: "center" });
  });
  await until(
    () => requests.some((request) => request.messageId === "old-preview"),
    "evicted preview requested again",
  );
  const oldRequest = requests.find((request) =>
    request.messageId === "old-preview"
  );
  tap.socket.send(
    JSON.stringify({ id: oldRequest.id, ok: true, data: { path } }),
  );
  await page.locator('article[data-message-id="old-preview"] img.media-image')
    .waitFor();
  result = await page.evaluate(() => ({
    size: globalThis.__previewModel.previews.size,
    old: globalThis.__previewModel.previews.has("old-preview"),
  }));
  assert.deepEqual(result, { size: 2000, old: true });
  await context.close();

  // Scrolling above bottom (!following) preserves visual scroll anchor when updatePreviewRow
  // changes a row's height above the viewport (failed 72px -> 240px placeholder on eviction).
  const anchorContext = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 420 },
  });
  const anchorPage = await anchorContext.newPage();
  await anchorPage.route("**/js/app.js", async (route) => {
    await route.fulfill({
      contentType: "text/javascript",
      body: source.replace(
        marker,
        "model = globalThis.__previewModel = createModel();",
      ),
    });
  });
  const anchorRequests = [], anchorHistories = [];
  const anchorTap = await tapSocket(anchorPage, {
    client(frame) {
      if (frame.cmd === "history" && frame.chat === CHAT) {
        anchorHistories.push(frame);
        return false;
      }
      if (frame.cmd === "preview") {
        anchorRequests.push(frame);
        return false;
      }
      return true;
    },
  });
  await h.signIn(anchorPage);
  await anchorPage.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await until(() => anchorHistories.length === 1, "held anchor history");
  await anchorPage.evaluate((imagePath) => {
    const cache = globalThis.__previewModel.previews;
    cache.set("above-evict", "");
    for (let i = 0; i < 1999; i++) cache.set(`fill-${i}`, imagePath);
  }, path);
  const anchorRows = [
    message("above-evict", now - 90000, true),
    ...Array.from(
      { length: 12 },
      (_, i) => message(`mid-a-${i}`, now - 80000 + i),
    ),
    message("anchor-mid", now - 50000, false),
    ...Array.from(
      { length: 14 },
      (_, i) => message(`mid-b-${i}`, now - 40000 + i),
    ),
    message("evictor-tail", now - 1000, true),
  ];
  anchorTap.socket.send(
    JSON.stringify({ id: anchorHistories[0].id, ok: true, data: anchorRows }),
  );
  await until(
    () => anchorRequests.some((r) => r.messageId === "evictor-tail"),
    "evictor preview requested",
  );
  await anchorPage.locator(
    'article[data-message-id="above-evict"] .media-placeholder.failed',
  ).waitFor({ state: "attached" });
  await anchorPage.evaluate(() =>
    new Promise((resolve) => {
      const list = document.getElementById("messages");
      const mid = document.querySelector(
        'article[data-message-id="anchor-mid"]',
      );
      list.addEventListener("scroll", () => resolve(), { once: true });
      mid.scrollIntoView({ block: "center" });
    })
  );
  const before = await anchorPage.evaluate(() => {
    const list = document.getElementById("messages");
    const mid = document.querySelector('article[data-message-id="anchor-mid"]');
    const above = document.querySelector(
      'article[data-message-id="above-evict"]',
    );
    return {
      followingGap: list.scrollHeight - list.scrollTop - list.clientHeight,
      midTop: mid.getBoundingClientRect().top,
      aboveHeight: above.getBoundingClientRect().height,
    };
  });
  assert.ok(before.followingGap > 50, "must be scrolled above bottom");
  const evictorReq = anchorRequests.find((r) => r.messageId === "evictor-tail");
  anchorTap.socket.send(
    JSON.stringify({ id: evictorReq.id, ok: true, data: { path } }),
  );
  await anchorPage.locator(
    'article[data-message-id="above-evict"] .media-placeholder:not(.failed)',
  ).waitFor({ state: "attached" });
  const after = await anchorPage.evaluate(() => {
    const mid = document.querySelector('article[data-message-id="anchor-mid"]');
    const above = document.querySelector(
      'article[data-message-id="above-evict"]',
    );
    return {
      midTop: mid.getBoundingClientRect().top,
      aboveHeight: above.getBoundingClientRect().height,
    };
  });
  assert.notEqual(
    after.aboveHeight,
    before.aboveHeight,
    "above-viewport row height must change on eviction",
  );
  assert.ok(
    Math.abs(after.midTop - before.midTop) <= 1,
    `scroll anchor jumped by ${after.midTop - before.midTop}px`,
  );
  await anchorContext.close();

  // Disk-swept preview file (404 on cached path) automatically evicts stale cache + mediaPath,
  // requests preview with invalidate=true, and recovers cleanly in DOM.
  const gonePath = `${h.stateDir}/media/swept-preview.png`;
  const recoverContext = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 600 },
  });
  const recoverPage = await recoverContext.newPage();
  const finishMissing = h.allowMissingPreview404(recoverPage, gonePath);
  await recoverPage.route("**/js/app.js", async (route) => {
    await route.fulfill({
      contentType: "text/javascript",
      body: source.replace(
        marker,
        "model = globalThis.__previewModel = createModel();",
      ),
    });
  });
  const recoverRequests = [], recoverHistories = [];
  const recoverTap = await tapSocket(recoverPage, {
    client(frame) {
      if (frame.cmd === "history" && frame.chat === CHAT) {
        recoverHistories.push(frame);
        return false;
      }
      if (frame.cmd === "preview") {
        recoverRequests.push(frame);
        return false;
      }
      return true;
    },
  });
  await h.signIn(recoverPage);
  await recoverPage.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await until(() => recoverHistories.length === 1, "held recover history");
  await recoverPage.evaluate((stale) => {
    globalThis.__previewModel.previews.set("disk-swept", stale);
  }, gonePath);
  recoverTap.socket.send(JSON.stringify({
    id: recoverHistories[0].id,
    ok: true,
    data: [{ ...message("disk-swept", now - 1000, true), mediaPath: gonePath }],
  }));
  await until(
    () =>
      recoverRequests.some((r) =>
        r.messageId === "disk-swept" && r.invalidate === true
      ),
    "invalidated preview retry requested",
  );
  const recoverReq = recoverRequests.find((r) => r.messageId === "disk-swept");
  recoverTap.socket.send(
    JSON.stringify({ id: recoverReq.id, ok: true, data: { path } }),
  );
  const recoveredImg = recoverPage.locator(
    'article[data-message-id="disk-swept"] img.media-image',
  );
  // Its box is on the page before the picture is.
  await recoveredImg.waitFor();
  await until(
    () =>
      recoveredImg.evaluate(
        (img, expected) =>
          img.complete && img.naturalHeight > 0 &&
          img.src.includes(encodeURIComponent(expected)),
        path,
      ),
    "recovered image from the restored path",
  );
  assert.ok(
    finishMissing() >= 1,
    "expected initial 404 from disk-swept preview",
  );
  await recoverContext.close();
  h.step("preview-cache-eviction-and-reload");
}
