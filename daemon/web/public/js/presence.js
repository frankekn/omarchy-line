// Whether someone is at this page. Read receipts and the focus report that
// holds back Web Push both ask here, so they cannot disagree.
const ACTIVE_IDLE_MS = 30_000;

/**
 * @param {object} [options]
 * @param {EventTarget & { hidden: boolean, hasFocus?: () => boolean }} [options.page]
 * @param {EventTarget} [options.view]
 * @param {() => number} [options.now]
 */
export function createPresence(ctx, options = {}) {
  const {
    page = globalThis.document,
    view = globalThis,
    now = Date.now,
  } = options;
  let lastActivity = now();
  /**
   * How many ms from now the user still counts as present without further
   * input; 0 when the page is hidden, unfocused or idle. An open window on
   * another machine must not steal read receipts or notifications.
   */
  function presenceLeft() {
    if (
      page.hidden ||
      (typeof page.hasFocus === "function" && !page.hasFocus())
    ) return 0;
    return Math.max(0, lastActivity + ACTIVE_IDLE_MS - now());
  }
  function noteActivity() {
    const at = now(), wasIdle = at - lastActivity >= ACTIVE_IDLE_MS;
    lastActivity = at;
    if (!wasIdle) return;
    ctx.markCurrentRead();
    ctx.reportFocus();
  }
  for (
    const type of [
      "pointerdown",
      "pointermove",
      "keydown",
      "wheel",
      "touchstart",
    ]
  ) {
    page.addEventListener(type, noteActivity, { passive: true });
  }
  // connection.js reports the focus itself on these two.
  page.addEventListener("visibilitychange", () => {
    if (!page.hidden) lastActivity = now();
    ctx.markCurrentRead();
  });
  view.addEventListener("focus", () => {
    lastActivity = now();
    ctx.markCurrentRead();
  });
  return { presenceLeft };
}
