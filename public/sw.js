const CACHE_NAME = 'baloge-pwa-v4';
const SHARE_CACHE = 'pgn-share-handoff-v1';
const SHARE_KEY = '/__shared_pgn__';

const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './apple-touch-icon.png',
  './icons/icon-192.png',
  './puzzles.lpz2',
  './sfx/move.wav',
  './sfx/capture.wav',
  './sfx/miss.wav',
  './sfx/solved.wav',
  './stockfish/stockfish-19-lite-single.js',
  './stockfish/stockfish-19-lite-single.wasm',
  './allie/allie-wasm.wasm',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        PRECACHE_URLS.map((url) =>
          fetch(url, { cache: 'no-cache' }).then((res) => {
            if (res.ok) return cache.put(url, res);
          }),
        ),
      ),
    ),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== SHARE_CACHE)
          .map((k) => caches.delete(k)),
      ),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // PWA Web Share Target POST handoff
  if (event.request.method === 'POST' && url.pathname.endsWith('/share-pgn')) {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const text = String(formData.get('text') || formData.get('title') || '').trim();
          const cache = await caches.open(SHARE_CACHE);
          await cache.put(
            SHARE_KEY,
            new Response(text, {
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            }),
          );
        } catch {
          // Ignore malformed share payloads and still redirect safely
        }
        return Response.redirect('./?shared=1', 303);
      })(),
    );
    return;
  }

  // Only cache same-origin GET requests (never intercept Gemini API or external hosts)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  // Network-first for HTML navigations so deploys refresh cleanly when online
  if (event.request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(event.request);
          if (fresh.ok) {
            const cache = await caches.open(CACHE_NAME);
            void cache.put('./index.html', fresh.clone());
          }
          return fresh;
        } catch {
          const cached = await caches.match('./index.html');
          if (cached) return cached;
          return (await caches.match('./')) || Response.error();
        }
      })(),
    );
    return;
  }

  // Cache-first for static assets (hashed JS/CSS, LPZ2, WASM, WAV, icons)
  event.respondWith(
    (async () => {
      const cached = await caches.match(event.request);
      if (cached) return cached;
      try {
        const fresh = await fetch(event.request);
        if (fresh.ok && fresh.type === 'basic') {
          const cache = await caches.open(CACHE_NAME);
          void cache.put(event.request, fresh.clone());
        }
        return fresh;
      } catch {
        return Response.error();
      }
    })(),
  );
});
