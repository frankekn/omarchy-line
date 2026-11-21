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

async function networkFirst(event, request, cacheKey) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok && response.type === "basic" && !response.redirected) {
      event.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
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
    event.respondWith(networkFirst(event, request, new Request("/")));
    return;
  }
  if (SHELL_ASSET_RE.test(url.pathname)) {
    event.respondWith(
      networkFirst(event, request, new Request(url.pathname)),
    );
  }
});
