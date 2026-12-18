// Incremental event catch-up: a first page gets only the ring's watermark,
// and a reconnecting page gets only the events after its position.
import { assert, CHAT, tapSocket, until } from "./harness.js";

export async function eventsCatchup(h) {
  const { bootId } = await h.state();
  const path = `${h.stateDir}/events.json`;
  // Seqs well above the stub's own pushes, on a chat the page never opens.
  const read = (seq) => ({
    seq,
    at: Date.now(),
    kind: "read",
    chat: "cstub-catchup",
    upTo: String(seq),
    by: "u-other",
  });
  const ring = (seqs) =>
    JSON.stringify({ bootId, updatedAt: Date.now(), events: seqs.map(read) });
  const first = ring([101, 102, 103]);
  await Deno.writeTextFile(path, first);

  const context = await h.context({ locale: "en-US" });
  const page = await context.newPage();
  const tap = await tapSocket(page);
  const events = () => tap.received.filter((frame) => frame.web === "events");
  const seqs = (frame) => frame.events.events.map((event) => event.seq);
  await h.signIn(page);
  await until(() => events().length === 1, "first events frame");
  const initial = events()[0];
  assert.deepEqual(seqs(initial), [], "a first page gets no old events");
  assert.equal(initial.events.seq, 103);
  assert.equal(initial.events.bootId, bootId);
  const initialBytes = JSON.stringify(initial).length;
  const legacyBytes = `{"web":"events","events":${first}}`.length;
  assert(initialBytes < legacyBytes, `${initialBytes} < ${legacyBytes}`);
  h.step("events-first-connection-watermark-only");

  // Two events land while the page is away; the server side closes.
  await Deno.writeTextFile(path, ring([101, 102, 103, 104, 105]));
  const attempts = tap.received.length;
  await tap.socket.close({ code: 4001, reason: "daemon offline" });
  await page.locator("#connection.connected").waitFor();
  await until(() => events().length === 2, "reconnect events frame");
  const resumed = events()[1];
  assert.deepEqual(seqs(resumed), [104, 105], "only the new events");
  assert.equal(resumed.events.seq, 105);
  assert(tap.received.length > attempts);
  h.step("events-reconnect-only-new");

  // The daemon restarted: a new boot, seqs from 1 again. The page's old
  // position is meaningless, so it gets the whole new ring.
  await Deno.writeTextFile(
    path,
    JSON.stringify({
      bootId: "stub-restarted",
      updatedAt: Date.now(),
      events: [1, 2].map(read),
    }),
  );
  await tap.socket.close({ code: 4001, reason: "daemon offline" });
  await until(() => events().length === 3, "restart events frame");
  assert.deepEqual(seqs(events()[2]), [1, 2]);
  assert.equal(events()[2].events.bootId, "stub-restarted");
  h.step("events-restart-whole-ring");
  await page.close();

  // Only a matching durable cursor permits reuse. The stub normally offers
  // legacy replay, so model an embedded bridge with an explicit watermark.
  const fast = await context.newPage();
  const state = await h.state();
  state.link = { push: "up" };
  state.chats.find((row) => row.mid === CHAT).unread = 0;
  delete state.events;
  const requests = [];
  let connection;
  let attempt = 0;
  await fast.routeWebSocket("**/api/ws", (ws) => {
    connection = ws;
    const round = ++attempt;
    ws.onMessage((raw) => {
      const req = JSON.parse(raw);
      if (req.web === "ping") {
        ws.send(JSON.stringify({ web: "pong", probe: req.probe }));
        return;
      }
      if (!req.cmd) return;
      requests.push({ round, cmd: req.cmd });
      const data = req.cmd === "history"
        ? [{
          id: "77",
          chat: CHAT,
          time: 1,
          text: "Fresh history",
          contentType: "NONE",
          from: "u-peer",
        }]
        : req.cmd === "draftsList"
        ? { drafts: [], suggestions: [] }
        : [];
      ws.send(JSON.stringify({ id: req.id, ok: true, data }));
    });
    ws.send(
      JSON.stringify({ web: "stream", streamId: "same", current: round === 2 }),
    );
    ws.send(JSON.stringify({ web: "state", state }));
    ws.send(
      JSON.stringify({
        web: "events",
        events: { bootId: state.bootId, streamId: "same", seq: 9, events: [] },
      }),
    );
  });
  await fast.goto(h.base);
  await fast.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await fast.getByRole("log").getByText("Fresh history").waitFor();
  const reads = (round) =>
    requests.filter((r) =>
      r.round === round && ["history", "draftsList"].includes(r.cmd)
    ).map((r) => r.cmd).sort();
  assert.deepEqual(reads(1), ["draftsList", "history"]);
  await connection.close();
  await until(() => attempt === 2, "unchanged reconnect");
  await fast.locator("#connection.connected").waitFor();
  await fast.waitForTimeout(100);
  assert.deepEqual(reads(2), []);
  await connection.close();
  await until(() => reads(3).length >= 2, "unconfirmed cursor refresh");
  assert.deepEqual(reads(3), ["draftsList", "history"]);
  h.step("reuse-only-confirmed-recent-history-and-drafts");

  // While restricted a gap cannot trigger a recovery read. It must still
  // retire the old rows before a new live event can save them again.
  connection.send(JSON.stringify({
    web: "state",
    state: {
      ...state,
      link: { push: "down", reason: "restricted", code: "BANNED" },
    },
  }));
  await fast.getByText(/account is restricted/).waitFor();
  const beforeGap = reads(3);
  // Abort the first real history sweep after its requests have been queued.
  // A second chat exposes orphaned rows even if the open chat is overwritten.
  await fast.evaluate(async (account) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("enil-cache-v1", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("histories", "readwrite");
    tx.objectStore("histories").put({
      key: `default\0${account}\0inactive`,
      profile: "default",
      account,
      chat: "inactive",
      messages: [{ id: "pre-gap" }],
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    const original = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      const request = original.call(this, key);
      if (
        this.name === "histories" && key === `default\0${account}\0inactive`
      ) {
        IDBObjectStore.prototype.delete = original;
        request.addEventListener("success", () => {
          this.transaction.abort();
          window.sweepAborted = true;
        });
      }
      return request;
    };
  }, state.me.mid);
  connection.send(JSON.stringify({
    web: "events",
    events: {
      bootId: state.bootId,
      streamId: "same",
      seq: 11,
      events: [],
      truncated: true,
      reason: "gap",
    },
  }));
  await fast.waitForFunction(() => window.sweepAborted);
  const pendingClear = () =>
    fast.evaluate(
      (account) =>
        Boolean(
          localStorage.getItem(`enil.historyClear.v1:default\0${account}`),
        ),
      state.me.mid,
    );
  assert(await pendingClear());
  connection.send(JSON.stringify({
    boot: state.bootId,
    streamId: "same",
    event: {
      seq: 12,
      kind: "message",
      chat: CHAT,
      message: {
        id: "78",
        chat: CHAT,
        time: 2,
        text: "After restricted gap",
        contentType: "NONE",
        from: "u-peer",
      },
    },
  }));
  const log = fast.getByRole("log");
  await log.getByText("After restricted gap").waitFor();
  assert.equal(await log.getByText("Fresh history").count(), 0);
  assert.deepEqual(reads(3), beforeGap);
  await until(
    () =>
      fast.evaluate(async ({ account, chat }) => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("enil-cache-v1", 1);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const store = db.transaction("histories").objectStore("histories");
        const current = store.get(`default\0${account}\0${chat}`);
        const inactive = store.get(`default\0${account}\0inactive`);
        await new Promise((resolve, reject) => {
          store.transaction.oncomplete = resolve;
          store.transaction.onabort = () => reject(store.transaction.error);
        });
        db.close();
        return !inactive.result && current.result?.messages?.length === 1 &&
          current.result.messages[0].id === "78";
      }, { account: state.me.mid, chat: CHAT }),
    "aborted sweep recovers before saving post-gap messages",
  );
  assert.equal(await pendingClear(), false);
  h.step("restricted-gap-retires-stale-history-without-a-read");
  connection.send(JSON.stringify({ web: "state", state }));
  await log.getByText("Fresh history").waitFor();
  assert.deepEqual(reads(3), [...beforeGap, "history"].sort());
  assert.equal(attempt, 3);
  h.step("restriction-lift-reloads-on-the-existing-socket");
  await fast.close();

  // Failed final event insert on boot-a then restart into boot-b on the same
  // durable stream: after a starting snapshot and an authoritative truncated
  // replay at seq 1, the page reconciles and accepts boot-b's live seq 2.
  for (const scenario of ["empty", "reused", "truncated"]) {
    const reused = scenario === "reused";
    const removed = {
      id: "78",
      chat: CHAT,
      time: 2,
      text: "Unpersisted seq 2",
      contentType: "NONE",
      from: "u-peer",
    };
    const deletion = {
      seq: 2,
      kind: "deleteMessage",
      chat: CHAT,
      messageId: removed.id,
    };
    const rollback = await context.newPage();
    const rollbackRequests = [];
    let rollbackWs;
    let rollbackAttempt = 0;
    await rollback.routeWebSocket("**/api/ws", (ws) => {
      rollbackWs = ws;
      const round = ++rollbackAttempt;
      ws.onMessage((raw) => {
        const req = JSON.parse(raw);
        if (req.web === "ping") {
          ws.send(JSON.stringify({ web: "pong", probe: req.probe }));
          return;
        }
        if (!req.cmd) return;
        rollbackRequests.push({ round, cmd: req.cmd });
        const data = req.cmd === "history"
          ? [{
            id: "77",
            chat: CHAT,
            time: 1,
            text: round === 1 ? "Boot A history" : "Boot B reconciled history",
            contentType: "NONE",
            from: "u-peer",
          }]
          : req.cmd === "draftsList"
          ? { drafts: [], suggestions: [] }
          : [];
        // Force the replayed delete to win over a stale history reply.
        if (reused && round === 3 && req.cmd === "history") data.push(removed);
        ws.send(JSON.stringify({ id: req.id, ok: true, data }));
      });
      if (round === 1) {
        ws.send(JSON.stringify({ web: "stream", streamId: "same" }));
        ws.send(JSON.stringify({
          web: "state",
          state: { ...state, bootId: "boot-a" },
        }));
        ws.send(JSON.stringify({
          web: "events",
          events: { bootId: "boot-a", streamId: "same", seq: 1, events: [] },
        }));
        return;
      }
      if (round === 2) {
        const startingState = {
          ...state,
          bootId: "boot-b",
          login: { status: "starting" },
          me: null,
          chats: [],
        };
        delete startingState.chatsRevision;
        ws.send(JSON.stringify({ web: "stream", streamId: "same" }));
        ws.send(JSON.stringify({ web: "state", state: startingState }));
        return;
      }
      ws.send(JSON.stringify({ web: "stream", streamId: "same" }));
      ws.send(JSON.stringify({
        web: "state",
        state: { ...state, bootId: "boot-b" },
      }));
      ws.send(JSON.stringify({
        web: "events",
        events: {
          bootId: "boot-b",
          streamId: "same",
          seq: reused ? 2 : 1,
          events: reused ? [deletion] : [],
          ...(scenario === "truncated"
            ? { truncated: true, reason: "gap" }
            : {}),
        },
      }));
      if (reused) {
        ws.send(
          JSON.stringify({
            boot: "boot-b",
            streamId: "same",
            event: deletion,
          }),
        );
      }
    });
    await rollback.goto(h.base);
    await rollback.getByRole("button", { name: /STUB 家庭群組/ }).click();
    await rollback.getByRole("log").getByText("Boot A history").waitFor();
    rollbackWs.send(JSON.stringify({
      boot: "boot-a",
      event: {
        seq: 2,
        at: Date.now(),
        kind: "message",
        chat: CHAT,
        message: removed,
      },
    }));
    await rollback.getByRole("log").getByText("Unpersisted seq 2").waitFor();

    await rollbackWs.close();
    await until(() => rollbackAttempt === 2, "starting snapshot reconnect");
    await rollback.locator("#line-login").waitFor();
    await rollbackWs.close();
    await until(() => rollbackAttempt === 3, "truncated rollback reconnect");
    await rollback.getByRole("log").getByText("Boot B reconciled history")
      .waitFor();
    if (!reused) {
      await until(
        () =>
          rollbackRequests.filter((r) => r.round === 3 && r.cmd === "history")
            .length >= 2,
        "truncated rollback history reload",
      );
    }
    assert.equal(
      await rollback.getByRole("log").getByText("Unpersisted seq 2").count(),
      0,
    );
    if (reused) {
      h.step("restarted-replay-overlaps-buffered-delete");
      await rollback.close();
      continue;
    }
    rollbackWs.send(JSON.stringify({
      boot: "boot-b",
      streamId: "same",
      event: {
        seq: 2,
        at: Date.now(),
        kind: "message",
        chat: CHAT,
        message: {
          id: "79",
          chat: CHAT,
          time: 3,
          text: "Boot B live seq 2",
          contentType: "NONE",
          from: "u-peer",
        },
      },
    }));
    await rollback.getByRole("log").getByText("Boot B live seq 2").waitFor();
    h.step(`rollback-${scenario}-replay-accepts-live-seq`);
    await rollback.close();
  }
  await context.close();
}
