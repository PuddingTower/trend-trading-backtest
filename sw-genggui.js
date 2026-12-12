/**
 * 耿鬼趋势观测台 · PWA Service Worker (sw-genggui.js)
 *
 * 缓存策略（针对每日 15:00 收盘与 22:00 晚间复盘自动更新的静态看板）：
 *   1. HTML 与行情/复盘 JSON (genggui.html / observatory/ / market_bundle.json / reviews_bundle.json)：
 *      采用 Network-First（带超时回退缓存），联网打开永远优先呈现当日最新收盘与视频提炼，弱网或离线秒退本地缓存。
 *   2. 静态图标与 Tailwind 运行时脚本：采用 Stale-While-Revalidate，保证离线启动布局不散。
 *   3. 严格作用域隔离：仅接管耿鬼观测台相关资源，绝不拦截烛台簿其他工作台（futures.html / ashare.html / /api/*）。
 */
const CACHE_NAME = 'genggui-pwa-v3';
const TAILWIND_CDN = 'https://cdn.tailwindcss.com/3.4.17';

const PRECACHE_URLS = [
  './genggui.html',
  './observatory/index.html',
  './genggui.webmanifest',
  './assets/favicon.svg',
  './assets/pwa/genggui-apple-touch-icon.png',
  './assets/pwa/genggui-icon-167.png',
  './assets/pwa/genggui-icon-152.png',
  './assets/pwa/genggui-icon-192.png',
  './assets/pwa/genggui-icon-512.png',
  './assets/pwa/genggui-icon-maskable-512.png',
  './observatory/data/market_bundle.json',
  './observatory/data/reviews_bundle.json',
  './observatory/data/sectors_bundle.json',
  './observatory/data/arena_bundle.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.allSettled(
      PRECACHE_URLS.map(async (rel) => {
        const req = new Request(rel, { cache: 'reload' });
        const res = await fetch(req);
        if (res && res.ok) await cache.put(rel, res);
      })
    );
    try {
      const twRes = await fetch(new Request(TAILWIND_CDN, { mode: 'no-cors' }));
      if (twRes && (twRes.ok || twRes.type === 'opaque')) {
        await cache.put(TAILWIND_CDN, twRes);
      }
    } catch (_) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith('genggui-pwa-') && k !== CACHE_NAME)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isObservatoryAsset(url) {
  if (url.hostname === 'cdn.tailwindcss.com') return true;
  if (url.origin !== self.location.origin) return false;
  const p = url.pathname;
  if (p.includes('/api/')) return false;
  return (
    p.endsWith('/genggui.html') ||
    p.endsWith('/genggui.webmanifest') ||
    p.endsWith('/observatory') ||
    p.includes('/observatory/') ||
    p.includes('/assets/pwa/') ||
    p.endsWith('/assets/favicon.svg')
  );
}

function isDynamicDataOrHtml(url, request) {
  if (request.mode === 'navigate') return true;
  const p = url.pathname;
  return (
    p.endsWith('.html') ||
    p.endsWith('/observatory') ||
    p.endsWith('/observatory/') ||
    p.endsWith('market_bundle.json') ||
    p.endsWith('reviews_bundle.json') ||
    p.endsWith('sectors_bundle.json') ||
    p.endsWith('arena_bundle.json')
  );
}

async function networkFirstWithTimeout(request, cacheKey, timeoutMs) {
  const cache = await caches.open(CACHE_NAME);
  let timer = null;
  try {
    const networkPromise = fetch(new Request(request, { cache: 'no-store' })).then(async (res) => {
      if (timer) clearTimeout(timer);
      if (res && res.ok) {
        await cache.put(cacheKey, res.clone());
      }
      return res;
    });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('pwa-network-timeout')), timeoutMs);
    });
    return await Promise.race([networkPromise, timeoutPromise]);
  } catch (_) {
    if (timer) clearTimeout(timer);
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    return fetch(request);
  }
}

async function staleWhileRevalidate(request, cacheKey) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(cacheKey);
  const fetchPromise = fetch(request)
    .then(async (res) => {
      if (res && (res.ok || res.type === 'opaque')) {
        await cache.put(cacheKey, res.clone());
      }
      return res;
    })
    .catch(() => null);
  if (cached) return cached;
  const fresh = await fetchPromise;
  if (fresh) return fresh;
  return new Response('', { status: 504, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }
  if (!isObservatoryAsset(url)) return;

  const cleanKey = url.origin === self.location.origin
    ? new URL(url.pathname, url.origin).href
    : req.url;

  if (isDynamicDataOrHtml(url, req)) {
    event.respondWith(networkFirstWithTimeout(req, cleanKey, 4500));
  } else {
    event.respondWith(staleWhileRevalidate(req, cleanKey));
  }
});
