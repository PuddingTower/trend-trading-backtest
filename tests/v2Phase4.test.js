/**
 * Phase 4 验收守卫：
 *   1. daily_update.py --build 停止生成 1.47 MB 内联巨石 HTML，保持全部 8 个历史兼容壳 + 根启动壳 < 1 KB；
 *   2. stage_pages_site.py --out <temp_site> 真实打包通过，100% ASCII-only 路径、含 .nojekyll、零 0 字节文件、零 Tailwind JIT；
 *   3. GitHub Actions pages.yml 与 genggui-publish.yml 均完整接入 Node 20 npm run build + Python 3.11 stage_pages_site.py；
 *   4. tools/bench_v2_latest.json 四大核心性能维度全部越过罗盘硬门禁。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('Phase 4 契约 1：仓库所有 HTML 兼容跳转壳严格 < 1 KB 且零内联大 JSON / 零 Tailwind JIT', () => {
  const legacyShells = [
    'index.html',
    'genggui.html',
    'observatory/index.html',
    'uzi.html',
    'incubator.html',
    'ashare.html',
    'futures.html',
    'futures_replay_trader.html',
    'trendline_algorithms.html',
  ];
  for (const rel of legacyShells) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `缺少兼容壳文件：${rel}`);
    const raw = fs.readFileSync(abs, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    assert.ok(bytes > 180 && bytes < 1024, `${rel} 大小 (${bytes} B) 必须严格 < 1 KB，杜绝巨石 HTML`);
    assert.ok(!raw.includes('SECTORS_BUNDLE') && !raw.includes('MARKET_BUNDLE'), `${rel} 严禁内联大体积 JSON`);
    assert.ok(!raw.includes('tailwindcss'), `${rel} 严禁引用 Tailwind Play JIT`);
  }
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'assets', 'vendor', 'tailwindcss-3.4.17.js')),
    '407 KB assets/vendor/tailwindcss-3.4.17.js 必须彻底移除');
});

test('Phase 4 契约 2：stage_pages_site.py 真实构建出 100% ASCII、零空包、含分片索引的静态站点 _site', () => {
  const tmpSite = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-v2-pages-stage-'));
  try {
    const scriptPath = path.join(REPO_ROOT, 'observatory', 'scripts', 'stage_pages_site.py');
    const out = execFileSync('python', [scriptPath, '--out', tmpSite], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.ok(out.includes('[stage-pages] Staged'), 'stage_pages_site.py 应打印打包统计');
    assert.ok(fs.existsSync(path.join(tmpSite, '.nojekyll')), '_site 必须包含 .nojekyll');
    assert.ok(fs.existsSync(path.join(tmpSite, 'index.html')), '_site 必须包含 SPA 主入口 index.html');
    assert.ok(fs.existsSync(path.join(tmpSite, 'sw-genggui.js')), '_site 必须包含 sw-genggui.js');
    const idxPath = path.join(tmpSite, 'observatory', 'data', 'sectors_index.json');
    assert.ok(fs.existsSync(idxPath), '_site 必须包含 <20KB sectors_index.json');
    const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    assert.ok(Array.isArray(idx.sectors) && idx.sectors.length >= 80, '_site sectors_index.json 必须包含完整二级行业索引');
    assert.ok(
      fs.existsSync(path.join(tmpSite, 'observatory', 'data', 'bars_chunks', `${idx.sectors[0].code}.json`)),
      '_site 必须包含行业 K 线分片',
    );
    if (Array.isArray(idx.stockPool) && idx.stockPool.length > 0) {
      assert.ok(
        fs.existsSync(path.join(tmpSite, 'observatory', 'data', 'bars_chunks', `${idx.stockPool[0].code}.json`)),
        '_site 必须包含按需信号股 K 线分片',
      );
    }
    assert.ok(!fs.existsSync(path.join(tmpSite, 'assets', 'vendor', 'tailwindcss-3.4.17.js')), '_site 严禁打包 Tailwind JIT');

    const walk = (dir) => {
      const list = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) list.push(...walk(full));
        else if (ent.isFile()) list.push(full);
      }
      return list;
    };
    const allFiles = walk(tmpSite);
    assert.ok(allFiles.length >= 140, `打包文件总数异常偏少：${allFiles.length}`);
    for (const f of allFiles) {
      const rel = path.relative(tmpSite, f).replace(/\\/g, '/');
      assert.ok(/^[\x00-\x7F]+$/.test(rel), `_site 发现非 ASCII 部署路径：${rel}`);
      if (path.basename(f) !== '.nojekyll') {
        assert.ok(fs.statSync(f).size > 0, `_site 发现 0 字节文件：${rel}`);
      }
    }
  } finally {
    fs.rmSync(tmpSite, { recursive: true, force: true });
  }
});

test('Phase 4 契约 3：CI/CD 工作流 pages.yml 与 genggui-publish.yml 接线完整', () => {
  const pagesYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'pages.yml'), 'utf8');
  const publishYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'genggui-publish.yml'), 'utf8');

  assert.ok(pagesYml.includes('actions/setup-node@v4') && pagesYml.includes('npm ci') && pagesYml.includes('npm run build'),
    'pages.yml 必须先安装依赖并执行 npm run build');
  assert.ok(pagesYml.includes('observatory/data/sectors_index.json'), 'pages.yml 部署后探针必须校验 sectors_index.json');
  assert.ok(!pagesYml.includes('tailwindcss-3.4.17.js'), 'pages.yml 探针不得再检查废弃的 tailwindcss-3.4.17.js');

  assert.ok(publishYml.includes('npm run build'), 'genggui-publish.yml 必须在回归测试与打包前构建 v2 SPA');
  assert.ok(publishYml.includes('observatory/data/sectors_index.json') && publishYml.includes('observatory/data/bars_chunks'),
    'genggui-publish.yml 自动提交必须纳入 sectors_index.json 与 bars_chunks 分片');
  assert.ok(!publishYml.includes('tailwindcss-3.4.17.js'), 'genggui-publish.yml 探针不得再检查废弃的 tailwindcss-3.4.17.js');
});

test('Phase 4 契约 4：bench_v2 四大核心性能指标全部突破罗盘硬门禁', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tools', 'bench_v2_baseline.json'), 'utf8'));
  const latestPath = path.join(REPO_ROOT, 'tools', 'bench_v2_latest.json');
  if (!fs.existsSync(latestPath)) {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'tools', 'bench_v2.js'), '--compare'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));

  const isCI = Boolean(process.env.CI);
  const maxCrosshairMs = isCI ? 0.25 : 0.1;
  const maxZoomMs = isCI ? 4.0 : 2.0;
  const minOptSpeedup = isCI ? 20 : 50;
  const maxListMs = isCI ? 2.5 : 1.0;

  assert.ok(latest.payload.v2.dist.jsCssGzipBytes < 45 * 1024,
    `首屏 JS+CSS gzipped (${latest.payload.v2.dist.jsCssGzipBytes} B) 必须 < 45 KB`);
  assert.ok(latest.payload.v2.sectorsIndex.rawBytes < 20 * 1024,
    `sectors_index.json (${latest.payload.v2.sectorsIndex.rawBytes} B) 必须 < 20 KB`);
  assert.ok(latest.canvas.crosshairMsPerFrame < maxCrosshairMs,
    `Canvas 十字准星 (${latest.canvas.crosshairMsPerFrame} ms) 必须 < ${maxCrosshairMs} ms/帧`);
  assert.ok(latest.canvas.zoom5000MsPerFrame < maxZoomMs,
    `Canvas 5000 根缩放 (${latest.canvas.zoom5000MsPerFrame} ms) 必须 < ${maxZoomMs} ms/帧`);
  assert.eq(latest.canvas.drawCallsPerFrame, 4, 'Layer 0 K 线必须合并为 4 次 Path Batching Draw Calls');
  assert.eq(latest.canvas.mathLogCallsPerFrame, 0, '对数坐标渲染帧内 Math.log 调用次数必须为 0');

  const optSpeedup = baseline.optimizer.totalMs / Math.max(0.01, latest.optimizer.totalMs);
  assert.ok(optSpeedup >= minOptSpeedup, `1000 组参数寻优提速 (${optSpeedup.toFixed(1)}x) 必须 >= ${minOptSpeedup}x`);
  assert.ok(latest.sectorList.sector90FilterRenderMs < maxListMs && latest.sectorList.rows5000FilterRenderMs < maxListMs,
    `VirtualList 90行业 (${latest.sectorList.sector90FilterRenderMs}ms) 与 5000行 (${latest.sectorList.rows5000FilterRenderMs}ms) 过滤渲染均须 < ${maxListMs}ms`);
});
