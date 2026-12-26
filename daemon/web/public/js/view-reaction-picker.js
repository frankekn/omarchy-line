// "More reactions": a dialog with a tab for each LINE emoji pack. One tap
// reacts to the message it was opened for.
import { $, el, emojiImage, httpsUrl, icon, safeImage } from "./dom.js";

const RECENT = "recent";

export function createReactionPickerView(ctx) {
  const model = ctx.model, t = ctx.t;
  const dialog = $("reaction-picker"),
    title = $("reaction-picker-title"),
    tabs = $("reaction-picker-tabs"),
    panel = $("reaction-picker-panel"),
    grid = $("reaction-picker-grid"),
    status = $("reaction-picker-status"),
    retry = $("reaction-picker-retry");
  const touch = globalThis.matchMedia("(pointer: coarse)");
  let target = null, opener = null, request = 0;
  // The tab last looked at; kept until the page is reloaded.
  let pages = [], drawn = null, current = -1, lastKey = "";
  // Why the packs may be incomplete, and whether they are being asked for.
  let problem = "", waiting = false;

  const isCurrent = () =>
    dialog.open && model.account === target?.account &&
    model.active === target.chat;
  const message = () =>
    model.messages.find((item) => String(item.id) === target.messageId);
  const chosen = () =>
    message()?.reactions?.find((item) => item.mine)?.type || "";

  /** One pack that could not be read is told on its own tab only. */
  function renderStatus() {
    const text = waiting ? t("loading") : problem ||
      (pages[current]?.items.length === 0 ? t("sticonPackUnavailable") : "");
    status.textContent = status.title = text;
    status.classList.toggle("waiting", waiting);
    status.hidden = !text;
    const again = Boolean(text) && !waiting;
    // A hidden button would drop the focus out of the dialog.
    if (!again && document.activeElement === retry) dialog.focus();
    retry.hidden = !again;
  }

  function openReactionPicker(messageId, trigger) {
    if (dialog.open) return;
    target = { account: model.account, chat: model.active, messageId };
    opener = trigger;
    // Closing a dialog returns to what had the focus. With the message field
    // there, a phone's keyboard would open again.
    trigger.focus({ preventScroll: true });
    dialog.showModal();
    dialog.focus();
    if (model.sticonPacks?.length) {
      problem = model.sticonsError;
      waiting = false;
      render();
      // What is there can be used while the rest is asked for again.
      if (problem || model.sticonPacks.some((pack) => !pack.sticons?.length)) {
        load({ quiet: true });
      }
    } else load();
  }
  function closeReactionPicker() {
    if (!dialog.open) return;
    request++;
    dialog.close();
    clear();
    target = null;
    const back = opener?.isConnected ? opener : $("messages");
    opener = null;
    back.focus({ preventScroll: true });
  }
  function clear() {
    pages = [];
    drawn = null;
    current = -1;
    title.textContent = t("moreReactions");
    tabs.replaceChildren();
    grid.replaceChildren();
    panel.removeAttribute("aria-labelledby");
  }

  /** The emoji on show stay until there are others. */
  async function load({ refresh = false, quiet = false } = {}) {
    const run = ++request;
    if (!quiet) {
      waiting = true;
      renderStatus();
    }
    let result = t("offlineAction");
    if (ctx.isTransportReady()) {
      try {
        result = await ctx.loadSticons(refresh);
      } catch (error) {
        result = error?.message || t("sticonsUnavailable");
      }
    }
    if (run !== request || !isCurrent()) return;
    if (model.sticonPacks !== drawn) render();
    problem = result;
    waiting = false;
    renderStatus();
  }

  function makeTab({ key, name, picture }, index) {
    const tab = el("button", "sticker-tab");
    tab.type = "button";
    tab.id = `sticon-tab-${key}`;
    tab.title = name;
    tab.tabIndex = -1;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-label", name);
    tab.setAttribute("aria-selected", "false");
    tab.setAttribute("aria-controls", panel.id);
    tab.append(picture);
    tab.addEventListener("click", () => showPage(index));
    return tab;
  }
  function tabPicture(pack) {
    const url = httpsUrl(pack.iconUrl);
    if (!url) return icon("sticker");
    const image = safeImage(url, "", "");
    image.addEventListener(
      "error",
      () => image.replaceWith(icon("sticker")),
      { once: true },
    );
    return image;
  }
  function render() {
    const focus = document.activeElement, top = panel.scrollTop;
    const type = focus.dataset.reactionType, inTabs = tabs.contains(focus);
    clear();
    drawn = model.sticonPacks;
    const recent = ctx.recentSticons();
    pages = (model.sticonPacks || []).map((pack) => ({
      key: String(pack.id),
      name: String(pack.name || t("lineEmoji")),
      picture: tabPicture(pack),
      items: (pack.sticons || []).map((sticon) => ({ pack, sticon })),
    }));
    if (!pages.length) return;
    if (recent.length) {
      pages.unshift({
        key: RECENT,
        name: t("recentStickers"),
        picture: icon("clock"),
        items: recent,
      });
    }
    pages.forEach((page, index) => page.tab = makeTab(page, index));
    tabs.replaceChildren(...pages.map((page) => page.tab));
    showPage(Math.max(0, pages.findIndex((page) => page.key === lastKey)));
    panel.scrollTop = top;
    const cell = type &&
      grid.querySelector(`[data-reaction-type="${CSS.escape(type)}"]`);
    if (cell) cell.focus({ preventScroll: true });
    // Under a finger its ring would look like a choice already made.
    else if (type || inTabs || (focus === dialog && !touch.matches)) {
      pages[current].tab.focus({ preventScroll: true });
    }
  }

  // Only the page on show is drawn: an account can have thousands of emoji.
  function showPage(index) {
    if (index === current) return;
    const page = pages[index], last = pages[current];
    current = index;
    lastKey = page.key;
    last?.tab.setAttribute("aria-selected", "false");
    if (last) last.tab.tabIndex = -1;
    page.tab.setAttribute("aria-selected", "true");
    page.tab.tabIndex = 0;
    tabs.scrollLeft = page.tab.offsetLeft -
      (tabs.clientWidth - page.tab.offsetWidth) / 2;
    panel.setAttribute("aria-labelledby", page.tab.id);
    title.textContent = page.name;
    grid.replaceChildren(...page.items.map(makeCell));
    panel.scrollTop = 0;
    markChosen();
    renderStatus();
  }
  function makeCell({ pack, sticon }) {
    const cell = el("button", "sticon-cell");
    const name = String(sticon.alt || `${pack.name} ${sticon.id}`);
    cell.type = "button";
    cell.dataset.reactionType = `sticon:${pack.id}:${sticon.id}`;
    cell.title = name;
    cell.setAttribute("aria-label", name);
    cell.append(emojiImage(sticon.url, ""));
    cell.addEventListener(
      "click",
      () => choose(cell.dataset.reactionType, pack, sticon),
    );
    return cell;
  }
  /** The grid is one stop for Tab: the reader's own reaction, or the first. */
  function markChosen() {
    const type = chosen(), cells = [...grid.children];
    for (const cell of cells) {
      cell.setAttribute(
        "aria-pressed",
        String(cell.dataset.reactionType === type),
      );
      cell.tabIndex = -1;
    }
    const stop = cells.includes(document.activeElement)
      ? document.activeElement
      : grid.querySelector('[aria-pressed="true"]') ?? cells[0];
    if (stop) stop.tabIndex = 0;
  }
  function choose(type, pack, sticon) {
    if (!isCurrent()) return;
    const { messageId } = target, taken = chosen() === type;
    closeReactionPicker();
    ctx.react(messageId, taken ? "UNDO" : type);
    if (!taken) ctx.rememberSticon(String(pack.id), String(sticon.id));
  }

  /** A reaction, a recall or a deletion reached the message on show. */
  function updateReactionPicker(messageId) {
    if (!dialog.open || target.messageId !== messageId) return;
    const now = message();
    if (!now || now.unsent) closeReactionPicker();
    else markChosen();
  }
  /** The connection is back. */
  function resumeReactionPicker() {
    if (dialog.open && !retry.hidden) load();
  }

  tabs.addEventListener("keydown", (event) => {
    const next = {
      ArrowLeft: current - 1,
      ArrowRight: current + 1,
      Home: 0,
      End: pages.length - 1,
    }[event.key];
    if (next === undefined || !pages.length) return;
    event.preventDefault();
    showPage((next + pages.length) % pages.length);
    pages[current].tab.focus({ preventScroll: true });
  });
  tabs.addEventListener("wheel", (event) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    tabs.scrollLeft += event.deltaY;
  }, { passive: false });
  grid.addEventListener("keydown", (event) => {
    const cells = [...grid.children], at = cells.indexOf(event.target);
    if (at < 0) return;
    const columns = cells.filter((cell) =>
      cell.offsetTop === cells[0].offsetTop
    ).length;
    const next = {
      ArrowLeft: at - 1,
      ArrowRight: at + 1,
      ArrowUp: at - columns,
      ArrowDown: at + columns,
      Home: 0,
      End: cells.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    if (!cells[next]) return;
    cells[at].tabIndex = -1;
    cells[next].tabIndex = 0;
    cells[next].focus();
  });
  // Any request reads a missing pack again; the shop need not be asked for it.
  retry.addEventListener("click", () => load({ refresh: Boolean(problem) }));
  $("reaction-picker-refresh").addEventListener(
    "click",
    () => load({ refresh: true }),
  );
  $("reaction-picker-close").addEventListener("click", closeReactionPicker);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeReactionPicker();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeReactionPicker();
  });
  // Before the page's Escape handler, which would leave the open chat.
  globalThis.addEventListener("keydown", (event) => {
    if (!dialog.open || event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeReactionPicker();
  }, true);
  return {
    openReactionPicker,
    closeReactionPicker,
    updateReactionPicker,
    resumeReactionPicker,
  };
}
