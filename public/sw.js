/* global self, caches, AbortController, setTimeout, clearTimeout, fetch, URL, Response */

// Keep browser-managed private navigations completely outside this worker.
const CACHE_PREFIX = "english-chat-finder-";
const CACHE_VERSION = CACHE_PREFIX + "v2";
const SHELL_CACHE = CACHE_VERSION + "-shell";
const RUNTIME_CACHE = CACHE_VERSION + "-runtime";
const OFFLINE_PAGE = "/offline.html";
const APP_SHELL = [OFFLINE_PAGE, "/app-icon.svg", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  const ours = [SHELL_CACHE, RUNTIME_CACHE];
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys
      .filter((key) => key.startsWith(CACHE_PREFIX) && !ours.includes(key))
      .map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

async function networkWithTimeout(request, timeoutMs = 3500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function publicResponse(response) {
  return response.ok && !response.redirected
    && !/(?:^|,)\s*(?:private|no-store)(?:\s*[,=]|\s*$)/i.test(response.headers.get("cache-control") || "");
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.headers.has("authorization")) return;

  if (request.mode === "navigate") {
    // Never write, read, or replay an admin page, analytics view or any other
    // navigation. The public site is only the root; disregard URL parameters
    // and never cache a personalized or redirected HTML response.
    if (url.pathname !== "/") return;
    event.respondWith((async () => {
      try {
        const response = await networkWithTimeout(request);
        // HTML is never persisted: this also protects a previously benign
        // public URL if it begins returning personalized responses later.
        return response;
      } catch {
        const shell = await caches.open(SHELL_CACHE);
        return (await shell.match(OFFLINE_PAGE)) || Response.error();
      }
    })());
    return;
  }

  // No API/RSC requests, arbitrary images or route downloads. Cache only the
  // compiled public app assets and explicit shell files.
  if (!url.pathname.startsWith("/_next/static/") && !APP_SHELL.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(APP_SHELL.includes(url.pathname) ? SHELL_CACHE : RUNTIME_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (publicResponse(response)) {
      try { await cache.put(request, response.clone()); } catch { /* Storage limits do not block a visit. */ }
    }
    return response;
  })());
});
