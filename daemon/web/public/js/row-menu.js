// One native top-layer menu for the rows of a list: messages, or chats. It
// opens by a row's own button, at a right click, or beside a held row.
import { el, icon, isTyping } from "./dom.js";

export function makeRowMenu(t, { id, label, pane, onClose = () => {} }) {
  const menu = el("div", "message-menu");
  menu.id = id;
  menu.setAttribute("popover", "auto");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label);
  menu.tabIndex = -1;
  document.body.append(menu);
  let owner = null, anchorPosition = null, dismissing = false;
  function setExpanded(trigger, expanded) {
    trigger.classList.toggle("menu-open", expanded);
    // Only a button that is there for the menu says whether it is open.
    if (trigger.hasAttribute("aria-haspopup")) {
      trigger.setAttribute("aria-expanded", String(expanded));
    }
  }
  function close(restore = true, resume = true) {
    if (!owner) return;
    const trigger = owner;
    owner = null;
    setExpanded(trigger, false);
    if (menu.matches(":popover-open")) menu.hidePopover();
    if (restore && trigger.isConnected && !isTyping()) {
      trigger.focus({ preventScroll: true });
    }
    onClose(resume);
  }
  // Like LINE: the faces sit above the actions, one tap from the message.
  function faceRow(faces, more) {
    const row = el("div", "message-menu-faces");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", t("reaction"));
    for (const face of faces) {
      const button = el(
        "button",
        `message-menu-face${face.mine ? " mine" : ""}`,
        face.emoji,
      );
      button.type = "button";
      button.title = face.mine ? t("undoReaction") : face.label;
      button.setAttribute("role", "menuitemradio");
      button.setAttribute("aria-label", face.label);
      button.setAttribute("aria-checked", String(face.mine));
      button.tabIndex = -1;
      button.addEventListener("click", () => {
        close();
        face.choose();
      });
      row.append(button);
    }
    if (more) {
      const button = el(
        "button",
        `message-menu-face${more.mine ? " mine" : ""}`,
      );
      button.type = "button";
      button.title = more.label;
      button.setAttribute("role", "menuitem");
      button.setAttribute("aria-label", more.label);
      button.setAttribute("aria-haspopup", "dialog");
      button.tabIndex = -1;
      button.append(icon("plus"));
      button.addEventListener("click", () => {
        close();
        more.run();
      });
      row.append(button);
    }
    return row;
  }
  /**
   * Each item is { label, symbol, danger, disabled, run }, and `moreFaces` the
   * button after the faces, { label, mine, run }. `at` is where a
   * right click landed, and `beside` what a finger held: the menu then leaves
   * it in view. Without either it sits by its trigger.
   */
  function open(
    trigger,
    { items, faces = [], moreFaces = null, at = null, beside = null },
  ) {
    if (owner === trigger) return close();
    close(false);
    owner = trigger;
    dismissing = false;
    menu.replaceChildren();
    if (faces.length) menu.append(faceRow(faces, moreFaces));
    for (const item of items) {
      const button = el("button", "message-menu-item", item.label);
      button.prepend(icon(item.symbol));
      if (item.danger) button.classList.add("danger-text");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.tabIndex = -1;
      button.disabled = Boolean(item.disabled);
      button.addEventListener("click", () => {
        close();
        item.run();
      });
      menu.append(button);
    }
    setExpanded(trigger, true);
    menu.style.left = "";
    menu.style.top = "";
    menu.showPopover({ source: trigger });
    const anchor = trigger.getBoundingClientRect();
    anchorPosition = { left: anchor.left, top: anchor.top };
    const rect = menu.getBoundingClientRect();
    const viewport = globalThis.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth,
      height = viewport?.height || innerHeight;
    const area = pane.getBoundingClientRect();
    const right = left + width - rect.width - 8;
    const bottom = top + height - rect.height - 8;
    // Open toward the middle of the conversation. Leave the column of
    // triggers available for switching rows, even with the menu open.
    const own = trigger.closest(".own");
    const side = own ? anchor.left - rect.width - 4 : anchor.right + 4;
    const fits = side >= Math.max(left, area.left) + 8 &&
      side <= Math.min(right, area.right - rect.width - 8);
    let x = fits ? side : own ? anchor.right - rect.width : anchor.left;
    const below = anchor.bottom + 4, above = anchor.top - rect.height - 4;
    const limit = Math.min(bottom, area.bottom - rect.height - 8);
    let y = fits
      ? Math.min(anchor.top, Math.max(area.top + 8, limit))
      : below > limit && above >= top + 8
      ? above
      : below;
    if (at) {
      x = at.x > right ? at.x - rect.width : at.x;
      y = at.y > bottom ? at.y - rect.height : at.y;
    } else if (beside) {
      const box = beside.getBoundingClientRect();
      x = own ? box.right - rect.width : box.left;
      // Below what is held, else above it, over the header if need be. When
      // it fits neither, the roomier side covers the least of it.
      const roomAbove = box.top - top, roomBelow = top + height - box.bottom;
      y = box.bottom + 8 <= bottom || roomBelow > roomAbove
        ? box.bottom + 8
        : box.top - rect.height - 8;
    }
    menu.style.left = `${Math.max(left + 8, Math.min(x, right))}px`;
    menu.style.top = `${Math.max(top + 8, Math.min(y, bottom))}px`;
    // Not a face: a stray Enter on one would send it. After a hold no item
    // has the focus, or its ring would look like a choice already made. A text
    // field keeps it: without it a phone's keyboard closes, and the page
    // changes size under the menu.
    const first = menu.querySelector(".message-menu-item:not(:disabled)");
    if (!beside) (first ?? menu).focus({ preventScroll: true });
    else if (!isTyping()) menu.focus({ preventScroll: true });
  }
  menu.addEventListener("mousedown", (event) => {
    if (isTyping()) event.preventDefault();
  });
  // Like LINE: with a finger, a tap beside the menu only closes it. A mouse
  // can go straight to another row.
  document.addEventListener("pointerdown", (event) => {
    dismissing = Boolean(owner) && event.pointerType === "touch" &&
      !menu.contains(event.target);
  }, true);
  document.addEventListener("pointercancel", () => dismissing = false, true);
  // The browser closes it at the release as well, but not for a tap on the
  // menu's own button, and on an iPhone only since iOS 18.3.
  document.addEventListener("pointerup", () => {
    if (dismissing) close();
  }, true);
  for (const type of ["mousedown", "click"]) {
    document.addEventListener(type, (event) => {
      if (!dismissing) return;
      event.preventDefault();
      event.stopPropagation();
      if (type === "click") dismissing = false;
    }, true);
  }
  // Run before the conversation's Escape handler.
  globalThis.addEventListener("keydown", (event) => {
    if (owner && event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }, true);
  menu.addEventListener("keydown", (event) => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    // The row of faces is one stop for up and down; left and right move in it.
    const faces = [...menu.querySelectorAll(".message-menu-face")];
    const face = faces.indexOf(document.activeElement);
    const stops = [
      ...menu.querySelectorAll(".message-menu-item:not(:disabled)"),
    ];
    if (faces.length) {
      stops.unshift(faces[Math.max(0, face)]);
    }
    const index = stops.indexOf(document.activeElement);
    let next;
    if (event.key === "ArrowDown") next = stops[(index + 1) % stops.length];
    if (event.key === "ArrowUp") next = stops.at(index > 0 ? index - 1 : -1);
    if (event.key === "Home") next = stops[0];
    if (event.key === "End") next = stops.at(-1);
    if (face >= 0 && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
      const step = event.key === "ArrowRight" ? 1 : -1;
      next = faces[(face + step + faces.length) % faces.length];
    }
    if (next) {
      event.preventDefault();
      next.focus({ preventScroll: true });
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") close();
  });
  menu.addEventListener("beforetoggle", (event) => {
    if (event.newState !== "closed" || !owner) return;
    const restore = menu.contains(document.activeElement);
    const trigger = owner;
    owner = null;
    setExpanded(trigger, false);
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
    onClose(true);
  });
  document.addEventListener("scroll", (event) => {
    if (owner && event.target.contains?.(owner)) {
      const anchor = owner.getBoundingClientRect();
      // A queued scroll from focusing the trigger can arrive after opening.
      if (
        Math.abs(anchor.top - anchorPosition.top) > 1 ||
        Math.abs(anchor.left - anchorPosition.left) > 1
      ) close(menu.contains(document.activeElement), false);
    }
  }, true);
  globalThis.addEventListener("resize", () => close());
  globalThis.visualViewport?.addEventListener("resize", () => close());
  globalThis.visualViewport?.addEventListener("scroll", () => close());
  return {
    open,
    close,
    closeRow(row) {
      if (owner && row.contains(owner)) {
        const focused = menu.contains(document.activeElement);
        close(false);
        if (focused) pane.focus({ preventScroll: true });
      }
    },
    /** What the open menu belongs to; null when it is closed. */
    get trigger() {
      return owner;
    },
    /** The finger or button that opened it is still down. Its release would
        count as a click outside, so let the menu receive that release. */
    keepOpen(pointerId) {
      try {
        menu.setPointerCapture(pointerId);
      } catch {
        // The browser already cancelled the press; nothing will be released.
      }
    },
  };
}
