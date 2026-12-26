// Assemble the shared model, protocol services and views. Views receive actions
// through ctx.
import { makeRegistry } from "./registry.js";
import { createModel } from "./model.js";
import { createSyncEngine } from "./sync-engine.js";
import { createTranslator, isEnglish, wireErrorFormatter } from "./i18n.js";
import { createPresence } from "./presence.js";
import { createDraftStore } from "./drafts.js";
import { createLocalCache } from "./local-cache.js";
import { createConnection } from "./connection.js";
import { createStateController } from "./controller-state.js";
import { createChatController } from "./controller-chat.js";
import { createSendController } from "./controller-send.js";
import { createComposerController } from "./controller-composer.js";
import { createStickersController } from "./controller-stickers.js";
import { createSticonsController } from "./controller-sticons.js";
import { createUploadController } from "./controller-upload.js";
import { createLoginView } from "./view-login.js";
import { createChatsView } from "./view-chats.js";
import { createMessagesView } from "./view-messages.js";
import { createMediaView } from "./view-media.js";
import { createComposerView } from "./view-composer.js";
import { createMentionsView } from "./view-mentions.js";
import { createStickersView } from "./view-stickers.js";
import { createStickerSound } from "./sticker-sound.js";
import { createUploadView } from "./view-upload.js";
import { createSendFilesView } from "./view-send-files.js";
import { createSettingsView } from "./view-settings.js";
import { createLogsView } from "./view-logs.js";
import { createDebugLog } from "./debug-log.js";
import { createSwitcherView } from "./view-switcher.js";
import { createStatusView } from "./view-status.js";
import { createMessageActionsView } from "./view-message-actions.js";
import { createSearchView } from "./view-search.js";
import { createProfilesView } from "./view-profiles.js";
import { createAlbumsView } from "./view-albums.js";
import { createChatMediaView } from "./view-chat-media.js";
import { createCategoriesView } from "./view-categories.js";
import { createReactionsView } from "./view-reactions.js";
import { createReactionPickerView } from "./view-reaction-picker.js";
import { createNotificationReconciler } from "./notifications.js";
import { currentProfile, profileApiBase } from "./dom.js";

const language = navigator.language || "";
const english = isEnglish(language),
  t = createTranslator(language),
  formatWireError = wireErrorFormatter(language),
  model = createModel();
const sync = createSyncEngine();
const { assembling, provide, finish } = makeRegistry();
let ctx = assembling;
provide("app", { model, t, english, sync });
provide("debug-log", createDebugLog(ctx));
// The phone app's notification taps land here. Read once and dropped from the
// address, so a reload or a shared link does not reopen it. The id rule is
// also in frankekn/omarchy-line-android's Links.kt (docs/web.md).
const link = new URL(location.href), linkChat = link.searchParams.get("chat");
if (linkChat !== null) {
  if (/^[A-Za-z0-9_-]{1,128}$/.test(linkChat)) model.linkChat = linkChat;
  link.searchParams.delete("chat");
  try {
    history.replaceState(
      history.state,
      "",
      link.pathname + link.search + link.hash,
    );
  } catch {
    /* The chat still opens; only the address keeps the parameter. */
  }
}
document.documentElement.lang = english ? "en" : "zh-Hant";
for (const node of document.querySelectorAll("[data-i18n]")) {
  node.textContent = t(node.dataset.i18n);
}
for (const node of document.querySelectorAll("[data-placeholder]")) {
  node.placeholder = t(node.dataset.placeholder);
}
for (const node of document.querySelectorAll("[data-i18n-title]")) {
  node.title = t(node.dataset.i18nTitle);
  node.setAttribute("aria-label", t(node.dataset.i18nTitle));
}
for (const node of document.querySelectorAll("[data-i18n-aria-label]")) {
  node.setAttribute("aria-label", t(node.dataset.i18nAriaLabel));
}
provide("presence", createPresence(ctx));
provide("view-login", createLoginView(ctx));
provide(
  "drafts",
  createDraftStore(
    model,
    undefined,
    () => ctx.toast(t("storageFailed")),
    currentProfile(),
  ),
);
provide("local-cache", createLocalCache(currentProfile()));
provide("view-chats", createChatsView(ctx));
provide("view-messages", createMessagesView(ctx));
provide("view-media", createMediaView(ctx));
provide("sticker-sound", createStickerSound(ctx));
provide("view-composer", createComposerView(ctx));
provide("view-mentions", createMentionsView(ctx));
provide("view-stickers", createStickersView(ctx));
provide("view-upload", createUploadView(ctx));
provide("view-send-files", createSendFilesView(ctx));
provide("view-settings", createSettingsView(ctx));
provide("view-logs", createLogsView(ctx));
provide("view-switcher", createSwitcherView(ctx));
provide("view-status", createStatusView(ctx));
provide("view-message-actions", createMessageActionsView(ctx));
provide("view-search", createSearchView(ctx));
provide("view-profiles", createProfilesView(ctx));
provide("view-albums", createAlbumsView(ctx));
provide("view-chat-media", createChatMediaView(ctx));
provide("view-categories", createCategoriesView(ctx));
provide("view-reactions", createReactionsView(ctx));
provide("view-reaction-picker", createReactionPickerView(ctx));
provide("controller-state", createStateController(ctx));
provide("controller-chat", createChatController(ctx));
provide("controller-send", createSendController(ctx));
provide("controller-composer", createComposerController(ctx));
provide("controller-stickers", createStickersController(ctx));
provide("controller-sticons", createSticonsController(ctx));
provide("controller-upload", createUploadController(ctx));
provide(
  "notifications",
  createNotificationReconciler({ profile: currentProfile }),
);
const scheme = location.protocol === "https:" ? "wss:" : "ws:";
provide(
  "connection",
  createConnection({
    model,
    sync,
    url: `${scheme}//${location.host}${profileApiBase()}/api/ws`,
    offlineMessage: () => t("offlineAction"),
    errorMessage: () => t("genericError"),
    formatError: (frame) =>
      formatWireError(
        frame.code,
        frame.error || t("genericError"),
        frame.params,
      ),
    onFrame: (frame, recovery) => ctx.onFrame(frame, recovery),
    onStatus: (status) => ctx.connectionStatus(status),
    onNetworkStatus: (online) => ctx.networkStatus(online),
    onUpdateReady: () => ctx.renderNotices(),
    hasUnsentFiles: () => ctx.hasUnsentFiles(),
    presenceLeft: () => ctx.presenceLeft(),
    onRejected: (signal) => ctx.checkRejectedSession(signal),
    onExpired: () => {
      ctx.sessionExpired();
      ctx.flushSendQueue();
    },
    onReady: () => {
      ctx.retryDeferredPreviews?.();
      ctx.resumeChatMedia?.();
      ctx.resumeReactionPicker?.();
      void ctx.refreshDebugLogConfig?.();
    },
    onLog: (level, scope, msg, data) => {
      if (level === "debug") ctx.logDebug(scope, msg, data);
      else if (level === "warn") ctx.logWarn(scope, msg, data);
      else if (level === "error") ctx.logError(scope, msg, data);
      else ctx.logInfo(scope, msg, data);
    },
  }),
);
ctx = finish();
setInterval(() => ctx.renderNotices(), 30000);
if (location.protocol === "https:" && "serviceWorker" in navigator) {
  globalThis.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }, { once: true });
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data;
    if (
      data?.type === "open-chat" && typeof data.chat === "string" &&
      /^[A-Za-z0-9_-]{1,128}$/.test(data.chat)
    ) {
      if (model.account) ctx.openChat(data.chat);
      else model.linkChat = data.chat;
    }
  });
}
ctx.beginSession();
