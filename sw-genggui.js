/**
 * 烛台簿 & 耿鬼趋势观测台 · 统一 PWA Service Worker (sw-genggui.js)
 *
 * 缓存策略（针对每日 15:15 收盘与 22:00 晚间复盘自动更新的静态中枢与看板）：
 *   1. HTML、/src/ 工作台模块与行情/复盘/中枢 JSON
 *      (index.html / genggui.html / observatory/ / futures.html / ashare.html / portal_bundle.json / market_bundle.json 等)：
 *      采用 Network-First（4.5s 超时回退缓存），联网打开永远呈现最新盘面与 Gemini Task 同步，弱网/离线秒开本地缓存。
 *   2. 静态图标、PWA 清单、theme.css 与 Tailwind 运行时脚本：采用 Stale-While-Revalidate，保证离线启动布局完整。
 *   3. 严格边界隔离：绝不拦截任何 /api/* 本地代理请求，绝不拦截东财/腾讯/新浪第三方行情接口。
 */
const CACHE_NAME = 'genggui-pwa-v8';
const TAILWIND_CDN = 'https://cdn.tailwindcss.com/3.4.17';

const PRECACHE_URLS = [
  './',
  './index.html',
  './uzi.html',
  './manifest.webmanifest',
  './genggui.html',
  './observatory/index.html',
  './genggui.webmanifest',
  './futures.html',
  './ashare.html',
  './assets/favicon.svg',
  './assets/theme.css',
  './assets/pwa/ledger-apple-touch-icon.png',
  './assets/pwa/ledger-icon-167.png',
  './assets/pwa/ledger-icon-152.png',
  './assets/pwa/ledger-icon-192.png',
  './assets/pwa/ledger-icon-512.png',
  './assets/pwa/ledger-icon-maskable-512.png',
  './assets/pwa/genggui-apple-touch-icon.png',
  './assets/pwa/genggui-icon-167.png',
  './assets/pwa/genggui-icon-152.png',
  './assets/pwa/genggui-icon-192.png',
  './assets/pwa/genggui-icon-512.png',
  './assets/pwa/genggui-icon-maskable-512.png',
  './observatory/data/portal_bundle.json',
  './observatory/data/portal_snapshot.json',
  './observatory/data/uzi_overlay.json',
  './observatory/data/videos_digest.json',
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
    p === '/' ||
    p.endsWith('/index.html') ||
    p.endsWith('/trend-trading-backtest') ||
    p.endsWith('/trend-trading-backtest/') ||
    p.endsWith('/manifest.webmanifest') ||
    p.endsWith('/genggui.html') ||
    p.endsWith('/genggui.webmanifest') ||
    p.endsWith('/futures.html') ||
    p.endsWith('/ashare.html') ||
    p.endsWith('/uzi.html') ||
    p.endsWith('/trendline_algorithms.html') ||
    p.endsWith('/observatory') ||
    p.includes('/observatory/') ||
    p.includes('/assets/') ||
    p.includes('/src/')
  );
}

function isDynamicDataOrHtml(url, request) {
  if (request.mode === 'navigate') return true;
  const p = url.pathname;
  return (
    p.endsWith('/') ||
    p.endsWith('.html') ||
    p.endsWith('/observatory') ||
    p.endsWith('/trend-trading-backtest') ||
    p.endsWith('portal_bundle.json') ||
    p.endsWith('portal_snapshot.json') ||
    p.endsWith('uzi_overlay.json') ||
    p.endsWith('videos_digest.json') ||
    p.endsWith('market_bundle.json') ||
    p.endsWith('reviews_bundle.json') ||
    p.endsWith('sectors_bundle.json') ||
    p.endsWith('arena_bundle.json') ||
    p.includes('/src/')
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
    if (cacheKey.endsWith('/')) {
      const indexFallback = await cache.match(cacheKey + 'index.html');
      if (indexFallback) return indexFallback;
    }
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
