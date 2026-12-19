// One engine per page. The shared model owns the account, active chat and
// cursor. The engine owns recovery decisions, not sockets, timers or UI work.
import { acceptEvent, resetBoot } from "./protocol.js";
import { isRestricted } from "./model.js";

const REUSE_WINDOW_MS = 30_000;
const CURSOR_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function cursor(model, id, version) {
  const seq = Number(model.seq);
  return model.eventsSeen && CURSOR_ID_RE.test(String(id || "")) &&
      Number.isSafeInteger(seq) && seq >= 0
    ? `enil-events-${version}.${id}.${seq}`
    : "";
}

export function eventsProtocol(model) {
  return cursor(model, model.boot, "v1") || "enil-events-v1.tail";
}

export function streamProtocol(model) {
  return cursor(model, model.streamId, "v2");
}

export function isGroupChat(chat) {
  return typeof chat === "string" &&
    (chat.startsWith("c") || chat.startsWith("r"));
}

function isNonNegativeSeq(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isUnsettledLogin(state) {
  const login = state?.login;
  return Boolean(
    login && login.status !== "ok" && login.status !== "idle" &&
      !(login.status === "error" && login.settled === true),
  );
}

// The same durable stream can survive a daemon boot. Switching streams,
// however, invalidates both the sequence and the previous watermark.
// State snapshots announce a boot without confirming its durable event head,
// so keep the cursor's boot until an authoritative replay or live event arrives.
function alignCursor(model, boot, streamId, { updateBoot = true } = {}) {
  if (streamId && model.streamId && streamId !== model.streamId) {
    Object.assign(model, { streamId, boot, seq: 0, eventsSeen: false });
    return true;
  }
  if (streamId && model.streamId === streamId) {
    if (updateBoot && boot) model.boot = boot;
    return false;
  }
  const result = resetBoot({
    boot: model.boot,
    seq: model.seq,
    eventsSeen: model.eventsSeen,
  }, boot);
  Object.assign(model, result.watermark);
  return result.changed;
}

export function createSyncEngine({ now = () => performance.now() } = {}) {
  let attempt = null;
  let recoveryPending = false;
  let resyncAfterHydration = false;
  let historyOwed = false;
  let volatileTail = null;
  let historyLiveLoaded = false;
  let historyCheckedAt = -Infinity;
  let members = "idle";
  let draftsLoadedFor = "";
  let draftsCheckedAt = -Infinity;

  function isFresh(checkedAt) {
    const age = now() - checkedAt;
    return age >= 0 && age < REUSE_WINDOW_MS;
  }

  function beginAttempt(model, { quiet = false, resyncing = quiet } = {}) {
    // A streamless live event was delivered without a durable insert. Ask
    // for its sequence again in case another boot has since reused it.
    const offered = volatileTail && volatileTail.boot === model.boot &&
        volatileTail.stream === model.streamId && volatileTail.seq < model.seq
      ? { ...model, seq: volatileTail.seq }
      : model;
    const stream = streamProtocol(offered);
    const protocols = ["enil-state-delta-v1", eventsProtocol(offered)];
    if (stream) protocols.push(stream);
    const reconnect = Boolean(model.everConnected);
    attempt = {
      id: Symbol(),
      reconnect,
      quiet,
      resyncing,
      ready: false,
      confirmed: false,
      stream,
      boot: model.boot,
      seq: model.seq,
    };
    return { attemptId: attempt.id, protocols, reconnect };
  }

  function confirmStream(id, frame, model) {
    if (
      !attempt || id !== attempt.id || typeof frame.streamId !== "string" ||
      !frame.streamId
    ) return;
    attempt.confirmed = frame.current === true && !!attempt.stream &&
      attempt.stream === streamProtocol(model) &&
      frame.streamId === model.streamId;
    model.nextStreamId = frame.streamId;
  }

  function onStateResync(id) {
    if (!attempt || id !== attempt.id) return "ignore";
    return attempt.resyncing ? "close" : "quiet-resync";
  }

  function onStateFrame(id, frame, model) {
    if (!attempt || id !== attempt.id || attempt.ready) return null;
    attempt.ready = true;
    attempt.resyncing = false;
    const { reconnect, quiet, confirmed, boot, seq } = attempt;
    const current = confirmed && !quiet && !!boot &&
      boot === frame.state?.bootId &&
      seq === model.seq && attempt.stream === streamProtocol(model);
    return { reconnect, recovery: reconnect ? { current } : undefined };
  }

  function onDisconnect() {
    attempt = null;
    if (members === "loading") members = "needed";
  }

  function resetChat() {
    historyOwed = false;
    historyLiveLoaded = false;
    historyCheckedAt = -Infinity;
    members = "idle";
  }

  function onAccountReset() {
    resetChat();
    draftsLoadedFor = "";
    draftsCheckedAt = -Infinity;
  }

  function onStopped() {
    onDisconnect();
    recoveryPending = false;
    resyncAfterHydration = false;
    onAccountReset();
  }

  // A transport snapshot can precede LINE login. A later settled snapshot
  // must reconcile without relying on the earlier cursor confirmation.
  function receiveStateFrame(state, incoming) {
    const recovery = recoveryPending ? { current: false } : incoming;
    recoveryPending = Boolean(recovery && isUnsettledLogin(state));
    return recovery;
  }

  function needsReload(model, discontinuity) {
    if (!discontinuity) return false;
    // A different client can lift the restriction without reconnecting us.
    if (model.active && isRestricted(model.state)) historyOwed = true;
    historyCheckedAt = draftsCheckedAt = -Infinity;
    if (model.hydrated || isUnsettledLogin(model.state)) {
      resyncAfterHydration = true;
      return false;
    }
    return true;
  }

  function applyEventsBatchCursor(model, payload) {
    const boot = String(payload.bootId || "");
    const streamId = typeof payload.streamId === "string"
      ? payload.streamId
      : "";
    const events = Array.isArray(payload.events)
      ? payload.events.filter((event) => Number.isFinite(event?.seq)).sort((
        a,
        b,
      ) => a.seq - b.seq)
      : [];
    const emptyBatch = Array.isArray(payload.events) &&
      payload.events.length === 0;
    // Older bridges omit reason on a streamless query failure. A failed or
    // unknown response must not confirm a boot, a stream, or a watermark.
    const reasonOmitted = payload.reason === undefined;
    const failed = reasonOmitted
      ? !streamId && payload.truncated === true && emptyBatch
      : (payload.reason !== "head-regressed" && payload.reason !== "gap") ||
        !streamId || !emptyBatch || payload.truncated !== true ||
        !isNonNegativeSeq(payload.seq);
    if (failed) {
      return {
        events: [],
        needsReload: needsReload(model, true),
        replaceHistory: false,
      };
    }
    const sameStream = Boolean(streamId && model.streamId === streamId);
    const priorBoot = model.boot;
    const changed = alignCursor(model, boot, streamId);
    if (streamId) model.streamId = model.nextStreamId = streamId;
    // After a failed final event insert and restart, the new boot's durable
    // head can sit below the client's last live seq from the prior boot.
    const restarted = sameStream && Boolean(boot && priorBoot) &&
      boot !== priorBoot;
    const reused = restarted && volatileTail?.boot === priorBoot &&
      volatileTail.stream === streamId;
    const rollback = restarted &&
      (reasonOmitted || payload.reason === "head-regressed" || reused) &&
      payload.truncated === true && emptyBatch &&
      isNonNegativeSeq(payload.seq) && payload.seq < model.seq;
    if (rollback) {
      model.seq = payload.seq;
      model.eventsSeen = true;
    }
    // A restarted writer may have already reused the failed sequence before
    // this replay. Its head can equal or exceed the offered live cursor.
    if (
      reused && !rollback && payload.truncated !== true &&
      payload.seq === volatileTail.seq + events.length &&
      events.every((event, index) => event.seq === volatileTail.seq + index + 1)
    ) {
      model.seq = volatileTail.seq;
    }
    if (changed || reused) volatileTail = null;
    const gap = model.eventsSeen && model.seq > 0 && events.length > 0 &&
      events[0].seq > model.seq + 1;
    return {
      boot,
      streamId,
      events,
      seq: payload.seq,
      replaceHistory: reused || payload.truncated === true,
      needsReload: needsReload(
        model,
        changed || gap || reused || payload.truncated === true,
      ),
    };
  }

  function applyEventCursor(model, event, boot, streamId = "") {
    const nextBoot = String(boot || "");
    // When the daemon was still starting there may be no replay. Let
    // acceptEvent reset the prior boot if its last live seq was reused.
    const valid = isNonNegativeSeq(event?.seq) && event.seq > 0;
    const changed = streamId && model.streamId
      ? alignCursor(model, nextBoot, streamId, {
        updateBoot: valid && event.seq > model.seq,
      })
      : false;
    if (streamId) model.streamId = model.nextStreamId = streamId;
    if (!valid) {
      return { accepted: false, needsReload: needsReload(model, changed) };
    }
    const result = acceptEvent(
      { boot: model.boot, seq: model.seq, eventsSeen: model.eventsSeen },
      event,
      nextBoot,
    );
    Object.assign(model, result.watermark);
    if (result.accepted && model.streamId) {
      if (streamId) volatileTail = null;
      else if (
        volatileTail?.boot !== nextBoot ||
        volatileTail.stream !== model.streamId
      ) {
        volatileTail = {
          boot: nextBoot,
          stream: model.streamId,
          seq: event.seq - 1,
        };
      }
    }
    return {
      accepted: result.accepted,
      needsReload: needsReload(model, changed || result.changed),
    };
  }

  function advanceEventsWatermark(model, seq) {
    const last = Number(seq);
    if (Number.isSafeInteger(last) && last > model.seq) model.seq = last;
    model.eventsSeen = true;
  }

  function canReuseHistory(model) {
    if (
      !historyLiveLoaded || !isFresh(historyCheckedAt) || model.loading ||
      model.loadingOlder ||
      !model.messages?.length || model.queued?.size || model.sending?.size ||
      model.sent?.size || model.uploads?.size
    ) return false;
    const row = model.chats.find((item) => item.mid === model.active);
    return row?.unread === 0 &&
      !model.messages.some((m) => m.pending || m.decryptFailed);
  }

  function planReconciliation(
    {
      model,
      previousState,
      state,
      account,
      boot,
      bootstrap,
      loggedIn,
      loggedOut,
      accountSwitch,
      becameReady,
      sameList,
      changedBoot,
      recovery,
    },
  ) {
    const unchanged = recovery?.current && sameList && !becameReady &&
      !changedBoot && !accountSwitch &&
      previousState?.bootId === boot &&
      previousState.chatsRevision === state.chatsRevision &&
      previousState.link?.push === "up" && !previousState.refresh?.failures &&
      !isRestricted(previousState) && !isRestricted(state) &&
      state.link?.push === "up" && !state.refresh?.failures;
    const clearCached = changedBoot ||
      ((becameReady || (!bootstrap && loggedIn)) && resyncAfterHydration);
    if (!bootstrap && (loggedIn || loggedOut || accountSwitch)) {
      resyncAfterHydration = false;
    }
    const canLoad = !model.hydrated && model.active && model.connected &&
      !isRestricted(model.state);
    const recovering = recovery && loggedIn && !accountSwitch;
    const wantsReload = clearCached || becameReady ||
      (recovering && !(unchanged && canReuseHistory(model)));
    if (
      !canLoad && !model.hydrated && model.active && loggedIn && !bootstrap &&
      !accountSwitch && isRestricted(model.state) && wantsReload
    ) {
      historyOwed = true;
    }
    const resumeHistory = historyOwed && canLoad && loggedIn && !bootstrap &&
      !accountSwitch;
    if (resumeHistory || accountSwitch || loggedOut) historyOwed = false;
    const reload = canLoad && (wantsReload || resumeHistory);
    return {
      clearHistoryCache: !model.hydrated && clearCached,
      replaceLoading: Boolean(clearCached || recovery || resumeHistory),
      reloadHistory: Boolean(reload),
      reloadMembers: Boolean(
        canLoad && (recovering || isRestricted(previousState)) && !reload &&
          members === "needed",
      ),
      refreshDrafts: Boolean(
        loggedIn && model.connected &&
          (recovery || draftsLoadedFor !== account),
      ),
      reuseDrafts: Boolean(
        unchanged && draftsLoadedFor === account && isFresh(draftsCheckedAt),
      ),
    };
  }

  return {
    beginAttempt,
    confirmStream,
    onStateResync,
    onStateFrame,
    onDisconnect,
    onStopped,
    isSnapshotReady: () => Boolean(attempt?.ready),
    receiveStateFrame,
    planReconciliation,
    onAccountReset,
    onHydrated() {
      resyncAfterHydration = false;
    },
    markResyncAfterHydration() {
      resyncAfterHydration = true;
    },
    applyStateCursor(model, boot) {
      return alignCursor(model, boot, model.nextStreamId || model.streamId, {
        updateBoot: false,
      });
    },
    applyEventsBatchCursor,
    applyEventCursor,
    advanceEventsWatermark,
    resetChat,
    isHistoryLiveLoaded: () => historyLiveLoaded,
    onHistoryLoading() {
      historyCheckedAt = -Infinity;
    },
    onHistoryLoaded(live) {
      historyLiveLoaded = true;
      historyCheckedAt = live ? now() : -Infinity;
    },
    markMembersNeeded(chat) {
      if (isGroupChat(chat)) members = "needed";
    },
    onMembersLoading() {
      members = "loading";
    },
    onMembersFinished(retry = false) {
      members = retry ? "needed" : "idle";
    },
    needsMembers: () => members === "needed",
    markDraftsAccountLoaded(account) {
      draftsLoadedFor = account;
    },
    invalidateDrafts() {
      draftsCheckedAt = -Infinity;
    },
    onDraftsLoaded(account) {
      draftsLoadedFor = account;
      draftsCheckedAt = now();
    },
  };
}
