/* SOPP Language — service worker.
   Met en cache la coquille de l'application pour qu'elle s'ouvre sans réseau.
   La traduction, elle, exige toujours une connexion. */
const CACHE = "sopp-language-v5";
const SHELL = ["./", "./index.html", "./sopp-gate.js", "./manifest.webmanifest", "./icon.svg", "./apple-touch-icon.png", "./icon-192.png", "./icon-512.png", "./icon-maskable.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.hostname === "api.anthropic.com") return;          // jamais de cache sur l'API
  if (url.origin !== location.origin) return;                 // ni sur les polices distantes
  e.respondWith(
    fetch(e.request)
      .then(r => {
        if(r.ok && r.status === 200){                           // pas de page d'erreur en cache
          const copy = r.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
        }
        return r;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match("./index.html")))
  );
});
