// The sound of a sticker. One plays at a time on the page, and only from a tap.
import { el, icon } from "./dom.js";

/** The small speaker on a sticker that has a sound. */
export function soundMark() {
  const mark = el("span", "sticker-sound-mark");
  mark.append(icon("sound"));
  return mark;
}

export function createStickerSound(ctx) {
  let playing = null;
  function stopStickerSound() {
    playing?.pause();
    playing = null;
  }
  /** Call it straight from the tap: an iPhone allows no sound later on. */
  function playStickerSound(url) {
    // Also stops the sticker before this one.
    ctx.pausePlayers();
    const audio = new Audio(url);
    playing = audio;
    const failed = () => {
      // One that was stopped on purpose is no failure.
      if (playing !== audio) return;
      playing = null;
      ctx.logWarn?.("media", "sticker sound failed");
      ctx.toast(ctx.t("stickerSoundFailed"));
    };
    audio.addEventListener("error", failed);
    audio.play().catch(failed);
  }
  // Any video or voice message on the page takes over. `play` does not bubble,
  // and the sticker's own player is not in the document.
  document.addEventListener("play", stopStickerSound, true);
  return { playStickerSound, stopStickerSound };
}
