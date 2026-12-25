// Keeps the app itself (not departures) on the phone, so it opens instantly and without a signal.
// Each launch uses the stored copy and renews it in the background: a new version shows on the next launch.
const CACHE = 'odjezdy';
// VERSION 2. Raise it with every change to the files below: a changed sw.js makes phones renew them all together.
const FILES = ['./', 'style.css', 'app.js', 'lib.js', 'icons.js', 'stops.json', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })))));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;   // departures are never cached
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const stored = await cache.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request.url, { cache: 'no-cache' }).then((r) => {
      if (r.ok) return cache.put(e.request, r.clone()).then(() => r);
      return r;
    });
    if (!stored) return fresh;
    e.waitUntil(fresh.catch(() => {}));
    return stored;
  })());
});
