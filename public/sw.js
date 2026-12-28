// Caches the app shell so the PWA opens instantly; everything else goes to the network.
const CACHE = 'alight-shell-__ALIGHT_VERSION__';
const SHELL = [
  '/',
  '/app.js',
  '/app.css',
  '/stream.js',
  '/mirror.js',
  '/flash.js',
  '/native.js',
  '/fullscreen.js',
  '/lib/rewrite.js',
  '/lib/mirror-events.js',
  '/vendor/rrweb.mjs',
  '/vendor/rrweb.css',
  '/keyboard.js',
  '/lib/address.js',
  '/lib/frame.js',
  '/lib/gestures.js',
  '/lib/i18n.js',
  '/lib/zoom.js',
  '/library.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || !SHELL.includes(url.pathname)) return;
  // Network first so deploys show up immediately; fall back to cache when offline.
  event.respondWith(
    // no-cache: revalidate even if an older build left a max-age copy in the HTTP cache.
    fetch(event.request, { cache: 'no-cache' })
      .then((res) => {
        // A redirect to /login.html means the session expired; do not cache it.
        if (res.ok && !res.redirected) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request)),
  );
});
