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
import { flushStateFiles, setMe } from "./state.ts";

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
