import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';
import { CHECKLIST, groupStats, makeEntry, reconcile } from '../src/replay/journal.js';
import { filterAndWindowRows } from '../web/components/virtualWindow.ts';
import { ChartEngine } from '../web/engine/chart/ChartEngine.ts';
import { buildThreeSystemOverlay, tupleBarsToRecords } from '../web/workspaces/chartOverlayUtils.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

class Mock2DCtx {
  constructor() {
    this.drawCalls = 0;
    this.strokeStyle = '#000';
    this.fillStyle = '#000';
    this.lineWidth = 1;
    this.font = '11px monospace';
    this.textAlign = 'left';
    this.textBaseline = 'middle';
  }
  save() {}
  restore() {}
  setLineDash() {}
  clearRect() { this.drawCalls++; }
  beginPath() {}
  closePath() {}
  moveTo() {}
  lineTo() {}
  rect() {}
  arc() {}
  stroke() { this.drawCalls++; }
  fill() { this.drawCalls++; }
  fillRect() { this.drawCalls++; }
  fillText() {}
}

test('Phase 3 契约 1：VirtualList filterAndWindowRows 过滤并窗口化 90 真实二级行业与 5,000 行标的 < 1ms', () => {
  const sectorsIndex = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'observatory', 'data', 'sectors_index.json'), 'utf8'),
  );
  const sectors90 = sectorsIndex.sectors;
  assert.eq(sectors90.length, 90, 'Expected 90 secondary industries');

  const predicate = (s) => s.cell === 5 || s.cell === 6 || s.chg > -1.0;
  const compareFn = (a, b) => (a.cell - b.cell) || (b.score - a.score) || (b.chg - a.chg);

  for (let i = 0; i < 20; i++) {
    filterAndWindowRows(sectors90, predicate, compareFn, 0, 600, 58, 5);
  }

  const t0 = performance.now();
  let win90 = null;
  for (let i = 0; i < 200; i++) {
    win90 = filterAndWindowRows(sectors90, predicate, compareFn, 0, 600, 58, 5);
  }
  const avg90Ms = (performance.now() - t0) / 200;

  assert.ok(win90.totalMatched > 15, 'Should match Nine-Grid #5/#6 & strong sectors');
  assert.ok(win90.visibleRows.length <= 24, `DOM window should stay bounded (got ${win90.visibleRows.length})`);
  assert.ok(avg90Ms < 1.0, `90-sector VirtualList took ${avg90Ms.toFixed(4)}ms, expected < 1.0ms`);

  const rows5000 = Array.from({ length: 5000 }, (_, i) => ({
    ...sectors90[i % 90],
    code: `${sectors90[i % 90].code}_${i}`,
  }));
  const t5k = performance.now();
  let win5k = null;
  for (let i = 0; i < 50; i++) {
    win5k = filterAndWindowRows(rows5000, predicate, compareFn, 1160, 600, 58, 5);
  }
  const avg5kMs = (performance.now() - t5k) / 50;

  assert.ok(win5k.visibleRows.length <= 24, '5,000-row VirtualList must only mount visible window rows');
  assert.ok(win5k.startIdx > 0, 'Scrolled VirtualList should advance startIdx');
  assert.ok(avg5kMs < 2.0, `5,000-row VirtualList took ${avg5kMs.toFixed(4)}ms`);
});

test('Phase 3 契约 2：五大模块化工作区完整收编原有 9 个页面能力（三系统交互图、UZI 可开关层、赛场对决、精读与算法画布）', () => {
  const requiredModules = [
    'web/components/virtualWindow.ts',
    'web/components/VirtualList.tsx',
    'web/workspaces/chartOverlayUtils.ts',
    'web/workspaces/shared.tsx',
    'web/workspaces/today/TodayWorkspace.tsx',
    'web/workspaces/workbench/WorkbenchWorkspace.tsx',
    'web/workspaces/radar/RadarWorkspace.tsx',
    'web/workspaces/arena/ArenaWorkspace.tsx',
    'web/workspaces/library/LibraryWorkspace.tsx',
    'web/workspaces/WorkspaceViews.tsx',
  ];

  for (const rel of requiredModules) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing modular Phase 3 file: ${rel}`);
  }

  const radarSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/workspaces/radar/RadarWorkspace.tsx'), 'utf8');
  assert.ok(radarSrc.includes('VirtualList'), 'RadarWorkspace must use VirtualList');
  assert.ok(radarSrc.includes('InteractiveKlineStage'), 'RadarWorkspace must mount 3-layer ChartEngine');
  assert.ok(radarSrc.includes('uziEnabled'), 'RadarWorkspace must provide switchable UZI layer');
  assert.ok(radarSrc.includes('复盘验证 →'), 'RadarWorkspace must drill down to Workbench');

  const arenaSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/workspaces/arena/ArenaWorkspace.tsx'), 'utf8');
  assert.ok(arenaSrc.includes('MultiStrategyEquityCanvas'), 'ArenaWorkspace must render multi-strategy comparison canvas');
  assert.ok(arenaSrc.includes('cscvPbo') && arenaSrc.includes('signalPrefixProbe'), 'ArenaWorkspace must wire CSCV & leakProbe falsification');

  const libSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/workspaces/library/LibraryWorkspace.tsx'), 'utf8');
  assert.ok(libSrc.includes('reading-prose'), 'LibraryWorkspace must enforce <=62ch reading-prose');
  assert.ok(libSrc.includes('TrendlineAlgorithmCanvas'), 'LibraryWorkspace must include interactive trendline algorithm canvas');
  assert.ok(libSrc.includes('reconcile'), 'LibraryWorkspace must reconcile trade journal groups');
});

test('Phase 3 契约 3：三系统原生叠加层在 ChartEngine Layer 0 精确绘制真实信号股分片', () => {
  const idx = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'observatory', 'data', 'sectors_index.json'), 'utf8'),
  );
  const target =
    (idx.stockPool || []).find((s) => s.sig === 'B1') ||
    (idx.stockPool || [])[0] ||
    (idx.sectors || [])[0];
  assert.ok(target?.code, 'Expected at least one live stockPool or sector entry in sectors_index.json');

  const chunk = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'observatory', 'data', 'bars_chunks', `${target.code}.json`), 'utf8'),
  );
  const bars = tupleBarsToRecords(chunk.bars);
  assert.ok(bars.length > 60, `Expected real daily K-lines for ${target.code} (got ${bars.length})`);

  const overlay = buildThreeSystemOverlay(bars, {
    pLine: chunk.detail?.pLine,
    box20: chunk.detail?.box20,
    keyLevels: chunk.detail?.keyLevels,
    markers: chunk.detail?.markers,
  });

  assert.ok(overlay, 'Overlay should be built');
  if (chunk.detail?.pLine?.d1) {
    assert.ok(typeof overlay.pLine?.x1Idx === 'number', 'pLine d1 should map to exact bar index');
  }
  if (Array.isArray(chunk.detail?.box20)) {
    assert.deep(overlay.box20, chunk.detail.box20, `Avalon 20d box should match ${target.code} detail`);
  }

  const ctx0 = new Mock2DCtx();
  const ctx1 = new Mock2DCtx();
  const ctx2 = new Mock2DCtx();
  const engine = new ChartEngine({
    theme: 'light',
    upDownMode: 'cn',
    logScale: true,
    symbol: target.code,
    layer0Options: { symbol: target.code, showMA: true, showMA60: true, threeSystem: overlay },
  });
  engine.attachHeadlessContexts(ctx0, ctx1, ctx2, 960, 420);
  engine.setData(bars, { visibleEndIdx: bars.length, visibleBars: Math.min(95, bars.length), resetScroll: true });
  engine.flushDirtyLayers();

  assert.ok(ctx0.drawCalls > 4, 'Layer 0 should draw grid, 4-batch candles, MAs and Three-System lines');
  const snap = engine.renderCrosshairAt(480, 180);
  assert.ok(snap && snap.close > 0, 'Layer 2 crosshair should return accurate OHLC snapshot');
});

test('Phase 3 契约 4：交易复盘归因日志 groupStats 与 reconcile 保持 100% 账实吻合', () => {
  const entries = [
    makeEntry(
      { id: 1, symbol: '603191', dir: 'long', exitDate: '2026-12-15', netPnL: 3420, holdingBars: 4 },
      { tags: { setup: ['突破'], 失误: [] }, note: 'B1突破' },
    ),
    makeEntry(
      { id: 2, symbol: 'RB0', dir: 'short', exitDate: '2026-12-09', netPnL: -1180, holdingBars: 5 },
      { tags: { setup: ['区间'], 失误: ['追高', '止损过紧'] }, note: '震荡追空' },
    ),
    makeEntry(
      { id: 3, symbol: '510300', dir: 'long', exitDate: '2026-11-28', netPnL: 890, holdingBars: 12 },
      { tags: { setup: ['趋势跟随'] }, note: 'ETF波段' },
    ),
  ];

  const rec = reconcile(entries);
  assert.eq(rec.ok, true, 'All mutually-exclusive journal dimensions must reconcile to total netPnL');
  assert.eq(rec.total, 3130);
  assert.eq(CHECKLIST.length, 7);

  const byTag = groupStats(entries, 'tag');
  assert.ok(byTag.some((g) => g.key === '突破' && g.pnl === 3420));
  assert.ok(byTag.some((g) => g.key === '追高' && g.pnl === -1180));
});

test('Phase 3 契约 5：iPad Pro 适配与 Arena auditNotes 对象防崩守卫', () => {
  const arenaBundle = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'observatory', 'data', 'arena_bundle.json'), 'utf8'),
  );
  const arenaSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/workspaces/arena/ArenaWorkspace.tsx'), 'utf8');
  if (arenaBundle.auditNotes && typeof arenaBundle.auditNotes === 'object') {
    assert.ok(
      arenaSrc.includes("typeof arenaBundle.auditNotes === 'string'"),
      'arena_bundle.auditNotes 为对象时 ArenaWorkspace 必须做类型分支，严禁直接作为 JSX 子节点渲染',
    );
  }
  assert.ok(
    arenaSrc.includes('incRunCount') && arenaSrc.includes('fromUser'),
    'ArenaWorkspace 打假实验台点击后必须产出显式执行次数/耗时回显',
  );

  const viewsSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/workspaces/WorkspaceViews.tsx'), 'utf8');
  assert.ok(viewsSrc.includes('key={route.workspace}'), 'DeferredWorkspaceHost 必须绑定 key={route.workspace}');
  assert.ok(viewsSrc.includes('WorkspaceErrorBoundary'), 'WorkspaceRouterView 必须包裹错误边界防止局部异常冻结全站');

  const cssSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/styles/cockpit.css'), 'utf8');
  assert.ok(cssSrc.includes('safe-area-inset-top'), 'cockpit-topbar 必须适配 iPadOS safe-area-inset-top');
  assert.ok(cssSrc.includes('.ws-chart-bar') && cssSrc.includes('.ws-seg-grid'), 'cockpit.css 必须包含非遮挡图表顶条与等分过滤网格');

  const radarSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/workspaces/radar/RadarWorkspace.tsx'), 'utf8');
  assert.ok(radarSrc.includes('ws-seg-grid'), 'RadarWorkspace 行业/信号股/全池混排切换必须使用 ws-seg-grid 防挤出');
});
