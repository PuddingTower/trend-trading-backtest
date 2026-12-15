/**
 * 烛台簿 & 耿鬼趋势观测台 · 统一 PWA Service Worker (sw-genggui.js)
 *
 * 缓存策略（适配工作日每小时自动更新行情/90行业分析 + 15:15 收盘 / 22:00 晚间复盘）：
 *   1. HTML、/src/ 工作台模块与行情/复盘/中枢 JSON
 *      (index.html / genggui.html / observatory/ / futures.html / ashare.html / uzi.html /
 *       portal_snapshot.json / portal_bundle.json / market_bundle.json / sectors_bundle.json /
 *       reviews_bundle.json / arena_bundle.json / videos_digest.json / uzi_overlay.json)：
 *      采用 Network-First（5s 超时回退缓存），并强制执行非空响应体校验（严禁返回或缓存 GitHub Pages 偶发 0 字节响应）。
 *   2. 静态图标、PWA 清单、theme.css 与本地 Tailwind 脚本：采用 Stale-While-Revalidate，零第三方 CDN 依赖。
 *   3. 严格边界隔离：绝不拦截任何 /api/* 本地代理请求，绝不拦截东财/腾讯/新浪第三方行情接口。
 */
const CACHE_NAME = 'genggui-pwa-v10';

// 安装期仅预缓存轻量核心文件，避免弱网/代理下一次性并发拉取数 MB 大包触发连接重置；
// genggui.html / sectors_bundle.json / videos_digest.json 等大包在访问时走运行时按需缓存。
const PRECACHE_URLS = [
  './',
  './index.html',
  './uzi.html',
  './incubator.html',
  './manifest.webmanifest',
  './genggui.webmanifest',
  './futures.html',
  './ashare.html',
  './assets/favicon.svg',
  './assets/theme.css',
  './assets/vendor/tailwindcss-3.4.17.js',
  './assets/pwa/ledger-apple-touch-icon.png',
  './assets/pwa/ledger-icon-192.png',
  './assets/pwa/genggui-apple-touch-icon.png',
  './assets/pwa/genggui-icon-192.png',
  './observatory/data/portal_snapshot.json'
];

async function isValidNonEmptyResponse(res) {
  if (!res || !res.ok) return false;
  const cl = res.headers.get('content-length');
  if (cl !== null && Number(cl) === 0) return false;
  try {
    const buf = await res.clone().arrayBuffer();
    return buf.byteLength > 0;
  } catch (_) {
    return false;
  }
}

async function getValidCached(cache, cacheKey) {
  const candidates = [cacheKey];
  if (cacheKey.endsWith('/')) {
    candidates.push(cacheKey + 'index.html');
  }
  for (const key of candidates) {
    const hit = await cache.match(key);
    if (hit && await isValidNonEmptyResponse(hit)) {
      return hit;
    }
    if (hit) {
      await cache.delete(key).catch(() => {});
    }
  }
  return null;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // 分批小并发预缓存，降低弱网/代理下 SSL EOF 概率
    const batchSize = 4;
    for (let i = 0; i < PRECACHE_URLS.length; i += batchSize) {
      const slice = PRECACHE_URLS.slice(i, i + batchSize);
      await Promise.allSettled(
        slice.map(async (rel) => {
          const req = new Request(rel, { cache: 'reload' });
          const res = await fetch(req);
          if (await isValidNonEmptyResponse(res)) {
            await cache.put(rel, res);
          }
        })
      );
    }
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
    p.includes('/src/') ||
    p.includes('/examples/')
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

async function fetchNonEmptyWithRetry(request) {
  const first = await fetch(new Request(request, { cache: 'no-store' }));
  if (await isValidNonEmptyResponse(first)) return first;
  // 遇到偶发 0 字节响应时，追加时间戳做一次防缓存重试
  const retryUrl = new URL(request.url);
  retryUrl.searchParams.set('_sw_retry', String(Date.now()));
  const second = await fetch(retryUrl.href, { cache: 'reload' });
  if (await isValidNonEmptyResponse(second)) return second;
  throw new Error('empty-or-invalid-response');
}

async function networkFirstWithTimeout(request, cacheKey, timeoutMs) {
  const cache = await caches.open(CACHE_NAME);
  let timer = null;
  try {
    const networkPromise = fetchNonEmptyWithRetry(request).then(async (res) => {
      if (timer) clearTimeout(timer);
      await cache.put(cacheKey, res.clone());
      return res;
    });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('pwa-network-timeout')), timeoutMs);
    });
    return await Promise.race([networkPromise, timeoutPromise]);
  } catch (_) {
    if (timer) clearTimeout(timer);
    const cached = await getValidCached(cache, cacheKey);
    if (cached) return cached;
    try {
      const lastTry = await fetchNonEmptyWithRetry(request);
      await cache.put(cacheKey, lastTry.clone());
      return lastTry;
    } catch (_) {
      return new Response(
        request.mode === 'navigate'
          ? '<!DOCTYPE html><meta charset="utf-8"><title>网络暂时不可达</title><body style="font-family:system-ui;padding:32px;background:#101215;color:#f0eee9;"><h2>页面加载超时或网络异常</h2><p>请点击下方按钮重试加载，若持续异常可检查网络或代理设置。</p><button onclick="location.reload()" style="padding:10px 18px;font-size:15px;cursor:pointer;">重新加载</button></body>'
          : '',
        {
          status: 503,
          statusText: 'Service Unavailable',
          headers: request.mode === 'navigate' ? { 'Content-Type': 'text/html; charset=utf-8' } : {}
        }
      );
    }
  }
}

async function staleWhileRevalidate(request, cacheKey) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await getValidCached(cache, cacheKey);
  const fetchPromise = fetchNonEmptyWithRetry(request)
    .then(async (res) => {
      await cache.put(cacheKey, res.clone());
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

  const cleanKey = new URL(url.pathname, url.origin).href;

  if (isDynamicDataOrHtml(url, req)) {
    event.respondWith(networkFirstWithTimeout(req, cleanKey, 5000));
  } else {
    event.respondWith(staleWhileRevalidate(req, cleanKey));
  }
});
