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

  function closeReactions() {
    if (!dialog.open) return;
    request++;
    dialog.close();
    list.replaceChildren();
    // The pill goes away when the last person takes that reaction back.
    const back = opener?.isConnected ? opener : $("messages");
    opener = null;
    back.focus({ preventScroll: true });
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
    const label = reactionLabel(t, person.type);
    const face = el("span", "reaction-person-face", label.face);
    face.setAttribute("role", "img");
    face.setAttribute("aria-label", label.name);
    row.append(face);
    return row;
  }

  /** `type` is the pill's own reaction; its people come first. */
  function openReactions(messageId, type, pill) {
    const chat = model.active, account = model.account, current = ++request;
    const isCurrent = () =>
      current === request && model.active === chat && model.account === account;
    opener = pill;
    // Closing a dialog returns to what had the focus. With the message field
    // there, a phone's keyboard would open again.
    pill.focus({ preventScroll: true });
    list.replaceChildren();
    setStatus(t("loading"), true);
    if (!dialog.open) dialog.showModal();
    ctx.command("reactions", { chat, messageId }).then((people) => {
      if (!isCurrent()) return;
      // The daemon no longer holds this message's reactions.
      if (!Array.isArray(people) || !people.length) {
        setStatus(t("reactionsUnavailable"));
        return;
      }
      setStatus("");
      list.replaceChildren(
        ...people.filter((person) => person.type === type).map(personRow),
        ...people.filter((person) => person.type !== type).map(personRow),
      );
    }).catch((error) => {
      if (isCurrent()) setStatus(error?.message || t("reactionsUnavailable"));
    });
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
  return { openReactions, closeReactions };
}
