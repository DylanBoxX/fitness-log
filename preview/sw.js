const CACHE_NAME = 'fitness-log-v30';
const PREVIOUS_CACHE_PREFIX = 'fitness-log-';
const NETWORK_TIMEOUT_MS = 4000;
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './assets/fei/fei-front-sit.webp',
  './assets/fei/fei-side-left.webp',
  './assets/fei/fei-side-right.webp',
  './assets/fei/fei-3d-zen-hero.webp',
  './assets/fei/fei-3d-spin-4x4.webp',
  './assets/fei/fei-face-hd.webp',
  './assets/fei/fei-avatar-128.webp',
  './assets/fei/fei-paw-hd.webp',
  './assets/fei/fei-rest-spin-squint.gif',
  './assets/fei/fei-rest-spin-squint-static.webp',
  './assets/fei/fei-action-push.webp',
  './assets/fei/fei-action-pull.webp',
  './assets/fei/fei-action-legs.webp',
  './assets/fei/fei-ink-push.webp',
  './assets/fei/fei-ink-pull.webp',
  './assets/fei/fei-ink-legs.webp',
  './assets/fei/fei-bauhaus-push.webp',
  './assets/fei/fei-bauhaus-pull.webp',
  './assets/fei/fei-bauhaus-legs.webp',
  './assets/fei/fei-vinyl-push.webp',
  './assets/fei/fei-vinyl-pull.webp',
  './assets/fei/fei-vinyl-legs.webp'
];

self.addEventListener('install', event => {
  // Precache the complete new version in a fresh cache while the old active
  // worker/cache stays available. Do NOT skipWaiting here: the page decides
  // when it is safe to switch so an in-progress workout is never interrupted.
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_URLS.map(u => new Request(u, { cache: 'no-cache' }))))
  );
});

self.addEventListener('message', event => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key !== CACHE_NAME && key.startsWith(PREVIOUS_CACHE_PREFIX))
          .map(key => caches.delete(key))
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
  // Never cache API endpoints, especially /api/media/* large video/photo streams.
  if (/\/api(?:\/|$)/.test(url.pathname) || url.pathname.includes('/api/media')) return;
  // Desktop test entry is always fetched fresh from the server (never cached
  // as the mobile app shell) so local/online builds and sandbox flags stay clear.
  if (url.searchParams.has('desktop')) return;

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
