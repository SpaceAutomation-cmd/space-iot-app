/*
 * SpaceIoT service worker: installable app + an offline page, nothing more.
 *
 * - Pre-caches only the offline page, the manifest and the app icons.
 * - Page navigations go to the network first; /offline.html is shown only when the network fails.
 *   Page responses are never cached, so nobody sees a stale dashboard.
 * - NEVER handled (straight to the network, untouched): non-GET requests, cross-origin requests
 *   (the API at api.spaceautotech.com, Google sign-in, map tiles), /api/, /socket.io/ and
 *   /ground-monitoring/ (the sandboxed GLT500T dashboard). Live telemetry, auth cookies and
 *   calibration commands therefore never come from a cache.
 *
 * Bump VERSION when a pre-cached file changes; old SpaceIoT caches are deleted on activate.
 */
const VERSION = 'v1';
const CACHE_PREFIX = 'spaceiot-pwa-';
const CACHE_NAME = CACHE_PREFIX + VERSION;
const OFFLINE_URL = '/offline.html';
const PRECACHE_URLS = [
  OFFLINE_URL,
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];
const BYPASS_PREFIXES = ['/api/', '/socket.io/', '/ground-monitoring/'];

function isBypassed(url) {
  if (url.origin !== self.location.origin) return true;
  const path = url.pathname;
  if (path === '/api' || path === '/socket.io' || path === '/ground-monitoring') return true;
  return BYPASS_PREFIXES.some((prefix) => path.startsWith(prefix));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (isBypassed(url)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() => caches.match(OFFLINE_URL, { cacheName: CACHE_NAME })
        .then((offline) => offline || Response.error()))
    );
    return;
  }

  if (PRECACHE_URLS.includes(url.pathname) && !url.search) {
    event.respondWith(
      caches.match(request, { cacheName: CACHE_NAME }).then((cached) => cached || fetch(request))
    );
  }
  // Everything else (Next.js assets, images, data) is not intercepted.
});
