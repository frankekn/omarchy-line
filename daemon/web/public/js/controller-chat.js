// Chat navigation and history requests. Uses protocol projections and injected
// view actions.
import { applyEvent, firstUnreadIndex, mergeHistory } from "./protocol.js";
import { makePreviewLoader } from "./preview-loader.js";
import { makeHistoryStore } from "./history-store.js";
import { currentProfile, profileApiBase } from "./dom.js";
import { isRestricted } from "./model.js";
import { createSyncEngine, isGroupChat } from "./sync-engine.js";
export function createChatController(ctx, { fetchHistory } = {}) {
  const model = ctx.model;
  const sync = ctx.sync ?? createSyncEngine();
  const historyStore = makeHistoryStore({
    loadCachedHistory: (account, chat) => ctx.loadCachedHistory(account, chat),
    saveCachedHistory: (account, chat, rows) =>
      ctx.saveCachedHistory(account, chat, rows),
  });
  const previewLoader = makePreviewLoader({
    model,
    command: (cmd, args) => ctx.command(cmd, args),
    isTransportReady: () => ctx.isTransportReady?.(),
    visiblePreviewIds: () => ctx.visiblePreviewIds(),
    updatePreviewRow: (id) => ctx.updatePreviewRow?.(id),
    deferPreview: (id, chat) => ctx.deferPreview?.(id, chat),
    clearMediaPath: (account, chat, id, stalePath) =>
      historyStore.clearMediaPath(account, chat, id, stalePath),
  });
  let membersGeneration = 0;
  let stoppedBefore = null;
  let cachedIds = new Set();
  let httpHistoryAbort = null;
  let httpHistoryChat = "";
  let revalidateAfterHttp = false;
  function clearTransientMediaState() {
    previewLoader.reset();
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
      model.account !== account || model.active !== chat ||
      sync.isHistoryLiveLoaded()
    ) return;
    const pending = model.messages.filter((m) => m?.pending);
    model.messages = mergeHistory(pending, rows, model.account);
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
  let replaceHistory = false;
  let staleUnread = "";
  function clearHistoryCache(replace = false, reloading = false, position) {
    historyStore.clear();
    if (!replace) return;
    // A replay gap applies to every chat in the account, including closed ones.
    if (model.account) ctx.clearCachedHistories(model.account, position);
    if (!model.active) return;
    replaceHistory = true;
    // A restricted account may never issue a replacement read. Retire
    // pre-gap requests and rows now, before any snapshot or live event.
    sync.onHistoryLoading();
    model.historyGeneration++;
    model.loading = false;
    model.loadingOlder = false;
    model.noOlder = false;
    model.unreadMarkId = "";
    stoppedBefore = null;
    model.messages = model.messages.filter((row) => row.pending);
    cachedIds = new Set();
    model.historyEvents = [];
    httpHistoryAbort?.abort();
    httpHistoryAbort = null;
    httpHistoryChat = "";
    revalidateAfterHttp = false;
    if (!reloading) ctx.renderMessages("history");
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
    sync.resetChat();
    replaceHistory = false;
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
    if (!isGroupChat(chat)) return;
    sync.onMembersLoading();
    ctx.command("members", { chat }).then((members) => {
      if (
        generation === membersGeneration && model.account === account &&
        model.active === chat
      ) {
        sync.onMembersFinished();
        if (Array.isArray(members)) {
          model.readerCount = members.length;
          historyStore.setReaderCount(account, chat, members.length);
          model.members = members;
          model.membersError = "";
          ctx.updateMentionPicker();
        }
      }
    }).catch((error) => {
      if (
        generation !== membersGeneration || model.account !== account ||
        model.active !== chat
      ) return;
      sync.onMembersFinished(
        !model.connected || Boolean(error?.unsent || error?.ambiguous),
      );
      model.membersError = error?.message || ctx.t("membersUnavailable");
      ctx.updateMentionPicker();
    });
  }
  function reloadMembers() {
    const chat = model.active;
    if (
      !chat || !model.connected || isRestricted(model.state) ||
      !sync.needsMembers()
    ) return;
    loadMembers(chat, model.account, ++membersGeneration);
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
    sync.resetChat();
    if (model.newChat?.mid !== chat) model.newChat = null;
    if (model.active) {
      snapshotActiveHistory();
      if (replaceHistory && model.loading && model.historyEvents.length) {
        // Some post-gap events may already be visible if a restriction
        // delayed the reload. Merge only events not yet applied.
        let rows = model.messages.filter((row) => !row.pending);
        for (const { event, applied } of model.historyEvents) {
          if (!applied) {
            rows = applyEvent(rows, event, account, model.readerCount);
          }
        }
        historyStore.replace(account, model.active, rows);
      } else if (model.loading && model.historyEvents.length) {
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
    // A saved list may hold an old count. Read it again with the first page.
    const deferred = model.hydrated ||
      (model.connected && ctx.isTransportReady?.() === false);
    staleUnread = deferred ? chat : "";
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
    replaceHistory = false;
    const cached = historyStore.getSync(account, chat);
    cachedIds = cached
      ? new Set(cached.map((m) => String(m.id || "")).filter(Boolean))
      : new Set();
    model.messages = cached ? mergeHistory(sent, cached, model.account) : sent;
    if (!cached && account) {
      historyStore.hydrate(account, chat, (rows) => {
        if (
          model.account !== account || model.active !== chat ||
          sync.isHistoryLiveLoaded()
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
    previewLoader.pruneFailures();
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
    if (deferred) {
      ctx.renderMessages("bottom");
      sync.markMembersNeeded(chat);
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
        sync.markMembersNeeded(chat);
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
      staleUnread = "";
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
    if (staleUnread === chat && !model.hydrated) {
      const row = model.chats.find((item) => String(item.mid) === chat);
      model.unreadMarkCount = Number(row?.unread || 0);
    }
    staleUnread = "";
    const generation = ++model.historyGeneration;
    sync.onHistoryLoading();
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
        overtakeSends: true,
      });
    if (model.active === chat) reloadMembers();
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
      sync.onHistoryLoaded(!useHttpBootstrap);
      const fresh = Array.isArray(rows) ? rows : [];
      ctx.reconcilePending(chat, fresh);
      const base = model.messages.filter((m) =>
        !cachedIds.has(String(m.id || "")) &&
        (!m.pending || m.status === "sent" || m.status === "uploading" ||
          (m.requestId &&
            (model.queued.has(m.requestId) || model.sending?.has(m.requestId))))
      );
      cachedIds = new Set();
      replaceHistory = false;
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
        if (model.active === chat) reloadMembers();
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
        replaceHistory = false;
        // The cached rows are still unconfirmed. Keep them marked, so the next
        // page replaces them instead of joining them across missing messages.
        // Rows a live event delivered meanwhile are confirmed.
        const events = model.historyEvents.slice();
        for (const { event } of events) {
          for (const row of [event.message, ...(event.messages || [])]) {
            if (row?.id) cachedIds.delete(String(row.id));
          }
        }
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
  /** Resolves to false when the page could not be read. */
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
        overtakeSends: true,
      });
      if (generation !== model.historyGeneration || model.active !== chat) {
        return;
      }
      const fresh = Array.isArray(rows) ? rows : [];
      ctx.reconcilePending(chat, fresh);
      // A page older than unconfirmed cached rows only connects to those.
      if (cachedIds.has(String(first.id))) {
        for (const row of fresh) cachedIds.add(String(row.id || ""));
      }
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
      return false;
    } finally {
      if (generation === model.historyGeneration && model.active === chat) {
        model.loadingOlder = false;
        model.historyEvents = [];
      }
    }
  }
  function removeChatCache(chat) {
    // The versioned redaction transaction owns the disk delete. A second
    // unconditional empty snapshot could erase a subsequently revived chat.
    return historyStore.removeChat(
      model.account,
      chat,
      !ctx.redactCachedHistory,
    );
  }
  const { requestPreview } = previewLoader;
  return {
    reloadMembers,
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
