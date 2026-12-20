/* App shell: cache-first so the app opens with no signal. Card images: cached as they're seen.
   Price data is NOT handled here — it lives in IndexedDB and only changes when you tap refresh. */
const SHELL = "cardarb-shell-v2";
const IMAGES = "cardarb-img-v1";
const FILES = ["./", "index.html", "app.js", "manifest.json", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => ![SHELL, IMAGES].includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.hostname === "api.github.com" || url.pathname.endsWith("data.json")) return; // always live
  if (url.origin === location.origin) {
    // shell: serve cached, update in background
    e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => {
      const net = fetch(req).then((res) => { if (res.ok) caches.open(SHELL).then((c) => c.put(req, res.clone())); return res; }).catch(() => hit);
      return hit || net;
    }));
  } else if (req.destination === "image") {
    e.respondWith(caches.open(IMAGES).then((c) => c.match(req).then((hit) => hit || fetch(req, { mode: "no-cors" }).then((res) => { c.put(req, res.clone()); return res; }).catch(() => new Response("", { status: 504 })))));
  }
});
