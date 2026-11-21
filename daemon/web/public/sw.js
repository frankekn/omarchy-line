// Service Worker for Line Web PWA: caches static app shell for reliable
// launch and offline fallback; never caches API, media, or auth responses.
const CACHE_NAME = "enil-shell-v1";
const SHELL_ASSET_RE =
  /^\/(?:app\.css|manifest\.webmanifest|icon-(?:192|512|maskable)\.png|js\/[a-z][a-z0-9-]*\.js)$/;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith("enil-shell-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        )
      )
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(request, cacheKey) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok && response.type === "basic" && !response.redirected) {
      await cache.put(cacheKey, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/p/") ||
    url.pathname === "/sw.js"
  ) return;

  if (request.mode === "navigate" && url.pathname === "/") {
    // Sign-in links carry a secret key and redirect; never intercept them.
    if (url.searchParams.has("key")) return;
    event.respondWith(networkFirst(request, new Request("/")));
    return;
  }
  if (SHELL_ASSET_RE.test(url.pathname)) {
    event.respondWith(networkFirst(request, new Request(url.pathname)));
  }
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "clear-chat" && data.chat) {
    const profile = String(data.profile || "default");
    const tag = `enil:${profile}:${String(data.chat)}`;
    event.waitUntil(
      self.registration.getNotifications({ tag }).then((items) => {
        for (const item of items) item.close();
      }),
    );
  }
});

self.addEventListener("notificationclick", (event) => {
  const data = event.notification?.data || {};
  event.notification?.close();
  const profile = String(data.profile || "default");
  const chat = String(data.chat || "");
  const params = new URLSearchParams();
  if (profile && profile !== "default") params.set("profile", profile);
  if (chat) params.set("chat", chat);
  const query = params.toString();
  const targetUrl = query ? `/?${query}` : "/";

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    for (const client of windows) {
      const clientUrl = new URL(client.url);
      const clientProfile = clientUrl.searchParams.get("profile") || "default";
      if (
        clientUrl.origin === self.location.origin && clientProfile === profile
      ) {
        if ("focus" in client) await client.focus();
        if (chat) client.postMessage({ type: "open-chat", chat });
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(targetUrl);
  })());
});
