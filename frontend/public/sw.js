/* Marginalia service worker: lets downloaded books open and read without a connection to the PC.
   Also used by the server-less site (SITE.md), where books live in IndexedDB and only the app and dictionary are cached here.
   - app files: served from cache when offline (refreshed whenever online)
   - book data (/api GET): network first, cached copy when offline
   - "download for offline": the page sends a list of URLs to store ahead of time */
const APP = "marginalia-app-v1";
const DATA = "marginalia-data-v1";

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(APP).then((c) => c.addAll(["./", "manifest.webmanifest", "icon.svg"])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => ![APP, DATA].includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreVary: true });
    if (hit) return hit;
    if (req.mode === "navigate") {
      const shell = await caches.match("./", { ignoreVary: true });
      if (shell) return shell;
    }
    throw err;
  }
}

async function cacheFirst(req, cacheName) {
  const hit = await caches.match(req, { ignoreVary: true }); // script tags ask with other headers than fetch()
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) (await caches.open(cacheName)).put(req, res.clone());
  return res;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // map tiles, fonts: browser default
  if (url.pathname.startsWith("/api/")) {
    if (url.pathname === "/api/status") return;
    e.respondWith(networkFirst(req, DATA));
  } else if (url.pathname.includes("/dict/")) {
    e.respondWith(cacheFirst(req, DATA));
  } else if (url.pathname.includes("/assets/")) {
    e.respondWith(cacheFirst(req, APP));
  } else {
    e.respondWith(networkFirst(req, APP));
  }
});

// { type: "download", id, urls: [...] } -> progress messages back to the page
self.addEventListener("message", async (e) => {
  const msg = e.data || {};
  if (msg.type === "app") {
    const app = await caches.open(APP);
    for (const u of msg.urls) if (!(await app.match(u, { ignoreVary: true }))) await app.add(u).catch(() => {});
    return;
  }
  if (msg.type !== "download") return;
  const cache = await caches.open(DATA);
  let done = 0;
  let failed = 0;
  const report = () => e.source && e.source.postMessage({ type: "progress", id: msg.id, done, failed, total: msg.urls.length });
  const queue = [...msg.urls];
  const worker = async () => {
    while (queue.length) {
      const u = queue.shift();
      try {
        const res = await fetch(u);
        if (res.ok) await cache.put(u, res);
        else failed++;
      } catch {
        failed++;
      }
      done++;
      if (done % 5 === 0 || done === msg.urls.length) report();
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  report();
});
