// Mention suggestion DOM and keyboard events. Reads shared state and forwards
// choices to the controller.
import { $, el, makeBackButton } from "./dom.js";
export function createMentionsView(ctx) {
  const model = ctx.model, t = ctx.t;
  const closeOnBack = makeBackButton(() => ctx.setMentionOpen(false));
  function syncInputAria(open) {
    const input = $("message-input");
    if (!input) return;
    if (open && model.mentionChoices.length > 0) {
      input.setAttribute("role", "combobox");
      input.setAttribute("aria-autocomplete", "list");
      input.setAttribute(
        "aria-controls",
        $("mention-options") ? "mention-options" : "mention-picker",
      );
      input.setAttribute("aria-expanded", "true");
      input.setAttribute(
        "aria-activedescendant",
        `mention-option-${model.mentionIndex}`,
      );
      return;
    }
    input.removeAttribute("role");
    input.removeAttribute("aria-autocomplete");
    input.removeAttribute("aria-controls");
    input.removeAttribute("aria-expanded");
    input.removeAttribute("aria-activedescendant");
  }
  function setMentionVisibility(visible) {
    if (visible) ctx.closeAttachMenu?.();
    ($("mention-options") ?? $("mention-picker")).setAttribute(
      "aria-label",
      t("mention"),
    );
    const picker = $("mention-picker");
    const opening = visible && picker.hidden;
    picker.hidden = !visible;
    closeOnBack(visible);
    syncInputAria(visible);
    // A list shown again keeps its buttons and scroll position, but not
    // always its selection (a chosen mention resets it to the first). Only
    // on opening: while open, a click or selectionchange must not undo the
    // user's own scrolling.
    if (opening) {
      picker.getElementsByClassName("mention-option")[
        model.mentionIndex
      ]?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  function markSelected() {
    const options = $("mention-picker").getElementsByClassName(
      "mention-option",
    );
    for (let i = 0; i < options.length; i++) {
      const selected = i === model.mentionIndex;
      options[i].classList.toggle("selected", selected);
      options[i].setAttribute("aria-selected", String(selected));
    }
  }
  // What the picker shows now. A repeat render of the same list keeps its
  // buttons: rebuilding them under the keyboard selection loses the scroll
  // position and the node aria-activedescendant points at.
  let shown = "";
  function renderMentionChoices(choices) {
    const signature = JSON.stringify([
      model.membersError || "",
      choices.map((item) => [item.all ? "" : String(item.mid), item.name]),
    ]);
    if (signature === shown) {
      markSelected();
      syncInputAria(model.mentionOpen);
      return;
    }
    shown = signature;
    const nodes = choices.map((item, index) => {
      const selected = index === model.mentionIndex;
      const button = el(
        "button",
        `mention-option${selected ? " selected" : ""}`,
        `@${item.name}`,
      );
      button.type = "button";
      button.id = `mention-option-${index}`;
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(selected));
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => ctx.chooseMention(index));
      return button;
    });
    const list = $("mention-options");
    const errNode = $("mention-error");
    if (list && errNode) {
      errNode.textContent = model.membersError || "";
      errNode.hidden = !model.membersError;
      list.replaceChildren(...nodes);
      list.hidden = nodes.length === 0;
    } else {
      if (model.membersError) {
        const error = el("div", "mention-error", model.membersError);
        error.setAttribute("role", "status");
        nodes.unshift(error);
      }
      $("mention-picker").replaceChildren(...nodes);
    }
    syncInputAria(model.mentionOpen);
  }
  function handleMentionKey(event) {
    if (!model.mentionOpen || event.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      ctx.setMentionOpen(false);
      return true;
    }
    if (!model.mentionChoices.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const options = $("mention-picker").getElementsByClassName(
        "mention-option",
      );
      const prev = options[model.mentionIndex];
      prev?.classList.remove("selected");
      prev?.setAttribute("aria-selected", "false");
      ctx.moveMention(event.key === "ArrowDown" ? 1 : -1);
      const selected = options[model.mentionIndex];
      selected?.classList.add("selected");
      selected?.setAttribute("aria-selected", "true");
      if (selected?.id) {
        $("message-input")?.setAttribute("aria-activedescendant", selected.id);
      }
      selected?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
      return true;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      ctx.chooseMention(model.mentionIndex);
      return true;
    }
    return false;
  }
  return { setMentionVisibility, renderMentionChoices, handleMentionKey };
}
