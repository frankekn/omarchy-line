// Chat categories: the picker for one chat, and the section menu that renames,
// moves and deletes a category. The daemon owns the rules (limits, reserved
// names); its refusals show in the toast.
import { $, el } from "./dom.js";
import { categoryNames } from "./protocol.js";

export function createCategoriesView(ctx) {
  const model = ctx.model, t = ctx.t;
  const dialog = $("category-dialog"), choices = $("category-choices");
  const form = $("category-form"), input = $("category-name");
  const title = $("category-title"), label = $("category-name-label");
  const submit = $("category-submit");
  const run = (cmd, args) => ctx.command(cmd, args).catch(ctx.displayError);
  const named = (key, name) => t(key).replace("{name}", () => name);

  // What the dialog is doing: { chat } picks a category for that chat,
  // { rename } renames that category.
  let job = null, restoreFocus = null;
  function closeDialog() {
    if (!dialog.open) return;
    dialog.close();
    const back = restoreFocus;
    job = restoreFocus = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  }
  function openDialog(next, opener, heading, field, action) {
    job = next;
    restoreFocus = opener;
    title.textContent = heading;
    label.textContent = input.placeholder = field;
    submit.textContent = action;
    dialog.showModal();
  }

  // Every category, then "No category". The chat's own one is pressed.
  function openCategoryPicker(mid, opener = null) {
    const chat = model.chats.find((row) => String(row.mid) === mid);
    if (!chat) return;
    const names = categoryNames(model.state);
    const current = names.includes(chat.category) ? chat.category : "";
    choices.replaceChildren(
      ...[...names, ""].map((name) => {
        const button = el("button", "category-choice", name || t("noCategory"));
        button.type = "button";
        button.setAttribute("aria-pressed", String(name === current));
        button.addEventListener("click", () => {
          closeDialog();
          if (name === current) return;
          run(
            "setCategory",
            name ? { chat: mid, category: name } : { chat: mid },
          );
        });
        return button;
      }),
    );
    choices.hidden = false;
    input.value = "";
    openDialog(
      { chat: mid },
      opener ?? document.querySelector("#chat-options > summary"),
      t("category"),
      t("newCategoryName"),
      t("addCategory"),
    );
    choices.querySelector('[aria-pressed="true"]').focus();
  }
  function openRename(name, opener) {
    choices.replaceChildren();
    choices.hidden = true;
    input.value = name;
    openDialog(
      { rename: name },
      opener,
      t("renameCategoryTitle"),
      t("categoryName"),
      t("saveCategory"),
    );
    input.select();
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = input.value.trim(), current = job;
    if (!current || !name) {
      input.focus();
      return;
    }
    closeDialog();
    if (!("rename" in current)) {
      run("setCategory", { chat: current.chat, category: name });
    } else if (name !== current.rename) {
      run("renameCategory", { name: current.rename, to: name });
    }
  });
  $("category-close").addEventListener("click", closeDialog);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog();
  });
  // Keep Escape in the open dialog from closing background popups/views.
  globalThis.addEventListener("keydown", (event) => {
    if (!dialog.open || event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeDialog();
  }, true);

  // One floating menu, shared by every section header.
  const menu = el("div", "category-menu");
  menu.setAttribute("popover", "auto");
  menu.setAttribute("role", "menu");
  document.body.append(menu);
  let owner = null, anchorPosition = null;
  function closeMenu(restore = true) {
    if (!owner) return;
    const trigger = owner;
    owner = null;
    trigger.setAttribute("aria-expanded", "false");
    if (menu.matches(":popover-open")) menu.hidePopover();
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
  }
  function openCategoryMenu(trigger, name) {
    if (owner === trigger) return closeMenu();
    closeMenu(false);
    const names = categoryNames(model.state), index = names.indexOf(name);
    if (index < 0) return;
    owner = trigger;
    menu.setAttribute("aria-label", named("categoryOptions", name));
    const items = [
      [t("renameCategory"), false, () => openRename(name, trigger)],
      [
        t("moveCategoryUp"),
        index === 0,
        () => run("moveCategory", { name, index: index - 1 }),
      ],
      [
        t("moveCategoryDown"),
        index === names.length - 1,
        () => run("moveCategory", { name, index: index + 1 }),
      ],
      [t("deleteCategory"), false, () => {
        if (confirm(named("confirmDeleteCategory", name))) {
          run("deleteCategory", { name });
        }
      }, "danger-text"],
    ];
    menu.replaceChildren(
      ...items.map(([text, disabled, action, extra]) => {
        const button = el(
          "button",
          `category-menu-item${extra ? ` ${extra}` : ""}`,
          text,
        );
        button.type = "button";
        button.setAttribute("role", "menuitem");
        button.tabIndex = -1;
        button.disabled = disabled;
        button.addEventListener("click", () => {
          closeMenu();
          action();
        });
        return button;
      }),
    );
    trigger.setAttribute("aria-expanded", "true");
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
    menu.style.left = `${
      Math.max(
        left + 8,
        Math.min(anchor.right - rect.width, left + width - rect.width - 8),
      )
    }px`;
    menu.style.top = `${
      Math.max(
        top + 8,
        Math.min(anchor.bottom + 4, top + height - rect.height - 8),
      )
    }px`;
    menu.querySelector("button:not(:disabled)").focus({ preventScroll: true });
  }
  // Before the page's Escape handler, which would leave the open chat.
  globalThis.addEventListener("keydown", (event) => {
    if (owner && event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    }
  }, true);
  menu.addEventListener("keydown", (event) => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const items = [...menu.children].filter((button) => !button.disabled);
    const index = items.indexOf(document.activeElement);
    let next;
    if (event.key === "ArrowDown") next = (index + 1) % items.length;
    if (event.key === "ArrowUp") {
      next = (index - 1 + items.length) % items.length;
    }
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = items.length - 1;
    if (next !== undefined) {
      event.preventDefault();
      items[next].focus({ preventScroll: true });
    } else if (event.key === "Tab") closeMenu();
  });
  // Light dismiss: a click outside closes the popover itself, on an iPhone
  // only since iOS 18.3.
  document.addEventListener("pointerup", (event) => {
    if (
      event.pointerType === "touch" && !menu.contains(event.target) &&
      !owner?.contains(event.target)
    ) closeMenu();
  }, true);
  menu.addEventListener("beforetoggle", (event) => {
    if (event.newState !== "closed" || !owner) return;
    const trigger = owner, restore = menu.contains(document.activeElement);
    owner = null;
    trigger.setAttribute("aria-expanded", "false");
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
  });
  document.addEventListener("scroll", (event) => {
    if (!owner || !event.target.contains?.(owner)) return;
    const anchor = owner.getBoundingClientRect();
    if (
      Math.abs(anchor.top - anchorPosition.top) > 1 ||
      Math.abs(anchor.left - anchorPosition.left) > 1
    ) closeMenu(false);
  }, true);
  globalThis.addEventListener("resize", () => closeMenu());
  globalThis.visualViewport?.addEventListener("resize", () => closeMenu());
  globalThis.visualViewport?.addEventListener("scroll", () => closeMenu());
  return { openCategoryPicker, openCategoryMenu };
}
