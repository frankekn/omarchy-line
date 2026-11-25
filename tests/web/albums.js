// LINE chat album notifications, viewer grid, detail navigation, and chat options entry.
import { assert, tapSocket } from "./harness.js";

const CHAT = "cstub-family";

export async function albums(h) {
  const previewPath = `${h.stateDir}/media/stub-shot1.png`;
  const english = false;
  const context = await h.context({ locale: "zh-TW" });
  const page = await context.newPage();
  const histories = new Set();
  await tapSocket(page, {
    client(frame, { socket }) {
      if (frame.cmd === "history" && frame.chat === CHAT && !frame.before) {
        histories.add(frame.id);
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
}
