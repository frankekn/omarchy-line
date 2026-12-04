// Service Worker for Line Web PWA: caches static app shell and bounded
// thumbnail/avatar media for reliable launch and fast browsing; never caches
// full-resolution downloads, QR codes, other API calls, or auth responses.
// Also handles encrypted Web Push notifications and deep-link navigation.
const CACHE_NAME = "enil-shell-v1";
const IMMUTABLE_CACHE_NAME = "enil-assets-v1";
const MEDIA_CACHE_NAME = "enil-media-v1";
const MEDIA_CACHE_MAX = 200;
// Legacy unversioned CSS/JS routes remain for one release cycle for cached pre-versioning shell cohorts (tracked in #90).
const SHELL_ASSET_RE =
  /^\/(?:app\.css|geist\.woff2|manifest\.webmanifest|icon-(?:192|512|maskable)\.png|js\/[a-z][a-z0-9-]*\.js)$/;
const IMMUTABLE_ASSET_RE =
  /^\/a\/([0-9a-f]{12})\/(?:app\.css|geist\.woff2|js\/[a-z][a-z0-9-]*\.js)$/;
const MEDIA_FILE_PATH_RE = /^(?:\/p\/[a-z0-9][a-z0-9_-]{0,31})?\/api\/file$/;
const QR_BASENAME_RE = /^qr-.*\.png$/i;
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID_RE = /^\d{1,20}$/;
let shellFallbackUntil = 0;

function isSameOrigin(response) {
  return !response.type || response.type === "basic" ||
    response.type === "default";
}

function safeProfile(value) {
  return typeof value === "string" &&
      (value === "default" || PROFILE_RE.test(value))
    ? value
    : "default";
}

function safeChat(value) {
  return typeof value === "string" && CHAT_ID_RE.test(value) ? value : "";
}

function notificationTag(profile, chat) {
  return chat ? `enil:${profile}:${chat}` : `enil:test:${profile}`;
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) =>
            (k.startsWith("enil-shell-") && k !== CACHE_NAME) ||
            (k.startsWith("enil-assets-") && k !== IMMUTABLE_CACHE_NAME) ||
            (k.startsWith("enil-media-") && k !== MEDIA_CACHE_NAME)
          ).map((k) => caches.delete(k)),
        )
      )
      .then(() => self.clients.claim()),
  );
});

function isCacheableMediaUrl(url) {
  if (!MEDIA_FILE_PATH_RE.test(url.pathname)) return false;
  if (url.searchParams.get("download") === "1") return false;
  const rawPath = url.searchParams.get("path") || "";
  if (!rawPath) return false;
  const base = rawPath.split("/").pop() || "";
  if (QR_BASENAME_RE.test(base)) return false;
  if (url.searchParams.get("thumb") === "1") return true;
  return rawPath.includes("/media/avatars/") ||
    rawPath.startsWith("media/avatars/");
}

const SESSION_OK_TTL_MS = 30000;
let mediaCacheGeneration = 0;
let sessionCheck = null;
let sessionCheckGen = -1;
let sessionVerifiedUntil = 0;
let sessionVerifiedGen = -1;

function purgeMediaCache() {
  mediaCacheGeneration++;
  sessionCheck = null;
  sessionCheckGen = -1;
  sessionVerifiedUntil = 0;
  sessionVerifiedGen = -1;
  return caches.delete(MEDIA_CACHE_NAME).catch(() => {});
}

function verifyMediaSession(gen) {
  if (
    gen === mediaCacheGeneration &&
    sessionVerifiedGen === gen &&
    Date.now() < sessionVerifiedUntil
  ) {
    return Promise.resolve("ok");
  }
  if (sessionCheck && sessionCheckGen === gen) return sessionCheck;
  const sessionUrl = new URL("/api/session", self.location.origin).href;
  sessionCheckGen = gen;
  const job = (async () => {
    try {
      const res = await fetch(sessionUrl, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.status === 401) {
        if (sessionVerifiedGen === gen) {
          sessionVerifiedUntil = 0;
          sessionVerifiedGen = -1;
        }
        return "unauth";
      }
      if (!res.ok) return "error";
      const data = await res.json().catch(() => null);
      if (data?.signedIn === true) {
        if (gen === mediaCacheGeneration) {
          sessionVerifiedUntil = Date.now() + SESSION_OK_TTL_MS;
          sessionVerifiedGen = gen;
        }
        return "ok";
      }
      if (data?.signedIn === false) {
        if (sessionVerifiedGen === gen) {
          sessionVerifiedUntil = 0;
          sessionVerifiedGen = -1;
        }
        return "unauth";
      }
      return "error";
    } catch {
      return "error";
    } finally {
      if (sessionCheck === job) {
        sessionCheck = null;
        sessionCheckGen = -1;
      }
    }
  })();
  sessionCheck = job;
  return job;
}

async function trimMediaCache(cache) {
  const keys = await cache.keys();
  while (keys.length > MEDIA_CACHE_MAX) {
    const oldest = keys.shift();
    if (oldest) await cache.delete(oldest);
  }
}

async function cacheFirstMedia(event, request) {
  const gen = mediaCacheGeneration;
  const cacheKey = new Request(request.url);
  let cache = null;
  let cached = null;
  try {
    cache = await caches.open(MEDIA_CACHE_NAME);
    cached = await cache.match(cacheKey);
  } catch {
    cache = null;
    cached = null;
  }
  if (cached) {
    const auth = await verifyMediaSession(gen);
    if (auth === "unauth") {
      await purgeMediaCache();
      return fetch(request);
    }
    if (auth !== "ok" || gen !== mediaCacheGeneration) {
      return fetch(request);
    }
    let refreshed = null;
    try {
      refreshed = cached.clone();
    } catch { /* ignore uncloneable cached response */ }
    if (cache && refreshed) {
      event.waitUntil((async () => {
        try {
          if (gen !== mediaCacheGeneration) return;
          await cache.delete(cacheKey);
          if (gen !== mediaCacheGeneration) return;
          await cache.put(cacheKey, refreshed);
        } catch { /* ignore LRU refresh errors */ }
      })());
    }
    return cached;
  }
  const response = await fetch(request);
  if (response.status === 401) {
    event.waitUntil(purgeMediaCache());
    return response;
  }
  const cc = (response.headers.get("cache-control") || "").toLowerCase();
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  if (
    response.ok && isSameOrigin(response) && !response.redirected &&
    !cc.includes("no-store") && ct.startsWith("image/")
  ) {
    const cloned = response.clone();
    event.waitUntil((async () => {
      try {
        if (gen !== mediaCacheGeneration) return;
        const target = cache || await caches.open(MEDIA_CACHE_NAME);
        if (gen !== mediaCacheGeneration) return;
        await target.put(cacheKey, cloned);
        if (gen !== mediaCacheGeneration) return;
        await trimMediaCache(target);
      } catch { /* ignore cache write errors */ }
    })());
  }
  return response;
}

async function pruneImmutableAssets(keepVersion) {
  try {
    const cache = await caches.open(IMMUTABLE_CACHE_NAME);
    if (
      !cache ||
      typeof cache.keys !== "function" ||
      typeof cache.delete !== "function"
    ) return;
    const prefix = `/a/${keepVersion}/`;
    const keys = await cache.keys();
    await Promise.all(
      keys
        .filter((req) => {
          try {
            const p = new URL(req.url).pathname;
            return p.startsWith("/a/") && !p.startsWith(prefix);
          } catch {
            return false;
          }
        })
        .map((req) => cache.delete(req)),
    );
  } catch { /* ignore cache prune errors */ }
}

async function cacheFirstImmutable(event, request, pathname) {
  const cacheKey = new Request(pathname);
  let cache = null;
  let cached = null;
  try {
    cache = await caches.open(IMMUTABLE_CACHE_NAME);
    cached = await cache.match(cacheKey);
  } catch {
    cache = null;
    cached = null;
  }
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && !response.redirected && isSameOrigin(response)) {
    const cloned = response.clone();
    event.waitUntil(
      (cache ? Promise.resolve(cache) : caches.open(IMMUTABLE_CACHE_NAME))
        .then((target) => target.put(cacheKey, cloned))
        .catch(() => {}),
    );
  }
  return response;
}

async function networkFirst(event, request, cacheKey, isNavigate = false) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(cacheKey);
  if (!isNavigate && cached && Date.now() < shellFallbackUntil) return cached;
  const controller = cached ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
  try {
    const response = await fetch(
      request,
      controller ? { signal: controller.signal } : undefined,
    );
    if (response.status >= 500 && cached) {
      if (isNavigate) shellFallbackUntil = Date.now() + 15000;
      return cached;
    }
    if (response.ok && !response.redirected) {
      if (isNavigate) shellFallbackUntil = 0;
      if (response.type === "basic") {
        event.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
      }
      if (isNavigate && isSameOrigin(response)) {
        const cloned = response.clone();
        event.waitUntil(
          cloned.text()
            .then((html) => {
              const m = /\/a\/([0-9a-f]{12})\//.exec(html);
              if (m) return pruneImmutableAssets(m[1]);
            })
            .catch(() => {}),
        );
      }
    }
    return response;
  } catch (error) {
    if (cached) {
      if (isNavigate) shellFallbackUntil = Date.now() + 15000;
      return cached;
    }
    throw error;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode !== "navigate" && isCacheableMediaUrl(url)) {
    event.respondWith(cacheFirstMedia(event, request));
    return;
  }
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/p/") ||
    url.pathname === "/sw.js"
  ) return;

  if (request.mode === "navigate" && url.pathname === "/") {
    // Sign-in links carry a secret key and redirect; never intercept them.
    if (url.searchParams.has("key")) return;
    event.respondWith(networkFirst(event, request, new Request("/"), true));
    return;
  }
  if (IMMUTABLE_ASSET_RE.test(url.pathname)) {
    event.respondWith(cacheFirstImmutable(event, request, url.pathname));
    return;
  }
  if (SHELL_ASSET_RE.test(url.pathname)) {
    event.respondWith(
      networkFirst(event, request, new Request(url.pathname)),
    );
  }
});

// Always call showNotification() when a push arrives to comply with Apple APNs
// and Chrome userVisibleOnly rules; foreground duplicate suppression happens
// per-device on the server via the active WebSocket focus state.
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const profile = safeProfile(data.profile);
  const chat = safeChat(data.chat);
  const msg = typeof data.msg === "string" ? data.msg : "";
  const title = typeof data.title === "string" && data.title
    ? data.title
    : "Line Web";
  const body = typeof data.body === "string" && data.body
    ? data.body
    : "收到新訊息";
  const tag = notificationTag(profile, chat);
  event.waitUntil(
    queueNotificationJob(async () => {
      // Pushes can arrive out of order. One for an older message than the
      // chat's shown notification keeps that one, silently: taking over its
      // tag would let a read of the older message close the newer one.
      const [shown] = chat
        ? await self.registration.getNotifications({ tag }).catch(() => [])
        : [];
      const newer = shown && isNewerMessage(shown.data?.msg, msg);
      return self.registration.showNotification(newer ? shown.title : title, {
        body: newer ? shown.body : body,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        tag,
        renotify: !newer,
        data: newer ? shown.data : { profile, chat, msg },
      });
    }).then(tellPagesShown),
  );
});

/** Whether message id `a` is later than `b`; a call's id is neither. */
function isNewerMessage(a, b) {
  return typeof a === "string" && typeof b === "string" &&
    MESSAGE_ID_RE.test(a) && MESSAGE_ID_RE.test(b) && BigInt(a) > BigInt(b);
}

// Notifications are shown and closed one job at a time. Chromium closes a
// notification by its tag, so closing a listed one would also close a newer
// one shown for the same chat between the listing and the close, and that
// newer message is unread.
let notificationJobs = Promise.resolve();
function queueNotificationJob(job) {
  const run = notificationJobs.then(job);
  notificationJobs = run.catch(() => {});
  return run;
}

/**
 * Whether the account's own reads cover a shown notification: the default
 * profile's (the only one /api/notices serves), for a message at or before
 * the newest one read in its chat. A call notice's id is `call-…`, never
 * compared: a clear replayed from before the call must not cancel it.
 */
function coveredByClear(data, cleared) {
  if (!data || typeof data !== "object") return false;
  if (safeProfile(data.profile) !== "default") return false;
  const chat = safeChat(data.chat), msg = data.msg;
  if (!chat || typeof msg !== "string" || !MESSAGE_ID_RE.test(msg)) {
    return false;
  }
  const upTo = cleared.get(chat);
  return upTo !== undefined && BigInt(msg) <= upTo;
}

/** The page's read cursors, `[chat, upTo]` pairs; bad pairs are dropped. */
function readCursors(value) {
  const cleared = new Map();
  if (!Array.isArray(value)) return cleared;
  // The page sends the most recently read last.
  for (const pair of value.slice(-2000)) {
    if (!Array.isArray(pair)) continue;
    const chat = safeChat(pair[0]), upTo = pair[1];
    if (!chat || typeof upTo !== "string" || !MESSAGE_ID_RE.test(upTo)) {
      continue;
    }
    cleared.set(chat, BigInt(upTo));
  }
  return cleared;
}

/** Closes what the reads cover; true when any notification stays. */
async function closeRead(cleared) {
  let left = false;
  for (const item of await self.registration.getNotifications()) {
    if (coveredByClear(item.data, cleared)) item.close();
    else left = true;
  }
  return left;
}

// A page that heard the chat's read before this push arrived asks for the
// close now (js/notifications.js). The message carries nothing about the chat.
async function tellPagesShown() {
  const clients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const client of clients) {
    try {
      client.postMessage({ type: "notification-shown" });
    } catch { /* a closing page */ }
  }
}

self.addEventListener("notificationclick", (event) => {
  // At once, not in turn with the pushes: Chromium closes by tag, so a close
  // queued behind a newer push for the chat would take that one instead, and
  // opening the chat must not wait for the queue. The chat it opens sends
  // "clear-chat", which runs in turn.
  event.notification.close();
  const raw = event.notification.data || {};
  const profile = safeProfile(raw.profile);
  const chat = safeChat(raw.chat);
  const params = new URLSearchParams();
  if (profile !== "default") params.set("profile", profile);
  if (chat) params.set("chat", chat);
  const targetUrl = params.toString() ? `/?${params.toString()}` : "/";

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    for (const client of clients) {
      let url;
      try {
        url = new URL(client.url);
      } catch {
        continue;
      }
      if (url.origin !== self.location.origin) continue;
      if (url.pathname !== "/" || url.searchParams.has("key")) continue;
      const clientProfile = safeProfile(url.searchParams.get("profile"));
      if (clientProfile !== profile) continue;
      try {
        if ("focus" in client) await client.focus();
        if (chat) client.postMessage({ type: "open-chat", chat });
        return;
      } catch {
        continue;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(targetUrl);
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "clear-media-cache") {
    event.waitUntil(purgeMediaCache());
    return;
  }
  if (data.type === "close-read") {
    const port = event.ports?.[0];
    event.waitUntil(
      queueNotificationJob(() => closeRead(readCursors(data.cursors)))
        .catch(() => true)
        .then((left) => port?.postMessage({ left })),
    );
    return;
  }
  if (data.type !== "clear-chat") return;
  const profile = safeProfile(data.profile);
  const chat = safeChat(data.chat);
  if (!chat) return;
  // The newest message read, when the page knows it: a notification for a
  // later one, shown since, stays. A call's is closed either way.
  const upTo = typeof data.upTo === "string" && MESSAGE_ID_RE.test(data.upTo)
    ? data.upTo
    : "";
  event.waitUntil(
    queueNotificationJob(() =>
      self.registration.getNotifications({
        tag: notificationTag(profile, chat),
      }).then((items) => {
        for (const item of items) {
          if (!upTo || !isNewerMessage(item.data?.msg, upTo)) item.close();
        }
      })
    ).catch(() => {}),
  );
});

// Keep subscriptions alive when a browser rotates its push endpoint.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    try {
      let next = event.newSubscription;
      if (!next) {
        const appKey = event.oldSubscription?.options?.applicationServerKey;
        if (!appKey) return;
        next = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey,
        });
      }
      const jsonSub = next?.toJSON?.();
      if (!jsonSub?.endpoint || !jsonSub?.keys) return;
      await fetch("/api/push/rotate", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          oldEndpoint: event.oldSubscription?.endpoint || "",
          endpoint: jsonSub.endpoint,
          keys: jsonSub.keys,
        }),
      });
    } catch { /* ignore when offline or signed out */ }
  })());
});
