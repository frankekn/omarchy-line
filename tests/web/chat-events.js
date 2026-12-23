import { assert, CHAT, tapSocket, until } from "./harness.js";

export async function chatEvents(h) {
  for (const locale of ["en-US", "zh-TW"]) {
    const english = locale === "en-US";
    const context = await h.context({
      locale,
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const histories = new Set();
    const postPreviews = new Set();
    const event = {
      id: "event-announcement",
      chat: CHAT,
      from: "ustub-mom",
      fromName: "Sender",
      text: "Jordan設定了公告",
      contentType: "CHATEVENT",
      chatEvent: { kind: "announcement", actor: "Jordan" },
      time: Date.now(),
    };
    await tapSocket(page, {
      client(frame) {
        if (frame.cmd === "history" && frame.chat === CHAT && !frame.before) {
          histories.add(frame.id);
        }
        if (frame.cmd === "preview" && frame.messageId === "post-note") {
          postPreviews.add(frame.id);
        }
        return true;
      },
      server(frame) {
        // The stub has no post notifications; answer their preview with one
        // of its own thumbnails, as the daemon would after fetching it.
        if (postPreviews.delete(frame.id)) {
          frame.ok = true;
          delete frame.error;
          frame.data = { path: `${h.stateDir}/media/stub-shot1.png` };
        }
        if (histories.delete(frame.id) && Array.isArray(frame.data)) {
          frame.data = [
            event,
            { ...event, id: "event-unknown", chatEvent: undefined, text: "" },
            {
              ...event,
              id: "event-member",
              chatEvent: { kind: "announcement", actor: "" },
            },
            {
              ...event,
              id: "post-album",
              contentType: "POSTNOTIFICATION",
              chatEvent: undefined,
              text: "新增了 12 個項目到相簿「旅行$&」",
              postEvent: {
                kind: "album",
                album: "旅行$&",
                count: 12,
                url: "https://line.me/R/group/home/albums/album?homeId=c1",
              },
            },
            {
              ...event,
              id: "post-album-one",
              contentType: "POSTNOTIFICATION",
              chatEvent: undefined,
              text: "新增了 1 個項目到相簿「家」",
              postEvent: { kind: "album", album: "家", count: 1 },
            },
            {
              ...event,
              id: "post-note",
              contentType: "POSTNOTIFICATION",
              chatEvent: undefined,
              text: "發佈了記事本貼文",
              previewable: true,
              postEvent: {
                kind: "note",
                text: "",
                url:
                  "https://line.me/R/group/home/posts/post?homeId=c1&postId=2",
              },
            },
            {
              ...event,
              id: "post-orphan",
              contentType: "POSTNOTIFICATION",
              chatEvent: undefined,
              text: "",
              previewable: true,
              mediaPath: `${h.stateDir}/media/stub-shot2.png`,
            },
            {
              ...event,
              id: "post-evil",
              contentType: "POSTNOTIFICATION",
              chatEvent: undefined,
              text: "發佈了記事本貼文",
              postEvent: {
                kind: "note",
                text: "",
                url: "https://evil.example/R/x",
              },
            },
            { ...event, id: "event-unsent", unsent: true },
            { ...event, id: "event-encrypted", decryptFailed: true },
          ];
        }
        return true;
      },
    });
    await h.signIn(page);
    await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
    const row = page.locator('[data-message-id="event-announcement"]');
    await row.waitFor();
    assert.equal(
      await row.locator(".message-text").innerText(),
      english ? "Jordan set an announcement" : "Jordan設定了公告",
    );
    assert.equal(await row.locator(".sender, button").count(), 0);
    const unknown = page.locator('[data-message-id="event-unknown"]');
    assert.equal(
      await unknown.locator(".message-text").innerText(),
      english ? "Unsupported chat event" : "尚未支援的聊天室事件",
    );
    const member = page.locator('[data-message-id="event-member"]');
    assert.equal(
      await member.locator(".message-text").innerText(),
      english ? "A member set an announcement" : "成員設定了公告",
    );
    assert.equal(
      await page.locator('[data-message-id="post-album"] .message-text')
        .innerText(),
      english
        ? "Added 12 items to the album “旅行$&”"
        : "新增了 12 個項目到相簿「旅行$&」",
    );
    assert.equal(
      await page.locator('[data-message-id="post-album-one"] .message-text')
        .innerText(),
      english
        ? "Added 1 item to the album “家”"
        : "新增了 1 個項目到相簿「家」",
    );
    assert.equal(
      await page.locator('[data-message-id="post-note"] .message-text')
        .innerText(),
      english ? "Posted a note" : "發佈了記事本貼文",
    );
    const noteLink = page.locator('[data-message-id="post-note"] a.post-link');
    assert.equal(
      await noteLink.innerText(),
      english ? "Open in LINE" : "在 LINE 開啟",
    );
    assert.equal(
      await noteLink.getAttribute("href"),
      "https://line.me/R/group/home/posts/post?homeId=c1&postId=2",
    );
    assert.equal(await noteLink.getAttribute("target"), "_blank");
    assert.equal(await noteLink.getAttribute("rel"), "noopener noreferrer");
    assert.equal(
      await page.locator('[data-message-id="post-album"] a.post-link')
        .getAttribute("href"),
      "https://line.me/R/group/home/albums/album?homeId=c1",
    );
    // The client checks the link again; anything but line.me/R/ is not drawn.
    assert.equal(
      await page.locator('[data-message-id="post-evil"] a.post-link').count(),
      0,
    );
    // The preview arrives and opens in the lightbox like any picture.
    const postImage = page.locator(
      '[data-message-id="post-note"] img.media-image',
    );
    await postImage.waitFor();
    await postImage.click();
    await page.locator("#lightbox[open]").waitFor();
    assert.ok(
      (await page.locator("#lightbox-image").getAttribute("src")).includes(
        "stub-shot1.png",
      ),
    );
    // A post the chat does not draw a picture for is not in the lightbox.
    assert.match(await page.locator("#lightbox-name").innerText(), /1 \/ 1$/);
    await page.locator("#lightbox-close").click();
    // A previewable note post gets a picture slot; an album post does not.
    assert.equal(
      await page.locator(
        '[data-message-id="post-note"] :is(.media-placeholder, img.media-image)',
      ).count(),
      1,
    );
    assert.equal(
      await page.locator(
        '[data-message-id="post-album"] :is(.media-placeholder, img.media-image)',
      ).count(),
      0,
    );
    for (const id of ["event-unsent", "event-encrypted"]) {
      const masked = page.locator(`[data-message-id="${id}"]`);
      assert.equal(
        await masked.locator(".message-text").innerText().then((s) =>
          /Jordan|announcement|公告/.test(s)
        ),
        false,
      );
      assert.equal(
        await masked.evaluate((node) =>
          node.classList.contains("event-notice")
        ),
        false,
      );
    }
    const style = await row.locator(".bubble").evaluate((node) => {
      const s = getComputedStyle(node);
      return { background: s.backgroundColor, fontStyle: s.fontStyle };
    });
    assert.equal(style.background, "rgba(0, 0, 0, 0)");
    assert.equal(style.fontStyle, "normal");
    assert((await row.boundingBox()).height < 50);
    await page.setViewportSize({ width: 320, height: 740 });
    await page.evaluate(() => document.documentElement.style.fontSize = "21px");
    assert(
      await page.evaluate(() =>
        document.documentElement.scrollWidth <= innerWidth
      ),
    );
    const bounds = await row.boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= 320);
    assert.equal(await row.locator("time").count(), 1);
    h.step(`chat-events-${locale}-meaning-mask-and-compact-layout`);
  }
  for (const width of [390, 1280]) {
    await delayedPreview(h, width, true);
    await delayedPreview(h, width, false);
  }
}

async function delayedPreview(h, width, note) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width, height: 800 },
  });
  try {
    const page = await context.newPage();
    const previews = [];
    const time = Date.now() - 60000;
    const rows = Array.from({ length: 50 }, (_, i) => ({
      id: String(720000 + i),
      chat: CHAT,
      from: "ustub-mom",
      fromName: "Test",
      text: `Test row ${i}`,
      contentType: "NONE",
      time: time + i * 1000,
    }));
    const url = "https://line.me/R/group/home/posts/post?homeId=c1&postId=2";
    Object.assign(
      rows[46],
      note
        ? {
          contentType: "POSTNOTIFICATION",
          text: "Posted a note",
          previewable: true,
          postEvent: { kind: "note", text: "", url },
        }
        : {
          contentType: "IMAGE",
          text: "",
          hasMedia: true,
          previewable: true,
          mediaState: "ok",
        },
    );
    const tap = await tapSocket(page, {
      client(frame, connection) {
        if (frame.cmd === "history" && frame.chat === CHAT && !frame.before) {
          connection.socket.send(
            JSON.stringify({ id: frame.id, ok: true, data: rows }),
          );
          return false;
        }
        if (frame.cmd === "preview" && frame.messageId === rows[46].id) {
          previews.push(frame);
          return false;
        }
      },
    });
    await h.signIn(page);
    await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
    await until(() => previews.length, "held preview");
    const settle = () =>
      page.evaluate(() =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          )
        )
      );
    const measure = () =>
      page.evaluate(() => {
        const list = document.querySelector("#messages");
        const top = (id) =>
          document.querySelector(`article[data-message-id="${id}"]`)
            .getBoundingClientRect().top;
        return [
          top(720045),
          top(720046),
          top(720047),
          list.scrollHeight - list.scrollTop - list.clientHeight,
        ];
      });
    await settle();
    const before = await measure();
    tap.socket.send(
      JSON.stringify({ id: previews[0].id, ok: false, error: "縮圖下載失敗" }),
    );
    const row = page.locator('article[data-message-id="720046"]');
    await row.locator(".media-placeholder.failed").waitFor();
    await settle();
    const after = await measure();
    assert.ok(
      after.every((v, i) => Math.abs(v - before[i]) <= 2),
      JSON.stringify({ before, after }),
    );
    if (note) {
      await row.getByText("Note preview unavailable").waitFor();
      assert.equal(await row.locator("a.post-link").getAttribute("href"), url);
    }
    h.step(`stable failed ${note ? "note" : "image"} preview at ${width}px`);
  } finally {
    await context.close();
  }
}
