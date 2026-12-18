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
import { flushStateFiles, setMe } from "./state.ts";

function syntheticClient(): Client {
  return {
    base: { push: { initializeConn: () => Promise.resolve(), conns: [] } },
  } as unknown as Client;
}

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
