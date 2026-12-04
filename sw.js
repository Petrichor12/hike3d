// Hike3D service worker: makes the app installable and usable offline.
// - App files: network first (so updates show up immediately when online), cached copy when offline — or when the
//   network is too slow to answer within a few seconds (weak signal at a trailhead).
// - Libraries from the CDNs (the map library, sync, video encoder): fixed versions that never change, so cache
//   first. (Re-checking the map library with its CDN on every start cost 0.3-2 s before the app could run.)
// - Map tiles: cached as you view them (stale-while-revalidate), capped in size, so areas you've looked at
//   still show offline. This is ordinary browser caching of viewed tiles — no bulk downloading.
// - Search, routing and trail APIs: always live (not cached).

const SHELL_CACHE = 'hike3d-shell-v12';
const LIB_CACHE = 'hike3d-lib-v1';
const TILE_CACHE = 'hike3d-tiles-v1';
const MAX_TILES = 4000;
const SLOW_NETWORK_MS = 3500;
const TILE_TIMEOUT_MS = 12000; // a tile that takes longer is no use any more; let the map move on

const SHELL = [
  './', 'index.html', 'css/style.css', 'favicon.svg', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
  'js/main.js', 'js/map.js', 'js/geo.js', 'js/gpx.js', 'js/formats.js', 'js/model.js', 'js/store.js', 'js/dem.js',
  'js/colors.js', 'js/profile.js', 'js/flythrough.js', 'js/stats-view.js', 'js/photos.js', 'js/recorder.js',
  'js/video-overlay.js', 'js/frame-renderer.js', 'js/search.js', 'js/planner.js', 'js/trails.js', 'js/gps.js', 'js/tools.js', 'js/osmtrails.js', 'js/share.js', 'js/sync.js', 'config.js',
  'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js',
  'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css',
];

const PINNED = /@\d+\.\d+\.\d+\//; // a URL with an exact version in it, e.g. /maplibre-gl@5.24.0/dist/…

const TILE_HOSTS = [
  /(^|\.)tile\.opentopomap\.org$/, /^tile\.openstreetmap\.org$/, /^server\.arcgisonline\.com$/,
  /^s3\.amazonaws\.com$/, /^tile\.waymarkedtrails\.org$/, /^tiles\.openfreemap\.org$/,
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // Add one by one so a single failure (e.g. CDN hiccup) doesn't abort the install. The CDN files are fetched
    // with CORS, like the page does (crossorigin attribute): an opaque copy could not answer those requests.
    await Promise.all(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload', mode: /^https?:/.test(url) ? 'cors' : 'same-origin' }))
      .catch((e) => console.warn('SW: not cached', url, e))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('hike3d-shell-') && key !== SHELL_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.searchParams.has('probe')) return; // the app asking "is this map server alive?": must reach the real network
  if (TILE_HOSTS.some((re) => re.test(url.hostname)) && (url.hostname !== 's3.amazonaws.com' || url.pathname.startsWith('/elevation-tiles-prod/'))) {
    event.respondWith(tile(event));
  } else if (url.hostname === 'cdn.jsdelivr.net' || (url.hostname === 'unpkg.com' && PINNED.test(url.pathname))) {
    event.respondWith(cacheFirst(event));
  } else if (url.origin === self.location.origin || url.hostname === 'unpkg.com') {
    if (url.pathname.includes('/GPX/')) return; // personal files: never cache
    event.respondWith(networkFirst(event));
  }
  // everything else (Photon, BRouter, Waymarked Trails API, Supabase, …) goes straight to the network
});

async function networkFirst(event) {
  const req = event.request;
  const cache = await caches.open(SHELL_CACHE);
  const cached = () => cache.match(req, { ignoreSearch: true });
  // 'no-cache' revalidates with the server every time (cheap 304s), so a new deploy shows up on the next
  // load instead of after GitHub Pages' 10-minute browser cache expires.
  const fromNetwork = fetch(req, { cache: 'no-cache' }).then((res) => {
    if (res.ok) cache.put(req, res.clone());
    return res;
  });
  try {
    // A connection that is technically up but barely moving shouldn't keep the app from opening.
    const slow = new Promise((resolve) => setTimeout(resolve, SLOW_NETWORK_MS, null));
    const res = await Promise.race([fromNetwork, slow]);
    if (res) return res;
    const hit = await cached();
    if (hit) { event.waitUntil(fromNetwork.catch(() => {})); return hit; } // the fresh copy still lands in the cache
    return await fromNetwork;
  } catch (e) {
    const hit = await cached();
    if (hit) return hit;
    if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
    throw e;
  }
}

async function cacheFirst(event) {
  const req = event.request;
  const hit = await caches.match(req); // any of our caches: the map library is stored with the app files at install
  if (hit) return hit;
  const cache = await caches.open(LIB_CACHE);
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

let putsSinceTrim = 0;
async function tile(event) {
  const req = event.request;
  const cache = await caches.open(TILE_CACHE);
  const hit = await cache.match(req);
  // (with a time limit: a tile server that accepts connections but never answers would otherwise keep the map
  // "loading" for as long as the browser is willing to wait)
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TILE_TIMEOUT_MS);
  const refresh = fetch(req, { signal: ctrl.signal }).then(async (res) => {
    clearTimeout(timer);
    if (res.ok || res.type === 'opaque') {
      await cache.put(req, res.clone());
      if (++putsSinceTrim >= 100) { putsSinceTrim = 0; trim(cache); }
    }
    return res;
  });
  if (hit) {
    event.waitUntil(refresh.catch(() => {}));
    return hit;
  }
  return refresh.catch(() => new Response('', { status: 504, statusText: 'offline' }));
}

async function trim(cache) {
  const keys = await cache.keys();
  const extra = keys.length - MAX_TILES;
  for (let i = 0; i < extra; i++) await cache.delete(keys[i]); // oldest first (insertion order)
}
