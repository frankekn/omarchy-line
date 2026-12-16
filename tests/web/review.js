// Regression cases for history races, acknowledged sends and group members.
import { storedDrafts } from "./drafts-fixture.js";
import { assert, CHAT, tapSocket, until } from "./harness.js";

const family = /STUB 家庭群組/;
const pixel = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

async function newPage(h, hooks) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === h.base) return await route.continue();
    await route.fulfill({ status: 200, contentType: "image/png", body: pixel });
  });
  const page = await context.newPage();
  const tap = await tapSocket(page, hooks);
  await h.signIn(page);
  return { context, page, tap, state: await h.state() };
}

const row = (id, text, time) => ({
  id: String(id),
  chat: CHAT,
  from: "u-peer",
  fromName: "Peer",
  text,
  time,
  contentType: "NONE",
  hasMedia: false,
  mediaState: "ok",
});

async function olderEvent(h) {
  let older;
  const now = Date.now();
  const { context, page, tap, state } = await newPage(h, {
    client(frame, channel) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      if (frame.before) older = frame;
      else {
        channel.socket.send(JSON.stringify({
          id: frame.id,
          ok: true,
          data: Array.from(
            { length: 50 },
            (_, i) => row(500 + i, `loaded ${i}`, now - (50 - i) * 1000),
          ),
        }));
      }
      return false;
    },
  });
  await page.getByRole("button", { name: family }).click();
  await page.getByRole("log").getByText("loaded 49", { exact: true }).waitFor();
  const stable = await page.locator('article[data-message-id="549"]')
    .elementHandle();
  await page.getByRole("button", { name: "Load older messages" }).click();
  await until(() => older, "older history request");
  let seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) + 1;
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: { seq: seq++, kind: "unsend", chat: CHAT, messageId: "499" },
  }));
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: {
      seq: seq++,
      kind: "message",
      chat: CHAT,
      message: row("live-marker", "Live while older loads", now + 1000),
    },
  }));
  await page.getByRole("log").getByText("Live while older loads").waitFor();
  tap.socket.send(JSON.stringify({
    id: older.id,
    ok: true,
    data: [row(499, "REVOKED OLD CONTENT", now - 60000)],
  }));
  const revoked = page.locator('article[data-message-id="499"]');
  await revoked.getByText("Message unsent").waitFor();
  assert.equal(await revoked.getByText("REVOKED OLD CONTENT").count(), 0);
  assert.equal(await stable.evaluate((node) => node.isConnected), true);
  await context.close();
  h.step("older-history-event-replay-keeps-keyed-rows");
}

async function olderSuperseded(h) {
  let older, sync, refresh;
  let histories = 0;
  const now = Date.now();
  const { context, page, tap, state } = await newPage(h, {
    client(frame, channel) {
      if (frame.cmd === "sync") {
        sync = frame;
        return false;
      }
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      if (frame.before) older = frame;
      else if (++histories === 1) {
        channel.socket.send(JSON.stringify({
          id: frame.id,
          ok: true,
          data: Array.from(
            { length: 50 },
            (_, i) => row(500 + i, `original ${i}`, now - (50 - i) * 1000),
          ),
        }));
      } else refresh = frame;
      return false;
    },
  });
  await page.getByRole("button", { name: family }).click();
  await page.getByRole("log").getByText("original 49", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Load older messages" }).click();
  await until(() => older, "older request before sync");
  // The history request can reach the stub before the scroll event reveals
  // the button. This receipt scenario needs a reader following the tail.
  await page.locator("#jump-latest").click();
  await page.waitForFunction(() => {
    const list = document.getElementById("messages");
    return list.scrollHeight - list.clientHeight - list.scrollTop <= 2;
  });
  let seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) +
    10000;
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: { seq: seq++, kind: "unsend", chat: CHAT, messageId: "520" },
  }));
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: {
      seq: seq++,
      kind: "message",
      chat: CHAT,
      message: row("before-sync", "Before sync", now + 1000),
    },
  }));
  await page.getByText("Before sync", { exact: true }).waitFor();
  await page.locator('article[data-message-id="520"]').getByText(
    "Message unsent",
  )
    .waitFor();
  await page.locator("#sync").click();
  await until(() => sync, "sync request");
  tap.socket.send(JSON.stringify({
    id: sync.id,
    ok: true,
    data: { at: Date.now() },
  }));
  await until(() => refresh, "replacement history");
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: {
      seq: seq++,
      kind: "message",
      chat: CHAT,
      message: row("during-sync", "During sync", now + 2000),
    },
  }));
  tap.socket.send(JSON.stringify({
    id: refresh.id,
    ok: true,
    data: [row(520, "original 20", now - 30000)],
  }));
  await page.getByText("During sync", { exact: true }).waitFor();
  await page.locator('article[data-message-id="520"]').getByText(
    "Message unsent",
  )
    .waitFor();
  assert.equal(await page.getByText("original 20", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Before sync", { exact: true }).count(), 1);
  await until(
    () =>
      tap.sent.some((frame) =>
        frame.cmd === "markRead" &&
        frame.upTo === "during-sync"
      ),
    "buffered message read",
  );
  for (const id of ["before-sync", "during-sync"]) {
    assert.equal(
      tap.sent.filter((frame) => frame.cmd === "markRead" && frame.upTo === id)
        .length,
      1,
    );
  }
  tap.socket.send(JSON.stringify({
    id: older.id,
    ok: true,
    data: [row(499, "Stale older response", now - 60000)],
  }));
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: {
      seq: seq++,
      kind: "message",
      chat: CHAT,
      message: row("older-barrier", "Older response barrier", now + 3000),
    },
  }));
  await page.getByText("Older response barrier", { exact: true }).waitFor();
  assert.equal(await page.getByText("Stale older response").count(), 0);
  await context.close();
  h.step("sync-supersedes-older-preserves-events");
}

async function unreadSyncSupersession(h) {
  const context = await h.context({ locale: "en-US" });
  const page = await context.newPage();
  const histories = [], syncs = [];
  const tap = await tapSocket(page, {
    client(frame) {
      if (frame.cmd === "history" && frame.chat === CHAT) {
        histories.push(frame);
        return false;
      }
      if (frame.cmd === "sync") {
        syncs.push(frame);
        return false;
      }
      return true;
    },
    server(frame) {
      if (frame.web === "state") {
        frame.state.chats = frame.state.chats.map((row) =>
          row.mid === CHAT ? { ...row, unread: 2 } : row
        );
      }
      return true;
    },
  });
  await h.signIn(page);
  const state = await h.state();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await until(() => histories.length === 1, "opening history");
  const now = Date.now() - 10000;
  const message = (id, offset) => ({
    id,
    chat: CHAT,
    from: "u-other",
    fromName: "Peer",
    text: id,
    time: now + offset,
    contentType: "NONE",
    hasMedia: false,
    mediaState: "ok",
  });
  const first = message("during-opening", 3000);
  const second = message("during-replacement", 4000);
  let seq = 999999;
  const push = (row) =>
    tap.socket.send(JSON.stringify({
      event: { seq: seq++, kind: "message", chat: CHAT, message: row },
      boot: state.bootId,
    }));
  push(first);
  await page.locator("#sync").click();
  await until(() => syncs.length === 1, "sync during opening history");
  tap.socket.send(JSON.stringify({
    id: syncs[0].id,
    ok: true,
    data: { at: Date.now() },
  }));
  await until(() => histories.length === 2, "replacement opening history");
  push(second);
  tap.socket.send(JSON.stringify({
    id: histories[1].id,
    ok: true,
    data: [
      message("read-before", 0),
      message("unread-first", 1000),
      message("unread-last", 2000),
      first,
      second,
    ],
  }));
  await page.getByText("during-replacement", { exact: true }).waitFor();
  assert.equal(
    await page.locator(".unread-divider").evaluate((node) =>
      node.nextElementSibling?.dataset.messageId
    ),
    "unread-first",
  );
  await until(
    () =>
      tap.sent.some((frame) =>
        frame.cmd === "markRead" && frame.upTo === second.id
      ),
    "replacement message read",
  );
  for (const row of [first, second]) {
    assert.equal(
      tap.sent.filter((frame) =>
        frame.cmd === "markRead" && frame.upTo === row.id
      ).length,
      1,
    );
  }
  tap.socket.send(JSON.stringify({
    id: histories[0].id,
    ok: true,
    data: [message("stale-history", 0)],
  }));
  push(message("stale-response-barrier", 5000));
  await page.getByText("stale-response-barrier", { exact: true }).waitFor();
  assert.equal(
    await page.getByText("stale-history", { exact: true }).count(),
    0,
  );
  assert.equal(
    await page.locator(".unread-divider").evaluate((node) =>
      node.nextElementSibling?.dataset.messageId
    ),
    "unread-first",
  );
  await context.close();
  h.step("unread-boundary-sync-supersession");
}

async function acknowledgedSend(h) {
  let sent, historyReply = null;
  const { context, page, tap, state } = await newPage(h, {
    client(frame, channel) {
      if (frame.cmd === "send" && frame.text.startsWith("ACK BEFORE")) {
        sent = frame;
        channel.socket.send(JSON.stringify({ id: frame.id, ok: true }));
        return false;
      }
      if (frame.cmd === "history" && frame.chat === CHAT && historyReply) {
        const data = historyReply;
        historyReply = null;
        channel.socket.send(JSON.stringify({ id: frame.id, ok: true, data }));
        return false;
      }
      return true;
    },
  });
  await page.getByRole("button", { name: family }).click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？", { exact: true })
    .waitFor();
  const stable = await page.locator("#messages article").first()
    .elementHandle();
  await page.getByLabel("Message", { exact: true }).fill("ACK BEFORE ECHO");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await until(() => sent, "acknowledged send");
  await page.getByText("Sent", { exact: true }).waitFor();
  assert.equal(await stable.evaluate((node) => node.isConnected), true);
  assert.equal(
    (await page.evaluate(storedDrafts))["ustub-me-0000"]?.["cstub-family"]
      ?.pending?.length || 0,
    0,
  );
  await page.getByRole("button", { name: /STUB Alice/ }).click();
  historyReply = [];
  await page.getByRole("button", { name: family }).click();
  await until(() => historyReply === null, "stale history response");
  await page.getByText("Sent", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("log").getByText("ACK BEFORE ECHO", {
      exact: true,
    }).count(),
    1,
  );
  const seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) +
    1;
  const delivered = {
    ...row("confirmed-echo", "ACK BEFORE ECHO", Date.now()),
    from: "ustub-me-0000",
    requestId: sent.requestId,
  };
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: { seq, kind: "message", chat: CHAT, message: delivered },
  }));
  await page.locator('article[data-message-id="confirmed-echo"]').waitFor();
  assert.equal(
    await page.locator('article[data-message-id^="pending-"]').count(),
    0,
  );
  assert.equal(
    await page.getByRole("log").getByText("ACK BEFORE ECHO", {
      exact: true,
    }).count(),
    1,
  );

  sent = null;
  await page.getByLabel("Message", { exact: true }).fill("ACK BEFORE HISTORY");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await until(() => sent, "second acknowledged send");
  await page.getByText("Sent", { exact: true }).waitFor();
  await page.getByRole("button", { name: /STUB Alice/ }).click();
  historyReply = [{
    ...row("confirmed-history", "ACK BEFORE HISTORY", Date.now()),
    from: "ustub-me-0000",
    requestId: sent.requestId,
  }];
  await page.getByRole("button", { name: family }).click();
  await page.locator('article[data-message-id="confirmed-history"]').waitFor();
  assert.equal(
    await page.locator('article[data-message-id^="pending-"]').count(),
    0,
  );
  assert.equal(
    await page.getByRole("log").getByText("ACK BEFORE HISTORY", {
      exact: true,
    }).count(),
    1,
  );
  await context.close();
  h.step("acknowledged-send-keyed-reconcile-echo-and-history");
}

async function membersRace(h) {
  const requests = [];
  const { context, page, tap, state } = await newPage(h, {
    client(frame) {
      if (frame.cmd === "members" && frame.chat === CHAT) {
        requests.push(frame);
        return false;
      }
      return true;
    },
  });
  await page.getByRole("button", { name: family }).click();
  await until(() => requests.length === 1, "first members request");
  await page.getByRole("button", { name: /STUB Alice/ }).click();
  await page.getByRole("button", { name: family }).click();
  await until(() => requests.length === 2, "second members request");
  tap.socket.send(JSON.stringify({
    id: requests[1].id,
    ok: true,
    data: [{ mid: `u${"a".repeat(32)}`, name: "New Member" }],
  }));
  await page.getByLabel("Message", { exact: true }).fill("@");
  await page.getByRole("option", { name: "@New Member" }).waitFor();
  tap.socket.send(JSON.stringify({
    id: requests[0].id,
    ok: true,
    data: [{ mid: `u${"b".repeat(32)}`, name: "Stale Member" }],
  }));
  const seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) +
    1;
  tap.socket.send(JSON.stringify({
    boot: state.bootId,
    event: {
      seq,
      kind: "message",
      chat: CHAT,
      message: row("members-barrier", "Members barrier", Date.now()),
    },
  }));
  await page.getByText("Members barrier", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("option", { name: "@New Member" }).count(),
    1,
  );
  assert.equal(
    await page.getByRole("option", { name: "@Stale Member" }).count(),
    0,
  );
  await context.close();
  h.step("stale-members-after-reopen");
}

async function membersFailure(h) {
  let failed = false;
  const { context, page } = await newPage(h, {
    client(frame, channel) {
      if (frame.cmd === "members" && frame.chat === CHAT) {
        failed = true;
        channel.socket.send(JSON.stringify({
          id: frame.id,
          ok: false,
          error: "Members unavailable for test",
        }));
        return false;
      }
      return true;
    },
  });
  await page.getByRole("button", { name: family }).click();
  await until(() => failed, "members failure");
  const input = page.getByLabel("Message", { exact: true });
  await input.fill("@");
  await page.getByRole("option", { name: "@All" }).waitFor();
  await page.locator("#mention-picker").getByText(
    "Members unavailable for test",
  )
    .waitFor();
  await input.fill("@Nobody");
  await page.locator("#mention-picker").getByText(
    "Members unavailable for test",
  )
    .waitFor();
  assert.equal(await page.locator("#mention-picker button").count(), 0);
  await input.press("Escape");
  assert.equal(await page.locator("#mention-picker").isVisible(), false);
  await context.close();
  h.step("members-failure-mention-picker");
}

async function chooseMessageAction(page, row, name) {
  await row.getByRole("button", { name: "Message actions", exact: true })
    .click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function reactionPickerAfterUpdates(h) {
  const initial = await h.state();
  const message = {
    ...row("soak-image", "Original caption", Date.now()),
    from: initial.me.mid,
    contentType: "IMAGE",
    hasMedia: true,
    previewable: true,
    mediaPath: `${h.stateDir}/media/stub-shot1.png`,
  };
  const { context, page, tap, state } = await newPage(h, {
    client(frame, channel) {
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      channel.socket.send(
        JSON.stringify({ id: frame.id, ok: true, data: [message] }),
      );
      return false;
    },
  });
  await page.getByRole("button", { name: family }).click();
  const imageRow = page.locator('article[data-message-id="soak-image"]');
  const image = imageRow.locator("img.media-image");
  await image.waitFor();
  const originalImage = await image.elementHandle();
  let seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) + 1;
  const push = (event) =>
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: { seq: seq++, chat: CHAT, ...event },
    }));
  const checkPicker = async () => {
    assert.equal(
      await originalImage.evaluate((node) => node.isConnected),
      true,
    );
    assert.equal(
      await image.evaluate((node, old) => node === old, originalImage),
      true,
    );
    const react = imageRow.locator('[data-action="reaction"]');
    const picker = imageRow.locator(".reaction-picker");
    await chooseMessageAction(page, imageRow, "React");
    await picker.waitFor({ state: "visible", timeout: 3000 });
    await chooseMessageAction(page, imageRow, "React");
    assert.equal(await picker.count(), 0);
  };
  push({ kind: "edit", message: { ...message, text: "Edited caption" } });
  await imageRow.getByText("Edited caption").waitFor();
  await checkPicker();
  push({
    kind: "reaction",
    messageId: message.id,
    reactions: [{ type: "LOVE", count: 1, mine: false }],
  });
  await imageRow.locator(".reaction-pill").waitFor();
  await checkPicker();
  push({ kind: "read", upTo: message.id, by: "u-peer" });
  await imageRow.getByText(/Read/).waitFor();
  await checkPicker();

  await chooseMessageAction(page, imageRow, "Reply");
  await chooseMessageAction(page, imageRow, "React");
  await image.click();
  await page.locator("#lightbox[open]").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(
    await page.locator("#lightbox").evaluate((node) => node.open),
    false,
  );
  assert.equal(await imageRow.locator(".reaction-picker").isVisible(), true);
  await page.keyboard.press("Escape");
  assert.equal(await imageRow.locator(".reaction-picker").count(), 0);
  assert.equal(await page.locator("#reply-target").isVisible(), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#reply-target").isVisible(), false);
  assert.equal(await page.locator("#chat-view").isVisible(), true);
  await context.close();
  h.step("reaction-picker-after-edit-reaction-read");
}

async function reactionPickerDuringUpdates(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 360, height: 780 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const state = await h.state();
  const message = {
    ...row("reaction-update", "First caption", Date.now()),
    contentType: "IMAGE",
    hasMedia: true,
    previewable: true,
    mediaPath: `${h.stateDir}/media/stub-shot1.png`,
  };
  const transition = {
    ...row("reaction-transition", "System event", message.time - 1000),
    contentType: "CHATEVENT",
  };
  const tap = await tapSocket(page, {
    client(frame, channel) {
      if (frame.cmd === "react" && frame.messageId === message.id) {
        channel.socket.send(JSON.stringify({ id: frame.id, ok: true }));
        return false;
      }
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      channel.socket.send(
        JSON.stringify({ id: frame.id, ok: true, data: [transition, message] }),
      );
      return false;
    },
  });
  await h.signIn(page);
  await page.getByRole("button", { name: family }).click();
  const messageRow = page.locator('article[data-message-id="reaction-update"]');
  await messageRow.getByText("First caption").waitFor();
  const react = messageRow.locator('[data-action="reaction"]');
  const more = messageRow.getByRole("button", {
    name: "Message actions",
    exact: true,
  });
  await more.focus();
  await more.press("Enter");
  const originalReact = await react.elementHandle();
  const originalCopy = await messageRow.locator('[data-action="copy"]')
    .elementHandle();
  await page.evaluate(() => {
    document.addEventListener("copy", (event) => {
      globalThis.lastMessageCopy = event.target.value;
    });
  });
  const originalRow = await messageRow.elementHandle();
  let seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) + 1;
  const push = (event) =>
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: { seq: seq++, chat: CHAT, ...event },
    }));

  assert.equal(await react.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const nice = messageRow.getByRole("button", { name: "Like", exact: true });
  await nice.waitFor();
  assert.equal(
    await nice.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await react.getAttribute("aria-expanded"), "true");
  const group = messageRow.getByRole("group", { name: "React", exact: true });
  assert.equal(
    await react.getAttribute("aria-controls"),
    await group.getAttribute("id"),
  );
  await page.keyboard.press("Tab");
  assert.equal(
    await messageRow.getByRole("button", { name: "Love", exact: true })
      .evaluate((node) => node === document.activeElement),
    true,
  );
  await page.keyboard.press("Shift+Tab");
  const originalPicker = await messageRow.locator(".reaction-picker")
    .elementHandle();
  push({ kind: "edit", message: { ...message, text: "Other caption" } });
  await messageRow.getByText("Other caption").waitFor();
  assert.equal(await originalPicker.evaluate((node) => node.isConnected), true);
  assert.equal(
    await nice.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await originalReact.evaluate((node) => node.isConnected), true);
  await page.keyboard.press("Enter");
  assert.equal(
    await more.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await react.getAttribute("aria-expanded"), "false");
  assert.equal(await react.getAttribute("aria-controls"), null);
  await chooseMessageAction(page, messageRow, "React");
  const pickerBounds = await messageRow.locator(".reaction-picker")
    .boundingBox();
  const logBounds = await page.locator("#messages").boundingBox();
  assert.ok(pickerBounds && logBounds);
  assert.ok(
    pickerBounds.y >= logBounds.y - 1,
    "reaction choices start inside the log",
  );
  assert.ok(
    pickerBounds.y + pickerBounds.height <= logBounds.y + logBounds.height + 1,
    "reaction choices stay above the composer",
  );
  await messageRow.getByRole("button", { name: "Remove reaction", exact: true })
    .press("Enter");
  assert.equal(
    await more.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await react.getAttribute("aria-expanded"), "false");
  await until(
    () =>
      tap.sent.some((frame) =>
        frame.cmd === "react" && frame.messageId === message.id &&
        frame.type === "NICE"
      ),
    "reaction after an edit",
  );

  await more.click();
  const box = await page.getByRole("menuitem", { name: "React", exact: true })
    .boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  push({ kind: "edit", message: { ...message, text: "Later caption" } });
  await messageRow.getByText("Later caption").waitFor();
  assert.equal(await originalReact.evaluate((node) => node.isConnected), true);
  await page.mouse.up();
  await nice.waitFor();

  const oldImage = await messageRow.locator("img.media-image").elementHandle();
  push({
    kind: "edit",
    message: {
      ...message,
      text: "Later caption",
      mediaPath: `${h.stateDir}/media/stub-shot2.png`,
    },
  });
  await page.waitForFunction((node) => !node.isConnected, oldImage);
  await messageRow.locator("img.media-image").waitFor();
  assert.equal(await originalRow.evaluate((node) => node.isConnected), true);
  assert.equal(await nice.isVisible(), true);

  await chooseMessageAction(page, messageRow, "React");
  await chooseMessageAction(page, messageRow, "Reply");
  assert.match(
    await page.locator("#reply-label").textContent(),
    /Later caption/,
  );
  assert.equal(await originalCopy.evaluate((node) => node.isConnected), true);
  await chooseMessageAction(page, messageRow, "Copy");
  assert.equal(
    await page.evaluate(() => globalThis.lastMessageCopy),
    "Later caption",
  );
  await chooseMessageAction(page, messageRow, "React");
  await nice.waitFor();
  await more.click();
  await page.keyboard.press("Escape");
  assert.equal(await nice.isVisible(), true, "menu Escape preserves reactions");
  assert.equal(
    await more.evaluate((node) => node === document.activeElement),
    true,
  );
  await more.click();
  push({ kind: "unsend", messageId: message.id });
  await messageRow.getByText("Message unsent").waitFor();
  assert.equal(await messageRow.locator(".reaction-picker").count(), 0);
  assert.equal(await page.getByRole("menu").isVisible(), false);
  assert.equal(
    await messageRow.getByRole("button", { name: "React" }).count(),
    0,
  );
  const transitionRow = page.locator(
    'article[data-message-id="reaction-transition"]',
  );
  push({
    kind: "edit",
    message: { ...transition, contentType: "NONE", text: "First text" },
  });
  await transitionRow.getByText("First text").waitFor();
  push({
    kind: "edit",
    message: { ...transition, contentType: "NONE", text: "Latest text" },
  });
  await transitionRow.getByText("Latest text").waitFor();
  await chooseMessageAction(page, transitionRow, "Reply");
  assert.match(await page.locator("#reply-label").textContent(), /Latest text/);
  await context.close();
  h.step("reaction controls survive edits until the message is unsent");
}

async function messageInteractionsDuringUpdates(h) {
  const initial = await h.state();
  const now = Date.now();
  const originA = row("origin-a", "Origin A", now - 3000);
  const originB = row("origin-b", "Origin B", now - 2000);
  const reactions = [
    { type: "NICE", count: 1, mine: false },
    { type: "LOVE", count: 1, mine: false },
  ];
  const message = {
    ...row("interaction-update", "Hello @Alice", now),
    from: initial.me.mid,
    replyTo: { id: originA.id, fromName: "Peer", text: "Same quote" },
    reactions,
  };
  const { context, page, tap, state } = await newPage(h, {
    client(frame, channel) {
      if (frame.cmd === "react" && frame.messageId === message.id) {
        channel.socket.send(JSON.stringify({ id: frame.id, ok: true }));
        return false;
      }
      if (frame.cmd !== "history" || frame.chat !== CHAT) return true;
      channel.socket.send(JSON.stringify({
        id: frame.id,
        ok: true,
        data: [originA, originB, message],
      }));
      return false;
    },
  });
  await page.getByRole("button", { name: family }).click();
  const messageRow = page.locator(
    'article[data-message-id="interaction-update"]',
  );
  const text = messageRow.locator(".message-text");
  const quote = messageRow.locator(".quote");
  const nice = messageRow.locator(".reaction-pill").filter({ hasText: "👍" });
  const love = messageRow.locator(".reaction-pill").filter({ hasText: "❤️" });
  await text.waitFor();
  const originalText = await text.elementHandle();
  const originalQuote = await quote.elementHandle();
  const originalNice = await nice.elementHandle();
  const originalLove = await love.elementHandle();
  let seq = Math.max(0, ...(state.events || []).map((event) => event.seq)) + 1;
  const push = (event) =>
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: { seq: seq++, chat: CHAT, ...event },
    }));
  const updateReactions = (items) =>
    push({ kind: "reaction", messageId: message.id, reactions: items });

  await text.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  assert.equal(
    await page.evaluate(() => getSelection().toString()),
    message.text,
  );
  updateReactions([{ ...reactions[0], count: 2 }, reactions[1]]);
  await nice.filter({ hasText: "👍 2" }).waitFor();
  assert.equal(await originalText.evaluate((node) => node.isConnected), true);
  assert.equal(
    await text.evaluate((node, old) => node === old, originalText),
    true,
  );
  assert.equal(
    await page.evaluate(() => getSelection().toString()),
    message.text,
  );
  push({ kind: "read", upTo: message.id, by: "u-peer" });
  await messageRow.getByText(/Read/).waitFor();
  assert.equal(
    await text.evaluate((node, old) => node === old, originalText),
    true,
  );
  assert.equal(
    await page.evaluate(() => getSelection().toString()),
    message.text,
  );
  const receipt = messageRow.locator(".message-read");
  const stamp = await messageRow.locator("time").elementHandle();
  const label = await receipt.elementHandle();
  push({ kind: "read", upTo: message.id, by: "u-second" });
  await receipt.filter({ hasText: "Read 2" }).waitFor();
  assert.equal(await label.evaluate((node) => node.isConnected), true);
  assert.equal(await stamp.evaluate((node) => node.isConnected), true);
  assert.equal(await page.evaluate(() => getSelection().toString()), message.text);
  h.step("reaction and read updates keep selected message text");

  await messageRow.locator(".message-more").click();
  const menu = page.getByRole("menu", { name: "Message actions" });
  await menu.waitFor();
  push({ kind: "read", upTo: message.id, by: "u-third" });
  await receipt.filter({ hasText: "Read 3" }).waitFor();
  assert.equal(await menu.isVisible(), true);
  assert.equal(await menu.locator(":focus").textContent(), "Reply");
  await page.keyboard.press("Escape");
  // A replacement snapshot can remove read metadata without editing the body.
  push({ kind: "history", messages: [{ ...message, reactions: [{ ...reactions[0], count: 2 }, reactions[1]] }] });
  await receipt.waitFor({ state: "detached" });
  assert.equal(await stamp.evaluate((node) => node.isConnected), true);
  assert.equal(await originalText.evaluate((node) => node.isConnected), true);
  h.step("read counts update in place with the menu open and clear on replacement");

  const box = await quote.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  updateReactions([{ ...reactions[0], count: 3 }, reactions[1]]);
  await nice.filter({ hasText: "👍 3" }).waitFor();
  assert.equal(
    await quote.evaluate((node, old) => node === old, originalQuote),
    true,
  );
  await page.mouse.up();
  await page.locator('article[data-message-id="origin-a"].quote-target')
    .waitFor();
  h.step("quote press survives a reaction update");

  await nice.focus();
  updateReactions([reactions[1], { ...reactions[0], count: 4, mine: true }]);
  await nice.filter({ hasText: "👍 4" }).waitFor();
  assert.equal(await nice.getAttribute("aria-pressed"), "true");
  assert.equal(await nice.getAttribute("aria-label"), "Like 4");
  assert.equal(
    await nice.evaluate((node, old) => node === old, originalNice),
    true,
  );
  assert.equal(
    await love.evaluate((node, old) => node === old, originalLove),
    true,
  );
  assert.equal(
    await nice.evaluate((node) => node === document.activeElement),
    true,
  );
  await page.keyboard.press("Enter");
  await until(
    () =>
      tap.sent.some((frame) => frame.cmd === "react" && frame.type === "UNDO"),
    "keyboard undo after reaction update",
  );
  updateReactions([{ ...reactions[0], count: 5 }, reactions[1]]);
  await nice.filter({ hasText: "👍 5" }).waitFor();
  assert.equal(await nice.getAttribute("aria-pressed"), "false");
  assert.equal(await nice.getAttribute("aria-label"), "Like 5");
  assert.equal(
    await nice.evaluate((node, old) => node === old, originalNice),
    true,
  );
  assert.equal(
    await nice.evaluate((node) => node === document.activeElement),
    true,
  );
  await page.keyboard.press("Space");
  await until(
    () =>
      tap.sent.some((frame) => frame.cmd === "react" && frame.type === "NICE"),
    "keyboard reaction after mine changes",
  );
  h.step("reaction pills keep focus and use the current mine state");

  updateReactions([...reactions, { type: "FUTURE", count: 2, mine: false }]);
  const unknown = messageRow.getByRole("button", {
    name: "FUTURE 2",
    exact: true,
  });
  await unknown.waitFor();
  assert.equal(await unknown.textContent(), "FUTURE 2");
  h.step("unknown reactions keep readable visible and accessible names");

  await page.locator(".quote-target").evaluateAll((nodes) =>
    nodes.forEach((node) => node.classList.remove("quote-target"))
  );
  const edited = {
    ...message,
    replyTo: { ...message.replyTo, id: originB.id },
    reactions: [{ ...reactions[0], count: 6 }, reactions[1]],
  };
  push({ kind: "edit", message: edited });
  await nice.filter({ hasText: "👍 6" }).waitFor();
  await quote.click();
  await page.locator('article[data-message-id="origin-b"].quote-target')
    .waitFor();
  assert.equal(
    await page.locator('article[data-message-id="origin-a"].quote-target')
      .count(),
    0,
  );
  push({
    kind: "edit",
    message: { ...edited, mentions: [{ start: 6, end: 12, mid: "u-alice" }] },
  });
  await text.locator("button.mention").waitFor();
  assert.equal(await originalText.evaluate((node) => node.isConnected), false);
  push({ kind: "edit", message: { ...edited, text: "Changed text" } });
  await messageRow.getByText("Changed text").waitFor();
  push({ kind: "unsend", messageId: message.id });
  await messageRow.getByText("Message unsent").waitFor();
  assert.equal(await quote.count(), 0);
  assert.equal(await messageRow.locator(".reaction-pill").count(), 0);
  await context.close();
  h.step("changed quote target, mentions, text and unsend update normally");
}

export async function review(h) {
  await messageInteractionsDuringUpdates(h);
  await reactionPickerAfterUpdates(h);
  await reactionPickerDuringUpdates(h);
  await olderEvent(h);
  await olderSuperseded(h);
  await unreadSyncSupersession(h);
  await acknowledgedSend(h);
  await membersRace(h);
  await membersFailure(h);
}
