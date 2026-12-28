/**
 * Phase 1 验收守卫：
 *   1. DESIGN.md & LAYOUT.md 完整覆盖 Stripe Light / Night Dark Token、三栏空间矩阵、L0/L1/L2 与 4 条超链接铁律；
 *   2. web/styles/tokens.css & cockpit.css 完整定义主题、涨跌色、密度、披露层、tabular-nums 与 >=16px 输入底线，且 TSX 无悬空静态类名；
 *   3. 动态小数精度 (formatPrice / formatSignedPct) 与哈希路由 (parseHashRoute / buildHashHref) 契约严密；
 *   4. dist/ 构建产物核心 JS+CSS 严格 < 45 KB gzipped、8 个兼容跳转壳均 < 1 KB 且零 Tailwind JIT。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';
import { formatPrice, formatSignedPct } from '../web/utils/format.ts';
import { parseHashRoute, buildHashHref } from '../web/router/router.ts';
import { LEGACY_REDIRECT_SPECS, renderLegacyRedirectHtml } from '../web/router/legacyRedirects.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const readUtf8 = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

function stripTemplateExprs(raw) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '$' && raw[i + 1] === '{') {
      depth++;
      i++;
      out += ' ';
      continue;
    }
    if (depth > 0) {
      if (raw[i] === '{') depth++;
      else if (raw[i] === '}') depth--;
      continue;
    }
    out += raw[i];
  }
  return out;
}

test('Phase 1 契约 1：DESIGN.md 与 LAYOUT.md 完整锁定 v3.0 Optical Instrument Precision × 三栏 L2 规范与超链接铁律', () => {
  const design = readUtf8('DESIGN.md');
  const layout = readUtf8('LAYOUT.md');

  for (const hex of ['#090A0D', '#101217', '#2F81F7', '#F5F5F2', '#FFFFFF', '#0052CC', '#F04E54', '#18B87A']) {
    assert.ok(design.includes(hex), `DESIGN.md 缺少锁定色值 ${hex}`);
  }
  for (const term of ['tabular-nums', 'LIVE', 'DELAYED', 'STALE', '16px', '36px']) {
    assert.ok(design.includes(term), `DESIGN.md 缺少关键规范术语：${term}`);
  }

  for (const term of ['56px', '240px', '296px', 'L0', 'L1', 'L2', '#/today', '#/workbench', '#/radar', '#/arena', '#/library']) {
    assert.ok(layout.includes(term), `LAYOUT.md 缺少关键布局规范：${term}`);
  }
  assert.ok(layout.includes('超链接') && layout.includes('600519'), 'LAYOUT.md 必须包含 4 条超链接治理铁律与带参下钻示例');
});

test('Phase 1 契约 2：tokens.css & cockpit.css 语义变量完整且 TSX 静态类名零悬空', () => {
  const tokensCss = readUtf8('web', 'styles', 'tokens.css');
  const cockpitCss = readUtf8('web', 'styles', 'cockpit.css');
  const replayCss = fs.existsSync(path.join(root, 'web', 'styles', 'replayPro.css'))
    ? readUtf8('web', 'styles', 'replayPro.css')
    : '';
  const allCss = `${tokensCss}\n${cockpitCss}\n${replayCss}`;

  for (const token of ['--bg-canvas', '--bg-surface', '--bg-panel', '--border-hair', '--accent', '--up', '--down', '--warn']) {
    assert.ok(tokensCss.includes(token), `tokens.css 缺少核心变量 ${token}`);
  }
  const normalizedCss = allCss.replace(/\s+/g, ' ').replace(/:\s+/g, ':');
  for (const sel of ['[data-theme="dark"]', '[data-updown="intl"]', '[data-density="spacious"]', '[data-layer="L0"]', '[data-layer="L1"]', 'tabular-nums', 'font-size:16px']) {
    assert.ok(normalizedCss.includes(sel), `样式缺少核心选择器/规则：${sel}`);
  }

  const definedClasses = new Set([...allCss.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1]));
  const collectTsxFiles = (dir) => {
    const acc = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) acc.push(...collectTsxFiles(full));
      else if (entry.isFile() && entry.name.endsWith('.tsx')) acc.push(full);
    }
    return acc;
  };
  const tsxFiles = collectTsxFiles(path.join(root, 'web'));

  const dangling = [];
  for (const abs of tsxFiles) {
    const src = fs.readFileSync(abs, 'utf8');
    for (const m of src.matchAll(/\bclass="([^"]*)"/g)) {
      for (const cls of m[1].split(/\s+/)) {
        if (cls && !definedClasses.has(cls)) dangling.push(`${cls} (${path.relative(root, abs)})`);
      }
    }
    for (const m of src.matchAll(/\bclass=\{`([^`]*)`\}/g)) {
      const staticPart = stripTemplateExprs(m[1]);
      for (const cls of staticPart.split(/\s+/)) {
        if (cls && /^[A-Za-z][\w-]*$/.test(cls) && !definedClasses.has(cls)) {
          dangling.push(`${cls} (${path.relative(root, abs)})`);
        }
      }
    }
  }
  assert.eq(dangling.length, 0, `TSX 中存在未定义静态 CSS 类名：${[...new Set(dangling)].join(', ')}`);
});

test('Phase 1 契约 3：动态小数精度、涨跌符号 ▲/▼ 与哈希带参路由契约精确', () => {
  assert.eq(formatPrice(3.9482, '510300'), '3.948', '场内 ETF 510300 必须展示 3 位小数');
  assert.eq(formatPrice(1628.4, '600519'), '1,628.40', 'A股个股 600519 必须展示 2 位小数');
  assert.eq(formatPrice(3412, 'RB0'), '3,412', '整数跳价商品期货 RB0 必须展示 0 位小数');
  assert.eq(formatPrice(798.24, 'AU0'), '798.24', '沪金 AU0 必须展示 2 位小数');
  assert.eq(formatPrice(541.6, 'SC0'), '541.6', '原油 SC0 必须展示 1 位小数');

  const up = formatSignedPct(1.63);
  const dn = formatSignedPct(-0.8);
  assert.eq(up.glyph, '▲');
  assert.eq(up.text, '▲ +1.63%');
  assert.eq(dn.glyph, '▼');
  assert.eq(dn.text, '▼ -0.80%');

  const r1 = parseHashRoute('#/workbench/ashare?symbol=603191&date=2026-12-15');
  assert.eq(r1.workspace, 'workbench');
  assert.eq(r1.market, 'ashare');
  assert.eq(r1.query.symbol, '603191');
  assert.eq(r1.query.date, '2026-12-15');

  const r2 = parseHashRoute('#/workbench/futures?symbol=RB0');
  assert.eq(r2.workspace, 'workbench');
  assert.eq(r2.market, 'futures');
  assert.eq(r2.query.symbol, 'RB0');

  assert.eq(buildHashHref('radar', { query: { layer: 'uzi', sector: '881148' } }), '#/radar?layer=uzi&sector=881148');
  assert.eq(LEGACY_REDIRECT_SPECS.length, 8, '必须覆盖全部 8 个历史 HTML 兼容入口');
  for (const spec of LEGACY_REDIRECT_SPECS) {
    const html = renderLegacyRedirectHtml(spec);
    assert.ok(Buffer.byteLength(html, 'utf8') < 1024, `${spec.filename} 兼容壳必须 < 1 KB`);
    assert.ok(html.includes('location.replace('), `${spec.filename} 必须包含 location.replace`);
  }
});

test('Phase 1 契约 4：dist/ 首屏 JS+CSS < 45 KB gzipped、8 个兼容壳 < 1 KB 且零 Tailwind JIT', () => {
  const distDir = path.join(root, 'dist');
  const distAssets = path.join(distDir, 'assets');
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), '缺少 dist/index.html（请先运行 npm run build）');
  assert.ok(!fs.existsSync(path.join(distAssets, 'vendor', 'tailwindcss-3.4.17.js')), 'dist 禁止携带 407 KB Tailwind JIT');

  const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const entryAssets = new Set();
  for (const m of indexHtml.matchAll(/(?:src|href)=["'](?:\.\/|\/)?assets\/([^"'?#]+\.(?:js|css))["']/g)) {
    entryAssets.add(m[1]);
  }
  assert.ok(entryAssets.size >= 2, 'dist/index.html 必须包含首屏入口 JS 与 CSS');

  let jsCssGzipBytes = 0;
  for (const f of entryAssets) {
    const buf = fs.readFileSync(path.join(distAssets, f));
    jsCssGzipBytes += zlib.gzipSync(buf, { level: 9 }).length;
  }
  assert.ok(jsCssGzipBytes > 0 && jsCssGzipBytes < 45 * 1024, `dist 首屏 JS+CSS gzipped (${jsCssGzipBytes} B) 超出 < 45 KB 上限`);

  const expectedLegacy = [
    'genggui.html',
    'observatory/index.html',
    'uzi.html',
    'incubator.html',
    'ashare.html',
    'futures.html',
    'futures_replay_trader.html',
    'trendline_algorithms.html',
  ];
  for (const rel of expectedLegacy) {
    const p = path.join(distDir, rel);
    assert.ok(fs.existsSync(p), `dist 缺少历史兼容跳转壳：${rel}`);
    const raw = fs.readFileSync(p, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    assert.ok(bytes > 200 && bytes < 1024, `dist/${rel} 大小 (${bytes} B) 必须严格 < 1 KB`);
    assert.ok(!raw.includes('http://'), `dist/${rel} 禁止 http:// 链接`);
    assert.ok(!/(?:href|src)=["']\/[^"']+["']/.test(raw), `dist/${rel} 禁止根相对绝对路径`);
  }
});
