// Chat navigation and history requests. Uses protocol projections and injected
// view actions.
import { applyEvent, firstUnreadIndex, mergeHistory } from "./protocol.js";
import { PREVIEW_CACHE_MAX, putPreview } from "./preview-cache.js";
import { makeHistoryStore } from "./history-store.js";
import { currentProfile, profileApiBase } from "./dom.js";
import { isRestricted } from "./model.js";
export function createChatController(ctx, { fetchHistory } = {}) {
  const model = ctx.model;
  const historyStore = makeHistoryStore({
    loadCachedHistory: (account, chat) => ctx.loadCachedHistory(account, chat),
    saveCachedHistory: (account, chat, rows) =>
      ctx.saveCachedHistory(account, chat, rows),
  });
  const previewRetries = new Set();
  // The daemon returns the same preview failure for inaccessible and missing
  // notes. Avoid requesting the same picture on every quick chat switch.
  const noteFailures = new Map();
  const NOTE_RETRY_MS = 5 * 60_000;
  let membersGeneration = 0;
  let previewGeneration = 0;
  let stoppedBefore = null;
  let cachedIds = new Set();
  let historyLiveLoaded = false;
  let needsMembers = false;
  let httpHistoryAbort = null;
  let httpHistoryChat = "";
  let revalidateAfterHttp = false;
  function clearTransientMediaState() {
    previewGeneration++;
    previewRetries.clear();
    noteFailures.clear();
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
  /**
   * Closes the chat's notification. With `upTo`, the newest message read:
   * a notification for a later one, shown since, stays (sw.js).
   */
  function clearChatNotifications(chat, upTo = "") {
    if (!chat) return;
    try {
      navigator.serviceWorker?.controller?.postMessage({
        type: "clear-chat",
        profile: currentProfile(),
        chat,
        ...(upTo ? { upTo } : {}),
      });
    } catch { /* ignore when service worker is unavailable */ }
  }
  function snapshotActiveHistory() {
    if (
      model.active && model.account && !model.loading &&
      !historyStore.isHydrating(model.account, model.active)
    ) {
      historyStore.replace(model.account, model.active, model.messages);
    }
  }
  function syncHydratedMessages(account, chat, rows) {
    if (
      model.account !== account || model.active !== chat || historyLiveLoaded
    ) return;
    const pending = model.messages.filter((m) => m?.pending);
    model.messages = mergeHistory(rows, pending, model.account);
    ctx.renderMessages("history");
  }
  function cacheHistoryEvent(chat, event) {
    const account = model.account;
    if (!account || !chat) return;
    if (
      chat === model.active && !model.loading &&
      !historyStore.isHydrating(account, chat) &&
      !historyStore.getSync(account, chat)
    ) {
      snapshotActiveHistory();
      return;
    }
    historyStore.applyEvent(account, chat, event, (rows) => {
      syncHydratedMessages(account, chat, rows);
    });
  }
  function clearHistoryCache() {
    historyStore.clear();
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
    if (
      force
        ? !model.active
        : (!ctx.isViewingChat() || isRestricted(model.state) ||
          ctx.isAtBottom?.() === false)
    ) {
      return;
    }
    if (!force && ctx.deferReadUntilPaint?.()) return;
    const latest = [...model.messages].reverse().find((message) =>
      !message.pending && !message.unsent && message.from !== model.account &&
      message.id
    );
    if (latest) {
      clearChatNotifications(model.active, String(latest.id));
      ctx.command("markRead", {
        chat: model.active,
        upTo: String(latest.id),
        ...(force ? { force: true } : {}),
      })
        .catch((error) => {
          if (force) ctx.displayError(error);
          else console.debug("[markRead] failed");
        });
    }
  }
  function closeChat() {
    membersGeneration++;
    httpHistoryAbort?.abort();
    httpHistoryAbort = null;
    httpHistoryChat = "";
    revalidateAfterHttp = false;
    stoppedBefore = null;
    cachedIds = new Set();
    historyLiveLoaded = false;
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
    model.retryFile = null;
    model.mentions = [];
    model.mentionText = "";
    model.loading = false;
    model.loadingOlder = false;
    model.historyEvents = [];
    clearTransientMediaState();
    ctx.clearComposer?.();
    ctx.closeStickerPicker();
    ctx.closeAlbums?.();
    ctx.setMentionOpen(false);
    ctx.hideChat();
    ctx.renderSuggestions?.();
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
        historyStore.setReaderCount(account, chat, members.length);
        model.members = members;
        model.membersError = "";
        ctx.updateMentionPicker();
      }
    }).catch((error) => {
      if (
        generation !== membersGeneration || model.account !== account ||
        model.active !== chat
      ) return;
      if (!model.connected) needsMembers = true;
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
    if (httpHistoryChat && httpHistoryChat !== chat) {
      httpHistoryAbort?.abort();
      httpHistoryAbort = null;
      httpHistoryChat = "";
      revalidateAfterHttp = false;
    }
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
      ctx.saveComposer({ allowComposing: true });
    }
    model.historyGeneration++;
    model.active = chat;
    const row = model.chats.find((item) => String(item.mid) === chat);
    model.unreadMarkCount = Number(row?.unread || 0);
    model.unreadMarkId = "";
    model.chatOpen = true;
    const optimisticByKey = new Map();
    for (
      const message of [
        ...model.sent.values(),
        ...model.uploads.values(),
        ...model.queued.values(),
      ]
    ) {
      if (message.chat === chat && message.from === model.account) {
        optimisticByKey.set(message.requestId || message.id, message);
      }
    }
    if (model.sending?.size) {
      for (const entry of model.sending.values()) {
        if (
          entry?.chat === chat && entry?.account === model.account &&
          entry.message
        ) {
          optimisticByKey.set(
            entry.message.requestId || entry.message.id,
            entry.message,
          );
        }
      }
    }
    const sent = [...optimisticByKey.values()];
    const cached = historyStore.getSync(account, chat);
    cachedIds = cached
      ? new Set(cached.map((m) => String(m.id || "")).filter(Boolean))
      : new Set();
    model.messages = cached ? mergeHistory(cached, sent, model.account) : sent;
    if (!cached && account) {
      historyStore.hydrate(account, chat, (rows) => {
        if (
          model.account !== account || model.active !== chat ||
          historyLiveLoaded
        ) return;
        cachedIds = new Set(
          rows.map((m) => String(m.id || "")).filter(Boolean),
        );
        syncHydratedMessages(account, chat, rows);
      });
    }
    model.loading = false;
    model.loadingOlder = false;
    model.noOlder = false;
    model.historyEvents = [];
    const now = Date.now();
    for (const [id, path] of model.previews) {
      if (!path && (noteFailures.get(id) ?? 0) <= now) {
        model.previews.delete(id);
        noteFailures.delete(id);
      }
    }
    model.members = [];
    model.membersError = "";
    const cachedReaders = account
      ? historyStore.getReaderCount(account, chat)
      : null;
    model.readerCount = typeof cachedReaders === "number"
      ? cachedReaders
      : (chat.startsWith("u") ? 1 : 0);
    ctx.closeStickerPicker();
    ctx.closeAlbums?.();
    ctx.showChat();
    ctx.reportFocus();
    clearChatNotifications(chat);
    ctx.restoreComposer();
    ctx.renderSuggestions?.();
    ctx.renderActiveHeader();
    ctx.renderChats(true);
    if (model.hydrated) {
      ctx.renderMessages("bottom");
      needsMembers = chat.startsWith("c") || chat.startsWith("r");
    } else {
      loadHistory(
        chat,
        Boolean(
          ctx.isViewingChat ? ctx.isViewingChat() : ctx.autoReadEnabled?.(),
        ) &&
          !isRestricted(model.state),
        false,
        "bottom",
      );
      if (!model.bootstrapState || model.connected) {
        loadMembers(chat, account, generation);
      } else {
        needsMembers = chat.startsWith("c") || chat.startsWith("r");
      }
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
    ctx.saveComposer({ allowComposing: true });
    model.chatOpen = false;
    if (globalThis.innerWidth <= 700) {
      model.unreadMarkCount = 0;
      model.unreadMarkId = "";
    }
    ctx.showChatList();
    ctx.reportFocus();
    ctx.renderChats(true);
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
  async function loadHistory(
    chat,
    markRead,
    replaceLoading = false,
    initialMode = "history",
  ) {
    const sameChat = model.active === chat;
    const continuing = sameChat && (model.loading || model.loadingOlder);
    if (
      sameChat && model.loading && httpHistoryAbort &&
      httpHistoryChat === chat && model.connected && !isRestricted(model.state)
    ) {
      revalidateAfterHttp = true;
      return;
    }
    if (sameChat && model.loading && !replaceLoading) return;
    httpHistoryAbort?.abort();
    httpHistoryAbort = null;
    httpHistoryChat = "";
    stoppedBefore = null;
    const generation = ++model.historyGeneration;
    model.loading = true;
    model.loadingOlder = false;
    model.noOlder = false;
    if (!continuing) model.historyEvents = [];
    // Opening a chat already has its cached rows. Paint those or the loading
    // state once, without briefly showing the empty-conversation message.
    ctx.renderMessages(initialMode);
    const useHttpBootstrap = Boolean(
      model.bootstrapState && !model.connected && !model.everConnected &&
        (fetchHistory ||
          (typeof globalThis.fetch === "function" &&
            (globalThis.location?.protocol === "http:" ||
              globalThis.location?.protocol === "https:"))),
    );
    let httpAbort = null;
    if (useHttpBootstrap) {
      httpAbort = new AbortController();
      httpHistoryAbort = httpAbort;
      httpHistoryChat = chat;
      revalidateAfterHttp = false;
    }
    const historyReq = useHttpBootstrap
      ? (async () => {
        const res =
          await (fetchHistory
            ? fetchHistory(chat, 50, httpAbort.signal)
            : fetch(
              `${profileApiBase()}/api/history?chat=${
                encodeURIComponent(chat)
              }&count=50`,
              { cache: "no-store", signal: httpAbort.signal },
            ));
        if (!res.ok) {
          void res.body?.cancel?.().catch(() => {});
          throw new Error(ctx.t("genericError"));
        }
        const body = await res.json();
        if (!body?.ok) throw new Error(body?.error || ctx.t("genericError"));
        return body.data;
      })()
      : ctx.command("history", {
        chat,
        count: 50,
        markRead: Boolean(markRead) && !isRestricted(model.state),
      });
    if (needsMembers && model.active === chat && model.connected) {
      needsMembers = false;
      loadMembers(chat, model.account, ++membersGeneration);
    }
    let httpSucceeded = false;
    try {
      const rows = await historyReq;
      if (httpAbort && httpHistoryAbort === httpAbort) {
        httpHistoryAbort = null;
        httpHistoryChat = "";
      }
      if (generation !== model.historyGeneration || model.active !== chat) {
        return;
      }
      httpSucceeded = useHttpBootstrap;
      historyLiveLoaded = true;
      const fresh = Array.isArray(rows) ? rows : [];
      ctx.reconcilePending(chat, fresh);
      const base = model.messages.filter((m) =>
        !cachedIds.has(String(m.id || "")) &&
        (!m.pending || m.status === "sent" || m.status === "uploading" ||
          (m.requestId &&
            (model.queued.has(m.requestId) || model.sending?.has(m.requestId))))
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
        historyStore.replace(model.account, chat, model.messages);
      }
      if (useHttpBootstrap && model.connected) {
        if (markRead && ctx.isViewingChat()) markCurrentRead();
        if (needsMembers && model.active === chat) {
          needsMembers = false;
          loadMembers(chat, model.account, ++membersGeneration);
        }
      }
    } catch (error) {
      if (httpAbort && httpHistoryAbort === httpAbort) {
        httpHistoryAbort = null;
        httpHistoryChat = "";
      }
      if (httpAbort?.signal.aborted) return;
      if (
        useHttpBootstrap && model.connected &&
        generation === model.historyGeneration && model.active === chat
      ) {
        revalidateAfterHttp = false;
        void loadHistory(chat, markRead, true);
        return;
      }
      if (generation === model.historyGeneration && model.active === chat) {
        cachedIds = new Set();
        const events = model.historyEvents.slice();
        const hydratingSame = Boolean(
          model.account && historyStore.isHydrating(model.account, chat),
        );
        replayHistoryEvents();
        model.historyEvents = [];
        if (events.length && model.account) {
          if (hydratingSame) {
            const account = model.account;
            for (const entry of events) {
              historyStore.applyEvent(account, chat, entry.event, (rows) => {
                syncHydratedMessages(account, chat, rows);
              });
            }
          } else {
            historyStore.replace(model.account, chat, model.messages);
          }
        }
        if (!error?.resync) ctx.displayError(error);
      }
    } finally {
      if (httpAbort && httpHistoryAbort === httpAbort) {
        httpHistoryAbort = null;
        httpHistoryChat = "";
      }
      if (generation === model.historyGeneration && model.active === chat) {
        model.loading = false;
        ctx.renderMessages("history");
        if (
          httpSucceeded && revalidateAfterHttp && model.connected &&
          !isRestricted(model.state)
        ) {
          revalidateAfterHttp = false;
          void loadHistory(
            chat,
            Boolean(markRead) && ctx.isViewingChat() &&
              !isRestricted(model.state),
            true,
          );
        }
      }
    }
  }
  async function loadOlder() {
    refreshOlderAvailability();
    if (
      model.loading || model.loadingOlder || model.noOlder || !model.active ||
      model.hydrated
    ) {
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
    historyStore.clearMediaPath(account, chat, id, stalePath);
    if (model.active === chat && Array.isArray(model.messages)) {
      model.messages = model.messages.map((message) =>
        message && String(message.id || "") === id &&
          message.mediaPath === stalePath
          ? { ...message, mediaPath: "" }
          : message
      );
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
    if (!id || model.previewPending.has(id) || isRestricted(model.state)) {
      return;
    }
    if ((model.bootstrapState || model.everConnected) && !model.connected) {
      if (model.active === chat) ctx.deferPreview?.(id, chat);
      return;
    }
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
    const note = model.active === chat &&
      model.messages.some((row) =>
        String(row.id) === id && row.postEvent?.kind === "note" && !row.unsent
      );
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
      if (generation === previewGeneration) model.previewPending.delete(id);
      if (generation === previewGeneration) noteFailures.delete(id);
      remember(data?.path ? String(data.path) : "");
    }).catch((error) => {
      if (generation === previewGeneration) model.previewPending.delete(id);
      const offlineOrResync = Boolean(
        error?.offline || error?.resync ||
          ((model.bootstrapState || model.everConnected) && !model.connected),
      );
      if (offlineOrResync) {
        if (invalidate) previewRetries.delete(retryKey);
        if (
          generation === previewGeneration && model.account === account &&
          model.active === chat
        ) {
          ctx.deferPreview?.(id, chat);
          ctx.updatePreviewRow(id);
        }
        return;
      }
      if (
        note && generation === previewGeneration && model.account === account
      ) {
        noteFailures.set(id, Date.now() + NOTE_RETRY_MS);
        if (noteFailures.size > PREVIEW_CACHE_MAX) {
          noteFailures.delete(noteFailures.keys().next().value);
        }
      }
      remember("");
    });
  }
  function removeChatCache(chat) {
    return historyStore.removeChat(model.account, chat);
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
    removeChatCache,
  };
}
