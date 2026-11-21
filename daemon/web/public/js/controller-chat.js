// Chat navigation and history requests. Uses protocol projections and injected
// view actions.
import { applyEvent, firstUnreadIndex, mergeHistory } from "./protocol.js";
import { PREVIEW_CACHE_MAX, putPreview } from "./preview-cache.js";
import { makeHistoryCache } from "./history-cache.js";
import { currentProfile } from "./dom.js";
export function createChatController(ctx) {
  const model = ctx.model;
  const historyCache = makeHistoryCache();
  const previewRetries = new Set();
  let membersGeneration = 0;
  let previewGeneration = 0;
  let stoppedBefore = null;
  let cachedIds = new Set();
  let historyLiveLoaded = false;
  let activeHydration = null;
  let needsMembers = false;
  let openSession = 0;
  const bgIdbQueue = new Map();
  const bgChatEpoch = new Map();
  let globalCacheEpoch = 0;
  function bumpChatCacheEpoch(account, chat) {
    const key = `${account}\0${chat}`;
    bgChatEpoch.set(key, (bgChatEpoch.get(key) || 0) + 1);
  }
  function clearTransientMediaState() {
    previewGeneration++;
    previewRetries.clear();
    model.previews.clear();
    model.previewPending.clear();
    for (const url of model.localPreviews.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch { /* ignore */ }
    }
    model.localPreviews.clear();
    model.uploadProgress.clear();
    model.uploads.clear();
  }
  function clearChatNotifications(chat) {
    if (!chat) return;
    try {
      navigator.serviceWorker?.controller?.postMessage({
        type: "clear-chat",
        profile: currentProfile(),
        chat,
      });
    } catch { /* ignore when service worker is unavailable */ }
  }
  function snapshotActiveHistory() {
    if (model.active && model.account && !model.loading && !activeHydration) {
      bumpChatCacheEpoch(model.account, model.active);
      historyCache.set(model.account, model.active, model.messages);
      ctx.saveCachedHistory(model.account, model.active, model.messages);
    }
  }
  function cacheHistoryEvent(chat, event) {
    const account = model.account;
    if (!account || !chat) return;
    if (
      activeHydration && activeHydration.account === account &&
      activeHydration.chat === chat
    ) {
      activeHydration.events.push(event);
      return;
    }
    const readerCount = chat.startsWith("u") ? 1 : 0;
    const key = `${account}\0${chat}`;
    if (!bgIdbQueue.has(key)) {
      const updated = historyCache.apply(account, chat, event, readerCount);
      if (updated?.length) {
        const write = ctx.saveCachedHistory(account, chat, updated);
        if (write && typeof write.then === "function") {
          const tracked = Promise.resolve(write).catch(() => {}).finally(() => {
            if (bgIdbQueue.get(key) === tracked) bgIdbQueue.delete(key);
          });
          bgIdbQueue.set(key, tracked);
        }
        return;
      }
      if (chat === model.active && !model.loading && !activeHydration) {
        snapshotActiveHistory();
        return;
      }
    }
    const capturedGlobal = globalCacheEpoch;
    const capturedChat = bgChatEpoch.get(key) || 0;
    const prev = bgIdbQueue.get(key) || Promise.resolve();
    const job = prev.then(async () => {
      if (
        capturedGlobal !== globalCacheEpoch ||
        (bgChatEpoch.get(key) || 0) !== capturedChat ||
        model.account !== account
      ) return;
      const next = historyCache.apply(account, chat, event, readerCount);
      if (!next) {
        const stored = await ctx.loadCachedHistory(account, chat);
        if (
          capturedGlobal !== globalCacheEpoch ||
          (bgChatEpoch.get(key) || 0) !== capturedChat ||
          model.account !== account || !Array.isArray(stored) || !stored.length
        ) return;
        const projected = applyEvent(stored, event, account, readerCount)
          .filter((m) => m && !m.pending);
        historyCache.set(account, chat, projected);
        await ctx.saveCachedHistory(account, chat, projected);
        return;
      }
      if (next?.length) await ctx.saveCachedHistory(account, chat, next);
    }).catch(() => {}).finally(() => {
      if (bgIdbQueue.get(key) === job) bgIdbQueue.delete(key);
    });
    bgIdbQueue.set(key, job);
  }
  function clearHistoryCache() {
    globalCacheEpoch++;
    bgChatEpoch.clear();
    historyCache.clear();
  }
  // An open chat is one history entry, so a phone's back gesture (and the
  // app's back key) returns to the list instead of leaving the page. Our own
  // backToList() drops that entry with history.back(); its popstate then
  // finds the chat already closed, or reopened meanwhile and owed an entry.
  let droppingEntry = false;
  function pushChatEntry() {
    try {
      history.pushState({ ...history.state, chat: true }, "");
    } catch {
      /* Back then leaves the page, as it did before. */
    }
  }
  globalThis.addEventListener("popstate", () => {
    if (droppingEntry) {
      droppingEntry = false;
      if (model.chatOpen && !history.state?.chat) pushChatEntry();
    } else if (model.chatOpen && !history.state?.chat) showList();
  });
  function firstConfirmed() {
    return model.messages.find((m) => !m.pending && m.id);
  }
  function refreshOlderAvailability() {
    if (!model.noOlder) {
      stoppedBefore = null;
      return;
    }
    if (
      !stoppedBefore || stoppedBefore.chat !== model.active ||
      stoppedBefore.generation !== model.historyGeneration
    ) {
      stoppedBefore = null;
      return;
    }
    const first = firstConfirmed();
    if (first && String(first.id) !== stoppedBefore.id) {
      model.noOlder = false;
      stoppedBefore = null;
    }
  }
  function markCurrentRead(force = false) {
    if (force ? !model.active : !ctx.isViewingChat()) return;
    const latest = [...model.messages].reverse().find((message) =>
      !message.pending && message.from !== model.account && message.id
    );
    if (latest) {
      clearChatNotifications(model.active);
      ctx.command("markRead", { chat: model.active, upTo: String(latest.id) })
        .catch(() => console.debug("[markRead] failed"));
    }
  }
  function closeChat() {
    membersGeneration++;
    openSession++;
    stoppedBefore = null;
    cachedIds = new Set();
    historyLiveLoaded = false;
    if (activeHydration) {
      activeHydration.superseded = true;
      activeHydration = null;
    }
    needsMembers = false;
    clearHistoryCache();
    model.historyGeneration++;
    model.active = "";
    model.newChat = null;
    model.chatOpen = false;
    model.messages = [];
    model.unreadMarkCount = 0;
    model.unreadMarkId = "";
    model.reply = null;
    model.loading = false;
    model.loadingOlder = false;
    model.historyEvents = [];
    clearTransientMediaState();
    ctx.closeStickerPicker();
    ctx.setMentionOpen(false);
    ctx.hideChat();
    ctx.reportFocus();
    ctx.renderMessages("preserve");
  }
  function loadMembers(chat, account, generation) {
    if (!(chat.startsWith("c") || chat.startsWith("r"))) return;
    ctx.command("members", { chat }).then((members) => {
      if (
        generation === membersGeneration && model.account === account &&
        model.active === chat && Array.isArray(members)
      ) {
        model.readerCount = members.length;
        model.members = members;
        model.membersError = "";
        ctx.updateMentionPicker();
      }
    }).catch((error) => {
      if (
        generation !== membersGeneration || model.account !== account ||
        model.active !== chat
      ) return;
      model.membersError = error?.message || ctx.t("membersUnavailable");
      ctx.updateMentionPicker();
    });
  }
  function openChat(chat) {
    const generation = ++membersGeneration, account = model.account;
    // Narrow only, like showList(): side by side, closing a chat shows
    // nothing new, and a back that does nothing looks broken.
    if (
      !model.chatOpen && !history.state?.chat && globalThis.innerWidth <= 700
    ) pushChatEntry();
    stoppedBefore = null;
    historyLiveLoaded = false;
    needsMembers = false;
    if (model.newChat?.mid !== chat) model.newChat = null;
    if (model.active) {
      snapshotActiveHistory();
      if (model.loading && model.historyEvents.length) {
        for (const entry of model.historyEvents) {
          cacheHistoryEvent(model.active, entry.event);
        }
      }
      ctx.saveComposer();
    }
    if (
      activeHydration && !activeHydration.settled &&
      activeHydration.events.length && activeHydration.promise
    ) {
      bgIdbQueue.set(activeHydration.key, activeHydration.promise);
    }
    activeHydration = null;
    const openId = ++openSession;
    model.historyGeneration++;
    model.active = chat;
    const row = model.chats.find((item) => String(item.mid) === chat);
    model.unreadMarkCount = Number(row?.unread || 0);
    model.unreadMarkId = "";
    model.chatOpen = true;
    const sent = [
      ...model.sent.values(),
      ...model.uploads.values(),
      ...model.queued.values(),
    ].filter(
      (message) => message.chat === chat && message.from === model.account,
    );
    const cached = historyCache.get(account, chat);
    cachedIds = cached
      ? new Set(cached.map((m) => String(m.id || "")).filter(Boolean))
      : new Set();
    model.messages = cached ? mergeHistory(cached, sent, model.account) : sent;
    if (!cached && account) {
      const key = `${account}\0${chat}`;
      const capturedGlobal = globalCacheEpoch;
      const capturedChat = bgChatEpoch.get(key) || 0;
      const pendingBg = bgIdbQueue.get(key);
      const hydration = {
        key,
        account,
        chat,
        openId,
        events: [],
        superseded: false,
        settled: false,
        promise: null,
      };
      activeHydration = hydration;
      const readCached = pendingBg
        ? pendingBg.then(() =>
          historyCache.get(account, chat) ||
          ctx.loadCachedHistory(account, chat)
        )
        : ctx.loadCachedHistory(account, chat);
      hydration.promise = readCached.then(
        async (rows) => {
          if (
            !Array.isArray(rows) || !rows.length || hydration.superseded ||
            capturedGlobal !== globalCacheEpoch ||
            (bgChatEpoch.get(key) || 0) !== capturedChat ||
            model.account !== account
          ) return;
          if (activeHydration === hydration) activeHydration = null;
          const pendingEvents = hydration.events.splice(0);
          if (
            openId === openSession && !historyLiveLoaded &&
            model.active === chat
          ) {
            cachedIds = new Set(
              rows.map((m) => String(m.id || "")).filter(Boolean),
            );
            let next = mergeHistory(rows, model.messages, model.account);
            for (const event of pendingEvents) {
              next = applyEvent(
                next,
                event,
                model.account,
                chat.startsWith("u") ? 1 : model.readerCount,
              );
            }
            model.messages = next;
            const confirmed = next.filter((m) => m && !m.pending);
            historyCache.set(account, chat, confirmed);
            ctx.renderMessages("bottom");
            if (pendingEvents.length) {
              if (!bgIdbQueue.has(key)) bgIdbQueue.set(key, hydration.promise);
              await ctx.saveCachedHistory(account, chat, confirmed);
            }
          } else if (pendingEvents.length) {
            const readerCount = chat.startsWith("u") ? 1 : 0;
            let projected = rows;
            for (const event of pendingEvents) {
              projected = applyEvent(projected, event, account, readerCount);
            }
            projected = projected.filter((m) => m && !m.pending);
            historyCache.set(account, chat, projected);
            if (!bgIdbQueue.has(key)) bgIdbQueue.set(key, hydration.promise);
            await ctx.saveCachedHistory(account, chat, projected);
          }
        },
      ).catch(() => {}).finally(() => {
        hydration.settled = true;
        if (activeHydration === hydration) activeHydration = null;
        if (bgIdbQueue.get(key) === hydration.promise) bgIdbQueue.delete(key);
      });
    }
    model.loading = false;
    model.loadingOlder = false;
    model.noOlder = false;
    model.historyEvents = [];
    for (const [id, path] of model.previews) {
      if (!path) model.previews.delete(id);
    }
    model.members = [];
    model.membersError = "";
    model.readerCount = chat.startsWith("u") ? 1 : 0;
    ctx.closeStickerPicker();
    ctx.showChat();
    ctx.reportFocus();
    clearChatNotifications(chat);
    ctx.restoreComposer();
    ctx.renderActiveHeader();
    ctx.renderChats();
    ctx.renderMessages("bottom");
    if (model.hydrated) {
      needsMembers = chat.startsWith("c") || chat.startsWith("r");
    } else {
      loadHistory(chat, ctx.autoReadEnabled());
      loadMembers(chat, account, generation);
    }
    ctx.focusComposer(true);
  }
  function backToList() {
    showList();
    if (history.state?.chat) {
      droppingEntry = true;
      history.back();
    }
  }
  function showList() {
    snapshotActiveHistory();
    ctx.saveComposer();
    model.chatOpen = false;
    if (globalThis.innerWidth <= 700) {
      model.unreadMarkCount = 0;
      model.unreadMarkId = "";
    }
    ctx.showChatList();
    ctx.reportFocus();
    ctx.renderChats();
  }
  function replayHistoryEvents() {
    for (const { event, applied } of model.historyEvents) {
      if (applied) {
        model.messages = applyEvent(
          model.messages,
          event,
          model.account,
          model.readerCount,
        );
      } else ctx.applyEvent(event, false);
    }
  }
  async function loadHistory(chat, markRead, replaceLoading = false) {
    // A mention opened a person with no chat yet: the daemon has no history
    // cursor for them and answers with an error.
    if (
      model.newChat?.mid === chat &&
      !model.chats.some((row) => String(row.mid) === chat)
    ) {
      model.noOlder = true;
      ctx.renderMessages("bottom");
      return;
    }
    const sameChat = model.active === chat;
    const continuing = sameChat && (model.loading || model.loadingOlder);
    if (sameChat && model.loading && !replaceLoading) return;
    stoppedBefore = null;
    const generation = ++model.historyGeneration;
    model.loading = true;
    model.loadingOlder = false;
    model.noOlder = false;
    if (!continuing) model.historyEvents = [];
    ctx.renderMessages("bottom");
    const historyReq = ctx.command("history", {
      chat,
      count: 50,
      markRead: !!markRead,
    });
    if (needsMembers && model.active === chat) {
      needsMembers = false;
      loadMembers(chat, model.account, ++membersGeneration);
    }
    try {
      const rows = await historyReq;
      if (generation !== model.historyGeneration || model.active !== chat) {
        return;
      }
      historyLiveLoaded = true;
      const fresh = Array.isArray(rows) ? rows : [];
      ctx.reconcilePending(chat, fresh);
      const base = model.messages.filter((m) =>
        !cachedIds.has(String(m.id || "")) &&
        (!m.pending || m.status === "sent" || m.status === "uploading" ||
          (m.requestId && model.queued.has(m.requestId)))
      );
      cachedIds = new Set();
      model.messages = mergeHistory(base, fresh, model.account);
      if (model.unreadMarkCount > 0) {
        const newIds = new Set(
          model.historyEvents.map(({ event }) => event).filter((event) =>
            event.kind === "message" && event.message?.id
          ).map((event) => String(event.message.id)),
        );
        const openingMessages = model.messages.filter((message) =>
          !newIds.has(String(message.id))
        );
        const index = firstUnreadIndex(
          openingMessages,
          model.unreadMarkCount,
          model.account,
        );
        model.unreadMarkId = index < 0
          ? ""
          : String(openingMessages[index].id || "");
        model.unreadMarkCount = 0;
      }
      replayHistoryEvents();
      model.historyEvents = [];
      // The store can answer a short head page before revalidation too.
      model.noOlder = fresh.length === 0;
      if (model.account) {
        bumpChatCacheEpoch(model.account, chat);
        if (
          activeHydration && activeHydration.account === model.account &&
          activeHydration.chat === chat
        ) {
          activeHydration.superseded = true;
          activeHydration = null;
        }
        historyCache.set(model.account, chat, model.messages);
        ctx.saveCachedHistory(model.account, chat, model.messages);
      }
    } catch (error) {
      if (generation === model.historyGeneration && model.active === chat) {
        cachedIds = new Set();
        const replayedCount = model.historyEvents.length;
        const activeSame = activeHydration &&
          activeHydration.account === model.account &&
          activeHydration.chat === chat;
        if (activeSame && replayedCount) {
          for (const entry of model.historyEvents) {
            activeHydration.events.push(entry.event);
          }
        }
        replayHistoryEvents();
        model.historyEvents = [];
        if (!activeSame && replayedCount && model.account) {
          bumpChatCacheEpoch(model.account, chat);
          historyCache.set(model.account, chat, model.messages);
          ctx.saveCachedHistory(model.account, chat, model.messages);
        }
        if (!error?.resync) ctx.displayError(error);
      }
    } finally {
      if (generation === model.historyGeneration && model.active === chat) {
        model.loading = false;
        ctx.renderMessages("bottom");
      }
    }
  }
  async function loadOlder() {
    refreshOlderAvailability();
    if (model.loading || model.loadingOlder || model.noOlder || !model.active) {
      return;
    }
    const first = firstConfirmed();
    if (!first) return;
    const chat = model.active, generation = model.historyGeneration;
    model.loadingOlder = true;
    model.historyEvents = [];
    try {
      const rows = await ctx.command("history", {
        chat,
        count: 50,
        before: String(first.id),
        markRead: false,
      });
      if (generation !== model.historyGeneration || model.active !== chat) {
        return;
      }
      const fresh = Array.isArray(rows) ? rows : [];
      ctx.reconcilePending(chat, fresh);
      model.messages = mergeHistory(model.messages, fresh, model.account);
      // Live events were already shown, but the older page may predate them.
      // Project them again without repeating side effects such as markRead.
      for (const { event } of model.historyEvents) {
        model.messages = applyEvent(
          model.messages,
          event,
          model.account,
          model.readerCount,
        );
      }
      // A short cached page can still advance. Stop only if its merged and
      // replayed rows do not move the numeric cursor towards older messages.
      const next = firstConfirmed();
      const before = String(first.id), after = String(next?.id || "");
      const numeric = /^\d+$/.test(before) && /^\d+$/.test(after);
      const advanced = after &&
        (numeric ? BigInt(after) < BigInt(before) : after !== before);
      model.noOlder = !advanced;
      stoppedBefore = model.noOlder
        ? { chat, generation, id: after || before }
        : null;
      ctx.renderMessages("anchor");
    } catch (error) {
      if (generation === model.historyGeneration && model.active === chat) {
        ctx.displayError(error);
      }
    } finally {
      if (generation === model.historyGeneration && model.active === chat) {
        model.loadingOlder = false;
        model.historyEvents = [];
      }
    }
  }
  function clearStaleMediaPath(account, chat, id, stalePath) {
    for (const rows of [model.messages, historyCache.get(account, chat)]) {
      if (!Array.isArray(rows)) continue;
      for (const message of rows) {
        if (
          String(message?.id || "") === id && message.mediaPath === stalePath
        ) {
          message.mediaPath = "";
        }
      }
    }
  }
  function rememberPreviewRetry(retryKey) {
    previewRetries.delete(retryKey);
    previewRetries.add(retryKey);
    while (previewRetries.size > PREVIEW_CACHE_MAX) {
      const oldest = previewRetries.keys().next().value;
      if (oldest === undefined) break;
      previewRetries.delete(oldest);
    }
  }
  function requestPreview(id, chat, stalePath = "") {
    if (!id || model.previewPending.has(id)) return;
    if (!stalePath && model.previews.has(id)) return;
    const generation = previewGeneration, account = model.account;
    const retryKey = `${account}\0${id}`;
    const invalidate = Boolean(stalePath);
    if (invalidate) {
      if (model.previews.get(id) === stalePath) model.previews.delete(id);
      clearStaleMediaPath(account, chat, id, stalePath);
      if (previewRetries.has(retryKey)) {
        if (!model.previews.has(id)) model.previews.set(id, "");
        if (model.active === chat) ctx.updatePreviewRow(id);
        return;
      }
      rememberPreviewRetry(retryKey);
    }
    model.previewPending.add(id);
    if (invalidate && model.active === chat) ctx.updatePreviewRow(id);
    function remember(path) {
      if (generation !== previewGeneration || model.account !== account) {
        return;
      }
      const inActiveChat = model.active === chat;
      const visible = model.previews.size >= PREVIEW_CACHE_MAX
        ? ctx.visiblePreviewIds()
        : new Set();
      const evicted = [];
      if (!putPreview(model.previews, id, path, visible, evicted)) {
        if (inActiveChat) ctx.deferPreview(id, chat);
        return;
      }
      for (const victim of evicted) ctx.updatePreviewRow(victim);
      if (inActiveChat) ctx.updatePreviewRow(id);
    }
    const args = invalidate
      ? { chat, messageId: id, invalidate: true }
      : { chat, messageId: id };
    ctx.command("preview", args).then((data) => {
      remember(data?.path ? String(data.path) : "");
    }).catch(() => remember("")).finally(() => {
      if (generation === previewGeneration) model.previewPending.delete(id);
    });
  }
  return {
    markCurrentRead,
    closeChat,
    openChat,
    backToList,
    loadHistory,
    loadOlder,
    refreshOlderAvailability,
    requestPreview,
    cacheHistoryEvent,
    clearHistoryCache,
  };
}
