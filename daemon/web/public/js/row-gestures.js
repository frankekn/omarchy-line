// Touch gestures on the rows of a list, like LINE: hold one for its menu, or
// swipe a message left to reply. Android turns a held finger into a
// contextmenu event; iPhone Safari never sends one, so the hold is timed here.
import { el, icon, isTyping } from "./dom.js";

const HOLD_MS = 500;
// A finger resting on the glass still moves a little.
const SLOP = 10;
const REPLY_AT = 56, REACH = 72;
/**
 * `rowOf(target)` is the row a finger is on, or null when it has no menu.
 * `onHold(row)` opens that menu, and `isOpen(row)` says whether it is still
 * there; `keepsHold(target)` leaves a held finger to the browser. With `swipe`,
 * `swipe.onReply(row)` runs when a row pulled left is let go far enough, and
 * `swipe.dock` holds the marker that shows it.
 */
export function makeRowGestures(
  { list, rowOf, isOpen, onHold, keepsHold = () => false, swipe = null },
) {
  const marker = swipe && el("span", "swipe-reply");
  if (marker) {
    marker.setAttribute("aria-hidden", "true");
    marker.hidden = true;
    marker.append(icon("reply"));
    swipe.dock.append(marker);
  }
  let press = null;

  function release() {
    if (!press) return;
    clearTimeout(press.timer);
    if (press.swiping) {
      const { row } = press;
      row.classList.remove("swiping");
      row.style.removeProperty("transform");
      marker.hidden = true;
    }
    press = null;
  }

  function moveRow(dx) {
    const pulled = Math.max(0, -dx - SLOP);
    // Past the point where letting go replies, the row barely follows.
    const shift = pulled <= REPLY_AT
      ? pulled
      : Math.min(REACH, REPLY_AT + (pulled - REPLY_AT) / 4);
    const armed = pulled >= REPLY_AT;
    press.row.style.transform = `translate3d(${-shift}px, 0, 0)`;
    marker.style.opacity = String(Math.min(1, pulled / REPLY_AT));
    if (armed !== press.armed) {
      press.armed = armed;
      marker.classList.toggle("armed", armed);
      if (armed) navigator.vibrate?.(10);
    }
  }

  function startSwipe() {
    press.swiping = true;
    press.armed = false;
    press.row.classList.add("swiping");
    const row = press.row.getBoundingClientRect(),
      area = list.getBoundingClientRect(),
      base = swipe.dock.getBoundingClientRect();
    const top = Math.max(row.top, area.top),
      bottom = Math.min(row.bottom, area.bottom);
    marker.classList.remove("armed");
    marker.style.opacity = "0";
    marker.hidden = false;
    marker.style.top = `${
      (top + bottom) / 2 - base.top - marker.offsetHeight / 2
    }px`;
  }

  list.addEventListener("touchstart", (event) => {
    release();
    const target = event.target;
    if (event.touches.length !== 1 || !(target instanceof Element)) return;
    const row = rowOf(target);
    if (!row) return;
    const touch = event.touches[0];
    press = {
      row,
      x: touch.clientX,
      y: touch.clientY,
      held: false,
      swiping: false,
      armed: false,
      // A player's own slider moves sideways too.
      canSwipe: swipe && !target.closest("input, textarea, audio, video"),
      timer: 0,
    };
    if (keepsHold(target)) return;
    press.timer = setTimeout(() => {
      if (!press || !row.isConnected) return;
      hold();
    }, HOLD_MS);
  }, { passive: true });

  function hold() {
    press.held = true;
    // In a text field the selection is the caret.
    if (!isTyping()) globalThis.getSelection()?.removeAllRanges();
    onHold(press.row);
  }

  // A listener that may cancel a move makes every scroll of the list wait for
  // it, so only a list with swipes has one.
  function claimMove(event) {
    if (swipe && event.cancelable) event.preventDefault();
  }
  list.addEventListener("touchmove", (event) => {
    if (!press) return;
    // The list should not scroll away under the menu.
    if (press.held) return claimMove(event);
    if (event.touches.length !== 1) return release();
    const dx = event.touches[0].clientX - press.x,
      dy = event.touches[0].clientY - press.y;
    if (!press.swiping) {
      if (Math.hypot(dx, dy) <= SLOP) return;
      clearTimeout(press.timer);
      if (!press.canSwipe || dx > 0 || -dx < Math.abs(dy) * 1.5) {
        return release();
      }
      startSwipe();
    }
    claimMove(event);
    moveRow(dx);
  }, { passive: !swipe });

  list.addEventListener("touchend", (event) => {
    if (!press) return;
    const { row, held, swiping, armed } = press;
    release();
    if (held) {
      // No click follows on whatever lies under the finger.
      if (event.cancelable) event.preventDefault();
      // The release can count as a tap outside the menu it opened.
      if (row.isConnected && !isOpen(row)) onHold(row);
    } else if (swiping && armed && row.isConnected) swipe.onReply(row);
  }, { passive: false });
  list.addEventListener("touchcancel", release, { passive: true });

  return {
    /** Android's own long press arrived first; its menu is open already. */
    claimHold() {
      if (!press) return false;
      clearTimeout(press.timer);
      const opened = press.held;
      press.held = true;
      return opened;
    },
    cancel: release,
  };
}
