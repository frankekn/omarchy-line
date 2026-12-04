// Closes the notifications of chats read elsewhere. On Android the icon dot
// stays while the app has notifications, and Web Push never tells this device
// about a read (web/push.ts pushes notices only). The daemon's own read
// cursor reaches the page as the `clear` frames of /api/notices
// (modules/notices.ts), the stream the phone app follows: a notification
// closes once a clear covers its message id. Unread counts prove nothing
// here: a row repainted for a new message keeps its old count until the next
// refresh (modules/push.ts, "Leave unread untouched").
// No other dependencies.

const MESSAGE_ID_RE = /^\d{1,20}$/;
const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 300000;
/** Only the default profile's ring is served (web/server.ts /api/notices). */
const PROFILE = "default";

/**
 * Whether a clear covers a shown notification: the default profile's, for a
 * message at or before the newest one read in its chat. A call notice's id
 * is `call-…`, never compared: a clear replayed from before the call must not
 * cancel it.
 * @param {{ data?: unknown }} item
 * @param {Map<string, bigint>} cleared
 */
export function coveredByClear(item, cleared) {
  const data = item?.data;
  if (!data || typeof data !== "object") return false;
  const { profile, chat, msg } = /** @type {Record<string, unknown>} */ (data);
  if ((profile || PROFILE) !== PROFILE) return false;
  if (typeof chat !== "string" || typeof msg !== "string") return false;
  if (!MESSAGE_ID_RE.test(msg)) return false;
  const upTo = cleared.get(chat);
  return upTo !== undefined && BigInt(msg) <= upTo;
}

/**
 * Splits server-sent-event text into whole frames and the unfinished rest.
 * The server writes `\n` line ends and one `data:` line per frame.
 * @param {string} text
 * @returns {{ frames: Array<{ id: string, event: string, data: string }>, rest: string }}
 */
export function readFrames(text) {
  const blocks = text.split("\n\n");
  const rest = blocks.pop() ?? "";
  const frames = [];
  for (const block of blocks) {
    let id = "", event = "", data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data = line.slice(6);
    }
    frames.push({ id, event, data });
  }
  return { frames, rest };
}

/**
 * Follows the clears while the page is visible and the account signed in:
 * the first connect asks for the whole ring, to close what was read while
 * the page was closed; later ones resume from the last id. A busy account
 * costs little here: only reads send a frame, and notifications are listed
 * only while some may be shown, once per batch of clears. A listing that
 * leaves none stops that until the service worker says it showed one
 * (`notification-shown`, sw.js) or the page comes back, which also covers
 * a push delivered after its clear. A later account starts from scratch.
 * @param {{
 *   profile: () => string,
 *   permission?: () => string,
 *   registration?: () => Promise<{ getNotifications: () => Promise<Array<{ data?: unknown, close: () => void }>> } | undefined>,
 *   page?: { hidden: boolean, addEventListener: (type: string, listener: () => void) => void } | undefined,
 *   worker?: { addEventListener: (type: string, listener: (event: { data?: unknown }) => void) => void } | undefined,
 *   fetchClears?: (init: RequestInit) => Promise<Response>,
 *   wait?: (ms: number) => Promise<void>,
 * }} deps
 */
export function createNotificationReconciler(deps) {
  const {
    profile,
    permission = () => globalThis.Notification?.permission ?? "",
    registration = () =>
      globalThis.navigator?.serviceWorker?.getRegistration() ??
        Promise.resolve(undefined),
    page = globalThis.document,
    worker = globalThis.navigator?.serviceWorker,
    fetchClears = (init) => fetch("/api/notices?kind=clear", init),
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = deps;
  /** Per chat, the newest message id our own reads have cleared. */
  const cleared = new Map();
  /** The signed-in account; "" when none. Its clears are the only ones. */
  let account = "";
  /** Off after a 401 until the daemon's next state proves a session. */
  let armed = false;
  let following = false, unavailable = false;
  let lastId = "", retryMs = RETRY_MIN_MS;
  /** @type {AbortController | null} */
  let stream = null;
  /** Ends a retry delay early. */
  let wake = () => {};
  /** Whether a notification may be shown that no listing has seen. */
  let mayBeShown = true;
  let closing = false, again = false;

  function wanted() {
    return armed && account !== "" && !unavailable && !page?.hidden &&
      profile() === PROFILE && permission() === "granted";
  }
  async function closeCovered() {
    if (closing) {
      again = true;
      return;
    }
    closing = true;
    try {
      do {
        again = false;
        if (!mayBeShown || !cleared.size) return;
        // Set back below if any stay; a notice shown during the listing sets
        // it again and asks for another round.
        mayBeShown = false;
        const reg = await registration();
        const items = reg ? await reg.getNotifications() : [];
        for (const item of items) {
          if (coveredByClear(item, cleared)) item.close();
          else mayBeShown = true;
        }
      } while (again);
    } catch {
      /* No service worker or notification access: nothing to close. */
      mayBeShown = true;
    } finally {
      closing = false;
    }
  }
  /** Books the frames' clears; true when a chat's cursor moved. */
  function apply(frames) {
    let moved = false;
    for (const frame of frames) {
      if (frame.id) lastId = frame.id;
      if (frame.event !== "clear") continue;
      let entry;
      try {
        entry = JSON.parse(frame.data);
      } catch {
        continue;
      }
      const chat = entry?.chat, upTo = entry?.upTo;
      if (typeof chat !== "string" || !CHAT_ID_RE.test(chat)) continue;
      if (typeof upTo !== "string" || !MESSAGE_ID_RE.test(upTo)) continue;
      const id = BigInt(upTo);
      const prev = cleared.get(chat);
      if (prev !== undefined && prev >= id) continue;
      cleared.set(chat, id);
      moved = true;
    }
    return moved;
  }
  async function follow() {
    while (wanted()) {
      const abort = new AbortController();
      stream = abort;
      const owner = account;
      try {
        // An id the server cannot place gets the whole ring.
        const res = await fetchClears({
          headers: { "Last-Event-ID": lastId || "all" },
          signal: abort.signal,
          cache: "no-store",
        });
        // No ring behind this server, or not ours to read: stop for good.
        if (res.status === 403 || res.status === 404) unavailable = true;
        // Signed out: wait for the next state, which only a session gets.
        if (res.status === 401) armed = false;
        if (res.ok && res.body) {
          retryMs = RETRY_MIN_MS;
          const reader = res.body.pipeThrough(new TextDecoderStream())
            .getReader();
          let text = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done || owner !== account) break;
            const { frames, rest } = readFrames(text + value);
            text = rest;
            if (apply(frames)) void closeCovered();
          }
        } else {
          await res.body?.cancel();
        }
      } catch {
        /* Dropped or aborted: retried below while the page still wants it. */
      } finally {
        if (stream === abort) stream = null;
      }
      // Aborted for a hidden page or another account: the loop ends, or
      // starts again at once if it is wanted, since sync() found it running.
      if (abort.signal.aborted || !wanted()) continue;
      const delay = retryMs;
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      await new Promise((resolve) => {
        wake = () => resolve(undefined);
        void wait(delay).then(resolve);
      });
      wake = () => {};
    }
  }
  function sync() {
    if (!wanted()) {
      stream?.abort();
      wake();
      return;
    }
    if (following) return;
    following = true;
    void follow().finally(() => {
      following = false;
    });
  }
  /**
   * The daemon's state reached the page, so it has a session; `mid` is the
   * signed-in account, or "" when none.
   * @param {string} mid
   */
  function syncNotifications(mid) {
    armed = true;
    if (mid !== account) {
      account = mid;
      cleared.clear();
      lastId = "";
      retryMs = RETRY_MIN_MS;
      stream?.abort();
      wake();
    }
    sync();
  }
  page?.addEventListener("visibilitychange", () => {
    if (!armed) return;
    // Hidden, sync() below ends any retry delay with the loop, so a page
    // that comes back connects at once.
    if (!page.hidden) {
      mayBeShown = true;
      void closeCovered();
    }
    sync();
  });
  worker?.addEventListener("message", (event) => {
    const data = /** @type {{ type?: unknown } | null | undefined} */ (
      event.data
    );
    if (data?.type !== "notification-shown") return;
    mayBeShown = true;
    void closeCovered();
  });
  return { syncNotifications };
}
