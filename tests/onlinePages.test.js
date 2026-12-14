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

test('在线契约 5：全站 HTML 无 http:// 混合内容链接且首页演示遵循次根开盘成交', () => {
  for (const page of ['index.html', 'futures.html', 'ashare.html', 'futures_replay_trader.html', 'trendline_algorithms.html', 'genggui.html']) {
    const html = read(page);
    const badHttp = [...html.matchAll(/(?:href|src)=["'](http:\/\/[^"']+)["']/g)].map(m => m[1]);
    assert.eq(badHttp.length, 0, `${page} 存在不安全的 http:// 资源或外链：${badHttp.join(', ')}`);
    const rootRel = [...html.matchAll(/(?:href|src)=["'](\/[^/"'][^"']*)["']/g)].map(m => m[1]);
    assert.eq(rootRel.length, 0, `${page} 存在破坏 GitHub Pages 子路径的根相对引用：${rootRel.join(', ')}`);
  }
  const indexHtml = read('index.html');
  assert.ok(indexHtml.includes('entryIdx: i + 1, entryRaw: bars[i + 1].o'),
    'index.html 首页交互演示必须在信号次根开盘成交（i + 1），与内核零未来函数口径一致');
});

test('在线契约 6：耿鬼趋势观测台 PWA 清单、iPad 主屏图标与 Service Worker 接线完整', () => {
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

  assert.ok(rootHtml.includes('href="genggui.webmanifest"'), 'genggui.html 未挂载 genggui.webmanifest');
  assert.ok(rootHtml.includes('apple-mobile-web-app-capable" content="yes"'), 'genggui.html 缺少 iPadOS standalone meta');
  assert.ok(rootHtml.includes('viewport-fit=cover'), 'genggui.html 缺少 iPad 全面屏安全区 viewport-fit=cover');
  assert.ok(rootHtml.includes('href="assets/pwa/genggui-apple-touch-icon.png"'), 'genggui.html 缺少 180x180 apple-touch-icon');
  assert.ok(rootHtml.includes('href="assets/pwa/genggui-icon-167.png"'), 'genggui.html 缺少 iPad Pro 167x167 touch-icon');

  assert.ok(subHtml.includes('href="../genggui.webmanifest"'), 'observatory/index.html 未正确重写 manifest 相对路径');
  assert.ok(subHtml.includes('href="../assets/pwa/genggui-apple-touch-icon.png"'), 'observatory/index.html 未正确重写图标相对路径');
  assert.ok(subHtml.includes("const PWA_SW_PATH = '../sw-genggui.js';"), 'observatory/index.html 未正确重写 SW 路径');
  assert.ok(subHtml.includes("const DATA_BASE_PATH = 'data';"), 'observatory/index.html 未正确重写 JSON 热刷新路径');

  const domIds = new Set([...rootHtml.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const dynamicGengguiIds = new Set(['btnInlineRunSim', 'btnJumpPrevAligned']);
  const missingIds = [];
  for (const m of rootHtml.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)) {
    if (!domIds.has(m[1]) && !dynamicGengguiIds.has(m[1])) missingIds.push(m[1]);
  }
  assert.eq(missingIds.length, 0, 'genggui.html 存在悬空 getElementById：' + missingIds.join(', '));
});

test('在线契约 7：genggui.html 同花顺二级行业划线与个股 B/S 点工作台接线及 PWA 缓存完整', () => {
  const genggui = read('genggui.html');
  const sw = read('sw-genggui.js');
  for (const id of [
    'sectionSectorsWorkbench', 'sectorFilterBar', 'sectorSearchInput', 'sectorListContainer',
    'sectorKlineCanvas', 'sectorVerdictGrid', 'sectionStocksWorkbench', 'stockSignalFilterBar',
    'stockSearchInput', 'stockListContainer', 'stockKlineCanvas', 'stockTradeParamsStrip'
  ]) {
    assert.ok(genggui.includes(`id="${id}"`), `genggui.html 缺少工作台关键节点 #${id}`);
  }
  assert.ok(genggui.includes('let SECTORS_BUNDLE ='), 'genggui.html 必须静态注入 let SECTORS_BUNDLE 支持离线与热刷新');
  assert.ok(sw.includes('sectors_bundle.json'), 'sw-genggui.js 必须纳入 sectors_bundle.json 的预缓存与 Network-First 策略');
  for (const sig of ['data-stk-flt="B1"', 'data-stk-flt="B2"', 'data-stk-flt="PRE_B"', 'data-stk-flt="S"']) {
    assert.ok(genggui.includes(sig), `genggui.html 缺少个股信号过滤项 ${sig}`);
  }
});

test('在线契约 8：根目录 index.html 中枢 PWA 清单、图标、统一 Service Worker、Gemini Task 数据槽与工作台接线完整', () => {
  const indexHtml = read('index.html');
  const sw = read('sw-genggui.js');
  const manifestRaw = read('manifest.webmanifest');
  const manifest = JSON.parse(manifestRaw);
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

  assert.ok(indexHtml.includes('href="manifest.webmanifest"'), 'index.html 未挂载 manifest.webmanifest');
  assert.ok(indexHtml.includes('apple-mobile-web-app-capable" content="yes"'), 'index.html 缺少 iOS/iPadOS standalone meta');
  assert.ok(indexHtml.includes('viewport-fit=cover'), 'index.html 缺少 viewport-fit=cover');
  assert.ok(indexHtml.includes('href="assets/pwa/ledger-apple-touch-icon.png"'), 'index.html 缺少 180x180 apple-touch-icon');
  assert.ok(indexHtml.includes('href="assets/pwa/ledger-icon-167.png"'), 'index.html 缺少 167x167 iPad Pro icon');
  assert.ok(indexHtml.includes('sw-genggui.js'), 'index.html 未接线统一 Service Worker sw-genggui.js');
  assert.ok(indexHtml.includes('let PORTAL_SNAPSHOT ='), 'index.html 必须静态注入 let PORTAL_SNAPSHOT 支持离线秒开');
  assert.ok(indexHtml.includes('portal_snapshot.json'), 'index.html 热刷新必须优先请求轻量 portal_snapshot.json');
  assert.ok(indexHtml.includes('hashchange'), 'index.html 必须监听 hashchange 兼容前进/后退切页');
  assert.ok(indexHtml.includes('data-avalon-stock'), 'index.html 信号雷达需支持一键带入 Avalon 3.0 以损定仓');

  assert.ok(sw.includes('portal_bundle.json'), 'sw-genggui.js 必须纳入 portal_bundle.json 的预缓存与 Network-First 策略');
  assert.ok(sw.includes('portal_snapshot.json'), 'sw-genggui.js 必须纳入 portal_snapshot.json 的预缓存与 Network-First 策略');
  assert.ok(fs.existsSync(path.join(root, 'observatory', 'data', 'portal_snapshot.json')), '缺少 observatory/data/portal_snapshot.json');
  assert.ok(sw.includes('manifest.webmanifest'), 'sw-genggui.js 必须纳入 manifest.webmanifest');

  for (const wb of ['futures.html', 'ashare.html']) {
    const wbHtml = read(wb);
    assert.ok(wbHtml.includes('href="manifest.webmanifest"'), `${wb} 未挂载 manifest.webmanifest`);
    assert.ok(wbHtml.includes('apple-mobile-web-app-capable" content="yes"'), `${wb} 缺少 standalone meta`);
  }

  const domIds = new Set([...indexHtml.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const missingIds = [];
  for (const m of indexHtml.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)) {
    if (!domIds.has(m[1])) missingIds.push(m[1]);
  }
  assert.eq(missingIds.length, 0, 'index.html 存在悬空 getElementById：' + missingIds.join(', '));
});

test('在线契约 9：视频精读库、策略规则书、去AI化技能与双端调度带接线完整', () => {
  const videosRaw = read('observatory', 'data', 'videos_digest.json');
  const videos = JSON.parse(videosRaw);
  assert.ok(Array.isArray(videos.episodes) && videos.episodes.length >= 30, 'videos_digest.json 至少应包含 30 期视频精读');
  const seriesSet = new Set(videos.episodes.map(ep => ep.series));
  for (const s of ['daily', 'sys1', 'sys2', 'sys3', 'train']) {
    assert.ok(seriesSet.has(s), `videos_digest.json 缺少系列 ${s}`);
  }

  const genggui = read('genggui.html');
  assert.ok(genggui.includes('let VIDEOS_DIGEST ='), 'genggui.html 未静态注入 let VIDEOS_DIGEST =');
  for (const id of ['dispatchStrip', 'sectionVideoDigest', 'videoDigestList', 'videoDigestReader']) {
    assert.ok(genggui.includes(`id="${id}"`), `genggui.html 缺少核心节点 #${id}`);
  }
  assert.ok(genggui.includes('策略规则书'), 'genggui.html 缺少 策略规则书 标签或标题');
  for (const term of ['唐奇安', 'Minervini', 'EMA', '轮回化势诀', 'Avalon']) {
    assert.ok(genggui.includes(term), `genggui.html 策略规则书缺少关键体系说明：${term}`);
  }

  const indexHtml = read('index.html');
  assert.ok(indexHtml.includes('id="portalVideoDigestList"'), 'index.html 缺少每日视频精读容器 #portalVideoDigestList');
  assert.ok(indexHtml.includes('策略规则书'), 'index.html 缺少 策略规则书 入口链接');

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

test('在线契约 10：全站零外链 Tailwind CDN 阻塞、SW 防 0 字节缓存投毒、工作日每小时调度与干净打包脚本就位', () => {
  const genggui = read('genggui.html');
  const sub = read('observatory', 'index.html');
  const sw = read('sw-genggui.js');
  const wf = read('.github', 'workflows', 'genggui-publish.yml');
  const pagesWf = read('.github', 'workflows', 'pages.yml');

  assert.ok(!genggui.includes('cdn.tailwindcss.com'), 'genggui.html 不得依赖容易超时的外链 cdn.tailwindcss.com');
  assert.ok(!sub.includes('cdn.tailwindcss.com'), 'observatory/index.html 不得依赖外链 cdn.tailwindcss.com');
  assert.ok(genggui.includes('src="assets/vendor/tailwindcss-3.4.17.js"'), 'genggui.html 应使用本地 Tailwind 运行时');
  assert.ok(sub.includes('src="../assets/vendor/tailwindcss-3.4.17.js"'), 'observatory/index.html 应使用 ../assets/vendor/tailwindcss-3.4.17.js');
  assert.ok(fs.existsSync(path.join(root, 'assets', 'vendor', 'tailwindcss-3.4.17.js')), '缺少本地 Tailwind 运行时文件');
  assert.ok(sw.includes('isValidNonEmptyResponse'), 'sw-genggui.js 必须具备 0 字节响应拦截，防止空响应污染本地缓存');
  assert.ok(fs.existsSync(path.join(root, 'observatory', 'scripts', 'stage_pages_site.py')), '缺少 Pages 干净打包与验活脚本');
  assert.ok(wf.includes("cron: '8 * * * 1-5'"), 'genggui-publish.yml 必须配置工作日每小时自动更新 cron');
  assert.ok(pagesWf.includes('stage_pages_site.py --out _site'), 'pages.yml 必须走干净 ASCII _site 目录部署');
});
