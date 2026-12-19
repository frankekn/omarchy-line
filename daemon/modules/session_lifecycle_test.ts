import "../statehome_helper.ts";
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { Client } from "@evex/linejs";
import { BaseClient } from "@evex/linejs/base";
import type { Operation } from "@evex/linejs-types";
import {
  abortListen,
  automaticWorkCancelled,
  automaticWorkSignal,
  bumpSessionGeneration,
  cancelAutomaticWork,
  captureSession,
  inPushWork,
  listenForPush,
  sessionGeneration,
  setClient,
  setListenAbort,
  waitForAutomaticWork,
  withAutomaticTrafficGuard,
} from "./session.ts";
import {
  backfillArchivedMedia,
  configureMediaBackfill,
} from "./media-backfill.ts";
import {
  haltForRestriction,
  liftRestriction,
  restriction,
} from "./restriction.ts";
import {
  forgetNames,
  loadKeptNames,
  namesSaved,
  noteKeptNameUsed,
  rememberName,
  resolveName,
  warmNames,
} from "./names.ts";
import { nameCache } from "./caches.ts";
import { avatarTokens } from "./avatars.ts";
import { DRAFTS_PATH, draftStore, localDeletes } from "./env.ts";
import { createLocalBridgeBus } from "./socket.ts";
import {
  chatsRevision,
  eventSeq,
  flushStateFiles,
  setChats,
  setGroupKeyWarning,
  setMe,
  setStateSink,
  writeState,
} from "./state.ts";

function syntheticClient(): Client {
  return {
    base: { push: { initializeConn: () => Promise.resolve(), conns: [] } },
  } as unknown as Client;
}

Deno.test("retired name lookups cannot cache a fallback, profile or group after a lift", async () => {
  const user = "u" + "1".repeat(32), group = "c" + "2".repeat(32);
  const bulk = "u" + "3".repeat(32);
  const held = Promise.withResolvers<void>();
  let calls = 0;
  const owner = {
    getUser: async () => {
      const first = ++calls === 1;
      await held.promise;
      return {
        raw: {
          targetProfileDetail: {
            profileName: first ? "old" : "fresh",
            picturePath: "profile",
          },
        },
      };
    },
    getChat: async () => {
      await held.promise;
      return { name: "old", raw: { picturePath: "group" } };
    },
    base: {
      talk: {
        getContactsV2: async () => {
          await held.promise;
          return {
            contacts: {
              [bulk]: { contact: { displayName: "old", picturePath: "bulk" } },
            },
          };
        },
      },
    },
  } as unknown as Client;
  try {
    setClient(owner);
    const signal = automaticWorkSignal(owner, sessionGeneration);
    const pending = withAutomaticTrafficGuard(
      () =>
        Promise.all([resolveName(user), resolveName(group), warmNames([bulk])]),
      signal,
    );
    cancelAutomaticWork();
    held.resolve();
    await pending;
    assertEquals(
      await withAutomaticTrafficGuard(() => resolveName(user), signal),
      user,
    );
    assertEquals(calls, 1);
    for (const mid of [user, group, bulk]) {
      assert(!nameCache.has(mid));
      assert(!avatarTokens.has(mid));
    }
    assertEquals(await resolveName(user), "fresh");
    assertEquals(calls, 2);
  } finally {
    held.resolve();
    for (const mid of [user, group, bulk]) {
      nameCache.delete(mid);
      avatarTokens.delete(mid);
    }
    setClient(null);
  }
});

Deno.test("captured command publication cannot attach to a new generation or owner", () => {
  const owner = syntheticClient();
  let commits = 0;
  try {
    setClient(owner);
    const first = captureSession(owner);
    assertEquals(first.commit(() => ++commits), 1);
    bumpSessionGeneration();
    first.commit(() => ++commits);
    const next = captureSession(owner);
    setClient(syntheticClient());
    next.commit(() => ++commits);
    assertEquals(commits, 1);
  } finally {
    setClient(null);
  }
});

Deno.test("automatic work shares a lifetime until generation or owner changes", () => {
  const first = syntheticClient(), second = syntheticClient();
  try {
    setClient(first);
    const generation = sessionGeneration;
    const original = automaticWorkSignal(first, generation);
    setClient(first);
    assertStrictEquals(automaticWorkSignal(first, generation), original);
    assert(automaticWorkSignal(second, generation).aborted);
    assert(!original.aborted);
    bumpSessionGeneration();
    assert(original.aborted && automaticWorkSignal(first, generation).aborted);
    const current = automaticWorkSignal(first, sessionGeneration);
    let successor: AbortSignal | undefined;
    current.addEventListener("abort", () => {
      successor = automaticWorkSignal(second, sessionGeneration);
    });
    setClient(second);
    assert(current.aborted);
    assert(successor && !successor.aborted);
    assertStrictEquals(
      automaticWorkSignal(second, sessionGeneration),
      successor,
    );
    setClient(null);
    assert(successor.aborted);
  } finally {
    setClient(null);
  }
});

Deno.test("synchronous abort callbacks cannot restart the work they retire", async () => {
  const owner = syntheticClient();
  try {
    setClient(owner);
    const signal = automaticWorkSignal(owner, sessionGeneration);
    let reentrant: AbortSignal | undefined;
    signal.addEventListener("abort", () => {
      cancelAutomaticWork();
      reentrant = automaticWorkSignal(owner, sessionGeneration);
    });
    const pending = waitForAutomaticWork(signal, 60_000);
    cancelAutomaticWork();
    assert(reentrant?.aborted);
    assertEquals(await pending, false);
    assertEquals(await waitForAutomaticWork(signal, 60_000), false);
    const fresh = automaticWorkSignal(owner, sessionGeneration);
    assertEquals(await waitForAutomaticWork(fresh, 0), true);
  } finally {
    setClient(null);
  }
});

Deno.test("a restriction cancels the backfill delay even when immediately lifted", async () => {
  const owner = syntheticClient();
  try {
    setClient(owner);
    setMe({ mid: "u" + "1".repeat(32) });
    configureMediaBackfill({
      convertHistoryPage: () => Promise.resolve(null),
      wrap: () => Promise.reject(new Error("unexpected conversion")),
    });
    const generation = sessionGeneration;
    const before = automaticWorkSignal(owner, generation);
    const task = backfillArchivedMedia(owner, generation, {
      enqueue() {
        throw new Error("unexpected download");
      },
      pendingCount: () => 0,
    });
    haltForRestriction({ data: { code: "BANNED" } });
    liftRestriction();
    await task;
    assert(before.aborted);
    assert(!automaticWorkSignal(owner, generation).aborted);
  } finally {
    setClient(null);
    setMe({});
    liftRestriction();
    await flushStateFiles();
  }
});

Deno.test("listenForPush retires pre-lift async descendants without breaking normal draining or post-lift readers", async () => {
  const base = new BaseClient({ device: "ANDROIDSECONDARY" });
  const c = new Client(base);
  const firstStarted = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  const firstObserved = Promise.withResolvers<
    { inPush: boolean; cancelled: boolean }
  >();
  const secondStarted = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();
  const secondObserved = Promise.withResolvers<
    { inPush: boolean; cancelled: boolean; nestedCancelled: boolean }
  >();
  const eventRelease = Promise.withResolvers<void>();
  const eventObserved = Promise.withResolvers<
    { inPush: boolean; cancelled: boolean }
  >();
  const thirdObserved = Promise.withResolvers<
    { inPush: boolean; cancelled: boolean }
  >();
  let decryptCount = 0;
  base.e2ee.decryptE2EEMessage = async (message) => {
    const seq = ++decryptCount;
    if (seq === 1) {
      firstStarted.resolve();
      await firstRelease.promise;
      firstObserved.resolve({
        inPush: inPushWork(),
        cancelled: automaticWorkCancelled(),
      });
    } else if (seq === 2) {
      secondStarted.resolve();
      await secondRelease.promise;
      secondObserved.resolve({
        inPush: inPushWork(),
        cancelled: automaticWorkCancelled(),
        nestedCancelled: withAutomaticTrafficGuard(() =>
          automaticWorkCancelled()
        ),
      });
    } else if (seq === 3) {
      thirdObserved.resolve({
        inPush: inPushWork(),
        cancelled: automaticWorkCancelled(),
      });
    }
    return message;
  };
  let seenEvents = 0;
  c.on("event", () => {
    seenEvents++;
    if (seenEvents === 2) {
      void (async () => {
        await eventRelease.promise;
        eventObserved.resolve({
          inPush: inPushWork(),
          cancelled: automaticWorkCancelled(),
        });
      })();
    }
  });
  try {
    setClient(c);
    // 1) Normal reconnect draining (no restriction): reader 1 stays live.
    const r1 = setListenAbort(new AbortController());
    listenForPush(c, r1.signal);
    base.push.opStream.enqueue({
      type: "RECEIVE_MESSAGE",
      message: { id: "1" },
    } as Operation);
    await firstStarted.promise;
    abortListen();
    const r2 = setListenAbort(new AbortController());
    listenForPush(c, r2.signal);
    firstRelease.resolve();
    assertEquals(await firstObserved.promise, {
      inPush: true,
      cancelled: false,
    });

    // 2) Restriction halt + immediate lift: retired descendants are cancelled.
    base.push.opStream.enqueue({
      type: "RECEIVE_MESSAGE",
      message: { id: "2" },
    } as Operation);
    await secondStarted.promise;
    haltForRestriction({ data: { code: "ABUSE_BLOCK" } });
    liftRestriction();
    secondRelease.resolve();
    eventRelease.resolve();
    assertEquals(await secondObserved.promise, {
      inPush: true,
      cancelled: true,
      nestedCancelled: true,
    });
    assertEquals(await eventObserved.promise, {
      inPush: true,
      cancelled: true,
    });

    // 3) Post-lift reader on the same client runs under a fresh live signal.
    const r3 = setListenAbort(new AbortController());
    listenForPush(c, r3.signal);
    base.push.opStream.enqueue({
      type: "RECEIVE_MESSAGE",
      message: { id: "3" },
    } as Operation);
    assertEquals(await thirdObserved.promise, {
      inPush: true,
      cancelled: false,
    });
  } finally {
    abortListen();
    setClient(null);
    liftRestriction();
    await flushStateFiles();
  }
});

Deno.test("persistent linejs pusher is blocked while restricted and stays usable after immediate lift", async () => {
  const pushStates: Array<
    { inPush: boolean; cancelled: boolean; blocked: boolean }
  > = [];
  const firstPush = Promise.withResolvers<void>();
  const secondPush = Promise.withResolvers<void>();
  const fetch = (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    const inPush = inPushWork();
    const cancelled = automaticWorkCancelled();
    const blocked = cancelled ||
      (restriction !== null && (path.startsWith("/PUSH/") || inPush));
    if (path.startsWith("/PUSH/")) {
      pushStates.push({ inPush, cancelled, blocked });
      if (pushStates.length === 1) firstPush.resolve();
      if (pushStates.length === 2) secondPush.resolve();
    }
    if (blocked) return Promise.reject(new Error("restricted"));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  };
  const base = new BaseClient({ device: "ANDROIDSECONDARY", fetch });
  base.authToken = "fixture";
  Object.defineProperty(base.push, "maintenanceRetryMs", {
    value: 30,
    configurable: true,
  });
  const c = new Client(base);
  try {
    setClient(c);
    const r1 = setListenAbort(new AbortController());
    listenForPush(c, r1.signal);
    await firstPush.promise;
    assertEquals(base.poll.islisten, true);
    assertEquals(pushStates[0], {
      inPush: true,
      cancelled: false,
      blocked: false,
    });

    // Halt and immediately lift while the persistent pusher loop is sleeping.
    haltForRestriction({ data: { code: "ABUSE_BLOCK" } });
    liftRestriction();
    assertEquals(base.poll.islisten, true);

    await secondPush.promise;
    assertEquals(pushStates[1], {
      inPush: true,
      cancelled: false,
      blocked: false,
    });
  } finally {
    base.authToken = undefined;
    void base.push.conns[0]?.close();
    abortListen();
    setClient(null);
    liftRestriction();
    const deadline = Date.now() + 2_000;
    while (base.poll.islisten && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await flushStateFiles();
  }
});

Deno.test("cancelled push descendant cannot capture a fresh signal, bypass cancellation, or confirm kept names after halt and lift", async () => {
  const base = new BaseClient({ device: "ANDROIDSECONDARY" });
  const c = new Client(base);
  const asked: Array<{ mids: string[]; inPush: boolean; cancelled: boolean }> =
    [];
  const liveAsk = Promise.withResolvers<void>();
  base.talk.getContactsV2 = (({ mids }: { mids: string[] }) => {
    asked.push({
      mids,
      inPush: inPushWork(),
      cancelled: automaticWorkCancelled(),
    });
    liveAsk.resolve();
    return Promise.resolve({ contacts: {} });
  }) as unknown as typeof base.talk.getContactsV2;

  const ownerMid = "u" + "9".repeat(32);
  const keptMid = "u" + "a".repeat(32);
  const started = Promise.withResolvers<void>();
  const afterLift = Promise.withResolvers<void>();
  const beforeFreshDone = Promise.withResolvers<boolean>();
  const postLiftReady = Promise.withResolvers<AbortSignal>();
  const descendantDone = Promise.withResolvers<{
    afterFreshAborted: boolean;
    guardWithFreshCancelled: boolean;
  }>();

  c.on("event", () => {
    void (async () => {
      started.resolve();
      await afterLift.promise;
      const beforeFresh = automaticWorkSignal(c, sessionGeneration);
      noteKeptNameUsed(keptMid);
      beforeFreshDone.resolve(beforeFresh.aborted);
      const postLift = await postLiftReady.promise;
      const afterFresh = automaticWorkSignal(c, sessionGeneration);
      const guardWithFreshCancelled = withAutomaticTrafficGuard(
        () => automaticWorkCancelled(),
        postLift,
      );
      noteKeptNameUsed(keptMid);
      descendantDone.resolve({
        afterFreshAborted: afterFresh.aborted,
        guardWithFreshCancelled,
      });
    })();
  });

  try {
    setClient(c);
    setMe({ mid: ownerMid });
    await loadKeptNames(ownerMid);
    rememberName(keptMid, "Alice");
    forgetNames();
    await namesSaved();
    await loadKeptNames(ownerMid);

    const r1 = setListenAbort(new AbortController());
    listenForPush(c, r1.signal);
    base.push.opStream.enqueue({
      type: "RECEIVE_MESSAGE",
      message: { id: "1" },
    } as Operation);
    await started.promise;

    haltForRestriction({ data: { code: "ABUSE_BLOCK" } });
    liftRestriction();
    afterLift.resolve();

    assertEquals(await beforeFreshDone.promise, true);
    const postLift = automaticWorkSignal(c, sessionGeneration);
    assertEquals(postLift.aborted, false);
    postLiftReady.resolve(postLift);

    assertEquals(await descendantDone.promise, {
      afterFreshAborted: true,
      guardWithFreshCancelled: true,
    });

    await new Promise((r) => setTimeout(r, 1_650));
    assertEquals(asked, []);

    // A fresh post-lift caller outside the cancelled push descendant still confirms.
    noteKeptNameUsed(keptMid);
    await liveAsk.promise;
    assertEquals(asked, [{ mids: [keptMid], inPush: true, cancelled: false }]);
  } finally {
    forgetNames();
    await namesSaved();
    abortListen();
    setClient(null);
    setMe({});
    liftRestriction();
    await flushStateFiles();
  }
});

Deno.test("listenForPush forwards arguments and receiver when wrapping poll.listenTalkEvents", async () => {
  const sentinel = { stream: "ok" };
  let receivedThis: unknown;
  let receivedArgs: unknown[] = [];
  let observedInPush = false;
  let observedCancelled = true;
  const asyncCheck = Promise.withResolvers<boolean>();
  const releaseAsync = Promise.withResolvers<void>();

  class FakePoll {
    listenTalkEvents(...args: unknown[]) {
      receivedThis = this;
      receivedArgs = args;
      observedInPush = inPushWork();
      observedCancelled = automaticWorkCancelled();
      void (async () => {
        await releaseAsync.promise;
        asyncCheck.resolve(automaticWorkCancelled());
      })();
      return sentinel;
    }
  }

  const poll = new FakePoll();
  let returned: unknown;
  const c = {
    base: { poll },
    listen() {
      returned = (
        poll.listenTalkEvents as unknown as (...args: unknown[]) => unknown
      )("alpha", 2);
    },
  } as unknown as Client;

  try {
    setClient(c);
    const ctrl = new AbortController();
    listenForPush(c, ctrl.signal);
    assertStrictEquals(receivedThis, poll);
    assertEquals(receivedArgs, ["alpha", 2]);
    assertStrictEquals(returned, sentinel);
    assertEquals(observedInPush, true);
    assertEquals(observedCancelled, false);
    assertEquals(
      Object.prototype.hasOwnProperty.call(poll, "listenTalkEvents"),
      false,
    );

    cancelAutomaticWork();
    releaseAsync.resolve();
    assertEquals(await asyncCheck.promise, false);
  } finally {
    setClient(null);
  }
});

Deno.test("draftApprove skips stale draft mutation, disk writes, events, and localDeletes when logout occurs at sendMessage or save", async () => {
  const meA = "u" + "a".repeat(32);
  const meB = "u" + "b".repeat(32);
  const chat = "u" + "c".repeat(32);
  const sendHeldA = Promise.withResolvers<{ id: string }>();
  const sendStartedA = Promise.withResolvers<void>();
  const sendHeldB = Promise.withResolvers<{ id: string }>();
  let sendsA = 0;
  let sendsB = 0;
  const ownerA = {
    base: {
      talk: {
        sendMessage: async () => {
          sendsA++;
          sendStartedA.resolve();
          return await sendHeldA.promise;
        },
      },
      push: { initializeConn: () => Promise.resolve(), conns: [] },
    },
  } as unknown as Client;
  const ownerB = {
    base: {
      talk: {
        sendMessage: async () => {
          sendsB++;
          return await sendHeldB.promise;
        },
      },
      push: { initializeConn: () => Promise.resolve(), conns: [] },
    },
  } as unknown as Client;

  const bus = createLocalBridgeBus();
  const pushed: string[] = [];
  const unsubscribe = bus.subscribe((line) => pushed.push(line));
  const originalSave = draftStore.save;

  try {
    // 1) Logout / account switch during await sendMessage:
    //    send already occurred on LINE -> return ok: true (never imply safe retry),
    //    but do not dismiss Account B's matching draftId, overwrite drafts.json,
    //    publish a stale draft event, or revive Account B's localDeletes.
    setClient(ownerA);
    setMe({ mid: meA });
    draftStore.clearAll();
    draftStore.bindOwner(meA);
    const suggestionA = draftStore.suggest({ chat, text: "hello from A" });
    assert(!("error" in suggestionA));
    await draftStore.save();
    localDeletes.deleteChat(meB, chat, { deletedAt: 100 });

    const pendingA = bus.dispatch({
      id: 101,
      cmd: "draftApprove",
      chat,
      draftId: suggestionA.id,
    });
    await sendStartedA.promise;

    // Switch to Account B with an identically-ID'd suggestion while A's send is in flight.
    bumpSessionGeneration();
    setClient(ownerB);
    setMe({ mid: meB });
    await Deno.writeTextFile(
      DRAFTS_PATH,
      JSON.stringify({
        version: 1,
        ownerMid: meB,
        drafts: [],
        suggestions: [{
          id: suggestionA.id,
          chat,
          text: "keep for B",
          createdAt: 2,
        }],
      }),
    );
    await draftStore.load(DRAFTS_PATH);
    let saveCallsAfterSwitch = 0;
    draftStore.save = (...args) => {
      saveCallsAfterSwitch++;
      return originalSave.apply(draftStore, args);
    };
    const seqBeforeResolve = eventSeq;
    pushed.length = 0;

    sendHeldA.resolve({ id: "9001" });
    const replyA = await pendingA;
    assertEquals(sendsA, 1);
    assertEquals(replyA.ok, true);
    assertEquals(replyA.data, {
      draftId: suggestionA.id,
      sent: { chat, text: "hello from A" },
    });
    assertEquals(saveCallsAfterSwitch, 0);
    assertEquals(
      draftStore.getSuggestion(chat, suggestionA.id)?.text,
      "keep for B",
    );
    assertEquals(eventSeq, seqBeforeResolve);
    assertEquals(pushed, []);
    assertEquals(localDeletes.isChatHiddenFromList(meB, chat).hidden, true);

    // 2) Logout during await draftStore.save():
    //    send already occurred -> still returns ok: true, lock is released,
    //    and post-save pushEvent / localDeletes.reviveChat are skipped.
    const saveStarted = Promise.withResolvers<void>();
    const saveRelease = Promise.withResolvers<void>();
    draftStore.save = async (...args) => {
      saveStarted.resolve();
      await saveRelease.promise;
      await originalSave.apply(draftStore, args);
    };

    const pendingB = bus.dispatch({
      id: 102,
      cmd: "draftApprove",
      chat,
      draftId: suggestionA.id,
    });
    sendHeldB.resolve({ id: "9002" });
    await saveStarted.promise;

    const meC = "u" + "d".repeat(32);
    localDeletes.deleteChat(meC, chat, { deletedAt: 200 });
    bumpSessionGeneration();
    setClient(null);
    setMe({ mid: meC });
    const seqBeforeSaveDone = eventSeq;
    pushed.length = 0;

    saveRelease.resolve();
    const replyB = await pendingB;
    assertEquals(sendsB, 1);
    assertEquals(replyB.ok, true);
    assertEquals(replyB.data, {
      draftId: suggestionA.id,
      sent: { chat, text: "keep for B" },
    });
    assertEquals(eventSeq, seqBeforeSaveDone);
    assertEquals(pushed, []);
    assertEquals(localDeletes.isChatHiddenFromList(meC, chat).hidden, true);
  } finally {
    draftStore.save = originalSave;
    unsubscribe();
    sendHeldA.resolve({ id: "9001" });
    sendHeldB.resolve({ id: "9002" });
    draftStore.clearAll();
    await draftStore.save();
    localDeletes.reviveChat(meA, chat);
    localDeletes.reviveChat(meB, chat);
    localDeletes.reviveChat("u" + "d".repeat(32), chat);
    setClient(null);
    setMe({});
    liftRestriction();
    await flushStateFiles();
  }
});

Deno.test("draftApprove post-logout rejection does not halt the replacement session or imply safe retry", async () => {
  const meA = "u" + "e".repeat(32);
  const meB = "u" + "f".repeat(32);
  const chat = "u" + "1".repeat(32);
  let started = Promise.withResolvers<void>();
  let failSend = Promise.withResolvers<never>();
  const ownerA = {
    base: {
      talk: {
        sendMessage: async () => {
          started.resolve();
          return await failSend.promise;
        },
      },
      push: { initializeConn: () => Promise.resolve(), conns: [] },
    },
  } as unknown as Client;
  const ownerB = syntheticClient();
  const bus = createLocalBridgeBus();

  try {
    // 1) Restriction error after account switch does not halt Account B.
    setClient(ownerA);
    setMe({ mid: meA });
    draftStore.clearAll();
    draftStore.bindOwner(meA);
    const suggestion1 = draftStore.suggest({ chat, text: "will fail banned" });
    assert(!("error" in suggestion1));
    await draftStore.save();

    const pending1 = bus.dispatch({
      id: 201,
      cmd: "draftApprove",
      chat,
      draftId: suggestion1.id,
    });
    await started.promise;

    bumpSessionGeneration();
    setClient(ownerB);
    setMe({ mid: meB });
    draftStore.bindOwner(meB);

    failSend.reject({ data: { code: "BANNED" } });
    const reply1 = await pending1;
    assertEquals(reply1.ok, false);
    assert(reply1.error !== "尚未登入");
    assertEquals(restriction, null);

    // 2) Network drop after logout has uncertain outcome: report SEND_FAILED,
    //    never "尚未登入" or "稍後重試".
    started = Promise.withResolvers<void>();
    failSend = Promise.withResolvers<never>();
    bumpSessionGeneration();
    setClient(ownerA);
    setMe({ mid: meA });
    draftStore.bindOwner(meA);
    const suggestion2 = draftStore.suggest({ chat, text: "will fail net" });
    assert(!("error" in suggestion2));
    await draftStore.save();

    const pending2 = bus.dispatch({
      id: 202,
      cmd: "draftApprove",
      chat,
      draftId: suggestion2.id,
    });
    await started.promise;
    bumpSessionGeneration();
    setClient(null);

    failSend.reject(new Error("fetch failed"));
    const reply2 = await pending2;
    assertEquals(reply2.ok, false);
    assertEquals(reply2.error, "傳送失敗");
    assertEquals(reply2.code, "SEND_FAILED");
  } finally {
    draftStore.clearAll();
    await draftStore.save();
    setClient(null);
    setMe({});
    liftRestriction();
    await flushStateFiles();
  }
});

Deno.test("groupKeyWarning set before setMe survives profile assignment and clears on logout, account switch, or same-account replacement", async () => {
  const chat = "c" + "9".repeat(32);
  const midA = "u" + "a".repeat(32);
  const snapshots: Array<
    {
      chatsRevision?: number;
      chats: Array<{ mid: string; groupKeyWarning?: string }>;
    }
  > = [];
  setStateSink((_text, state) => {
    snapshots.push(
      state as {
        chatsRevision?: number;
        chats: Array<{ mid: string; groupKeyWarning?: string }>;
      },
    );
  });
  try {
    bumpSessionGeneration();
    setClient(syntheticClient());
    setMe({});
    setChats([{
      mid: chat,
      name: "Group",
      unread: 0,
      lastText: "",
      lastFrom: "",
      lastTime: 1,
    }]);
    setGroupKeyWarning(chat, "legacy");
    setMe({ mid: midA, displayName: "A" });
    await writeState();
    assertEquals(
      snapshots.at(-1)?.chats.find((c) => c.mid === chat)?.groupKeyWarning,
      "legacy",
    );

    // Intervening writeState() between setClient and setMe clears old warnings
    // AND bumps chatsRevision before capturing its snapshot.
    const revBeforeInterveningWrite = chatsRevision;
    bumpSessionGeneration();
    setClient(syntheticClient());
    await writeState();
    assertEquals(
      (snapshots.at(-1)?.chatsRevision ?? 0) > revBeforeInterveningWrite,
      true,
    );
    assertEquals(
      snapshots.at(-1)?.chats.find((c) => c.mid === chat)?.groupKeyWarning,
      undefined,
    );
    setMe({ mid: midA, displayName: "A" });
    await writeState();
    assertEquals(
      snapshots.at(-1)?.chats.find((c) => c.mid === chat)?.groupKeyWarning,
      undefined,
    );

    // Same-account session replacement calling setMe directly without an
    // intervening writeState also clears old warnings and bumps chatsRevision.
    setGroupKeyWarning(chat, "legacy");
    await writeState();
    const revBeforeDirectSetMe = chatsRevision;
    bumpSessionGeneration();
    setClient(syntheticClient());
    setMe({ mid: midA, displayName: "A" });
    assertEquals(chatsRevision > revBeforeDirectSetMe, true);
    await writeState();
    assertEquals(
      snapshots.at(-1)?.chats.find((c) => c.mid === chat)?.groupKeyWarning,
      undefined,
    );

    // Same-account session replacement with a fresh warning before setMe preserves the new warning.
    setGroupKeyWarning(chat, "legacy");
    bumpSessionGeneration();
    setClient(syntheticClient());
    setGroupKeyWarning(chat, "mixed");
    setMe({ mid: midA, displayName: "A" });
    await writeState();
    assertEquals(
      snapshots.at(-1)?.chats.find((c) => c.mid === chat)?.groupKeyWarning,
      "mixed",
    );

    // Switching to another account clears prior warnings.
    setMe({ mid: "u" + "b".repeat(32), displayName: "B" });
    await writeState();
    assertEquals(
      snapshots.at(-1)?.chats.find((c) => c.mid === chat)?.groupKeyWarning,
      undefined,
    );

    // Logout ({}) also clears warnings.
    setGroupKeyWarning(chat, "mixed");
    setMe({});
    await writeState();
    assertEquals(
      snapshots.at(-1)?.chats.find((c) => c.mid === chat)?.groupKeyWarning,
      undefined,
    );
  } finally {
    setStateSink(null);
    setClient(null);
    setChats([]);
    setMe({});
    await flushStateFiles();
  }
});

Deno.test("commands dispatched between setClient and setMe keep draftApprove dedup and revive localDeletes once me is set", async () => {
  const meA = "u" + "7".repeat(32);
  const chat1 = "u" + "8".repeat(32);
  const chat2 = "u" + "9".repeat(32);
  let sendStarted = Promise.withResolvers<void>();
  let sendRelease = Promise.withResolvers<{ id: string }>();
  let sends = 0;
  const owner = {
    base: {
      talk: {
        sendMessage: async () => {
          sends++;
          sendStarted.resolve();
          return await sendRelease.promise;
        },
      },
      push: { initializeConn: () => Promise.resolve(), conns: [] },
    },
  } as unknown as Client;
  const bus = createLocalBridgeBus();

  try {
    bumpSessionGeneration();
    setClient(owner);
    setMe({});
    draftStore.clearAll();
    draftStore.bindOwner(meA);
    const suggestion = draftStore.suggest({ chat: chat1, text: "early-draft" });
    assert(!("error" in suggestion));
    await draftStore.save();
    localDeletes.deleteChat(meA, chat1, { deletedAt: 100 });
    localDeletes.deleteChat(meA, chat2, { deletedAt: 100 });

    const firstApprove = bus.dispatch({
      id: 301,
      cmd: "draftApprove",
      chat: chat1,
      draftId: suggestion.id,
    });
    await sendStarted.promise;

    // setMe completes within the same session generation before send finishes.
    setMe({ mid: meA });
    const dupApprove = await bus.dispatch({
      id: 302,
      cmd: "draftApprove",
      chat: chat1,
      draftId: suggestion.id,
    });
    assertEquals(dupApprove.ok, false);
    assertEquals(dupApprove.error, "建議草稿正在送出中");
    assertEquals(sends, 1);

    sendRelease.resolve({ id: "9101" });
    const firstReply = await firstApprove;
    assertEquals(firstReply.ok, true);
    assertEquals(localDeletes.isChatHiddenFromList(meA, chat1).hidden, false);

    // Early send command dispatched before setMe also revives meA's deleted chat once settled.
    sendStarted = Promise.withResolvers<void>();
    sendRelease = Promise.withResolvers<{ id: string }>();
    setMe({});
    const earlySend = bus.dispatch({
      id: 303,
      cmd: "send",
      chat: chat2,
      text: "early-send",
    });
    await sendStarted.promise;
    setMe({ mid: meA });
    sendRelease.resolve({ id: "9102" });
    const sendReply = await earlySend;
    assertEquals(sendReply.ok, true);
    assertEquals(localDeletes.isChatHiddenFromList(meA, chat2).hidden, false);
  } finally {
    sendRelease.resolve({ id: "9999" });
    draftStore.clearAll();
    await draftStore.save();
    localDeletes.reviveChat(meA, chat1);
    localDeletes.reviveChat(meA, chat2);
    await localDeletes.save();
    setClient(null);
    setMe({});
    liftRestriction();
    await flushStateFiles();
  }
});
