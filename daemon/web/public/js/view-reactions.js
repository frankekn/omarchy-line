// Who reacted to a message: the dialog a reaction pill opens.
import { $, el, setAvatar } from "./dom.js";
import { reactionLabel } from "./message-node.js";
import { personName } from "./protocol.js";

export function createReactionsView(ctx) {
  const model = ctx.model, t = ctx.t;
  const dialog = $("reactions-dialog"),
    list = $("reactions-list"),
    status = $("reactions-status");
  let request = 0, opener = null;
  // The message on show, and the rows drawn for it by what they say.
  let shown = null, rows = new Map();

  function closeReactions() {
    if (!dialog.open) return;
    request++;
    dialog.close();
    shown = null;
    clearPeople();
    // The pill goes away when the last person takes that reaction back.
    const back = opener?.isConnected ? opener : $("messages");
    opener = null;
    back.focus({ preventScroll: true });
  }

  function clearPeople() {
    rows = new Map();
    list.replaceChildren();
  }

  /** People already listed keep their row, so a picture does not reload. */
  function showPeople(people) {
    const next = new Map();
    for (const first of [true, false]) {
      for (const person of people) {
        if ((person.type === shown.type) !== first) continue;
        const key = JSON.stringify(person);
        next.set(key, rows.get(key) || personRow(person));
      }
    }
    rows = next;
    list.replaceChildren(...next.values());
  }

  function setStatus(text, waiting = false) {
    status.textContent = text;
    status.classList.toggle("waiting", waiting);
    status.hidden = !text;
  }

  function personRow(person) {
    const row = el("li", "reaction-person");
    const name = personName(person.name) || t("eventMember");
    const avatar = el("span", "avatar");
    avatar.setAttribute("aria-hidden", "true");
    setAvatar(avatar, person.avatarPath, name);
    row.append(avatar, el("span", "reaction-person-name", name));
    if (person.mine) row.append(el("span", "reaction-person-me", t("me")));
    const label = reactionLabel(t, person, ctx.sticonName);
    const face = el("span", "reaction-person-face");
    face.append(label.face);
    face.setAttribute("role", "img");
    face.setAttribute("aria-label", label.name);
    row.append(face);
    return row;
  }

  /** `type` is the pill's own reaction; its people come first. */
  function openReactions(messageId, type, pill) {
    shown = { chat: model.active, account: model.account, messageId, type };
    opener = pill;
    // Closing a dialog returns to what had the focus. With the message field
    // there, a phone's keyboard would open again.
    pill.focus({ preventScroll: true });
    clearPeople();
    setStatus(t("loading"), true);
    if (!dialog.open) dialog.showModal();
    loadPeople();
  }

  function loadPeople() {
    const { chat, account, messageId } = shown, current = ++request;
    const isCurrent = () =>
      current === request && model.active === chat && model.account === account;
    ctx.command("reactions", { chat, messageId }).then((people) => {
      if (!isCurrent()) return;
      // The daemon no longer holds this message's reactions.
      if (!Array.isArray(people) || !people.length) {
        clearPeople();
        setStatus(t("reactionsUnavailable"));
        return;
      }
      setStatus("");
      showPeople(people);
    }).catch((error) => {
      // A list on show is better than the reason it could not be renewed.
      if (isCurrent() && !rows.size) {
        setStatus(error?.message || t("reactionsUnavailable"));
      }
    });
  }

  /** One's own choice may reach LINE only after the list was opened. What is
      on show stays until the new list is there. */
  function reloadReactions(messageId) {
    if (dialog.open && shown?.messageId === messageId) loadPeople();
  }

  $("reactions-close").addEventListener("click", closeReactions);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeReactions();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeReactions();
  });
  // Before the page's Escape handler, which would leave the open chat.
  globalThis.addEventListener("keydown", (event) => {
    if (!dialog.open || event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeReactions();
  }, true);
  return { openReactions, closeReactions, reloadReactions };
}
