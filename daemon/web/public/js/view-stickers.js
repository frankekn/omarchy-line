// Sticker picker DOM: a strip of packs over one page for each. Reads shared
// state and forwards actions to the controller.
import {
  $,
  el,
  httpsUrl,
  icon,
  isTyping,
  makeBackButton,
  safeImage,
} from "./dom.js";
import { soundMark } from "./sticker-sound.js";
const RECENT = "recent";
// A phone's keyboard needs about a quarter of a second to come or go.
const KEYBOARD_MS = 400;
// Like LINE, an animated sticker moves in the preview and in the chat, not
// here: a moving picture is ten times the size, and a pack has forty.
export const stillUrl = (url) =>
  url.replace("/sticker_animation.png", "/sticker.png");
export function createStickersView(ctx) {
  const model = ctx.model, t = ctx.t;
  const picker = $("sticker-picker"),
    toggle = $("stickers"),
    title = $("sticker-title"),
    tabs = $("sticker-tabs"),
    content = $("sticker-content"),
    preview = $("sticker-preview"),
    previewSend = $("sticker-preview-send");
  // On a touch screen the picker takes the keyboard's place and shows a
  // sticker before it is sent, like the LINE app.
  const touch = globalThis.matchMedia("(pointer: coarse)");
  const closeOnBack = makeBackButton(() => ctx.closeStickerPicker());
  let pages = [], current = -1, previewed = null, settle = null;

  function showMessage(text) {
    pages = [];
    current = -1;
    title.textContent = t("stickers");
    tabs.replaceChildren();
    content.replaceChildren(el("div", "loading-message", text));
    hidePreview();
  }
  const showStickerLoading = () => showMessage(t("loading"));
  const showStickerError = (error) => showMessage(error);

  // The keyboard and the picker swap places. Waiting for the page to change
  // size does both in one step, so the message field does not jump.
  function afterKeyboard(run) {
    const viewport = globalThis.visualViewport;
    const timer = setTimeout(finish, KEYBOARD_MS);
    globalThis.addEventListener("resize", finish);
    viewport?.addEventListener("resize", finish);
    settle = () => {
      clearTimeout(timer);
      globalThis.removeEventListener("resize", finish);
      viewport?.removeEventListener("resize", finish);
      settle = null;
    };
    function finish() {
      settle();
      run();
    }
  }
  function swapPicker() {
    picker.hidden = !model.stickerOpen;
    closeOnBack(model.stickerOpen);
    if (model.stickerOpen) scrollToPage();
    else hidePreview();
  }
  function applyVisible() {
    if (!touch.matches) return swapPicker();
    ctx.holdPlace(() => {
      // Do not wait for the page to notice that the keyboard came or went.
      ctx.fitComposerViewport();
      swapPicker();
    });
  }
  function setStickerVisible(visible) {
    settle?.();
    toggle.setAttribute("aria-expanded", String(visible));
    if (visible) {
      ctx.closeAttachMenu?.();
      ctx.setMentionOpen?.(false);
    }
    const swaps = touch.matches && visible === picker.hidden &&
      (visible ? ctx.isPageShortened() : isTyping());
    if (touch.matches && visible && isTyping()) document.activeElement.blur();
    if (swaps) afterKeyboard(applyVisible);
    else applyVisible();
  }

  function hidePreview() {
    if (previewed) ctx.stopStickerSound();
    previewed?.setAttribute("aria-pressed", "false");
    previewed = null;
    preview.hidden = true;
  }
  function showPreview(button, url, sound, send) {
    hidePreview();
    previewed = button;
    button.setAttribute("aria-pressed", "true");
    previewSend.replaceChildren(safeImage(url, "", ""));
    previewSend.onclick = send;
    preview.hidden = false;
    if (!sound) return;
    previewSend.append(soundMark());
    ctx.playStickerSound(sound);
  }
  /** A phone keeps the picker open for the next one. */
  function stickerSent() {
    hidePreview();
    if (!touch.matches) ctx.closeStickerPicker();
  }

  function stickerButton({ pack, sticker }) {
    const url = httpsUrl(sticker.url);
    if (!url) return null;
    const button = el("button", "sticker-cell");
    button.type = "button";
    button.setAttribute(
      "aria-label",
      `${String(pack.name || t("stickers"))} ${String(sticker.id || "")}`,
    );
    button.append(safeImage(stillUrl(url), "", ""));
    const send = () => ctx.selectSticker(pack, sticker, url);
    button.addEventListener("click", () => {
      if (touch.matches && previewed !== button) {
        showPreview(button, url, httpsUrl(sticker.soundUrl), send);
      } else send();
    });
    return button;
  }
  function tabPicture(pack) {
    const url = httpsUrl(pack.iconUrl),
      first = httpsUrl(pack.stickers?.[0]?.url);
    if (!url && !first) return icon("sticker");
    const image = safeImage(url || stillUrl(first), "", "");
    // An old pack can lack the small picture.
    if (url && first) {
      image.addEventListener("error", () => image.src = stillUrl(first), {
        once: true,
      });
    }
    return image;
  }
  function makePage({ key, name, picture, items }, index) {
    const tab = el("button", "sticker-tab"), node = el("div", "sticker-page");
    tab.type = "button";
    tab.id = `sticker-tab-${key}`;
    tab.title = name;
    tab.tabIndex = -1;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-label", name);
    tab.setAttribute("aria-selected", "false");
    tab.setAttribute("aria-controls", `sticker-page-${key}`);
    tab.append(picture);
    tab.addEventListener("click", () => choosePage(index));
    node.id = `sticker-page-${key}`;
    node.setAttribute("role", "tabpanel");
    node.setAttribute("aria-labelledby", tab.id);
    return { key, name, items, tab, node };
  }
  // An account can own thousands of stickers. A page gets its pictures when
  // it or the one beside it is shown.
  function fillPage(page) {
    if (!page?.items) return;
    const grid = el("div", "sticker-grid");
    grid.append(...page.items.map(stickerButton).filter(Boolean));
    page.items = null;
    page.node.replaceChildren(
      grid.childElementCount
        ? grid
        : el("div", "loading-message", t("noStickers")),
    );
  }
  function showPage(index) {
    if (index === current || !pages[index]) return;
    const page = pages[index], last = pages[current];
    current = index;
    model.stickerTab = page.key;
    last?.tab.setAttribute("aria-selected", "false");
    if (last) last.tab.tabIndex = -1;
    page.tab.setAttribute("aria-selected", "true");
    page.tab.tabIndex = 0;
    centerTab();
    title.textContent = page.name;
    // Something may have been sent since that page was filled.
    if (page.key === RECENT) page.items = ctx.recentStickers();
    for (const near of [index, index - 1, index + 1]) fillPage(pages[near]);
    hidePreview();
  }
  function centerTab() {
    const { tab } = pages[current];
    tabs.scrollLeft = tab.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2;
  }
  function scrollToPage() {
    if (current < 0) return;
    content.scrollLeft = current * content.clientWidth;
    centerTab();
  }
  function choosePage(index) {
    showPage(index);
    scrollToPage();
  }
  function renderStickers() {
    const packs = model.stickerPacks || [], recent = ctx.recentStickers();
    const sets = packs.map((pack) => ({
      key: String(pack.id),
      name: String(pack.name || pack.id),
      picture: tabPicture(pack),
      items: (Array.isArray(pack.stickers) ? pack.stickers : []).map((
        sticker,
      ) => ({ pack, sticker })),
    }));
    if (!sets.length) return showMessage(t("noStickers"));
    if (recent.length) {
      sets.unshift({
        key: RECENT,
        name: t("recentStickers"),
        picture: icon("clock"),
        items: recent,
      });
    }
    pages = sets.map(makePage);
    current = -1;
    tabs.replaceChildren(...pages.map((page) => page.tab));
    content.replaceChildren(...pages.map((page) => page.node));
    choosePage(
      Math.max(0, pages.findIndex((page) => page.key === model.stickerTab)),
    );
  }

  // A swipe moves to the next pack.
  content.addEventListener("scroll", () => {
    showPage(Math.round(content.scrollLeft / content.clientWidth));
  }, { passive: true });
  tabs.addEventListener("keydown", (event) => {
    const next = {
      ArrowLeft: current - 1,
      ArrowRight: current + 1,
      Home: 0,
      End: pages.length - 1,
    }[event.key];
    if (next === undefined || !pages.length) return;
    event.preventDefault();
    choosePage((next + pages.length) % pages.length);
    pages[current].tab.focus({ preventScroll: true });
  });
  tabs.addEventListener("wheel", (event) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    tabs.scrollLeft += event.deltaY;
  }, { passive: false });
  // Like LINE: on a phone the same button goes back to the keyboard, and so
  // does the message field. A tap on the messages puts either away.
  toggle.addEventListener("click", () => {
    if (touch.matches && model.stickerOpen) ctx.focusComposer();
    else ctx.toggleStickers();
  });
  $("message-input").addEventListener("focus", () => {
    if (touch.matches && model.stickerOpen) ctx.closeStickerPicker();
  });
  $("messages").addEventListener("click", (event) => {
    if (
      touch.matches && model.stickerOpen && event.target instanceof Element &&
      !event.target.closest("button, a[href], audio, video")
    ) ctx.closeStickerPicker();
  });
  $("refresh-stickers").addEventListener("click", () => ctx.loadStickers(true));
  $("close-stickers").addEventListener("click", () => ctx.closeStickerPicker());
  $("sticker-preview-close").addEventListener("click", hidePreview);
  return {
    showStickerLoading,
    showStickerError,
    setStickerVisible,
    stickerSent,
    renderStickers,
  };
}
