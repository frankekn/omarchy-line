// History pagination, media viewing, paste and drop.
import { Buffer } from "node:buffer";
import { assert, CHAT, tapSocket, until } from "./harness.js";

export async function media(h) {
  for (let i = 0; i < 65; i++) {
    await h.request({
      id: i,
      cmd: "poke",
      chat: CHAT,
      text: `History fixture ${i}`,
    });
  }
  const context = await h.context({
    locale: "en-US",
    colorScheme: "dark",
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const tap = await tapSocket(page);
  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  const log = page.getByRole("log");
  await log.getByText("History fixture 64", { exact: true }).waitFor();
  // All 65 are unread: the first page reaches the first of them.
  assert.ok(
    tap.sent.some((m) =>
      m.cmd === "history" && m.count > 65 && m.markRead === true
    ),
  );
  await log.getByText("History fixture 0", { exact: true }).waitFor();
  h.step("first-page-reaches-the-unread");
  // Now that they are read, the next visit starts with one page.
  await page.locator(".chat-row.active:not(:has(.badge))").waitFor();
  await page.reload();
  await page.locator("#connection.connected").waitFor();
  tap.sent.length = 0;
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await log.getByText("History fixture 64", { exact: true }).waitFor();
  await until(
    () => tap.sent.some((m) => m.cmd === "history" && m.count === 50),
    "one page of history",
  );
  // A reader keeps scrolling up. One bare scroll right after opening is taken
  // for the page's own move to the bottom and asks for nothing.
  await until(async () => {
    await log.evaluate((node) => {
      node.scrollTop = 0;
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    });
    return tap.sent.some((m) => m.cmd === "history" && m.before);
  }, "an older page");
  await log.getByText("History fixture 0", { exact: true }).waitFor();
  h.step("history-pagination");
  const state = await h.state();
  const all = await h.request({
    id: 990,
    cmd: "history",
    chat: CHAT,
    count: 200,
  });
  const picture = all.find((message) => message.id === "cstub-family-m3");
  const seq = Math.max(...state.events.map((event) => event.seq)) + 1;
  tap.socket.send(JSON.stringify({
    event: {
      seq,
      at: Date.now(),
      kind: "edit",
      chat: CHAT,
      message: { ...picture, previewable: true },
    },
    boot: state.bootId,
  }));
  const imageRow = page.locator('article[data-message-id="cstub-family-m3"]');
  await imageRow.waitFor({ state: "attached" });
  await imageRow.scrollIntoViewIfNeeded();
  await imageRow.locator("img.media-image").waitFor();
  await until(
    () =>
      tap.sent.some((m) => m.cmd === "preview" && m.messageId === picture.id),
    "lazy preview request",
  );
  await imageRow.locator("img.media-image").click();
  await page.locator("#lightbox[open]").waitFor();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download original" }).click();
  assert.ok(await downloaded);
  await page.locator("#lightbox-close").click();
  h.step("lazy-preview-lightbox-download");

  const bytes = Array.from(
    await Deno.readFile(`${h.stateDir}/media/stub-shot1.png`),
  );
  const uploads = page.locator("article.message-row.own").filter({
    has: page.locator("img.media-image"),
  });
  const uploaded = await uploads.count();
  await page.getByLabel("Message", { exact: true }).evaluate((node, data) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(
      new File([new Uint8Array(data)], "paste-test.png", { type: "image/png" }),
    );
    node.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: clipboard,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, bytes);
  await until(
    async () => await uploads.count() === uploaded + 1,
    "the pasted picture shows",
  );
  await page.locator("#conversation").evaluate((node, data) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array(data)], "drop-test.png", { type: "image/png" }),
    );
    node.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer: transfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, bytes);
  await until(
    async () => await uploads.count() === uploaded + 2,
    "the dropped picture shows",
  );
  await until(
    () => tap.sent.filter((m) => m.cmd === "sendFile").length >= 2,
    "paste and drop sends",
  );
  assert.ok(tap.sent.filter((m) => m.cmd === "sendFile").length >= 2);
  h.step("paste-drop-upload");

  // Copied cells carry a picture of themselves; only the text is wanted.
  const sendsBefore = tap.sent.filter((m) => m.cmd === "sendFile").length;
  const pastePrevented = await page.getByLabel("Message", { exact: true })
    .evaluate((node, data) => {
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", "A1\tB1");
      clipboard.setData("text/html", "<table><tr><td>A1</td></tr></table>");
      clipboard.items.add(
        new File([new Uint8Array(data)], "cells.png", { type: "image/png" }),
      );
      return !node.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: clipboard,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, bytes);
  assert.equal(pastePrevented, false);
  const strayPrevented = await page.locator("#chat-list").evaluate(
    (node, data) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([new Uint8Array(data)], "stray.png", { type: "image/png" }),
      );
      return ["dragover", "drop"].map((type) =>
        !node.dispatchEvent(
          new DragEvent(type, {
            dataTransfer: transfer,
            bubbles: true,
            cancelable: true,
          }),
        )
      );
    },
    bytes,
  );
  assert.deepEqual(strayPrevented, [true, true]);
  assert.equal(
    await page.locator("article.message-row").filter({
      hasText: /cells\.png|stray\.png/,
    }).count(),
    0,
  );
  assert.equal(
    tap.sent.filter((m) => m.cmd === "sendFile").length,
    sendsBefore,
  );
  h.step("mixed-paste-and-stray-drop-send-nothing");

  // A refused upload keeps the file and sends it on Retry.
  await page.route(
    "**/api/upload?*",
    (route) => route.fulfill({ status: 200, body: "not json" }),
  );
  await page.locator("#file-input").setInputFiles({
    name: "retry-me.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("retry"),
  });
  const failedRow = page.locator("article.message-row").filter({
    hasText: "retry-me.txt",
  });
  await failedRow.getByRole("button", { name: "Retry", exact: true }).waitFor();
  assert.equal(await failedRow.count(), 1);
  await page.unroute("**/api/upload?*");
  await failedRow.getByRole("button", { name: "Retry", exact: true }).click();
  await until(
    () =>
      tap.sent.filter((m) => m.cmd === "sendFile").length === sendsBefore + 1,
    "retried upload",
  );
  await failedRow.getByRole("button", { name: "Retry", exact: true }).waitFor({
    state: "detached",
  });
  assert.equal(await failedRow.count(), 1);
  h.step("failed-upload-keeps-retry");

  await page.getByRole("button", { name: /STUB 工作 \/ Deploy/ }).click();
  const fileRow = log.locator('article[data-message-id="cstub-work-m3"]');
  await fileRow.scrollIntoViewIfNeeded();
  const openLink = fileRow.locator("a.file-open-main");
  const saveLink = fileRow.locator("a.file-save-link");
  await openLink.waitFor();
  assert.equal(await openLink.getAttribute("target"), "_blank");
  assert.equal(await openLink.getAttribute("rel"), "noopener");
  const openHref = await openLink.getAttribute("href");
  assert.ok(openHref && openHref.includes("/api/open?"));
  assert.equal(openHref.includes("download=1"), false);
  assert.equal(await saveLink.getAttribute("download"), "stub-build-log.txt");
  const saveHref = await saveLink.getAttribute("href");
  assert.ok(saveHref && saveHref.includes("&download=1"));

  const openResponse = await page.evaluate(async (href) => {
    const res = await fetch(href, { credentials: "same-origin" });
    return {
      status: res.status,
      contentType: res.headers.get("content-type"),
      contentDisposition: res.headers.get("content-disposition"),
      nosniff: res.headers.get("x-content-type-options"),
    };
  }, openHref);
  assert.equal(openResponse.status, 200);
  assert.ok(openResponse.contentType?.startsWith("text/plain"));
  assert.ok(openResponse.contentDisposition?.startsWith("inline;"));
  assert.equal(openResponse.nosniff, "nosniff");

  const fileDownloaded = page.waitForEvent("download");
  await saveLink.click();
  const savedFile = await fileDownloaded;
  assert.equal(savedFile.suggestedFilename(), "stub-build-log.txt");
  h.step("file-open-and-download");
}
