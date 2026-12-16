// Apply server frames to the shared model and notify views; depends on pure
// protocol helpers.
import {
  acceptEvent,
  applyChatPush,
  applyChatState,
  applyEvent as projectEvent,
  reconcilePending as reconcileRows,
  resetBoot,
} from "./protocol.js";
import { profileApiBase } from "./dom.js";
import { isRestricted } from "./model.js";

// A heartbeat can be a full legacy snapshot or a delta that reuses row
// objects. Compare all fields: a pin, mute or avatar may change without a
// newer list revision. A nested change conservatively invalidates the view.
function sameFields(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

export function createStateController(ctx, { fetchBootstrap } = {}) {
  const model = ctx.model;
  const scheduleFrame = globalThis.requestAnimationFrame?.bind(globalThis);
  let hydrateEpoch = 0;
  let resyncAfterHydration = false;
  let hydratedLinkChat = "";
  let draftsLoadedFor = "";
  let sweptFor = "";
  let liveStateReceived = false;
  let bootstrapController = null;
  let listDay = "";
  // Advance the model and cache immediately. Only acknowledge a live row
  // after its paint, while its chat is still visible and at the bottom.
  let pendingPaint = null;
  // A scroll or focus change can request a receipt while the DOM still
  // ends at the previous tail. Recheck visibility after the queued render.
  function deferReadUntilPaint() {
    if (
      !pendingPaint?.messages || pendingPaint.account !== model.account ||
      pendingPaint.chat !== model.active ||
      pendingPaint.generation !== model.historyGeneration
    ) return false;
    pendingPaint.markCurrent = true;
    return true;
  }
  function flushPaint() {
    const paint = pendingPaint;
    pendingPaint = null;
    if (!paint || paint.account !== model.account) return;
    if (paint.chats) {
      ctx.renderChats();
      if (paint.header && model.active === paint.header) {
        ctx.renderActiveHeader();
      }
    }
    if (
      paint.messages && paint.chat === model.active &&
      paint.generation === model.historyGeneration
    ) {
      ctx.renderMessages(paint.messages);
      if (paint.markCurrent) ctx.markCurrentRead();
      else if (
        paint.receipt &&
        model.messages.some((row) =>
          String(row.id) === paint.receipt && !row.unsent &&
          row.from !== model.account
        )
      ) acknowledge(paint.receipt);
    }
  }
  function acknowledge(id) {
    if (
      !ctx.isViewingChat() || isRestricted(model.state) ||
      ctx.isAtBottom?.() === false
    ) return;
    ctx.command("markRead", { chat: model.active, upTo: id })
      .catch(() => console.debug("[markRead] failed"));
  }
  function schedulePaint(mode, header = "") {
    if (!scheduleFrame) {
      if (mode !== "chats") return ctx.renderMessages(mode);
      ctx.renderChats();
      if (header) ctx.renderActiveHeader();
      return;
    }
    const schedule = !pendingPaint;
    if (!pendingPaint || pendingPaint.account !== model.account) {
      pendingPaint = { account: model.account };
    }
    if (schedule) scheduleFrame(flushPaint);
    if (mode === "chats") {
      pendingPaint.chats = true;
      if (header) pendingPaint.header = header;
    } else {
      if (
        pendingPaint.chat !== model.active ||
        pendingPaint.generation !== model.historyGeneration
      ) {
        pendingPaint.messages = null;
        pendingPaint.receipt = null;
        pendingPaint.markCurrent = false;
        pendingPaint.chat = model.active;
        pendingPaint.generation = model.historyGeneration;
        // Keep the first delivery synchronous for selection, scrolling and
        // quote navigation. Later events in the burst share one trailing paint.
        ctx.renderMessages(mode);
        return;
      }
      // A history correction in a burst may have inserted rows above the reader.
      if (pendingPaint.messages !== "history") pendingPaint.messages = mode;
    }
  }
  function isSameStream(incoming) {
    return Boolean(model.streamId && incoming && model.streamId === incoming);
  }
  function handOffLocalPreview(requestId, message) {
    const reqId = String(requestId || "");
    const url = model.localPreviews.get(reqId);
    if (!url) return;
    model.localPreviews.delete(reqId);
    if (
      message?.contentType === "IMAGE" && !message.mediaPath && message.id
    ) {
      const msgId = String(message.id);
      const old = model.localPreviews.get(msgId);
      if (old && old !== url) {
        try {
          URL.revokeObjectURL(old);
        } catch { /* ignore */ }
      }
      model.localPreviews.delete(msgId);
      model.localPreviews.set(msgId, url);
      return;
    }
    try {
      URL.revokeObjectURL(url);
    } catch { /* ignore */ }
  }
  function changeBoot(boot) {
    const result = resetBoot({
      boot: model.boot,
      seq: model.seq,
      eventsSeen: model.eventsSeen,
    }, boot);
    Object.assign(model, result.watermark);
    return result.changed;
  }
  async function hydrateFromCache() {
    const capturedEpoch = hydrateEpoch;
    const cached = await ctx.loadCachedSnapshot();
    if (capturedEpoch !== hydrateEpoch || !cached?.account) return;
    const cachedAccount = String(cached.account);
    const starting = model.state?.login?.status === "starting" &&
      (!model.account || model.account === cachedAccount);
    if ((model.state || model.account) && !starting) return;
    model.chats = Array.isArray(cached.chats) ? cached.chats.slice() : [];
    model.chatList = cached.chatList || null;
    model.account = cachedAccount;
    model.hydrated = true;
    resyncAfterHydration = false;
    ctx.renderLogin({ login: { status: "ok" } });
    ctx.renderAccount(cached.me, model.account);
    ctx.renderChats();
    if (model.linkChat) {
      const chat = model.linkChat;
      model.linkChat = "";
      hydratedLinkChat = chat;
      ctx.openChat(chat);
    }
  }
  async function hydrateFromBootstrap() {
    const canFetch = Boolean(fetchBootstrap) ||
      (typeof globalThis.fetch === "function" &&
        (globalThis.location?.protocol === "http:" ||
          globalThis.location?.protocol === "https:"));
    if (!canFetch || liveStateReceived) return;
    const controller = !fetchBootstrap && typeof AbortController === "function"
      ? new AbortController()
      : null;
    bootstrapController = controller;
    try {
      const response = await (fetchBootstrap
        ? fetchBootstrap()
        : fetch(`${profileApiBase()}/api/bootstrap`, {
          cache: "no-store",
          ...(controller ? { signal: controller.signal } : {}),
        }));
      if (!response?.ok || liveStateReceived || !model.signedIn) {
        void response?.body?.cancel?.().catch(() => {});
        return;
      }
      const payload = await response.json();
      if (
        liveStateReceived || !model.signedIn || !payload?.state ||
        typeof payload.state !== "object"
      ) {
        return;
      }
      model.bootstrapState = true;
      applyState(payload.state, { bootstrap: true });
    } catch {
      /* Fall back to the WebSocket state frame. */
    } finally {
      if (bootstrapController === controller) bootstrapController = null;
    }
  }
  function applyState(
    state,
    { bootstrap = false, fromBootstrap = false } = {},
  ) {
    if (!state || typeof state !== "object") return;
    const account = String(state.me?.mid || "");
    const previousAccount = model.account;
    const accountSwitch = Boolean(
      account && previousAccount && previousAccount !== account,
    );
    const loggedIn = state.login?.status === "ok" && Boolean(account);
    const loggedOut = state.login?.status === "idle" ||
      (state.login?.status === "error" && state.login?.settled === true);
    const wasHydrated = model.hydrated;
    const becameReady = !bootstrap && (wasHydrated || fromBootstrap) &&
      loggedIn;
    if (
      wasHydrated && (accountSwitch || loggedOut) && hydratedLinkChat &&
      !model.linkChat
    ) {
      model.linkChat = hydratedLinkChat;
    }
    if (
      (!bootstrap && (loggedIn || loggedOut || accountSwitch)) ||
      (bootstrap && (loggedOut || accountSwitch))
    ) {
      hydrateEpoch++;
      model.hydrated = false;
      hydratedLinkChat = "";
    }
    const boot = String(state.bootId || "");
    const streamSwitched = Boolean(
      model.nextStreamId && model.streamId &&
        model.nextStreamId !== model.streamId,
    );
    const changedBoot = streamSwitched
      ? ((model.streamId = model.nextStreamId),
        model.boot = boot,
        model.seq = 0,
        model.eventsSeen = false,
        true)
      : isSameStream(model.nextStreamId) && boot &&
          boot !== model.boot
      ? ((model.boot = boot), false)
      : changeBoot(boot);
    if (model.hydrated && changedBoot) resyncAfterHydration = true;
    const keepHydrated = (model.hydrated || fromBootstrap) &&
      state.login?.status === "starting" &&
      Boolean(previousAccount) &&
      (!account || account === previousAccount);
    if (keepHydrated) {
      model.hydrated = true;
      if (changedBoot) resyncAfterHydration = true;
    }
    const previousState = model.state;
    let sameList = false;
    if (!keepHydrated) {
      const next = applyChatState(model, state);
      if (
        loggedIn && previousState?.login?.status === "ok" &&
        account === previousAccount && !wasHydrated && !changedBoot &&
        next.chats.length === model.chats.length
      ) {
        sameList = sameFields(model.chatList, next.chatList) &&
          next.chats.every((row, i) => sameFields(row, model.chats[i]));
        if (sameList) next.chats = model.chats;
      }
      Object.assign(model, next);
    }
    model.state = state;
    if (account) {
      if (accountSwitch) {
        draftsLoadedFor = "";
        model.suggestions?.clear?.();
        ctx.renderSuggestions?.();
        ctx.saveComposer({ allowComposing: true });
        ctx.abortUploads?.();
        ctx.resetComposerSync?.();
        model.retryFile = null;
        model.files?.clear();
        ctx.closeChat();
        model.stickerPacks = null;
        ctx.clearAccountCache(previousAccount);
        ctx.clearMediaCache();
        for (const [id, message] of model.sent) {
          if (message.from === previousAccount) model.sent.delete(id);
        }
        for (const [id, entry] of model.sending ?? []) {
          if (entry?.account === previousAccount) model.sending.delete(id);
        }
        for (const [id, message] of model.queued) {
          if (message.from === previousAccount) model.queued.delete(id);
        }
      }
      if (account !== sweptFor) {
        // A switch seen above clears the account this page knew. Copies of
        // any other account stay when live state beat the cached read, or
        // when an earlier page missed the switch, so sweep them once per
        // account. The media cache is shared, so it goes only when another
        // account's copies were there.
        sweptFor = account;
        const mediaCleared = accountSwitch;
        ctx.clearOtherAccountCaches(account).then((found) => {
          if (found && !mediaCleared) return ctx.clearMediaCache();
        });
      }
      model.account = account;
      ctx.setLastAccount(account);
    } else if (loggedOut) {
      ctx.clearLastAccount(previousAccount);
      if (previousAccount) ctx.clearAccountCache(previousAccount);
      else ctx.clearAllLocalCache();
      ctx.clearMediaCache();
      for (const [id, message] of model.sent) {
        if (message.from === previousAccount) model.sent.delete(id);
      }
      for (const [id, entry] of model.sending ?? []) {
        if (entry?.account === previousAccount) model.sending.delete(id);
      }
      for (const [id, message] of model.queued) {
        if (message.from === previousAccount) model.queued.delete(id);
      }
      model.files?.clear();
      model.retryFile = null;
      ctx.abortUploads?.();
      ctx.resetComposerSync?.();
      model.account = "";
      draftsLoadedFor = "";
      model.suggestions?.clear?.();
      ctx.renderSuggestions?.();
      ctx.closeChat();
      model.stickerPacks = null;
    }
    if (!bootstrap && (loggedIn || loggedOut || accountSwitch)) {
      ctx.flushSendQueue();
    }
    if (
      loggedIn && Array.isArray(state.chats) &&
      (!sameList || !sameFields(previousState.me, state.me))
    ) {
      saveCurrentList();
    }
    ctx.renderLogin(
      keepHydrated ? { ...state, login: { status: "ok" } } : state,
    );
    if (!keepHydrated) ctx.renderAccount(state.me, account);
    if (!keepHydrated && model.account && model.linkChat) {
      const chat = model.linkChat;
      model.linkChat = "";
      if (model.active !== chat) ctx.openChat(chat);
    }
    ctx.renderNotices();
    const today = new Date().toDateString();
    if (
      !sameList || pendingPaint?.chats || listDay !== today ||
      !sameFields(previousState.categories, state.categories)
    ) {
      if (pendingPaint) pendingPaint.chats = false;
      listDay = today;
      ctx.renderChats();
      if (model.active) ctx.renderActiveHeader();
    }
    ctx.syncNotifications?.(loggedIn ? account : "");
    // Older stub versions keep the event ring in state.json.
    if (Array.isArray(state.events)) {
      consumeEvents({ bootId: boot, events: state.events });
    }
    if (loggedIn && model.connected && draftsLoadedFor !== account) {
      Promise.resolve(ctx.refreshDaemonDrafts?.()).then((ok) => {
        if (ok !== false && model.account === account) {
          draftsLoadedFor = account;
        }
      }).catch(() => {});
    }
    const clearCached = changedBoot || (becameReady && resyncAfterHydration);
    if (!bootstrap && (loggedIn || loggedOut || accountSwitch)) {
      resyncAfterHydration = false;
    }
    if (
      !model.hydrated &&
      (clearCached || (becameReady && model.active && model.connected))
    ) {
      if (clearCached) ctx.clearHistoryCache();
      if (model.active && model.connected && !isRestricted(model.state)) {
        ctx.loadHistory(model.active, ctx.isViewingChat(), clearCached);
      }
    }
  }
  function saveCurrentList() {
    if (model.account && model.state?.login?.status === "ok") {
      ctx.saveCachedSnapshot(model.account, {
        me: model.state.me,
        chats: model.chats,
        chatList: model.chatList,
      });
    }
  }
  function applyChatPatch(row, revision, boot) {
    const updated = applyChatPush(model, row, revision, boot);
    if (updated === model) return;
    Object.assign(model, updated);
    saveCurrentList();
    schedulePaint(
      "chats",
      model.active === String(row.mid) ? model.active : "",
    );
  }
  function consumeEvents(payload) {
    if (!payload || typeof payload !== "object") return;
    const boot = String(payload.bootId || "");
    const incomingStream = typeof payload.streamId === "string"
      ? payload.streamId
      : "";
    const streamChanged = Boolean(
      incomingStream && model.streamId && incomingStream !== model.streamId,
    );
    const sameStreamRestart = isSameStream(incomingStream) && boot &&
      boot !== model.boot;
    if (streamChanged) {
      model.boot = "";
      model.seq = 0;
      model.eventsSeen = false;
    }
    const changed = sameStreamRestart
      ? ((model.boot = boot), false)
      : (changeBoot(boot) || streamChanged);
    if (incomingStream) {
      model.streamId = incomingStream;
      model.nextStreamId = incomingStream;
    }
    const events = Array.isArray(payload.events)
      ? payload.events.filter((event) => Number.isFinite(event?.seq)).sort((
        a,
        b,
      ) => a.seq - b.seq)
      : [];
    const gap = (model.eventsSeen && model.seq > 0 && events.length > 0 &&
      events[0].seq > model.seq + 1) || payload.truncated === true;
    if (changed || gap) {
      if (model.hydrated) {
        resyncAfterHydration = true;
      } else {
        ctx.clearHistoryCache();
        if (model.active && model.connected && !isRestricted(model.state)) {
          ctx.loadHistory(model.active, ctx.isViewingChat(), true);
        }
      }
    }
    for (const event of events) consumeEvent(event, boot, incomingStream);
    // An incremental frame carries the ring's last seq. A first page gets
    // no events, only this watermark; a page ahead of the file keeps its own.
    const last = Number(payload.seq);
    if (Number.isSafeInteger(last) && last > model.seq) model.seq = last;
    model.eventsSeen = true;
  }
  function reconcilePending(chat, rows) {
    for (const row of rows) {
      if (row?.from !== model.account || !row.requestId) continue;
      const id = String(row.requestId), sent = model.sent.get(id);
      if (sent?.from === model.account && sent.chat === chat) {
        model.sent.delete(id);
      }
      const queued = model.queued.get(id);
      if (queued?.from === model.account && queued.chat === chat) {
        model.queued.delete(id);
      }
      const sending = model.sending?.get(id);
      if (sending?.account === model.account && sending.chat === chat) {
        model.sending.delete(id);
      }
      handOffLocalPreview(id, row);
    }
    const pending = ctx.pendingFor(chat);
    const remaining = reconcileRows(pending, rows, model.account);
    if (remaining !== pending) ctx.writePending(chat, remaining);
  }
  function consumeEvent(event, boot, streamId = "") {
    const streamChanged = Boolean(
      streamId && model.streamId && streamId !== model.streamId,
    );
    if (streamChanged) {
      model.boot = "";
      model.seq = 0;
      model.eventsSeen = false;
    } else if (isSameStream(streamId) && boot && boot !== model.boot) {
      model.boot = boot;
    }
    if (streamId) {
      model.streamId = streamId;
      model.nextStreamId = streamId;
    }
    const result = acceptEvent(
      { boot: model.boot, seq: model.seq, eventsSeen: model.eventsSeen },
      event,
      boot,
    );
    Object.assign(model, result.watermark);
    if (result.changed || streamChanged) {
      if (model.hydrated) {
        resyncAfterHydration = true;
      } else {
        ctx.clearHistoryCache();
        if (model.active && model.connected && !isRestricted(model.state)) {
          ctx.loadHistory(model.active, ctx.isViewingChat(), true);
        }
      }
    }
    if (!result.accepted) return;
    if (event.kind === "draft") {
      ctx.applyDraftEvent?.(event);
      return;
    }
    const chat = String(event.chat || "");
    if (event.kind === "deleteChat" && chat) {
      ctx.abortUploads?.({ chat });
      ctx.removeChatCache?.(chat);
      model.chats = model.chats.filter((row) => String(row.mid) !== chat);
      saveCurrentList();
      ctx.renderChats();
      if (model.active === chat) ctx.closeChat();
      return;
    }
    if (event.kind === "message") ctx.messageSound(chat, event.message);
    if (
      event.kind === "message" && event.message?.requestId &&
      event.message.from === model.account
    ) {
      const id = String(event.message.requestId), sent = model.sent.get(id);
      if (sent?.from === model.account && sent.chat === chat) {
        model.sent.delete(id);
      }
      const queued = model.queued.get(id);
      if (queued?.from === model.account && queued.chat === chat) {
        model.queued.delete(id);
      }
      const sending = model.sending?.get(id);
      if (sending?.account === model.account && sending.chat === chat) {
        model.sending.delete(id);
      }
      handOffLocalPreview(id, event.message);
      ctx.forgetPending(chat, id);
    }
    if (event.kind === "history" && Array.isArray(event.messages)) {
      reconcilePending(chat, event.messages);
    }
    if (chat !== model.active) {
      if (chat && model.account) ctx.cacheHistoryEvent(chat, event);
      return;
    }
    if (model.loading) {
      model.historyEvents.push({ event, applied: false });
      return;
    }
    // Keep live updates immediate while retaining them for an older page that
    // may have been read before the event arrived.
    if (model.loadingOlder) model.historyEvents.push({ event, applied: true });
    applyEvent(event);
  }
  function applyEvent(event, render = true) {
    if (event.kind === "deleteMessage" && event.messageId) {
      const deletedId = String(event.messageId);
      closeReactionPicker(deletedId);
      if (model.reply && String(model.reply.id) === deletedId) {
        ctx.cancelReply?.();
      }
    }
    const previous = model.messages;
    model.messages = projectEvent(
      previous,
      event,
      model.account,
      model.readerCount,
    );
    const receipt = event.kind === "message" && event.message?.id &&
        event.message.from !== model.account && !event.message.unsent &&
        ctx.isViewingChat() && !isRestricted(model.state) &&
        ctx.isAtBottom?.() !== false
      ? String(event.message.id)
      : "";
    if (render) {
      if (model.account && model.active) {
        ctx.cacheHistoryEvent(model.active, event);
      }
      // The cached window may differ from the visible one. Project into
      // both before skipping a paint that would only repeat a read count.
      if (event.kind === "read" && previous === model.messages) return;
      schedulePaint(event.kind === "message" ? "follow" : "history");
    }
    if (receipt) {
      if (render && pendingPaint?.messages) pendingPaint.receipt = receipt;
      else acknowledge(receipt);
    }
  }
  function onFrame(frame) {
    if (frame.web === "state") {
      liveStateReceived = true;
      const fromBootstrap = model.bootstrapState;
      model.bootstrapState = false;
      bootstrapController?.abort();
      bootstrapController = null;
      applyState(frame.state, { fromBootstrap });
    } else if (frame.web === "events") consumeEvents(frame.events);
    else if (frame.event) consumeEvent(frame.event, frame.boot, frame.streamId);
    else if (frame.chat) {
      applyChatPatch(frame.chat, frame.chatsRevision, frame.boot);
    }
  }
  function scheduleToastHide(callback) {
    clearTimeout(model.toastTimer);
    model.toastTimer = setTimeout(callback, 6000);
  }
  function toggleReactionPicker(id) {
    if (model.openReactions.has(id)) {
      model.openReactions.delete(id);
      return false;
    }
    model.openReactions.add(id);
    return true;
  }
  function closeReactionPicker(id) {
    model.openReactions.delete(id);
  }
  function resetReactionPickers() {
    model.openReactions.clear();
  }
  return {
    hydrateFromCache,
    hydrateFromBootstrap,
    deferReadUntilPaint,
    onFrame,
    applyEvent,
    reconcilePending,
    scheduleToastHide,
    toggleReactionPicker,
    closeReactionPicker,
    resetReactionPickers,
  };
}
