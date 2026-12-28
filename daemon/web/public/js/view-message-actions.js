// Copy a message's text, and forward text or an attachment. The forward picker
// reuses the quick switcher's ranking. The daemon sends an attachment from its
// own copy, so the file never passes through the browser.
import { el, fileUrl, icon, safeImage } from "./dom.js";
import { uuid } from "./ids.js";
import { sendUncertain } from "./send-reconcile.js";
import { isGroupChat } from "./sync-engine.js";
import { addChatFace, rankChats } from "./view-switcher.js";

const MAX_RESULTS = 50;

/**
 * Copy through a selected, off-screen text area. This is the path a plain
 * HTTP origin needs: navigator.clipboard exists only in a secure context.
 */
export function copyBySelection(text) {
  const area = el("textarea", "copy-buffer");
  area.value = text;
  area.readOnly = true;
  area.tabIndex = -1;
  area.setAttribute("aria-hidden", "true");
  const focused = document.activeElement;
  const modal = [...document.querySelectorAll("dialog:modal")].at(-1);
  (modal ?? document.body).append(area);
  let copied = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    area.remove();
    if (focused instanceof HTMLElement && focused.isConnected) {
      focused.focus({ preventScroll: true });
    }
  }
  return copied;
}

/**
 * `close` arrives after the dialog is gone, when the reader may already be in
 * a menu or a field. The browser has restored the focus by itself, unless it
 * fell to the page.
 */
function restoreFocus(target) {
  if (target?.isConnected && document.activeElement === document.body) {
    target.focus({ preventScroll: true });
  }
}

export function createMessageActionsView(ctx) {
  const model = ctx.model, t = ctx.t;
  let copyDialog = null, forwardDialog = null;

  function dialogShell(className, titleText) {
    const dialog = el("dialog", className);
    const title = el("h2", "action-dialog-title", titleText);
    title.id = `${className.split(" ")[0]}-title`;
    dialog.setAttribute("aria-labelledby", title.id);
    dialog.append(title);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    document.body.append(dialog);
    return { dialog, title };
  }

  // The last resort when the browser refuses both copy paths: show the text
  // already selected so the reader can copy it by hand.
  function showCopyDialog(text, returnFocus) {
    if (!copyDialog) {
      const { dialog } = dialogShell("copy-dialog", t("copyManual"));
      const area = el("textarea", "copy-text");
      area.readOnly = true;
      area.rows = 5;
      area.setAttribute("aria-labelledby", "copy-dialog-title");
      const close = el("button", "secondary", t("close"));
      close.type = "button";
      close.addEventListener("click", () => dialog.close());
      const row = el("div", "action-dialog-buttons");
      row.append(close);
      dialog.append(area, row);
      copyDialog = { dialog, area, returnFocus: null };
      dialog.addEventListener("close", () => {
        const target = copyDialog.returnFocus;
        copyDialog.returnFocus = null;
        restoreFocus(target);
      });
    }
    copyDialog.returnFocus = returnFocus;
    copyDialog.area.value = text;
    copyDialog.dialog.showModal();
    copyDialog.area.focus();
    copyDialog.area.select();
  }

  async function copyText(text) {
    const returnFocus = document.activeElement;
    const value = String(text || "");
    if (!value) return;
    let copied = false;
    if (typeof navigator.clipboard?.writeText === "function") {
      try {
        await navigator.clipboard.writeText(value);
        copied = true;
      } catch { /* Fall back to a selection below. */ }
    }
    if (!copied) copied = copyBySelection(value);
    if (copied) ctx.toast(t("copied"), true);
    else showCopyDialog(value, returnFocus);
  }

  function buildForwardDialog() {
    const dialog = el("dialog", "forward-dialog switcher");
    const header = el("div", "switcher-header forward-dialog-header");
    const title = el("h2", "action-dialog-title", t("forwardTo"));
    title.id = "forward-dialog-title";
    dialog.setAttribute("aria-labelledby", title.id);
    const closeBtn = el("button", "icon-button switcher-close");
    closeBtn.type = "button";
    closeBtn.title = t("close");
    closeBtn.setAttribute("aria-label", t("close"));
    closeBtn.append(icon("close"));
    closeBtn.addEventListener("click", () => dialog.close());
    header.append(title, closeBtn);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    document.body.append(dialog);
    const input = el("input");
    input.type = "text";
    input.id = "forward-input";
    input.placeholder = t("switcherPlaceholder");
    input.autocomplete = "off";
    input.setAttribute("enterkeyhint", "search");
    input.spellcheck = false;
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-labelledby", "forward-dialog-title");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-controls", "forward-list");
    input.setAttribute("aria-autocomplete", "list");
    const list = el("ul", "switcher-list");
    list.id = "forward-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-labelledby", "forward-dialog-title");
    const preview = el("p", "forward-preview");
    dialog.append(header, preview, input, list);
    const state = {
      dialog,
      input,
      list,
      preview,
      results: [],
      index: 0,
      /** The command that forwards this message, without its target. */
      request: null,
      /** LINE takes no files in a multi-person room. */
      rooms: true,
      account: "",
      returnFocus: null,
    };
    function render() {
      // Typing must not load the pictures of the same chats again.
      const previous = new Map(
        dialog.open
          ? state.results.map((chat, i) => [chat, list.children[i]])
          : [],
      );
      state.results = rankChats(
        model.chats.filter((chat) =>
          !chat.hidden && (state.rooms || !String(chat.mid).startsWith("r"))
        ),
        input.value,
      ).slice(0, MAX_RESULTS);
      state.index = Math.min(
        state.index,
        Math.max(0, state.results.length - 1),
      );
      list.replaceChildren(...state.results.map((chat, i) => {
        const reused = previous.get(chat);
        const option = reused || el("li", "switcher-option");
        option.id = `forward-option-${i}`;
        option.setAttribute("aria-selected", String(i === state.index));
        if (reused) return option;
        option.setAttribute("role", "option");
        option.dataset.chatId = String(chat.mid);
        const details = addChatFace(
          option,
          chat,
          el("span", "switcher-name", String(chat.name || chat.mid)),
        );
        if (isGroupChat(String(chat.mid))) {
          details.append(el("span", "switcher-tag", t("groupTag")));
        }
        return option;
      }));
      if (!state.results.length) {
        const empty = el("li", "switcher-empty", t("noChats"));
        empty.setAttribute("role", "presentation");
        list.append(empty);
        input.removeAttribute("aria-activedescendant");
      } else select(state.index);
    }
    function select(next) {
      if (!state.results.length) return;
      list.children[state.index]?.setAttribute("aria-selected", "false");
      state.index = (next + state.results.length) % state.results.length;
      const option = list.children[state.index];
      option.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    }
    function choose(i) {
      const chat = state.results[i];
      if (!chat) return;
      if (state.account !== model.account) {
        dialog.close();
        return;
      }
      const name = String(chat.name || chat.mid);
      if (!confirm(`${t("confirmForward")} ${name}`)) return;
      const { account, request } = state;
      dialog.close();
      if (!model.connected) {
        ctx.toast(t("offlineAction"));
        return;
      }
      ctx.command(...request(String(chat.mid), uuid())).then(
        () => {
          if (model.account !== account) return;
          ctx.toast(`${t("forwarded")} ${name}`, true);
        },
        (error) => {
          if (model.account !== account) return;
          if (sendUncertain(error)) {
            ctx.toast(`${t("forwardUncertain")} ${name}`);
          } else ctx.displayError(error);
        },
      );
    }
    input.addEventListener("input", () => {
      state.index = 0;
      render();
    });
    input.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        select(state.index + (event.key === "ArrowDown" ? 1 : -1));
        event.preventDefault();
      } else if (event.key === "Enter") {
        choose(state.index);
        event.preventDefault();
      }
    });
    list.addEventListener("click", (event) => {
      const option = event.target instanceof Element
        ? event.target.closest(".switcher-option")
        : null;
      if (option) choose([...list.children].indexOf(option));
    });
    dialog.addEventListener("close", () => {
      const target = state.returnFocus;
      state.returnFocus = null;
      restoreFocus(target);
    });
    state.render = render;
    return state;
  }

  function forwardText(value, returnFocus) {
    const text = String(value || "");
    openForward(
      (chat, requestId) => ["send", { chat, text, requestId }],
      text,
      returnFocus,
    );
  }

  function forwardMedia(chat, message, returnFocus) {
    const messageId = String(message.id), type = message.contentType;
    const label = String(message.fileName || "") ||
      t(type === "IMAGE" ? "image" : type === "VIDEO" ? "video" : "file");
    const path = type !== "FILE" &&
      (model.previews.get(messageId) || message.mediaPath);
    let preview = label;
    if (path) {
      preview = safeImage(
        fileUrl(path, false, "", true),
        "forward-picture",
        label,
      );
      preview.addEventListener(
        "error",
        () => preview.replaceWith(label),
        { once: true },
      );
    }
    openForward(
      (to, requestId) => ["forwardMedia", { chat, messageId, to, requestId }],
      preview,
      returnFocus,
      false,
    );
  }

  function openForward(request, preview, returnFocus, rooms = true) {
    forwardDialog ??= buildForwardDialog();
    const state = forwardDialog;
    if (state.dialog.open) return;
    state.request = request;
    state.rooms = rooms;
    state.account = model.account;
    state.returnFocus = returnFocus || document.activeElement;
    state.preview.replaceChildren(preview);
    state.input.value = "";
    state.index = 0;
    state.render();
    state.dialog.showModal();
    state.input.focus();
  }

  function closeForward() {
    if (forwardDialog?.dialog.open) forwardDialog.dialog.close();
  }

  return { copyText, forwardText, forwardMedia, closeForward };
}
