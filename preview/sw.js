const CACHE_NAME = 'fitness-log-v12';
const NETWORK_TIMEOUT_MS = 4000;
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_URLS.map(u => new Request(u, { cache: 'no-cache' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(request, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, Object.assign({}, options, { signal: controller.signal }))
    .finally(() => clearTimeout(timer));
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (/\/api(?:\/|$)/.test(url.pathname)) return;

  const isNavigation = req.mode === 'navigate';

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const fetchOpts = isNavigation ? { cache: 'no-cache' } : {};
      const res = await fetchWithTimeout(req, fetchOpts, NETWORK_TIMEOUT_MS);
      if (res && res.ok) {
        const copy = res.clone();
        cache.put(req, copy).catch(() => {});
        if (isNavigation) {
          cache.put('./index.html', res.clone()).catch(() => {});
        }
        return res;
      }
      const fallback = await cache.match(req) || (isNavigation ? await cache.match('./index.html') : null);
      return fallback || res;
    } catch {
      const cached = await cache.match(req);
      if (cached) return cached;
      if (isNavigation) {
        const indexFallback = await cache.match('./index.html') || await cache.match('./');
        if (indexFallback) return indexFallback;
      }
      return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
    }
  })());
});
