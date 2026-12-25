// Small DOM and display helpers; depends on the pure text segmenter.
import { avatarInitial, splitText } from "./text.js";
export const $ = (id) => document.getElementById(id);
/** Whether a text field has the focus: on a phone the keyboard is open. */
export const isTyping = () =>
  document.activeElement?.matches("input, textarea") ?? false;
/** Lets an Android phone's back button close a panel before it leaves the
    chat, as the browser does for a dialog. Call the result with whether the
    panel is open. */
export function makeBackButton(close) {
  let watcher = null;
  return (open) => {
    if (open === Boolean(watcher)) return;
    watcher?.destroy();
    watcher = null;
    if (
      !open || !globalThis.CloseWatcher ||
      !globalThis.matchMedia("(pointer: coarse)").matches
    ) return;
    watcher = new globalThis.CloseWatcher();
    watcher.addEventListener("close", close);
  };
}
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
// Fuzzy and normalized matches may not have a contiguous display range.
// Only mark a literal match in the original spelling, never parsed HTML.
export function searchHighlighter(query) {
  const literal = query && query.length <= 256 &&
    new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  return (node, text) => {
    const match = literal && literal.exec(text);
    if (match) {
      // The single-line flex items preserve spaces at the match boundaries.
      // Normalize breaks without shifting the literal's UTF-16 offsets.
      text = text.replace(/[\r\n\t]/g, " ");
      node.replaceChildren(
        match.index
          ? el("span", "match-prefix", text.slice(0, match.index))
          : "",
        el("mark", "", match[0]),
        el("span", "match-suffix", text.slice(match.index + match[0].length)),
      );
    } else if (node.firstElementChild || node.textContent !== text) {
      node.textContent = text;
    }
  };
}
/** A stroke icon from the sprite in index.html. */
export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export function currentProfile() {
  const raw = new URLSearchParams(globalThis.location?.search || "").get(
    "profile",
  );
  return raw && PROFILE_NAME_RE.test(raw) ? raw : "default";
}
export function profileApiBase(profile = currentProfile()) {
  return profile === "default" ? "" : `/p/${encodeURIComponent(profile)}`;
}
export const fileUrl = (path, download = false, name = "", thumb = false) =>
  `${profileApiBase()}/api/file?path=${encodeURIComponent(String(path))}${
    download ? "&download=1" : thumb ? "&thumb=1" : ""
  }${download && name ? `&name=${encodeURIComponent(String(name))}` : ""}`;
export const openFileUrl = (chat, messageId, name = "", download = false) =>
  `${profileApiBase()}/api/open?chat=${encodeURIComponent(String(chat))}` +
  `&messageId=${encodeURIComponent(String(messageId))}` +
  `${name ? `&name=${encodeURIComponent(String(name))}` : ""}` +
  `${download ? "&download=1" : ""}`;
/** Minutes and seconds of a clip length in milliseconds. */
export function durationText(ms) {
  const total = Math.round(Number(ms) / 1000);
  if (!Number.isFinite(total) || total < 0) return "";
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
export function httpsUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : "";
  } catch {
    return "";
  }
}
const avatars = new WeakMap();
// Keep the fallback recognisable across the list, header and conversation.
function showInitial(node, name) {
  let tone = 0;
  for (const char of String(name || "")) {
    tone = (tone * 31 + char.codePointAt(0)) & 3;
  }
  node.dataset.tone = String(tone);
  const initial = avatarInitial(name);
  if (node.textContent !== initial || node.firstElementChild) {
    node.textContent = initial;
  }
}

export function setAvatar(node, path, name) {
  const source = path ? String(path) : "";
  const previous = avatars.get(node);
  if (previous?.source === source) {
    if (previous.name === name) return;
    previous.name = name;
    if (!previous.image || previous.image.parentNode !== node) {
      showInitial(node, name);
    }
    return;
  }
  const current = { source, name, image: null };
  avatars.set(node, current);
  node.replaceChildren();
  if (source) {
    delete node.dataset.tone;
    const image = el("img");
    current.image = image;
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.src = fileUrl(source);
    image.addEventListener("error", () => {
      if (avatars.get(node) !== current) return;
      showInitial(node, current.name);
    }, { once: true });
    node.append(image);
  } else showInitial(node, name);
}
// Building a locale formatter is the slow part of formatting a time; long
// histories format hundreds at once, so each one is built once.
// A formatter keeps the time zone it was built in until the page reloads.
const formatters = new Map();
const DATE_FORMATS = {
  clock: { hour: "numeric", minute: "2-digit" },
  day: { month: "short", day: "numeric" },
  month: { year: "numeric", month: "long" },
  full: {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  },
};
function formatter(english, kind) {
  const key = `${english ? "en" : "zh-TW"} ${kind}`;
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(
      english ? "en" : "zh-TW",
      DATE_FORMATS[kind],
    );
    formatters.set(key, format);
  }
  return format;
}
function validDate(ms) {
  if (!Number(ms)) return null;
  const date = new Date(Number(ms));
  return Number.isNaN(date.getTime()) ? null : date;
}
// The clock for today, otherwise the day.
export function formatTime(ms, english, today = new Date().toDateString()) {
  const date = validDate(ms);
  if (!date) return "";
  return formatter(
    english,
    date.toDateString() === today ? "clock" : "day",
  ).format(date);
}
// Only the clock; message rows sit under a day divider.
export function formatClock(ms, english) {
  const date = validDate(ms);
  return date ? formatter(english, "clock").format(date) : "";
}
/** The year and month a picture is listed under. */
export function formatMonth(ms, english) {
  const date = validDate(ms);
  return date ? formatter(english, "month").format(date) : "";
}
/** The day with its year, and the clock. */
export function formatDateTime(ms, english) {
  const date = validDate(ms);
  return date ? formatter(english, "full").format(date) : "";
}
export function safeImage(url, className, alt) {
  const image = el("img", className);
  image.alt = alt;
  image.loading = "lazy";
  image.decoding = "async";
  image.src = url;
  return image;
}
export function sizeText(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
// LINE emoji images that failed this page load. Later renders draw their
// text straight away: a re-rendered row is compared with the one on screen,
// and an image there would refetch, flash and fail again on every update.
const failedSticons = new Set();
globalThis.addEventListener?.("online", () => failedSticons.clear());
/**
 * A LINE emoji. Its stand-in text is the alt text, and it takes the image's
 * place when the CDN does not answer, so the message never loses words.
 */
function sticonImage(url, text) {
  const image = safeImage(url, "sticon", text);
  image.title = text;
  image.addEventListener("error", () => {
    failedSticons.add(url);
    image.replaceWith(document.createTextNode(text));
  }, { once: true });
  return image;
}

/** A LINE emoji outside a text. Without its picture it is a plain glyph. */
export function emojiImage(url, alt) {
  const source = httpsUrl(url);
  const glyph = () => {
    const node = icon("sticker");
    node.classList.add("line-emoji");
    return node;
  };
  if (!source || failedSticons.has(source)) return glyph();
  const image = safeImage(source, "line-emoji", alt);
  image.draggable = false;
  image.addEventListener("error", () => {
    failedSticons.add(source);
    image.replaceWith(glyph());
  }, { once: true });
  return image;
}

/**
 * `openMention(mid)` makes a person's mention a button, except for the mids in
 * `plain` (the reader, or the 1:1 chat already open). `sticons` are LINE emoji
 * ranges from the daemon.
 */
export function richText(text, mentions, openMention, plain = [], sticons) {
  const fragment = document.createDocumentFragment();
  for (const segment of splitText(text, mentions, sticons)) {
    const image = segment.sticon ? httpsUrl(segment.sticon) : "";
    if (image && failedSticons.has(image)) {
      fragment.append(document.createTextNode(segment.text));
      continue;
    }
    let part = image
      ? sticonImage(image, segment.text)
      : document.createTextNode(segment.text);
    if (
      segment.mid && openMention && !segment.url &&
      !plain.includes(segment.mid)
    ) {
      const button = el("button", "mention");
      button.type = "button";
      button.append(part);
      button.addEventListener(
        "click",
        () => openMention(segment.mid, segment.text.replace(/^@/, "")),
      );
      part = button;
    } else if (segment.mention) {
      const strong = el("strong", "mention");
      strong.append(part);
      part = strong;
    }
    if (segment.url) {
      const anchor = el("a");
      anchor.href = segment.url;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.append(part);
      part = anchor;
    }
    fragment.append(part);
  }
  return fragment;
}

/** Pause and clear media sources before removing or replacing elements. */
export function stopMediaIn(root) {
  if (!root) return;
  const targets = [];
  if (root.matches?.("video, audio")) targets.push(root);
  if (typeof root.querySelectorAll === "function") {
    for (const media of root.querySelectorAll("video, audio")) {
      targets.push(media);
    }
  }
  for (const media of targets) {
    try {
      media.pause?.();
      media.removeAttribute?.("src");
      media.load?.();
    } catch { /* ignore detached media errors */ }
  }
}

/**
 * Re-probe an image URL after an `<img>` load failure. Retries transient `503`
 * responses with bounded randomized backoff while aborting cleanly if the
 * caller cancels via `signal` or `isAlive()`.
 *
 * @param {string} url
 * @param {{
 *   maxRetries?: number,
 *   isAlive?: () => boolean,
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch,
 *   random?: () => number,
 *   schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
 *   cancelSchedule?: (id: ReturnType<typeof setTimeout>) => void,
 * }} [options]
 */
export async function probeImageRetry(url, {
  maxRetries = 2,
  isAlive = () => true,
  signal = undefined,
  fetchImpl = globalThis.fetch,
  random = Math.random,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancelSchedule = (id) => clearTimeout(id),
} = {}) {
  if (!url || typeof fetchImpl !== "function") return "failed";
  const sleep = (ms) =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const onAbort = () => {
        cancelSchedule(timer);
        done(false);
      };
      const timer = schedule(() => done(true), ms);
      if (!settled) signal?.addEventListener("abort", onAbort, { once: true });
    });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted || !isAlive()) return "aborted";
    let res;
    try {
      res = await fetchImpl(url, { cache: "reload", signal });
    } catch {
      return signal?.aborted || !isAlive() ? "aborted" : "failed";
    }
    if (res.ok) {
      const ct = (res.headers?.get?.("content-type") || "")
        .trim()
        .toLowerCase();
      if (ct && !ct.startsWith("image/")) {
        try {
          await res.body?.cancel?.();
        } catch { /* ignore cancel error */ }
        return "failed";
      }
      try {
        if (typeof res.arrayBuffer === "function") {
          await res.arrayBuffer();
        } else {
          await res.body?.cancel?.();
        }
      } catch {
        return signal?.aborted || !isAlive() ? "aborted" : "failed";
      }
      if (signal?.aborted || !isAlive()) return "aborted";
      return "ready";
    }
    const status = res.status;
    const rawRetry = res.headers?.get?.("retry-after");
    const parsedRetry = rawRetry !== null && rawRetry !== undefined &&
        rawRetry.trim() !== ""
      ? Number(rawRetry)
      : NaN;
    const retryMs = Number.isFinite(parsedRetry) && parsedRetry >= 0
      ? Math.round(parsedRetry * 1000)
      : 1000;
    try {
      await res.body?.cancel?.();
    } catch { /* ignore cancel error */ }
    if (status === 404) return "not-found";
    if (status !== 503 || attempt >= maxRetries) return "failed";
    const baseMs = Math.min(3000, Math.max(250, retryMs));
    const delayMs = baseMs + Math.round(random() * baseMs);
    if (!await sleep(delayMs)) return "aborted";
  }
  return "failed";
}
