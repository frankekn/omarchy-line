// LINE chat album notifications, viewer grid, detail navigation, and chat options entry.
import { assert, tapSocket, until } from "./harness.js";

const CHAT = "cstub-family";

export async function albums(h) {
  const previewPath = `${h.stateDir}/media/stub-shot1.png`;
  const english = false;
  const context = await h.context({ locale: "zh-TW" });
  const page = await context.newPage();
  const histories = new Set();
  let paginateMode = false;
  let photoPaging = false;
  const heldPhotos = [];
  const albumCursors = [];
  await tapSocket(page, {
    client(frame, { socket }) {
      if (frame.cmd === "history" && frame.chat === CHAT && !frame.before) {
        histories.add(frame.id);
      }
      if (photoPaging && frame.cmd === "albumPhotos") {
        const start = frame.cursor ? 40 : 0;
        socket.send(JSON.stringify({
          id: frame.id,
          ok: true,
          data: {
            albumId: frame.albumId,
            photos: Array.from({ length: 40 }, (_, i) => ({
              id: String(start + i),
              oid: `paged-photo-${start + i}`,
              isVideo: false,
            })),
            nextCursor: frame.cursor ? null : "photos-2",
          },
        }));
        return false;
      }
      if (photoPaging && frame.cmd === "albumPhoto") {
        const answer = () =>
          socket.send(JSON.stringify({
            id: frame.id,
            ok: true,
            data: { path: previewPath },
          }));
        if (photoPaging === "held") heldPhotos.push(answer);
        else answer();
        return false;
      }
      if (paginateMode && frame.cmd === "albumsList" && frame.chat === CHAT) {
        const cur = frame.cursor ?? null;
        albumCursors.push(cur);
        if (!cur) {
          socket.send(JSON.stringify({
            id: frame.id,
            ok: true,
            data: { albums: [], hasMore: true, nextCursor: "page-2" },
          }));
        } else if (cur === "page-2") {
          socket.send(JSON.stringify({
            id: frame.id,
            ok: true,
            data: {
              albums: [{
                albumId: "201",
                chatId: CHAT,
                title: "STUB 續載相簿",
                photoCount: 3,
                createTime: 1700000100000,
                updateTime: 1700000200000,
              }],
              hasMore: true,
              nextCursor: "page-3",
            },
          }));
        } else {
          socket.send(JSON.stringify({
            id: frame.id,
            ok: true,
            data: {
              albums: [{
                albumId: "202",
                chatId: CHAT,
                title: "STUB 更早相簿",
                photoCount: 1,
                createTime: 1700000050000,
                updateTime: 1700000050000,
              }],
              hasMore: false,
            },
          }));
        }
        return false;
      }
      if (
        frame.cmd === "preview" && frame.chat === CHAT &&
        frame.messageId === "post-album-preview"
      ) {
        socket.send(JSON.stringify({
          id: frame.id,
          ok: true,
          data: { path: previewPath },
        }));
        return false;
      }
      return true;
    },
    server(frame) {
      if (histories.delete(frame.id) && Array.isArray(frame.data)) {
        frame.data.push({
          id: "post-album-preview",
          chat: CHAT,
          from: "ustub-mom",
          fromName: "STUB 媽",
          text: "新增了 2 個項目到相簿「STUB 家庭出遊」",
          time: Date.now(),
          contentType: "POSTNOTIFICATION",
          decryptFailed: false,
          hasMedia: false,
          unsent: false,
          mediaState: "ok",
          previewable: true,
          postEvent: {
            kind: "album",
            album: "STUB 家庭出遊",
            count: 2,
            albumId: "101",
            url:
              "https://line.me/R/group/home/albums/album?homeId=c1&albumId=101",
          },
        });
      }
      return true;
    },
  });

  await h.signIn(page);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();

  const albumRow = page.locator(
    'article[data-message-id="post-album-preview"]',
  );
  await albumRow.waitFor();
  const previewImg = albumRow.locator("img.media-image");
  await previewImg.waitFor();
  assert.ok(
    (await previewImg.getAttribute("src")).includes("stub-shot1.png"),
  );
  h.step("album-notification-preview");

  await albumRow.getByRole("button", {
    name: english ? "View album" : "瀏覽相簿",
    exact: true,
  }).click();

  const dialog = page.locator("#album-dialog[open]");
  await dialog.waitFor();
  assert.equal(
    await page.locator("#album-dialog-title").textContent(),
    "STUB 家庭出遊",
  );
  const tiles = page.locator("#album-photos .album-tile");
  await tiles.first().waitFor();
  assert.equal(await tiles.count(), 2);
  await tiles.first().locator("img.album-thumb").waitFor();
  h.step("album-photos-grid");

  await tiles.first().click();
  await page.locator("#album-photo-view").waitFor();
  await page.locator("#album-photo-stage img.album-detail-image").waitFor();
  assert.equal(
    await page.locator("#album-photo-counter").textContent(),
    "1 / 2",
  );
  assert.ok(
    (await page.locator("#album-photo-download").getAttribute("href"))
      ?.includes(
        "download=1",
      ),
  );
  await page.locator("#album-photo-next").click();
  assert.equal(
    await page.locator("#album-photo-counter").textContent(),
    "2 / 2",
  );
  await page.keyboard.press("Escape");
  await page.locator("#album-photos").waitFor();
  h.step("album-photo-detail");

  await page.locator("#album-back").click();
  const cards = page.locator("#album-list .album-card");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 2);
  await page.locator("#album-close").click();
  await dialog.waitFor({ state: "hidden" });
  h.step("album-list-and-close");

  await page.locator("#chat-options > summary").click();
  await page.locator("#chat-albums").click();
  await dialog.waitFor();
  await cards.first().waitFor();
  await page.locator("#album-close").click();
  await dialog.waitFor({ state: "hidden" });
  h.step("album-open-from-chat-options");

  paginateMode = true;
  await page.locator("#chat-options > summary").click();
  await page.locator("#chat-albums").click();
  await dialog.waitFor();
  await page.locator("#album-status").waitFor();
  assert.ok(
    (await page.locator("#album-status").textContent())?.includes(
      "目前載入的頁面中沒有這個聊天室的相簿",
    ),
  );
  const listMore = page.locator("#album-list-more");
  await listMore.waitFor({ state: "visible" });
  await listMore.click();
  await page.locator("#album-list .album-card", { hasText: "STUB 續載相簿" })
    .waitFor();
  await listMore.waitFor({ state: "visible" });
  await listMore.click();
  await page.locator("#album-list .album-card", { hasText: "STUB 更早相簿" })
    .waitFor();
  await listMore.waitFor({ state: "hidden" });
  const pagedTitles = await page.locator("#album-list .album-card-title")
    .allTextContents();
  assert.deepEqual(pagedTitles, ["STUB 續載相簿", "STUB 更早相簿"]);
  assert.deepEqual(albumCursors, [null, "page-2", "page-3"]);
  await page.locator("#album-close").click();
  await dialog.waitFor({ state: "hidden" });
  h.step("album-list-pagination");

  // Loading another page must not cancel thumbnails still on their way.
  paginateMode = false;
  photoPaging = "held";
  await page.locator("#chat-options > summary").click();
  await page.locator("#chat-albums").click();
  await cards.first().click();
  await tiles.nth(39).waitFor();
  await until(() => heldPhotos.length > 0, "held thumbnails");
  await page.locator("#album-more").click();
  await tiles.nth(79).waitFor();
  photoPaging = "open";
  for (const answer of heldPhotos.splice(0)) answer();
  await tiles.first().locator("img.album-thumb").waitFor();
  await tiles.nth(3).locator("img.album-thumb").waitFor();
  h.step("album-more-keeps-loading-thumbnails");

  await tiles.nth(60).scrollIntoViewIfNeeded();
  const body = page.locator("#album-dialog .album-body");
  const scrolled = await body.evaluate((node) => node.scrollTop);
  assert.ok(scrolled > 0);
  await tiles.nth(60).click();
  await page.locator("#album-photo-view").waitFor();
  await page.locator("#album-photo-back").click();
  await page.locator("#album-photos").waitFor();
  assert.ok(
    Math.abs(await body.evaluate((node) => node.scrollTop) - scrolled) <= 2,
  );
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset.index),
    "60",
  );
  h.step("album-back-restores-place");
}
