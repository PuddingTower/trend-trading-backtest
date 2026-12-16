/**
 * Phase 0 验收守卫：
 *   1. observatory/data/sectors_index.json < 20 KB 且覆盖全量 90 行业与个股池；
 *   2. observatory/data/bars_chunks/*.json 路径纯 ASCII 且与 sectors_bundle.json 逐条一致；
 *   3. Vite + Preact + TS 脚手架文件就位、web/index.html 零混合内容/零 JIT/零根相对路径，
 *      tools/bench_v2_baseline.json 含有效真实基线数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(root, 'observatory', 'data');
const readUtf8 = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

test('Phase 0 契约 1：sectors_index.json 严格 < 20 KB 且覆盖全量 90 行业与信号股池', () => {
  const indexPath = path.join(dataDir, 'sectors_index.json');
  assert.ok(fs.existsSync(indexPath), '缺少 observatory/data/sectors_index.json');

  const rawBuf = fs.readFileSync(indexPath);
  assert.ok(rawBuf.length > 500 && rawBuf.length < 20480, `sectors_index.json 体积超标：${rawBuf.length} bytes`);

  const bundle = JSON.parse(fs.readFileSync(path.join(dataDir, 'sectors_bundle.json'), 'utf8'));
  const index = JSON.parse(rawBuf.toString('utf8'));

  assert.eq(index.tradeDate, bundle.tradeDate, 'sectors_index.json tradeDate 必须与 sectors_bundle.json 一致');
  assert.eq(index.sectors.length, bundle.sectors.length, 'sectors_index.json 必须包含全部行业');
  assert.eq(index.stockPool.length, bundle.stockPool.length, 'sectors_index.json 必须包含全部信号股');

  const idxSecCodes = new Set(index.sectors.map((s) => s.code));
  for (const sec of bundle.sectors) {
    assert.ok(idxSecCodes.has(sec.code), `sectors_index.json 缺少行业 ${sec.code}`);
  }
  const idxStkCodes = new Set(index.stockPool.map((s) => s.code));
  for (const stk of bundle.stockPool) {
    assert.ok(idxStkCodes.has(stk.code), `sectors_index.json 缺少个股 ${stk.code}`);
  }
});

test('Phase 0 契约 2：bars_chunks/*.json 路径纯 ASCII 且与 sectors_bundle.json 数据一致', () => {
  const chunksDir = path.join(dataDir, 'bars_chunks');
  assert.ok(fs.existsSync(chunksDir), '缺少 observatory/data/bars_chunks 目录');

  const bundle = JSON.parse(fs.readFileSync(path.join(dataDir, 'sectors_bundle.json'), 'utf8'));
  const files = fs.readdirSync(chunksDir);
  assert.ok(files.length >= 90, `bars_chunks 分片数量异常偏少：${files.length}`);
  const expectedCount = new Set([
    ...bundle.sectors.map((s) => s.code),
    ...bundle.stockPool.map((s) => s.code),
  ]).size;
  assert.eq(
    files.filter((f) => f.endsWith('.json')).length,
    expectedCount,
    'bars_chunks/*.json 数量必须与 sectors_bundle.json 严格 1-to-1 对齐',
  );
  for (const f of files) {
    assert.ok(/^[\x00-\x7F]+$/.test(f), `bars_chunks 出现非 ASCII 文件名：${f}`);
  }
  for (const sec of bundle.sectors) {
    const p = path.join(chunksDir, `${sec.code}.json`);
    assert.ok(fs.existsSync(p), `缺少行业分片 bars_chunks/${sec.code}.json`);
    const chunk = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.eq(chunk.kind, 'sector');
    assert.eq(chunk.detail?.code, sec.code);
    assert.eq(chunk.bars?.length, (bundle.sectorBars[sec.code] || []).length);
  }
  for (const stk of bundle.stockPool) {
    const p = path.join(chunksDir, `${stk.code}.json`);
    assert.ok(fs.existsSync(p), `缺少个股分片 bars_chunks/${stk.code}.json`);
    const chunk = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.eq(chunk.kind, 'stock');
    assert.eq(chunk.detail?.code, stk.code);
    assert.eq(chunk.bars?.length, (bundle.stockBars[stk.code] || []).length);
  }
});

test('Phase 0 契约 3：Vite + Preact + TS 脚手架与性能基线快照完整有效', () => {
  for (const rel of ['vite.config.ts', 'tsconfig.json', 'web/index.html', 'web/main.tsx', 'web/App.tsx', 'web/styles/tokens.css', 'tools/bench_v2.js', 'tools/bench_v2_baseline.json']) {
    assert.ok(fs.existsSync(path.join(root, rel)), `缺少 Phase 0 文件：${rel}`);
  }

  const webHtml = readUtf8('web', 'index.html');
  assert.ok(Buffer.byteLength(webHtml, 'utf8') < 4096, 'web/index.html 必须保持极简 (<4 KB)');
  assert.ok(!webHtml.includes('http://'), 'web/index.html 禁止 http:// 外链');
  assert.ok(!/(?:href|src)=["']\/[^"']+["']/.test(webHtml), 'web/index.html 禁止根相对绝对路径');
  assert.ok(!webHtml.includes('tailwindcss'), 'web/index.html 禁止引入 Tailwind 运行时 JIT');

  const baseline = JSON.parse(readUtf8('tools', 'bench_v2_baseline.json'));
  assert.eq(baseline.optimizer?.combos, 1000, '基线快照必须包含 1000 组参数寻优数据');
  assert.ok(baseline.optimizer?.totalMs > 0, '基线寻优耗时必须为正数');
  assert.ok(baseline.canvas?.bars === 5000 && baseline.canvas?.crosshairMsPerFrame > 0, '基线 Canvas 必须在 5000 根 K 线上有正数耗时');
  assert.ok(Number.isFinite(baseline.optimizer?.topSharpe), '基线寻优 Sharpe 必须为有限数值');
});
