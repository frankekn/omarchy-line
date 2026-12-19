import { assert, assertEquals } from "@std/assert";
import { createSyncEngine } from "./public/js/sync-engine.js";

function fixture() {
  let clock = 0;
  const sync = createSyncEngine({ now: () => clock });
  const state = {
    bootId: "b",
    chatsRevision: 2,
    link: { push: "up" },
    login: { status: "ok" },
  };
  const model = {
    boot: "b",
    streamId: "s",
    nextStreamId: "s",
    seq: 7,
    eventsSeen: true,
    connected: true,
    everConnected: true,
    hydrated: false,
    state,
    active: "c1",
    chats: [{ mid: "c1", unread: 0 }],
    messages: [{ pending: false }],
    queued: new Set<string>(),
  };
  const snapshot = {
    model,
    state,
    previousState: state,
    account: "u1",
    boot: "b",
    bootstrap: false,
    loggedIn: true,
    loggedOut: false,
    accountSwitch: false,
    becameReady: false,
    sameList: true,
    changedBoot: false,
    recovery: { current: true },
  };
  sync.onHistoryLoaded(true);
  sync.onDraftsLoaded("u1");
  return {
    sync,
    model,
    state,
    snapshot,
    advance(ms: number) {
      clock += ms;
    },
  };
}

Deno.test("a gap during a restriction reloads once when another client lifts it", () => {
  const { model, state, snapshot, sync } = fixture();
  const restricted = { ...state, link: { push: "down", reason: "restricted" } };
  model.state = restricted;
  sync.applyEventsBatchCursor(model, {
    bootId: "b",
    streamId: "s",
    seq: 10,
    events: [],
    truncated: true,
    reason: "gap",
  });
  const plan = { ...snapshot, recovery: undefined };
  assert(
    !sync.planReconciliation({ ...plan, state: restricted }).reloadHistory,
  );
  model.state = state;
  assert(
    sync.planReconciliation({ ...plan, previousState: restricted })
      .reloadHistory,
  );
  assert(!sync.planReconciliation(plan).reloadHistory);
});

Deno.test("only the current socket's first snapshot can confirm its offered cursor", () => {
  const { sync, model, state } = fixture();
  const stream = { streamId: "s", current: true };
  const old = sync.beginAttempt(model);
  const next = sync.beginAttempt(model);
  sync.confirmStream(old.attemptId, stream, model);
  assertEquals(sync.onStateFrame(old.attemptId, { state }, model), null);
  assert(!sync.isSnapshotReady());
  assertEquals(sync.onStateFrame(next.attemptId, { state }, model)?.recovery, {
    current: false,
  });
  assert(sync.isSnapshotReady());
  assertEquals(sync.onStateFrame(next.attemptId, { state }, model), null);
  for (const mode of ["normal", "quiet", "advanced", "restart"]) {
    const { attemptId } = sync.beginAttempt(model, { quiet: mode === "quiet" });
    sync.confirmStream(attemptId, stream, model);
    if (mode === "advanced") model.seq++;
    const frame = {
      state: mode === "restart" ? { ...state, bootId: "new" } : state,
    };
    assertEquals(sync.onStateFrame(attemptId, frame, model)?.recovery, {
      current: mode === "normal",
    });
  }
});

Deno.test("unsettled login defers recovery once and stopping discards it", () => {
  const { sync, state } = fixture();
  const starting = { login: { status: "starting" } };
  sync.receiveStateFrame(starting, { current: true });
  assertEquals(sync.receiveStateFrame(state, undefined), { current: false });
  assertEquals(sync.receiveStateFrame(state, undefined), undefined);
  sync.receiveStateFrame(starting, { current: true });
  sync.onStopped();
  assertEquals(sync.receiveStateFrame(state, undefined), undefined);
});

Deno.test("reconciliation retries interrupted members independently and expires local reads", () => {
  const { sync, snapshot, model, advance } = fixture();
  const plan = () => sync.planReconciliation(snapshot);
  sync.onMembersLoading();
  sync.onDisconnect();
  assert(plan().reloadMembers && !plan().reloadHistory && plan().reuseDrafts);
  sync.onMembersFinished();
  assert(!plan().reloadMembers);
  model.queued.add("pending");
  assert(plan().reloadHistory);
  model.queued.clear();
  advance(29_999);
  assert(!plan().reloadHistory && plan().reuseDrafts);
  advance(1);
  assert(plan().reloadHistory && !plan().reuseDrafts);
  sync.onHistoryLoaded(true);
  sync.onDraftsLoaded("u1");
  sync.onAccountReset();
  assert(plan().reloadHistory && !plan().reuseDrafts);
});

Deno.test("a malformed event cannot retain the previous stream's cursor", () => {
  const { sync, model } = fixture();
  const event = { seq: NaN };
  assert(!sync.applyEventCursor(model, event, "other").accepted);
  assertEquals(model.seq, 7);
  assertEquals(model.boot, "b");
  const result = sync.applyEventCursor(model, event, "b2", "s2");
  assert(!result.accepted && result.needsReload);
  assertEquals(model.seq, 0);
  assertEquals(model.streamId, "s2");
  assert(!model.eventsSeen);
});

Deno.test("durable restart keeps the cursor, stream switch resets it and a hydrated gap forces reload", () => {
  const { sync, snapshot, model } = fixture();
  assert(!sync.applyStateCursor(model, "b2"));
  assertEquals(model.seq, 7);
  model.hydrated = true;
  const batch = sync.applyEventsBatchCursor(model, {
    bootId: "b2",
    streamId: "s",
    events: [{ seq: 10 }],
  });
  assert(!batch.needsReload);
  model.hydrated = false;
  const plan = sync.planReconciliation({ ...snapshot, becameReady: true });
  assert(plan.clearHistoryCache && plan.reloadHistory && !plan.reuseDrafts);
  model.nextStreamId = "new";
  assert(sync.applyStateCursor(model, "b3"));
  assertEquals(model.seq, 0);
  assert(!model.eventsSeen);
});

Deno.test("replay failure never certifies a head even when an envelope includes stream metadata", () => {
  for (const reason of ["query-failed", "future-failure"]) {
    const { model, sync } = fixture();
    const result = sync.applyEventsBatchCursor(model, {
      bootId: "new",
      streamId: "s",
      seq: 1,
      truncated: true,
      reason,
      events: [],
    });
    assert(result.needsReload);
    assertEquals(model.seq, 7);
    assertEquals(model.boot, "b");
    assertEquals(result.events, []);
  }
});

Deno.test("a complete empty replay acknowledges the offered durable cursor before reuse", () => {
  const { model, sync } = fixture();
  assert(sync.applyEventCursor(model, { seq: 8 }, "b", "").accepted);
  assert(sync.beginAttempt(model).protocols.includes("enil-events-v2.s.7"));
  const page = { bootId: "new", streamId: "s", seq: 7, events: [] };
  assert(sync.applyEventsBatchCursor(model, page).needsReload);
  sync.advanceEventsWatermark(model, page.seq);
  assert(
    sync.applyEventCursor(model, { kind: "deleteMessage", seq: 8 }, "new", "s")
      .accepted,
  );
});

Deno.test("a new boot can replay deletes that already reused the live-only tail", () => {
  const { model, sync } = fixture();
  for (const seq of [8, 9]) {
    assert(sync.applyEventCursor(model, { seq }, "b", "").accepted);
  }
  const { protocols } = sync.beginAttempt(model);
  assert(protocols.includes("enil-events-v2.s.7"));
  assert(protocols.includes("enil-events-v1.b.7"));
  const events = [8, 9].map((seq) => ({ kind: "deleteMessage", seq }));
  const page = { bootId: "b", streamId: "s", seq: 9, events };
  sync.applyEventsBatchCursor(model, page);
  assertEquals(model.seq, 9);
  const batch = sync.applyEventsBatchCursor(model, { ...page, bootId: "new" });
  assert(batch.replaceHistory && batch.needsReload);
  for (const event of batch.events) {
    assert(
      sync.applyEventCursor(model, event, batch.boot, batch.streamId).accepted,
    );
  }
  assertEquals(model.seq, 9);
  assert(sync.beginAttempt(model).protocols.includes("enil-events-v2.s.9"));
});

Deno.test("only a confirmed new boot can lower the same stream's live-only cursor", () => {
  for (const seq of [0, 1]) {
    const { model, sync, state } = fixture();
    model.seq = 2;
    const { attemptId, protocols } = sync.beginAttempt(model);
    assert(protocols.includes("enil-events-v1.b.2"));
    assert(protocols.includes("enil-events-v2.s.2"));
    sync.confirmStream(attemptId, { streamId: "s" }, model);
    const transition = sync.onStateFrame(attemptId, {
      state: { ...state, bootId: "new" },
    }, model);
    assertEquals(transition?.recovery, { current: false });
    assert(!sync.applyStateCursor(model, "new"));
    const page = {
      bootId: "new",
      streamId: "s",
      seq,
      events: [],
      truncated: true,
    };
    assert(sync.applyEventsBatchCursor(model, page).needsReload);
    sync.advanceEventsWatermark(model, seq);
    assertEquals(model.seq, seq);
    assertEquals(sync.applyEventCursor(model, { seq: seq + 1 }, "new", "s"), {
      accepted: true,
      needsReload: false,
    });
    assertEquals(model.seq, seq + 1);
  }
});

Deno.test("stale files, failed queries and a replay trailing live events cannot rewind a cursor", () => {
  const page = {
    bootId: "b",
    streamId: "s",
    seq: 1,
    events: [],
    truncated: true,
  };
  const { sync, model } = fixture();
  assert(
    !sync.applyEventsBatchCursor(model, { ...page, truncated: false })
      .needsReload,
  );
  assert(sync.applyEventsBatchCursor(model, page).needsReload);
  sync.applyStateCursor(model, "new");
  assert(
    sync.applyEventsBatchCursor(model, { ...page, bootId: "new", streamId: "" })
      .needsReload,
  );
  assertEquals(model.seq, 7);
  assertEquals(model.boot, "b");
  for (const seq of [2, 7, 8]) {
    const { sync, model } = fixture();
    sync.applyStateCursor(model, "new");
    assertEquals(sync.applyEventCursor(model, { seq }, "new", "s"), {
      accepted: true,
      needsReload: seq <= 7,
    });
    assert(
      sync.applyEventsBatchCursor(model, { ...page, bootId: "new" })
        .needsReload,
    );
    assertEquals(model.seq, seq);
    assertEquals(model.boot, "new");
  }
});

Deno.test("starting snapshots retain the prior boot until replay or a live event", () => {
  for (const timing of ["starting", "reconnect", "live"]) {
    const { sync, model, state, snapshot } = fixture();
    const settled = { ...state, bootId: "new" };
    const starting = { ...settled, login: { status: "starting" } };
    sync.beginAttempt(model);
    sync.receiveStateFrame(starting, { current: false });
    model.state = starting;
    assert(!sync.applyStateCursor(model, "new"));
    const page = {
      bootId: "new",
      streamId: "s",
      events: [],
      truncated: true,
      seq: 1,
    };
    if (timing === "starting") {
      assert(!sync.applyEventsBatchCursor(model, page).needsReload);
      assertEquals(model.seq, 1);
    } else if (timing === "reconnect") {
      sync.onDisconnect();
      assert(sync.beginAttempt(model).protocols.includes("enil-events-v1.b.7"));
    }
    const recovery = sync.receiveStateFrame(settled, undefined);
    assertEquals(recovery, { current: false });
    model.state = settled;
    sync.applyStateCursor(model, "new");
    const plan = sync.planReconciliation({
      ...snapshot,
      previousState: starting,
      state: settled,
      boot: "new",
      recovery,
    });
    assert(plan.reloadHistory && !plan.reuseDrafts);
    if (timing === "starting") assert(plan.clearHistoryCache);
    if (timing === "reconnect") {
      assert(sync.applyEventsBatchCursor(model, page).needsReload);
    }
    assertEquals(sync.applyEventCursor(model, { seq: 2 }, "new", "s"), {
      accepted: true,
      needsReload: timing === "live",
    });
    assertEquals(model.seq, 2);
  }
});

Deno.test("non-gap reloads deferred during restriction resume once restriction lifts", () => {
  for (
    const scenario of [
      "becameReady",
      "changedBoot",
      "resyncAfterHydration",
      "recovery",
    ] as const
  ) {
    const { model, state, snapshot, sync } = fixture();
    const restricted = {
      ...state,
      link: { push: "down", reason: "restricted" },
    };
    if (scenario === "resyncAfterHydration") {
      model.hydrated = true;
      sync.applyEventsBatchCursor(model, {
        bootId: "b",
        streamId: "s",
        events: [{ seq: 10 }],
      });
      model.hydrated = false;
    }
    if (scenario === "changedBoot") {
      model.nextStreamId = "s2";
      sync.applyStateCursor(model, "b2");
    }
    model.state = restricted;
    sync.markMembersNeeded("c1");

    const deferred = sync.planReconciliation({
      ...snapshot,
      state: restricted,
      previousState: restricted,
      becameReady: scenario === "becameReady",
      changedBoot: scenario === "changedBoot",
      recovery: scenario === "recovery" ? { current: false } : undefined,
      sameList: scenario !== "recovery" && scenario !== "changedBoot",
    });
    assert(!deferred.reloadHistory, `${scenario}: deferred while restricted`);
    assert(!deferred.reloadMembers, `${scenario}: members deferred`);

    model.state = state;
    const lifted = sync.planReconciliation({
      ...snapshot,
      state,
      previousState: restricted,
      recovery: undefined,
    });
    assert(lifted.reloadHistory, `${scenario}: reloads once restriction lifts`);

    const settled = sync.planReconciliation({
      ...snapshot,
      state,
      previousState: state,
      recovery: undefined,
    });
    assert(!settled.reloadHistory, `${scenario}: does not reload twice`);
  }

  // When members alone are needed on lift without a history reload, reloadMembers triggers.
  const { model, state, snapshot, sync } = fixture();
  const restricted = { ...state, link: { push: "down", reason: "restricted" } };
  model.state = state;
  sync.markMembersNeeded("c1");
  const liftedMembers = sync.planReconciliation({
    ...snapshot,
    state,
    previousState: restricted,
    recovery: undefined,
  });
  assert(!liftedMembers.reloadHistory);
  assert(liftedMembers.reloadMembers);
});
