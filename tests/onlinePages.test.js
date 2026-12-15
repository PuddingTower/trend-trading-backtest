/**
 * 在线静态站点（GitHub Pages: https://puddingtower.github.io/trend-trading-backtest/）回归守卫。
 *
 * 专门锁住纯静态无后端环境下的 5 条关键契约：
 *   1. 东财 push2his 返回 HTTP 200 但给 { rc: 100, data: null } 时，viaEastmoneyDirect 必须抛错，
 *      让 fetchBars 自动降级到腾讯 ifzq（A股）或新浪 JSONP（期货），绝不返回空数组把在线图表留白。
 *   2. 新浪 / 腾讯通道返回分钟线时，fetchBars 不再进 backfillIntraday 空打重复请求。
 *   3. 识图模块 backendHasOcr 在 GitHub Pages 域名下直接返回 false，绝不打 /api/health 造 404。
 *   4. shell.html 顶栏完整包含盲复盘控件（#blindCtl / #blindLen / #btnBlindStart / #blindBadge / #btnBlindExit），
 *      且 replayApp.js 中所有静态 getElementById 都能在 shell.html 或动态模板里找到对应节点。
 *   5. 全站 HTML 无混合内容（http:// 外链）或根目录硬编码绝对路径，门户演示撮合遵循次根开盘成交。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';
import { viaEastmoneyDirect, fetchBars, mightHaveLocalBackend } from '../src/data/sources.js';
import { BacktestEngine } from '../src/core/backtestEngine.js';
import { backendHasOcr } from '../src/watchlist/imageImport.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

test('在线契约 1：东财返回 HTTP 200 + {rc:100, data:null} 时必须抛错并自动降级到腾讯 ifzq', async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('push2his.eastmoney.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ rc: 100, rt: 1, data: null })
      };
    }
    if (u.includes('web.ifzq.gtimg.cn')) {
      // 返回 25 根合法腾讯 hfqday K线：[date, open, close, high, low, volume]
      const rows = Array.from({ length: 25 }, (_, i) => {
        const d = `2026-10-${String(i + 1).padStart(2, '0')}`;
        return [d, '3.900', '3.950', '3.980', '3.880', '120000'];
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 0, data: { sh510300: { hfqday: rows } } })
      };
    }
    throw new Error('unexpected url: ' + u);
  };

  try {
    let threw = false;
    try {
      await viaEastmoneyDirect('1.510300', 'daily', 'hfq', null, null);
    } catch (e) {
      threw = /eastmoney 未返回有效K线\(rc=100\)/.test(String(e.message || e));
    }
    assert.ok(threw, 'viaEastmoneyDirect 遇到 rc=100, data:null 必须显式抛错');

    const out = await fetchBars({
      market: 'ashare',
      symbol: '510300',
      secid: '1.510300',
      period: 'daily',
      adjust: 'hfq'
    });
    assert.ok(out.ok, '东财空包后 fetchBars 应成功降级到腾讯通道');
    assert.eq(out.source, 'tencent', '降级源应标记为 tencent');
    assert.eq(out.bars.length, 25, '应拿到腾讯返回的 25 根真实 K 线');
    assert.eq(out.basis, 'tx', '复权序列必须标记 tx 基准隔离缓存');
    assert.ok(out.attempted.some(a => a.channel === 'eastmoney-direct' && /rc=100/.test(a.error)),
      'attempted 诊断记录里应保留东财 rc=100 原因');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('在线契约 2：新浪 60m JSONP 降级成功后跳过 backfillIntraday 重复请求', async () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;

  let emCalls = 0;
  let sinaCalls = 0;
  globalThis.window = globalThis.window || {};
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('push2his.eastmoney.com')) {
      emCalls++;
      return { ok: true, status: 200, json: async () => ({ rc: 100, data: null }) };
    }
    throw new Error('unexpected fetch: ' + u);
  };
  globalThis.document = {
    createElement(tag) {
      assert.eq(tag, 'script');
      return { src: '', onload: null, onerror: null, parentNode: null };
    },
    body: {
      appendChild(script) {
        sinaCalls++;
        const m = /var%20(sina_cb_[a-z0-9]+)=/.exec(script.src);
        assert.ok(m, '新浪 JSONP URL 应带 var cbName=');
        globalThis.window[m[1]] = [
          ['2026-11-10 15:00:00', '4200', '4220', '4190', '4215', '88000'],
          ['2026-11-10 14:00:00', '4180', '4205', '4175', '4200', '76000']
        ];
        script.onload && script.onload();
      }
    }
  };

  try {
    const out = await fetchBars({
      market: 'futures',
      symbol: 'EG0',
      secid: '113.egm',
      sinaSymbol: 'EG0',
      period: '60m',
      adjust: 'none'
    });
    assert.ok(out.ok, '期货 60m 在东财 rc=100 时应降级到新浪 JSONP');
    assert.eq(out.source, 'sina', '来源应为 sina');
    assert.eq(out.bars.length, 2, '应拿到升序归一化后的 2 根 60m K线');
    assert.eq(emCalls, 1, '不应触发 backfillIntraday 再打第二次东财');
    assert.eq(sinaCalls, 1, '新浪 60m 只应请求 1 次，不重复回填');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }
});

test('在线契约 3：静态托管域名下 mightHaveLocalBackend 与 backendHasOcr 零网络请求跳过', async () => {
  const ghPagesLoc = { protocol: 'https:', hostname: 'puddingtower.github.io' };
  const localLoc = { protocol: 'http:', hostname: 'localhost' };
  const lanLoc = { protocol: 'http:', hostname: '192.168.1.25' };

  assert.eq(mightHaveLocalBackend(ghPagesLoc), false, 'GitHub Pages 绝不应判定存在本地后端');
  assert.eq(mightHaveLocalBackend(localLoc), true, 'localhost 应放行本地代理探测');
  assert.eq(mightHaveLocalBackend(lanLoc), true, '局域网 IP（iPad 访问 start.py）应放行');

  const origFetch = globalThis.fetch;
  let healthFetched = 0;
  globalThis.fetch = async () => { healthFetched++; return { ok: false, status: 404 }; };
  try {
    const hasOcr = await backendHasOcr(ghPagesLoc);
    assert.eq(hasOcr, false, 'GitHub Pages 上 backendHasOcr 必须返回 false');
    assert.eq(healthFetched, 0, 'GitHub Pages 上绝不允许发 /api/health 请求');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('在线契约 4：shell.html 盲复盘控件齐全且所有静态 getElementById 零悬空', () => {
  const shell = read('src', 'app', 'shell.html');
  for (const id of ['blindCtl', 'blindLen', 'btnBlindStart', 'blindBadge', 'btnBlindExit']) {
    assert.ok(shell.includes(`id="${id}"`), `shell.html 缺少盲复盘节点 #${id}`);
  }

  const shellIds = new Set([...shell.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const appJs = read('src', 'app', 'replayApp.js');
  const dynamicIds = new Set(['btnSwapToDominant', 'btStrategy', 'btParams']);
  const missing = [];
  for (const m of appJs.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)) {
    const id = m[1];
    if (!shellIds.has(id) && !dynamicIds.has(id)) missing.push(id);
  }
  assert.eq(missing.length, 0, 'replayApp.js 引用了 shell.html 中不存在的 ID：' + missing.join(', '));
  assert.ok(appJs.includes('this.activeSymbolCode()'), '周期/复权/同步切换应保持当前自定义品种不跳回默认下拉项');
});

test('在线契约 5：全站 HTML 无 http:// 混合内容链接、零大包内联且撮合内核遵循次根开盘成交', () => {
  const htmlTargets = [
    ['web', 'index.html'],
    ['dist', 'index.html'],
    ['index.html'],
    ['futures.html'],
    ['ashare.html'],
    ['futures_replay_trader.html'],
    ['trendline_algorithms.html'],
    ['genggui.html'],
    ['uzi.html'],
    ['incubator.html'],
    ['observatory', 'index.html'],
  ];
  for (const parts of htmlTargets) {
    const label = parts.join('/');
    const html = read(...parts);
    const badHttp = [...html.matchAll(/(?:href|src)=["'](http:\/\/[^"']+)["']/g)].map(m => m[1]);
    assert.eq(badHttp.length, 0, `${label} 存在不安全的 http:// 资源或外链：${badHttp.join(', ')}`);
    const rootRel = [...html.matchAll(/(?:href|src)=["'](\/[^/"'][^"']*)["']/g)].map(m => m[1]);
    assert.eq(rootRel.length, 0, `${label} 存在破坏 GitHub Pages 子路径的根相对引用：${rootRel.join(', ')}`);
    assert.ok(Buffer.byteLength(html, 'utf8') < 4096, `${label} 必须保持极简 (<4 KB)，严禁内联数百 KB JSON`);
  }
  const demoBars = [
    { date: '2026-12-01', open: 100, high: 105, low: 99, close: 104, volume: 1000 },
    { date: '2026-12-02', open: 108, high: 112, low: 107, close: 110, volume: 1200 },
    { date: '2026-12-03', open: 111, high: 115, low: 110, close: 114, volume: 1100 },
  ];
  const eng = new BacktestEngine(demoBars, { multiplier: 1, tick: 0.01, marginRate: 1, fee: { mode: 'fixed', value: 0 } });
  const res = eng.run([{ dir: 1 }, null, null]);
  assert.eq(res.trades[0].entryIdx, 1, '信号在 i=0 产生时必须在次根 i=1 成交');
  assert.eq(res.trades[0].entryPrice, 108, '成交价必须等于次根开盘价 bars[i+1].open，坚守零未来函数口径');
});

test('在线契约 6：耿鬼趋势观测台 PWA 清单、iPad 主屏图标与兼容跳转壳接线完整', () => {
  const rootHtml = read('genggui.html');
  const subHtml = read('observatory', 'index.html');
  const manifestRaw = read('genggui.webmanifest');
  const manifest = JSON.parse(manifestRaw);

  assert.eq(manifest.display, 'standalone', 'PWA manifest 必须声明 standalone 全屏看板模式');
  assert.eq(manifest.start_url, './genggui.html', 'PWA start_url 必须相对指向 ./genggui.html 以兼容 GitHub Pages 子路径');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4, 'manifest 至少包含多尺寸 PNG 图标');
  for (const ic of manifest.icons) {
    assert.ok(fs.existsSync(path.join(root, ic.src)), `manifest 引用的图标文件缺失：${ic.src}`);
  }
  assert.ok(fs.existsSync(path.join(root, 'sw-genggui.js')), '根目录缺少 sw-genggui.js Service Worker');

  assert.ok(Buffer.byteLength(rootHtml, 'utf8') < 1024, 'genggui.html 兼容跳转壳必须 < 1 KB');
  assert.ok(rootHtml.includes('./index.html') && rootHtml.includes('/today'), 'genggui.html 必须跳转至统一 SPA #/today');
  assert.ok(Buffer.byteLength(subHtml, 'utf8') < 1024, 'observatory/index.html 兼容跳转壳必须 < 1 KB');
  assert.ok(subHtml.includes('../index.html') && subHtml.includes('/today'), 'observatory/index.html 必须相对跳转至 ../index.html#/today');
});

test('在线契约 7：v2 行业与排雷工作区（90 二级行业虚拟池 + B1/B2/PRE_B/S 分片 + PWA 缓存）接线完整', () => {
  const radarTsx = read('web', 'workspaces', 'radar', 'RadarWorkspace.tsx');
  const sw = read('sw-genggui.js');
  const secIdx = JSON.parse(read('observatory', 'data', 'sectors_index.json'));

  assert.eq(secIdx.sectors.length, 90, 'sectors_index.json 必须完整覆盖 90 二级行业');
  assert.ok(radarTsx.includes('VirtualList') && radarTsx.includes('InteractiveKlineStage'),
    'RadarWorkspace 必须接入 VirtualList 与三层交互式 ChartEngine');
  assert.ok(radarTsx.includes('./observatory/data/bars_chunks/'), 'RadarWorkspace 必须按需懒加载 K 线分片');
  for (const sig of ["'B1'", "'B2'", "'PRE_B'", "'S'"]) {
    assert.ok(radarTsx.includes(sig), `RadarWorkspace 缺少信号类型支持 ${sig}`);
  }
  assert.ok(sw.includes('sectors_index.json') && sw.includes('/bars_chunks/'),
    'sw-genggui.js 必须纳入 sectors_index.json 与 bars_chunks 分片的 Network-First 策略');
});

test('在线契约 8：v2 SPA 入口 PWA 清单、iPad 图标、统一 Service Worker、Gemini Task 数据槽与路由监听完整', () => {
  const webHtml = read('web', 'index.html');
  const mainTsx = read('web', 'main.tsx');
  const routerTs = read('web', 'router', 'router.ts');
  const storeTs = read('web', 'store', 'cockpitStore.ts');
  const sw = read('sw-genggui.js');
  const manifest = JSON.parse(read('manifest.webmanifest'));
  const portalBundle = JSON.parse(read('observatory', 'data', 'portal_bundle.json'));

  assert.eq(manifest.id, './index.html', '根 PWA manifest id 必须为 ./index.html');
  assert.eq(manifest.display, 'standalone', '根 PWA manifest 必须声明 standalone 全屏模式');
  assert.eq(manifest.start_url, './index.html', '根 PWA start_url 必须相对指向 ./index.html');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4, '根 manifest 至少包含 4 个多尺寸 PNG 图标');
  for (const ic of manifest.icons) {
    assert.ok(fs.existsSync(path.join(root, ic.src)), `根 manifest 引用的图标文件缺失：${ic.src}`);
  }

  for (const k of ['tradeDate', 'managedBy', 'headline', 'regimeTag', 'focusAlerts', 'actionChecklist']) {
    assert.ok(portalBundle[k] !== undefined, `portal_bundle.json 缺少字段 ${k}`);
  }

  assert.ok(webHtml.includes('manifest.webmanifest'), 'web/index.html 未挂载 manifest.webmanifest');
  assert.ok(webHtml.includes('apple-mobile-web-app-capable" content="yes"'), 'web/index.html 缺少 iOS/iPadOS standalone meta');
  assert.ok(webHtml.includes('viewport-fit=cover'), 'web/index.html 缺少 viewport-fit=cover');
  assert.ok(webHtml.includes('assets/pwa/ledger-apple-touch-icon.png'), 'web/index.html 缺少 180x180 apple-touch-icon');
  assert.ok(webHtml.includes('assets/pwa/ledger-icon-167.png'), 'web/index.html 缺少 167x167 iPad Pro icon');
  assert.ok(mainTsx.includes('sw-genggui.js'), 'web/main.tsx 未注册统一 Service Worker sw-genggui.js');
  assert.ok(storeTs.includes('portal_snapshot.json'), 'cockpitStore 必须加载轻量 portal_snapshot.json');
  assert.ok(routerTs.includes('hashchange'), 'router.ts 必须监听 hashchange 兼容前进/后退切页');

  assert.ok(sw.includes('portal_bundle.json') && sw.includes('portal_snapshot.json'),
    'sw-genggui.js 必须纳入 portal_bundle.json 与 portal_snapshot.json 的 Network-First 策略');
  assert.ok(fs.existsSync(path.join(root, 'observatory', 'data', 'portal_snapshot.json')), '缺少 observatory/data/portal_snapshot.json');
  assert.ok(sw.includes('manifest.webmanifest'), 'sw-genggui.js 必须纳入 manifest.webmanifest');
});

test('在线契约 9：视频精读库、策略规则书、去AI化技能与 Python 3.11 兼容守卫完整', () => {
  const videosRaw = read('observatory', 'data', 'videos_digest.json');
  const videos = JSON.parse(videosRaw);
  assert.ok(Array.isArray(videos.episodes) && videos.episodes.length >= 30, 'videos_digest.json 至少应包含 30 期视频精读');
  const seriesSet = new Set(videos.episodes.map(ep => ep.series));
  for (const s of ['daily', 'sys1', 'sys2', 'sys3', 'train']) {
    assert.ok(seriesSet.has(s), `videos_digest.json 缺少系列 ${s}`);
  }

  const libTsx = read('web', 'workspaces', 'library', 'LibraryWorkspace.tsx');
  assert.ok(libTsx.includes('RULEBOOK_SPECS') && libTsx.includes('Avalon') && libTsx.includes('EMA'),
    'LibraryWorkspace 必须完整收编六大体系规则书（含 Avalon / EMA / 海龟 2N / UZI 等）');
  assert.ok(libTsx.includes('filteredEpisodes') && libTsx.includes('reading-prose'),
    'LibraryWorkspace 必须提供 37 期视频精读全文秒搜与 <=62ch 阅读排版');

  const portalSnap = JSON.parse(read('observatory', 'data', 'portal_snapshot.json'));
  assert.ok(portalSnap.videoDigests && portalSnap.videoDigests.totalCount >= 30, 'portal_snapshot.json 缺少 videoDigests 或期数不足');

  const sw = read('sw-genggui.js');
  assert.ok(sw.includes('videos_digest.json'), 'sw-genggui.js 必须缓存 videos_digest.json');

  assert.ok(fs.existsSync(path.join(root, 'observatory', 'skills', 'lieflat-less-ai-tone', 'SKILL.md')), '缺少捆绑去 AI 化技能 SKILL.md');
  assert.ok(fs.existsSync(path.join(root, 'observatory', 'skills', 'lieflat-less-ai-tone', 'scripts', 'detect.py')), '缺少捆绑去 AI 化检测脚本 detect.py');

  // 防止 Python 3.12 PEP 701 f-string 表达式内含反斜杠导致 GitHub Actions Python 3.11 SyntaxError 报错邮件
  const pyDir = path.join(root, 'observatory', 'scripts');
  for (const fname of fs.readdirSync(pyDir).filter(f => f.endsWith('.py'))) {
    const pySrc = fs.readFileSync(path.join(pyDir, fname), 'utf8');
    const badFstrLines = [];
    pySrc.split(/\r?\n/).forEach((line, idx) => {
      if (/\bf["']/.test(line)) {
        for (const m of line.matchAll(/\{([^{}]+)\}/g)) {
          if (m[1].includes('\\')) badFstrLines.push(`${fname}:${idx + 1}`);
        }
      }
    });
    assert.eq(badFstrLines.length, 0, `Python 3.11 兼容契约：f-string 表达式块内禁止直接包含反斜杠 (${badFstrLines.join(', ')})`);
  }
});

test('在线契约 10：彻底根除 407 KB Tailwind Play JIT、SW 防 0 字节缓存投毒、每小时调度与 v2 干净打包就位', () => {
  const webHtml = read('web', 'index.html');
  const distHtml = read('dist', 'index.html');
  const sw = read('sw-genggui.js');
  const wf = read('.github', 'workflows', 'genggui-publish.yml');
  const pagesWf = read('.github', 'workflows', 'pages.yml');

  assert.ok(!webHtml.includes('tailwindcss') && !distHtml.includes('tailwindcss'),
    'v2 SPA HTML 严禁引入外链或本地运行时 Tailwind Play JIT');
  assert.ok(!sw.includes('tailwindcss-3.4.17.js'), 'sw-genggui.js 必须移除废弃的 407 KB Tailwind JIT 预缓存');
  assert.ok(!fs.existsSync(path.join(root, 'assets', 'vendor', 'tailwindcss-3.4.17.js')),
    '仓库必须彻底删除 407 KB assets/vendor/tailwindcss-3.4.17.js');
  assert.ok(sw.includes('isValidNonEmptyResponse'), 'sw-genggui.js 必须具备 0 字节响应拦截，防止空响应污染本地缓存');
  assert.ok(fs.existsSync(path.join(root, 'observatory', 'scripts', 'stage_pages_site.py')), '缺少 Pages 干净打包与验活脚本');
  assert.ok(wf.includes("cron: '8 * * * 1-5'"), 'genggui-publish.yml 必须配置工作日每小时自动更新 cron');
  assert.ok(pagesWf.includes('npm run build') && pagesWf.includes('stage_pages_site.py --out _site'),
    'pages.yml 必须先执行 npm run build 再走干净 ASCII _site 目录部署');
});
