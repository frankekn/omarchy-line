// Chat list and navigation DOM. Uses protocol sorting and forwards user actions
// to the controller.
import {
  $,
  el,
  formatTime,
  icon,
  searchHighlighter,
  setAvatar,
} from "./dom.js";
import {
  categoryNames,
  flattenGroups,
  groupChats,
  projectOutgoing,
} from "./protocol.js";
import { placeKeyedNodes, planKeyChanges } from "./keyed.js";
import { outgoingMessages } from "./send-reconcile.js";
import { isGroupChat } from "./sync-engine.js";
// The pin and mute marks come from the icon sprite in index.html.
const MARK_SYMBOLS = { pinned: "pin", muted: "mute" };
const GROUP_KEY_WARNINGS = {
  legacy: "groupKeyWarningLegacy",
  mixed: "groupKeyWarningMixed",
  missing: "groupKeyWarningMissing",
};
function markIcon(kind) {
  const svg = icon(MARK_SYMBOLS[kind]);
  svg.setAttribute("class", `row-mark-icon ${kind}`);
  return svg;
}
const ACTIVE_IDLE_MS = 30_000;
export function createChatsView(ctx) {
  const model = ctx.model, t = ctx.t, english = ctx.english;
  const records = new Map();
  let order = [], initialFocusDone = false, unreadOnly = false;
  let drawnChats = null, drawnActive = "";
  let lastActivity = Date.now();
  const list = $("chat-list");
  const sidebarTop = document.querySelector(".sidebar-top");
  const mobileSearchToggle = $("mobile-search-toggle");
  const narrowScreen = typeof globalThis.matchMedia === "function"
    ? globalThis.matchMedia("(max-width: 700px)")
    : null;
  function isNarrowScreen() {
    return narrowScreen ? narrowScreen.matches : globalThis.innerWidth <= 700;
  }
  function isMobileToolsOpen() {
    return Boolean(
      isNarrowScreen() && sidebarTop?.classList.contains("tools-open"),
    );
  }
  function setMobileToolsOpen(
    open,
    { focus = false, clearSearch = false } = {},
  ) {
    const next = Boolean(open);
    sidebarTop?.classList.toggle("tools-open", next);
    mobileSearchToggle?.setAttribute("aria-expanded", String(next));
    if (!next && clearSearch && $("search").value) {
      $("search").value = "";
      renderChats();
    }
    if (next && focus) $("search").focus();
  }
  let pressed = null;
  list.addEventListener("pointerdown", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest(".chat-row");
    pressed = row && list.contains(row) && event.isPrimary && event.button === 0
      ? {
        id: event.pointerId,
        type: event.pointerType,
        account: model.account,
        row,
        at: performance.now(),
        accountChanged: false,
      }
      : null;
  }, true);
  list.addEventListener("pointercancel", (event) => {
    if (pressed?.id === event.pointerId) pressed = null;
  }, true);
  list.addEventListener("click", (event) => {
    const press = pressed;
    pressed = null;
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest(".chat-row");
    if (
      !press || !row || event.detail === 0 ||
      event.pointerId !== press.id || !event.pointerType ||
      event.pointerType !== press.type || performance.now() - press.at > 1000
    ) return;
    if (
      press.row !== row || press.accountChanged ||
      press.account !== model.account
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  function chatRecord(chat) {
    const mid = String(chat.mid), button = el("button", "chat-row");
    button.type = "button";
    button.dataset.chatId = mid;
    button.addEventListener("focus", () => {
      model.selectedChat = mid;
      for (const record of records.values()) {
        if (!record.mid) continue;
        const selected = record.mid === mid;
        if (record.selected !== selected) {
          record.node.classList.toggle("keyboard-selected", selected);
          record.selected = selected;
        }
      }
    });
    const avatar = el("span", "avatar");
    const content = el("span", "row-content"),
      top = el("span", "row-top"),
      bottom = el("span", "row-bottom");
    const name = el("span", "row-name"),
      time = el("time", "row-time"),
      preview = el("span", "row-preview"),
      badge = el("span", "badge");
    const marks = el("span", "row-marks");
    const timeText = document.createTextNode("");
    time.append(timeText);
    top.append(name, marks, time);
    bottom.append(preview);
    content.append(top, bottom);
    button.append(avatar, content);
    button.addEventListener("click", () => ctx.openChat(mid));
    return {
      node: button,
      mid,
      avatar,
      name,
      timeText,
      preview,
      badge,
      bottom,
      marks,
    };
  }
  // A section header and, for a category, its menu. Uncategorized chats and
  // the official accounts are automatic sections: a plain header, no menu.
  function sectionRecord(label, category) {
    const node = el("div", "chat-section");
    node.append(el("h2", "chat-section-name", label));
    if (category) {
      const menu = el("button", "icon-button chat-section-menu");
      const text = t("categoryOptions").replace("{name}", () => category);
      menu.type = "button";
      menu.title = text;
      menu.setAttribute("aria-label", text);
      menu.setAttribute("aria-haspopup", "menu");
      menu.setAttribute("aria-expanded", "false");
      menu.append(icon("more"));
      menu.addEventListener(
        "click",
        () => ctx.openCategoryMenu(menu, category),
      );
      node.append(menu);
    }
    return { node };
  }
  // Pinned and muted marks: an icon each, with the words for screen readers.
  function updateMarks(record, pinned, muted) {
    const nodes = [];
    for (
      const [on, kind, key] of [
        [pinned, "pinned", "pinnedChat"],
        [muted, "muted", "mutedChat"],
      ]
    ) {
      if (on) nodes.push(markIcon(kind), el("span", "sr-only", t(key)));
    }
    record.marks.replaceChildren(...nodes);
    record.node.classList.toggle("pinned", pinned);
    record.node.classList.toggle("quiet", muted);
    record.badge.classList.toggle("quiet", muted);
  }
  function updateChat(record, chat, today, times, query, highlight) {
    const active = record.mid === model.active;
    const selected = record.mid === model.selectedChat;
    // Chat patches replace one row and keep the other row objects intact.
    if (
      record.row === chat && record.values?.today === today &&
      record.values.query === query &&
      record.active === active && record.selected === selected
    ) return;
    record.row = chat;
    const unread = Number(chat.unread);
    const values = {
      label: `${chat.name || chat.mid}${
        chat.hidden ? ` · ${t("hidden")}` : ""
      }`,
      avatarPath: chat.avatarPath || "",
      avatarName: chat.name || "",
      query,
      lastTime: Number(chat.lastTime || 0),
      today,
      preview: `${chat.lastFrom ? `${chat.lastFrom}: ` : ""}${
        chat.lastText || ""
      }`,
      unread: unread > 0 ? unread : 0,
      pinned: !!chat.pinned,
      muted: !!chat.muted,
    };
    const previous = record.values;
    if (
      !previous || previous.pinned !== values.pinned ||
      previous.muted !== values.muted
    ) updateMarks(record, values.pinned, values.muted);
    if (previous?.query !== query || previous.label !== values.label) {
      highlight(record.name, values.label);
    }
    if (
      !previous || previous.avatarPath !== values.avatarPath ||
      previous.avatarName !== values.avatarName
    ) {
      setAvatar(record.avatar, values.avatarPath, values.avatarName);
    }
    if (
      !previous || previous.lastTime !== values.lastTime ||
      previous.today !== today
    ) {
      const minute = values.lastTime ? Math.floor(values.lastTime / 60000) : "";
      if (!times.has(minute)) {
        times.set(minute, formatTime(values.lastTime, english, today));
      }
      const label = times.get(minute);
      if (record.timeText.data !== label) record.timeText.data = label;
    }
    if (previous?.query !== query || previous.preview !== values.preview) {
      highlight(record.preview, values.preview);
    }
    if (!previous || previous.unread !== values.unread) {
      record.node.classList.toggle("has-unread", values.unread > 0);
      if (values.unread) {
        record.badge.textContent = values.unread > 99 ? "99+" : values.unread;
        if (!record.badge.parentNode) record.bottom.append(record.badge);
      } else record.badge.remove();
    }
    // Flex items around a highlighted match introduce spaces in the
    // computed name, even inside a word. Announce the unsplit search row.
    if (query) {
      record.node.setAttribute(
        "aria-label",
        [
          values.label,
          values.pinned && t("pinnedChat"),
          values.muted && t("mutedChat"),
          record.timeText.data,
          values.preview,
          values.unread && `${t("unreadCount")} ${values.unread}`,
        ].filter(Boolean).join(" · "),
      );
    } else if (previous?.query) record.node.removeAttribute("aria-label");
    record.values = values;
    setActive(record, active);
    if (record.selected !== selected) {
      record.node.classList.toggle("keyboard-selected", selected);
      record.selected = selected;
    }
  }
  function setActive(record, active) {
    if (!record || record.active === active) return;
    record.node.classList.toggle("active", active);
    if (active) record.node.setAttribute("aria-current", "true");
    else record.node.removeAttribute("aria-current");
    record.active = active;
  }
  function renderChats(activeOnly = false) {
    // Opening a conversation doesn't regroup the list unless the unread
    // filter is keeping the open chat visible, or a patch is waiting to draw.
    if (activeOnly === true && !unreadOnly && drawnChats === model.chats) {
      setActive(records.get(`chat:${drawnActive}:0`), false);
      setActive(records.get(`chat:${model.active}:0`), true);
      drawnActive = model.active;
      return;
    }
    if (pressed && pressed.account !== model.account) {
      pressed.accountChanged = true;
    }
    const list = $("chat-list"),
      query = $("search").value.trim(),
      highlight = searchHighlighter(query),
      groups = groupChats(
        projectOutgoing(model.chats, outgoingMessages(model)),
        query,
        unreadOnly,
        model.active,
        categoryNames(model.state),
      ),
      rows = flattenGroups(groups);
    if (!rows.some((chat) => String(chat.mid) === model.selectedChat)) {
      model.selectedChat = String(rows[0]?.mid || "");
    }
    const counts = new Map(), desired = [];
    const addRows = (chats) => {
      for (const chat of chats) {
        const mid = String(chat.mid), count = counts.get(mid) || 0;
        counts.set(mid, count + 1);
        desired.push({ key: `chat:${mid}:${count}`, chat });
      }
    };
    // A search or the unread filter drops empty sections. Otherwise they
    // stay, so their menu can still rename, move or delete them.
    const filtering = unreadOnly || query.trim() !== "";
    let sections = 0;
    addRows(groups.pinned);
    for (const section of groups.sections) {
      if (filtering && !section.chats.length) continue;
      sections++;
      desired.push({
        key: `section:${section.name}`,
        section: section.name,
        category: section.name,
      });
      addRows(section.chats);
    }
    // The uncategorized rows need their header whenever another section is
    // drawn above or below them.
    if ((sections || groups.official.length) && groups.rest.length) {
      desired.push({
        key: "control:uncategorized",
        section: t("uncategorized"),
      });
    }
    addRows(groups.rest);
    if (groups.official.length) {
      desired.push({
        key: "control:official",
        section: t("officialAccounts"),
      });
      addRows(groups.official);
    }
    if (!rows.length) {
      desired.push({
        key: unreadOnly && !query.trim()
          ? "control:empty-unread"
          : "control:empty",
        chat: null,
      });
    }
    const keys = desired.map((item) => item.key);
    const changes = planKeyChanges(order, keys);
    const focused = list.contains(document.activeElement)
      ? document.activeElement
      : null;
    for (const key of changes.removed) {
      records.get(key).node.remove();
      records.delete(key);
    }
    const today = new Date().toDateString(), times = new Map();
    for (const { key, chat, section, category } of desired) {
      let record = records.get(key);
      if (!record) {
        record = chat
          ? chatRecord(chat)
          : section !== undefined
          ? sectionRecord(section, category)
          : {
            node: el(
              "div",
              "empty-list",
              t(key === "control:empty-unread" ? "noUnreadChats" : "noChats"),
            ),
          };
        records.set(key, record);
      }
      if (chat) updateChat(record, chat, today, times, query, highlight);
    }
    placeKeyedNodes(list, keys, records, changes);
    order = keys;
    drawnChats = model.chats;
    drawnActive = model.active;
    if (focused?.isConnected && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
    const count = String(rows.length);
    if ($("chat-count").textContent !== count) {
      $("chat-count").textContent = count;
    }
    const incomplete = model.chatList?.complete === false;
    const warning = incomplete ? t("incomplete") : "";
    if ($("list-warning").hidden === incomplete) {
      $("list-warning").hidden = !incomplete;
    }
    if ($("list-warning").textContent !== warning) {
      $("list-warning").textContent = warning;
    }
    ctx.renderTitle();
    if (!initialFocusDone && !$("workspace").hidden) {
      initialFocusDone = true;
      const active = document.activeElement;
      if (
        (!active || active === document.body ||
          $("signin-screen")?.contains(active)) &&
        globalThis.innerWidth > 700 &&
        !globalThis.matchMedia("(pointer: coarse)").matches
      ) focusQuietly();
    }
  }
  // The list takes focus on load so the shortcuts work at once, but the ring
  // stays hidden until the first key press. Any keyboard return to the list
  // also starts with a key press, so the ring shows then as usual.
  function focusQuietly() {
    list.classList.add("quiet-focus");
    document.addEventListener(
      "keydown",
      () => list.classList.remove("quiet-focus"),
      { capture: true, once: true },
    );
    list.focus({ preventScroll: true });
  }
  function renderGroupKeyWarning(row) {
    const node = $("group-key-warning");
    if (!node) return;
    const warning = isGroupChat(model.active) &&
        typeof row?.groupKeyWarning === "string" &&
        Object.hasOwn(GROUP_KEY_WARNINGS, row.groupKeyWarning)
      ? t(GROUP_KEY_WARNINGS[row.groupKeyWarning])
      : "";
    if (node.textContent !== warning) node.textContent = warning;
  }
  function renderActiveHeader() {
    const row = model.chats.find((item) => String(item.mid) === model.active);
    renderGroupKeyWarning(row);
    const chat = row ??
      (model.newChat?.mid === model.active ? model.newChat : null);
    if (!chat) return;
    // Hide, pin and mute act on a chat row.
    $("chat-options").hidden = !row;
    const name = String(chat.name || chat.mid);
    const subtitle = isGroupChat(model.active) ? t("group") : t("direct");
    if ($("active-name").textContent !== name) {
      $("active-name").textContent = name;
    }
    if ($("active-subtitle").textContent !== subtitle) {
      $("active-subtitle").textContent = subtitle;
    }
    setAvatar($("active-avatar"), chat.avatarPath, chat.name);
    const action = chat.hidden ? t("unhide") : t("hide");
    if ($("hide-chat").textContent !== action) {
      $("hide-chat").textContent = action;
    }
    const pin = chat.pinned ? t("unpin") : t("pin");
    if ($("pin-chat").textContent !== pin) $("pin-chat").textContent = pin;
    const mute = chat.muted ? t("unmute") : t("mute");
    if ($("mute-chat").textContent !== mute) $("mute-chat").textContent = mute;
  }
  function noteActivity() {
    const now = Date.now();
    const wasIdle = now - lastActivity >= ACTIVE_IDLE_MS;
    lastActivity = now;
    if (wasIdle) ctx.markCurrentRead();
  }
  function isViewingChat() {
    // Require window focus, visibility, recent user activity, and the
    // auto-read setting: an unfocused or idle desktop browser window (e.g.
    // left open on another machine) must not steal read receipts.
    return !!model.active && !document.hidden &&
      ctx.autoReadEnabled() &&
      Date.now() - lastActivity < ACTIVE_IDLE_MS &&
      (typeof document.hasFocus !== "function" || document.hasFocus()) &&
      (globalThis.innerWidth > 700 || model.chatOpen);
  }
  const chatOptions = $("chat-options");
  function closeChatOptions() {
    chatOptions.open = false;
  }
  document.addEventListener("click", (event) => {
    if (!chatOptions.contains(event.target)) closeChatOptions();
  });
  document.addEventListener("keydown", (event) => {
    if (
      event.key !== "Escape" || !chatOptions.open || event.defaultPrevented ||
      event.isComposing || $("lightbox").open ||
      document.querySelector("dialog[open]")
    ) return;
    closeChatOptions();
    chatOptions.querySelector("summary").focus();
    event.preventDefault();
    event.stopPropagation();
  }, true);
  const pullSync = $("pull-sync");
  const conversation = $("conversation");
  let savedListScrollTop = 0;
  let pullStartY = 0, pullStartX = 0, pullDist = 0, pullArmed = false;
  let swipeStartX = 0, swipeStartY = 0, swipeDx = 0, swipeArmed = false;
  function resetPullSync() {
    pullDist = 0;
    pullArmed = false;
    if (!pullSync) return;
    pullSync.hidden = true;
    pullSync.style.height = "";
    pullSync.textContent = "";
  }
  function resetEdgeSwipe() {
    swipeDx = 0;
    swipeArmed = false;
    if (!conversation) return;
    conversation.style.transform = "";
    conversation.style.transition = "";
  }
  function showChat() {
    if (
      isNarrowScreen() && !$("workspace").classList.contains("chat-open")
    ) {
      savedListScrollTop = list.scrollTop;
    }
    resetPullSync();
    resetEdgeSwipe();
    closeChatOptions();
    ctx.closeAttachMenu();
    $("workspace").classList.add("chat-open");
    $("empty-chat").hidden = true;
    $("chat-view").hidden = false;
  }
  function hideChat() {
    savedListScrollTop = 0;
    resetPullSync();
    resetEdgeSwipe();
    closeChatOptions();
    ctx.closeAttachMenu();
    renderGroupKeyWarning(null);
    $("workspace").classList.remove("chat-open");
    $("chat-view").hidden = true;
    $("empty-chat").hidden = false;
  }
  function showChatList() {
    resetPullSync();
    resetEdgeSwipe();
    closeChatOptions();
    ctx.closeAttachMenu();
    $("workspace").classList.remove("chat-open");
    if (isNarrowScreen() && savedListScrollTop > 0) {
      list.scrollTop = savedListScrollTop;
    }
  }
  function setUnreadOnly(next) {
    unreadOnly = Boolean(next);
    const button = $("filter-unread");
    if (button) button.setAttribute("aria-pressed", String(unreadOnly));
    renderChats();
  }
  $("search").addEventListener("input", renderChats);
  $("search").addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !isMobileToolsOpen()) return;
    event.preventDefault();
    // A search input also clears itself on Escape. Leave the committed query
    // intact when the IME uses this key to dismiss its candidate list.
    if (event.isComposing || event.keyCode === 229) return;
    if ($("search").value) {
      $("search").value = "";
      renderChats();
    } else {
      setMobileToolsOpen(false);
      mobileSearchToggle?.focus();
    }
  });
  mobileSearchToggle?.addEventListener("click", () => {
    const next = !isMobileToolsOpen();
    setMobileToolsOpen(next, { focus: next, clearSearch: !next });
  });
  function syncNarrowScreen() {
    if (isNarrowScreen()) {
      if ($("search").value) setMobileToolsOpen(true);
    } else {
      resetPullSync();
      resetEdgeSwipe();
      if (sidebarTop?.classList.contains("tools-open")) {
        setMobileToolsOpen(false);
      }
    }
  }
  narrowScreen?.addEventListener?.("change", syncNarrowScreen);
  globalThis.addEventListener("resize", syncNarrowScreen);
  globalThis.visualViewport?.addEventListener("resize", syncNarrowScreen);
  $("filter-unread")?.addEventListener("click", () => {
    setUnreadOnly(!unreadOnly);
  });
  $("hide-chat").addEventListener("click", () => {
    const chat = model.chats.find((row) => String(row.mid) === model.active);
    if (chat) {
      ctx.command(chat.hidden ? "unhide" : "hide", { chat: model.active })
        .catch(ctx.displayError);
    }
  });
  for (
    const [id, flag, on, off] of [
      ["pin-chat", "pinned", "pin", "unpin"],
      ["mute-chat", "muted", "mute", "unmute"],
    ]
  ) {
    $(id).addEventListener("click", () => {
      const chat = model.chats.find((row) => String(row.mid) === model.active);
      if (chat) {
        ctx.command(chat[flag] ? off : on, { chat: model.active })
          .catch(ctx.displayError);
      }
    });
  }
  $("category-chat").addEventListener("click", () => {
    closeChatOptions();
    if (model.active) ctx.openCategoryPicker(model.active);
  });
  $("mark-read-chat").addEventListener("click", () => {
    closeChatOptions();
    ctx.markCurrentRead(true);
  });
  $("chat-albums")?.addEventListener("click", () => {
    closeChatOptions();
    if (model.active) ctx.openAlbums?.(model.active);
  });
  $("delete-chat")?.addEventListener("click", () => {
    closeChatOptions();
    const chat = model.active;
    if (!chat) return;
    if (!confirm(t("confirmDeleteChat"))) return;
    ctx.command("deleteChat", { chat })
      .then(() => ctx.toast?.(t("chatDeleted"), true))
      .catch(ctx.displayError);
  });
  $("back").addEventListener("click", () => ctx.backToList());
  for (
    const type of [
      "pointerdown",
      "pointermove",
      "keydown",
      "wheel",
      "touchstart",
    ]
  ) {
    document.addEventListener(type, noteActivity, { passive: true });
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) lastActivity = Date.now();
    ctx.markCurrentRead();
  });
  globalThis.addEventListener("focus", () => {
    lastActivity = Date.now();
    ctx.markCurrentRead();
  });
  document.addEventListener("keydown", (event) => {
    if (
      event.key !== "Escape" || !model.openReactions.size ||
      event.defaultPrevented || event.isComposing || event.ctrlKey ||
      event.metaKey || event.altKey ||
      Boolean(document.querySelector("dialog[open]")) || $("workspace").hidden
    ) return;
    ctx.closeOpenReactions();
    event.preventDefault();
    event.stopPropagation();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented || event.isComposing || event.ctrlKey ||
      event.metaKey || event.altKey ||
      Boolean(document.querySelector("dialog[open]")) || $("workspace").hidden
    ) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(
        target.tagName,
      ))
    ) return;
    if (event.key === "Escape") {
      if (model.stickerOpen) ctx.closeStickerPicker();
      else if (model.mentionOpen) ctx.setMentionOpen(false);
      else if (model.reply) ctx.cancelReply();
      else if (model.chatOpen) ctx.backToList();
      else if ($("search").value) {
        $("search").value = "";
        renderChats();
      } else if (unreadOnly) {
        setUnreadOnly(false);
      } else if (isMobileToolsOpen()) {
        setMobileToolsOpen(false);
      } else return;
      event.preventDefault();
      return;
    }
    if (event.key.length === 1) {
      if (!(target instanceof Element)) return;
      const list = $("chat-list"), messages = $("messages");
      const control = target.closest(
        'a[href], button, input, select, textarea, [role="button"], ' +
          '[contenteditable]:not([contenteditable="false"]), [tabindex], ' +
          "audio[controls], video[controls]",
      );
      const inChatList = target === list ||
        (list.contains(target) && target.closest(".chat-row") === control);
      const inMessages = messages.contains(target) &&
        (!control || control === messages);
      if (!inChatList && !inMessages) return;
    }
    if (event.key === "/" && !event.shiftKey) {
      if (model.chatOpen) ctx.backToList();
      if (isNarrowScreen()) setMobileToolsOpen(true);
      $("search").focus();
      event.preventDefault();
      return;
    }
    if (event.key === "r" && !event.shiftKey) {
      $("sync").click();
      event.preventDefault();
      return;
    }
    const inList = !model.chatOpen || $("sidebar").contains(target);
    const step = event.key === "ArrowDown" || event.key === "j"
      ? 1
      : event.key === "ArrowUp" || event.key === "k"
      ? -1
      : 0;
    if (step && !event.shiftKey) {
      if ($("draft-suggestions").contains(target)) return;
      if (inList) {
        const rows = [...$("chat-list").querySelectorAll(".chat-row")];
        if (!rows.length) return;
        const index = rows.findIndex((row) =>
          row.dataset.chatId === model.selectedChat
        );
        const next = Math.max(0, Math.min(rows.length - 1, index + step));
        rows[next].focus();
        rows[next].scrollIntoView({ block: "nearest" });
      } else $("messages").scrollBy({ top: step * 80 });
      event.preventDefault();
    } else if (
      event.key === "Enter" && inList && model.selectedChat &&
      (!(target instanceof HTMLElement) || target === document.body ||
        target === $("chat-list") || target.classList.contains("chat-row"))
    ) {
      ctx.openChat(model.selectedChat);
      event.preventDefault();
    }
  });
  list.addEventListener("touchstart", (event) => {
    if (
      !isNarrowScreen() || model.chatOpen || model.syncing ||
      list.scrollTop > 0 || event.touches.length !== 1
    ) {
      pullArmed = false;
      return;
    }
    pullStartY = event.touches[0].clientY;
    pullStartX = event.touches[0].clientX;
    pullDist = 0;
    pullArmed = true;
  }, { passive: true });
  list.addEventListener("touchmove", (event) => {
    if (!pullArmed || !pullSync) return;
    if (event.touches.length !== 1) {
      resetPullSync();
      return;
    }
    if (list.scrollTop > 0) {
      resetPullSync();
      return;
    }
    const dy = event.touches[0].clientY - pullStartY;
    const dx = event.touches[0].clientX - pullStartX;
    if (dy > 12 && dy > Math.abs(dx) * 1.5) {
      pullDist = Math.min(dy * 0.45, 56);
      pullSync.hidden = false;
      pullSync.style.height = `${Math.round(pullDist)}px`;
      pullSync.textContent = pullDist >= 44
        ? t("releaseToSync")
        : t("pullToSync");
    } else if (pullDist > 0 && dy <= 12) {
      pullDist = 0;
      pullSync.hidden = true;
      pullSync.style.height = "";
      pullSync.textContent = "";
    }
  }, { passive: true });
  for (const type of ["touchend", "touchcancel"]) {
    list.addEventListener(type, () => {
      const trigger = type === "touchend" && pullArmed && pullDist >= 44 &&
        !model.syncing;
      resetPullSync();
      if (trigger) $("sync").click();
    }, { passive: true });
  }
  conversation?.addEventListener("touchstart", (event) => {
    if (
      !isNarrowScreen() || !model.chatOpen || $("lightbox")?.open ||
      document.querySelector("dialog[open]") || event.touches.length !== 1 ||
      (event.target instanceof Element &&
        event.target.closest("input, textarea, audio, video"))
    ) {
      swipeArmed = false;
      return;
    }
    const touch = event.touches[0];
    if (touch.clientX > 28) {
      swipeArmed = false;
      return;
    }
    swipeStartX = touch.clientX;
    swipeStartY = touch.clientY;
    swipeDx = 0;
    swipeArmed = true;
  }, { passive: true });
  conversation?.addEventListener("touchmove", (event) => {
    if (!swipeArmed) return;
    if (event.touches.length !== 1) {
      resetEdgeSwipe();
      return;
    }
    const dx = event.touches[0].clientX - swipeStartX;
    const dy = event.touches[0].clientY - swipeStartY;
    if (dx > 12 && dx > Math.abs(dy) * 1.5) {
      if (event.cancelable) event.preventDefault();
      swipeDx = Math.min(dx, 240);
      conversation.style.transition = "none";
      conversation.style.transform = `translate3d(${
        Math.round(swipeDx)
      }px, 0, 0)`;
    } else if (swipeDx > 0 && dx <= 12) {
      swipeDx = 0;
      conversation.style.transform = "";
    } else if (Math.abs(dy) > Math.abs(dx) + 8 && swipeDx === 0) {
      swipeArmed = false;
    }
  }, { passive: false });
  for (const type of ["touchend", "touchcancel"]) {
    conversation?.addEventListener(type, () => {
      const goBack = type === "touchend" && swipeArmed && swipeDx >= 64;
      resetEdgeSwipe();
      if (goBack) ctx.backToList();
    }, { passive: true });
  }
  return {
    renderChats,
    renderActiveHeader,
    isViewingChat,
    showChat,
    hideChat,
    showChatList,
  };
}
