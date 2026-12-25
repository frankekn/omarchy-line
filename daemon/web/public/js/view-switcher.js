// Quick switcher dialog (Ctrl+K / Cmd+K), the unread tab title and favicon,
// and the next-unread action. Reads the model; opens chats through ctx.
import { $, el, searchHighlighter, setAvatar } from "./dom.js";
import { visibleChats } from "./protocol.js";

/**
 * @param {number} unread
 * @param {{ setAppBadge?: (count: number) => Promise<void> | void, clearAppBadge?: () => Promise<void> | void } | null} [nav]
 */
export function updateAppBadge(unread, nav = globalThis.navigator) {
  if (!nav) return;
  try {
    if (unread > 0 && typeof nav.setAppBadge === "function") {
      void Promise.resolve(nav.setAppBadge(unread)).catch(() => {});
    } else if (unread <= 0 && typeof nav.clearAppBadge === "function") {
      void Promise.resolve(nav.clearAppBadge()).catch(() => {});
    }
  } catch { /* Unsupported or disallowed context. */ }
}

const MAX_RESULTS = 50;
const BASE_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const DOT_ICON = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">' +
    '<circle cx="11" cy="5" r="4.5" fill="#06c755"/></svg>',
);
const fold = (text) => String(text || "").normalize("NFKC").toLowerCase();

function fuzzy(name, query) {
  let at = 0;
  for (const char of query) {
    at = name.indexOf(char, at);
    if (at < 0) return false;
    at += char.length;
  }
  return true;
}

/**
 * Rank chats by name: exact, prefix, substring, then subsequence. Inside a
 * tier the chat list's order applies: pinned, unread (not muted), recency.
 */
export function rankChats(chats, query) {
  const q = fold(query).trim();
  const ranked = [];
  for (const chat of chats) {
    const name = fold(chat.name || chat.mid);
    const tier = !q
      ? 0
      : name === q
      ? 0
      : name.startsWith(q)
      ? 1
      : name.includes(q)
      ? 2
      : fuzzy(name, q)
      ? 3
      : -1;
    if (tier >= 0) ranked.push({ chat, tier });
  }
  ranked.sort((a, b) =>
    a.tier - b.tier ||
    Number(!!b.chat.pinned) - Number(!!a.chat.pinned) ||
    Number(loud(b.chat)) - Number(loud(a.chat)) ||
    Number(b.chat.lastTime || 0) - Number(a.chat.lastTime || 0)
  );
  return ranked.map((item) => item.chat);
}

/** Unread messages that call for attention: not hidden and not muted. */
function loud(chat) {
  return !chat.hidden && !chat.muted && Number(chat.unread) > 0;
}

export function unreadTotal(chats) {
  let total = 0;
  for (const chat of chats) {
    if (!chat.hidden && !chat.muted) {
      total += Math.max(0, Number(chat.unread) || 0);
    }
  }
  return total;
}

/** Puts a chat's picture and name in a list option. Returns their row. */
export function addChatFace(option, chat, name) {
  const avatar = el("span", "avatar");
  avatar.setAttribute("aria-hidden", "true");
  setAvatar(avatar, chat.avatarPath, chat.name);
  const details = el("span", "switcher-details");
  details.append(name);
  option.append(avatar, details);
  return details;
}

export function createSwitcherView(ctx) {
  const model = ctx.model, t = ctx.t;
  const dialog = $("switcher"),
    input = $("switcher-input"),
    list = $("switcher-list"),
    status = $("switcher-status");
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || "");
  let results = [], index = 0, returnFocus = null;
  let seenChats = null, seenStatus = "", total = 0, shownTitle = "";

  function titleStatus() {
    if (!$("signin-screen").hidden) return "titleSignin";
    const text = $("connection-text").textContent;
    if (text === t("signInRequired")) {
      return "titleSignin";
    }
    if (!$("app").hidden && !$("connection").classList.contains("connected")) {
      return model.everConnected ? "titleOffline" : "";
    }
    return "";
  }
  // Called from the chat list render and connection changes. Work happens
  // only when the chat array or the connection status changed.
  function renderTitle() {
    const state = titleStatus();
    if (model.chats === seenChats && state === seenStatus) return;
    seenStatus = state;
    if (model.chats !== seenChats) {
      seenChats = model.chats;
      const next = unreadTotal(model.chats);
      if (next !== total || !shownTitle) {
        total = next;
        const icon = document.querySelector('link[rel="icon"]');
        const href = total ? DOT_ICON : BASE_ICON;
        if (icon && icon.getAttribute("href") !== href) {
          icon.setAttribute("href", href);
        }
        $("next-unread").hidden = total === 0;
        $("empty-unread").hidden = total === 0;
      }
    }
    updateAppBadge(state === "titleSignin" ? 0 : total);
    const count = total ? `(${total > 99 ? "99+" : total}) ` : "";
    const title = `${count}Line Web${state ? ` · ${t(state)}` : ""}`;
    shownTitle = title;
    if (document.title !== title) document.title = title;
  }

  function nextUnread() {
    // On a phone's list the chat last open is one of the others again.
    const shown = ctx.isChatShown() ? model.active : "";
    const waiting = (chat) => loud(chat) && String(chat.mid) !== shown;
    let rows = visibleChats(model.chats, $("search").value);
    if (!rows.some(waiting)) rows = visibleChats(model.chats, "");
    const start = rows.findIndex((chat) => String(chat.mid) === model.active);
    for (let step = 1; step <= rows.length; step++) {
      const chat = rows[(start + step) % rows.length];
      if (waiting(chat)) {
        ctx.openChat(String(chat.mid));
        return;
      }
    }
    ctx.toast(t("noOtherUnread"), true);
  }

  function renderResults() {
    // Patches replace chat objects. Keep only unchanged options from the
    // current dialog so typing does not restart avatar loads on every key.
    const previous = new Map();
    if (dialog.open) {
      results.forEach((chat, i) => previous.set(chat, list.children[i]));
    }
    const matches = rankChats(model.chats, input.value);
    results = matches.slice(0, MAX_RESULTS);
    index = Math.min(index, Math.max(0, results.length - 1));
    const highlight = searchHighlighter(input.value.trim());
    const nodes = results.map((chat, i) => {
      const reused = previous.get(chat);
      const option = reused || el("li", "switcher-option");
      option.id = `switcher-option-${i}`;
      option.setAttribute("aria-selected", String(i === index));
      const label = String(chat.name || chat.mid);
      const name = reused?.querySelector(".switcher-name") ||
        el("span", "switcher-name");
      highlight(name, label);
      if (reused) {
        previous.delete(chat);
        return option;
      }
      option.setAttribute("role", "option");
      option.dataset.chatId = String(chat.mid);
      const details = addChatFace(option, chat, name);
      if (chat.hidden) {
        details.append(el("span", "switcher-tag", t("hidden")));
      }
      if (chat.pinned) {
        details.append(el("span", "switcher-tag", t("pinnedChat")));
      }
      if (chat.muted) {
        details.append(el("span", "switcher-tag", t("mutedChat")));
      }
      const unread = Number(chat.unread) || 0;
      if (unread > 0) {
        const badge = el(
          "span",
          chat.muted ? "badge quiet" : "badge",
          unread > 99 ? "99+" : String(unread),
        );
        badge.setAttribute("aria-label", `${t("unreadCount")} ${unread}`);
        option.append(badge);
      }
      return option;
    });
    list.replaceChildren(...nodes);
    if (!nodes.length) {
      const empty = el("li", "switcher-empty", t("noChats"));
      empty.setAttribute("role", "presentation");
      list.append(empty);
    }
    select(index);
    const count = matches.length > MAX_RESULTS
      ? `${results.length} / ${matches.length}`
      : String(results.length);
    status.textContent = `${count} ${
      t(matches.length === 1 ? "switcherResult" : "switcherResults")
    }`;
  }
  function select(next) {
    if (!results.length) {
      input.removeAttribute("aria-activedescendant");
      return;
    }
    const old = list.children[index];
    old?.setAttribute("aria-selected", "false");
    index = (next + results.length) % results.length;
    const option = list.children[index];
    option.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }
  function open() {
    if (
      dialog.open || $("workspace").hidden ||
      Boolean(document.querySelector("dialog[open]"))
    ) return;
    returnFocus = document.activeElement;
    input.value = "";
    index = 0;
    renderResults();
    dialog.showModal();
    input.focus();
    // WebKit can move focus to the dialog after a click opens it.
    requestAnimationFrame(() => {
      if (dialog.open && document.activeElement === dialog) input.focus();
    });
  }
  function close(focusBack = true) {
    if (!dialog.open) return;
    dialog.close();
    if (focusBack && returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
    returnFocus = null;
  }
  function choose(i) {
    const chat = results[i];
    if (!chat) return;
    close(false);
    ctx.openChat(String(chat.mid));
    const coarse = globalThis.matchMedia("(pointer: coarse)").matches;
    (coarse ? $("messages") : $("message-input")).focus({
      preventScroll: true,
    });
  }

  input.addEventListener("input", () => {
    index = 0;
    renderResults();
  });
  input.addEventListener("keydown", (event) => {
    // WebKit can report the confirming key after compositionend with code 229.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      select(index + (event.key === "ArrowDown" ? 1 : -1));
      event.preventDefault();
    } else if (event.key === "Enter") {
      choose(index);
      event.preventDefault();
    }
  });
  list.addEventListener("click", (event) => {
    const option = event.target instanceof Element
      ? event.target.closest(".switcher-option")
      : null;
    if (option) choose([...list.children].indexOf(option));
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  // WebKit can leave focus on the dialog itself and then skip the cancel
  // event for a repeated Escape, which left the switcher open.
  dialog.addEventListener("keydown", (event) => {
    if (
      event.key !== "Escape" || event.isComposing || event.keyCode === 229
    ) return;
    event.preventDefault();
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  $("switcher-open").addEventListener("click", open);
  $("switcher-close")?.addEventListener("click", () => close());
  $("next-unread").addEventListener("click", () => nextUnread());
  $("switcher-open").setAttribute(
    "aria-keyshortcuts",
    mac ? "Meta+K" : "Control+K",
  );
  $("switcher-open").title = `${t("switcher")} (${mac ? "⌘K" : "Ctrl+K"})`;
  for (
    const [id, source, key, action] of [
      ["empty-switch", "switcher-open", mac ? "⌘K" : "Ctrl+K", open],
      ["empty-unread", "next-unread", mac ? "⌥↓" : "Alt+↓", nextUnread],
    ]
  ) {
    const button = $(id);
    button.querySelector("kbd").textContent = key;
    button.setAttribute(
      "aria-keyshortcuts",
      $(source).getAttribute("aria-keyshortcuts"),
    );
    button.addEventListener("click", action);
  }

  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.repeat) return;
    if (
      event.key.toLowerCase() === "k" && !event.altKey && !event.shiftKey &&
      (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
    ) {
      if (dialog.open) close();
      else if (!document.querySelector("dialog[open]")) open();
      if (dialog.open || !$("workspace").hidden) event.preventDefault();
      return;
    }
    if (
      Boolean(document.querySelector("dialog[open]")) ||
      $("workspace").hidden ||
      event.ctrlKey || event.metaKey || event.shiftKey
    ) return;
    const target = event.target instanceof Element ? event.target : null;
    const editable = target instanceof HTMLElement &&
      (target.isContentEditable ||
        ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    let go = false;
    if (event.key === "ArrowDown" && event.altKey) go = !editable;
    else if (event.key === "]" && !event.altKey && target) {
      // Single-character shortcuts stay inside the chat list and messages.
      const inList = $("chat-list").contains(target) &&
        (target === $("chat-list") || target.classList.contains("chat-row"));
      go = inList || target === $("messages");
    }
    if (!go) return;
    nextUnread();
    event.preventDefault();
  });

  return { renderTitle };
}
