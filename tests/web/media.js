// History pagination, media viewing, paste, drop and video.
import { Buffer } from "node:buffer";
import { assert, CHAT, tapSocket, until } from "./harness.js";

// One minute of plain blue, 32x24, VP8. Both test browsers ship that codec;
// H.264 is missing from Playwright's Chromium.
const CLIP =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAL5EU2bdLpN" +
  "u4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1Os" +
  "ggLj7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrX" +
  "sYMPQkBNgIRMYXZmV0GETGF2ZkSJiEDtTAAAAAAAFlSua9iuAQAAAAAAAE/XgQFzxYgAAAAA" +
  "AAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhQJUC+QA4JCwgSC6gRiagQJVsIRVuYEB" +
  "Ve6BAOwBAAAAAAAAAgAAElTDZ9Bzc81jwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tM" +
  "YXZjIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDE6MDAuMDAwMDAwMDAwAB9DtnXC54EA" +
  "o72BAACA0AIAnQEqIAAYAAJHCIWFiJmEiAyCAnW6JIBBZWw/BAD++fsD/4yp/xlT/jKn/GVP" +
  "XeDbZbEaM/gAH0O2dbfngicQo7GBAAAAEQIACRAQABgHSAggmfMNAEbBAP7/TRL//Eqn4lU/" +
  "Eqn/xKp/9GHww+GH94QAH0O2dbXngk4go6+BAAAA0QEACRAQABgAHlf0DABBDgD+/00S//xK" +
  "p+JVPxKp/8Sqf/Rh8MPhh/eEAB9DtnW154J1MKOvgQAAANEBAAkQEAAYAB5X9AwAQQ4A/v9N" +
  "Ev/8SqfiVT8Sqf/Eqn/0YfDD4Yf3hAAfQ7Z1teeCnECjr4EAAADRAQAJEBAAGAAeV/QMAEEO" +
  "AP7/TRL//Eqn4lU/Eqn/xKp/9GHww+GH94QAH0O2dbXngsNQo6+BAAAA0QEACRAQABgAHlf0" +
  "DABBDgD+/00S//xKp+JVPxKp/8Sqf/Rh8MPhh/eEABxTu2uRu4+zgQC3iveBAfGCAXjwgQM=";

/** Pastes into the message field, or drops on the conversation or dialog. */
function give(page, how, selector, bytes, name, type = "image/png") {
  return page.locator(selector).evaluate(
    (node, { how, bytes, name, type }) => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(bytes)], name, { type }));
      const init = { bubbles: true, cancelable: true };
      node.dispatchEvent(
        how === "paste"
          ? new ClipboardEvent("paste", { ...init, clipboardData: data })
          : new DragEvent("drop", { ...init, dataTransfer: data }),
      );
    },
    { how, bytes, name, type },
  );
}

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
  let uploadRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/upload") uploadRequests++;
  });
  const dialog = page.locator("#send-files");
  const sendButton = dialog.getByRole("button", { name: "Send", exact: true });
  const files = dialog.locator(".send-file");
  const field = page.getByLabel("Message", { exact: true });
  const focused = (locator) =>
    locator.evaluate((node) => node === document.activeElement);
  // The names of the pictures that still hold their memory.
  await page.evaluate(() => {
    const live = globalThis.__liveUrls = new Map();
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    URL.createObjectURL = (blob) => {
      const url = create.call(URL, blob);
      live.set(url, blob.name);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      live.delete(url);
      revoke.call(URL, url);
    };
  });
  const liveUrls = (name) =>
    page.evaluate(
      (name) =>
        [...globalThis.__liveUrls.values()].filter((n) => n === name).length,
      name,
    );

  // A pasted screenshot waits, with its picture and the chat's name.
  await give(page, "paste", "#message-input", bytes, "paste-test.png");
  await sendButton.waitFor();
  assert.match(
    await dialog.getByRole("heading").textContent(),
    /STUB 家庭群組/,
  );
  await dialog.getByRole("img", { name: "paste-test.png" }).waitFor();
  assert.equal(await focused(sendButton), true);
  // A drop while it is open joins it; a file shows its name and size.
  await give(page, "drop", "#send-files", [1, 2, 3], "notes.bin", "");
  await files.filter({ hasText: "notes.bin" }).getByText("3 B").waitFor();
  assert.equal(await files.count(), 2);
  await dialog.getByRole("button", { name: "Remove notes.bin" }).click();
  await until(async () => await files.count() === 1, "one file left");
  assert.equal(uploadRequests, 0);
  assert.equal(await focused(sendButton), true);
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  await until(
    async () => await uploads.count() === uploaded + 1,
    "the pasted picture shows",
  );
  assert.equal(await focused(field), true);
  await give(page, "drop", "#conversation", bytes, "drop-test.png");
  await sendButton.click();
  await until(
    async () => await uploads.count() === uploaded + 2,
    "the dropped picture shows",
  );
  await until(
    () => tap.sent.filter((m) => m.cmd === "sendFile").length === 2,
    "paste and drop sends",
  );
  assert.equal(uploadRequests, 2);
  h.step("paste-drop-confirm-upload");

  // Cancel, Escape and removing the last file all leave nothing behind.
  for (
    const leave of [
      () => dialog.getByRole("button", { name: "Cancel" }).click(),
      () => page.keyboard.press("Escape"),
      () => dialog.getByRole("button", { name: "Remove no.png" }).click(),
    ]
  ) {
    await give(page, "paste", "#message-input", bytes, "no.png");
    await sendButton.waitFor();
    await drawn(dialog);
    assert.equal(await liveUrls("no.png"), 1);
    await leave();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focused(field), true);
    assert.equal(await liveUrls("no.png"), 0);
  }
  assert.equal(await uploads.count(), uploaded + 2);
  assert.equal(uploadRequests, 2);
  h.step("cancelled-files-stay-here");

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
  assert.equal(await dialog.isVisible(), false);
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

  await videos(h, page, tap);
  await accountChange(h, context, bytes);
}

async function videos(h, page, tap) {
  const WORK = "cstub-work";
  const opened = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/open") opened.push(url);
  });
  for (const name of ["clip-a.webm", "clip-b.webm"]) {
    const path = `${h.stateDir}/media/${name}`;
    await Deno.writeFile(path, Buffer.from(CLIP, "base64"));
    await h.request({ id: 995, cmd: "sendFile", chat: WORK, path });
  }
  const row = (name) =>
    page.locator("article.message-row").filter({ hasText: name });
  const play = (locator) => locator.getByRole("button", { name: "Play video" });
  const first = row("clip-a.webm"), second = row("clip-b.webm");
  await play(second).waitFor();
  await play(first).scrollIntoViewIfNeeded();
  // The conversation costs nothing until someone presses play.
  assert.deepEqual(opened, []);
  assert.equal(await page.locator("#messages video").count(), 0);

  const tabs = page.context().pages().length;
  await play(first).click();
  const player = first.locator("video");
  const playing = (locator) =>
    locator.evaluate((node) => !node.paused && node.videoWidth === 32);
  await until(() => playing(player), "the video plays in the conversation");
  assert.equal(page.context().pages().length, tabs);
  assert.equal(await player.getAttribute("playsinline"), "");
  assert.equal(
    await first.locator("a.file-save-link").getAttribute("download"),
    "clip-a.webm",
  );
  h.step("video-plays-in-place");

  // Its row changes while it plays: now cached, and someone reacted.
  const rows = await h.request({
    id: 996,
    cmd: "history",
    chat: WORK,
    count: 50,
  });
  const message = rows.find((item) => item.fileName === "clip-a.webm");
  const state = await h.state();
  // Clear of the stub's own read receipts, which follow a send by seconds.
  let seq = Math.max(...state.events.map((event) => event.seq)) + 1000;
  const push = (event) =>
    tap.socket.send(JSON.stringify({
      event: { seq: seq++, at: Date.now(), chat: WORK, ...event },
      boot: state.bootId,
    }));
  const element = await player.elementHandle();
  push({
    kind: "edit",
    message: {
      ...message,
      mediaCached: true,
      reactions: [{ type: "LOVE", count: 1, mine: false }],
    },
  });
  await first.locator(".reaction-pill").waitFor();
  assert.equal(
    await player.evaluate((node, old) => node === old, element),
    true,
  );
  assert.equal(await playing(player), true);
  h.step("video-survives-updates");

  await play(second).click();
  await until(() => playing(second.locator("video")), "the second video");
  assert.equal(await player.evaluate((node) => node.paused), true);
  h.step("one-video-at-a-time");

  const gone = await second.locator("video").elementHandle();
  const other = rows.find((item) => item.fileName === "clip-b.webm");
  push({ kind: "unsend", messageId: other.id });
  await until(
    () => gone.evaluate((node) => !node.isConnected && node.paused),
    "a recalled video stops",
  );
  h.step("recalled-video-stops");

  // The stub's own recording is plain text, which no browser can play. The
  // first failure could be a passing one, so it leaves the play button.
  const broken = page.locator('article[data-message-id="cstub-work-m4"]');
  await play(broken).click();
  await page.locator("#toast").getByText("Could not load attachment").waitFor();
  assert.equal(await broken.locator("a.file-open-main").count(), 0);
  await play(broken).click();
  await broken.locator("a.file-open-main").waitFor();
  assert.equal(await broken.locator("video").count(), 0);
  await broken.locator("a.file-save-link").waitFor();
  h.step("unplayable-video-becomes-a-card");
}

/** WebKit reports a picture whose URL is released while it still loads. */
const drawn = (dialog) =>
  until(
    () =>
      dialog.locator(".send-file img").evaluate((image) =>
        image.complete && image.naturalWidth > 0
      ),
    "the picture in the dialog",
  );

// Files chosen for one account must not go out from the next.
async function accountChange(h, context, bytes) {
  const page = await context.newPage();
  const tap = await tapSocket(page);
  let uploadRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/upload") uploadRequests++;
  });
  await page.goto(h.base, { waitUntil: "domcontentloaded" });
  await page.locator("#connection.connected").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.locator("#chat-view").waitFor();
  await give(page, "drop", "#conversation", bytes, "account.png");
  const dialog = page.locator("#send-files");
  await drawn(dialog);
  const state = await h.state();
  tap.socket.send(JSON.stringify({
    web: "state",
    state: { ...state, me: { mid: "u-other-account", displayName: "Other" } },
  }));
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#account-name").getByText("Other", { exact: true })
    .waitFor();
  assert.equal(await dialog.locator(".send-file").count(), 0);
  assert.equal(uploadRequests, 0);
  assert.equal(tap.sent.some((m) => m.cmd === "sendFile"), false);
  h.step("account-switch-drops-waiting-files");
}
