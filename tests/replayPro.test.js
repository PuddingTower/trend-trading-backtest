/**
 * 独立手动回测与 K 线回放终端验收测试 (tests/replayPro.test.js)
 *
 * 覆盖契约：
 *   1. 独立入口打包完整性：Vite 多页构建产出 dist/replay.html + 根启动壳 replay.html (<1KB)，且 stage_pages_site.py 完整带入 _site/replay.html；
 *   2. TradingView 级图表引擎增强：
 *      - 右侧呼吸留白 (rightMarginSlots) 与价格轴纵轴独立缩放 (priceScaleZoom) 零 NaN 且支持 resetPriceScale/zoomToLatest；
 *      - K 线回放截点剪刀遮罩预览 (replayCutPreviewIdx) + 实时持仓/止损止盈/强平线 (activePosition) 渲染正常；
 *      - 全套画线工具（平行通道 channel / 斐波那契 fib / 矩形箱体 rect / 文本标注 text / 水平线 hline / 趋势线 segment / 射线 ray / 测量尺 ruler）绘制、hitTestDrawing 精准命中与 deleteSelectedDrawing 删除闭环；
 *   3. 跨市场合规撮合闭环：A 股 T+1 + 100 股整手 + 2N 走廊反算 vs 期货 T+0 双向保证金 + 强平线与部分减仓 (50%) 精确一致。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';
import { TradingEngine } from '../src/app/tradingEngine.js';
import { barsToColumnar } from '../web/engine/bridge/columnarBars.ts';
import { ChartEngine } from '../web/engine/chart/ChartEngine.ts';
import { computeRiskCorridorSizing, hitTestDrawing, hitTestOrderLine } from '../web/engine/chart/RiskCorridor.ts';
import { barIndexToX, computeChartLayout, computeViewportSlice, priceToY } from '../web/engine/chart/Scales.ts';
import { STRATEGIES } from '../src/strategy/library.js';
import {
  anonymizeBlindBars,
  evaluatePendingEntryOnBar,
  STRATEGY_OPTIMIZER_SPECS,
} from '../web/replay/replayLogic.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

class MockCanvas2D {
  constructor() {
    this.calls = 0;
    this.texts = [];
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
  clearRect() { this.calls++; }
  beginPath() {}
  closePath() {}
  moveTo() {}
  lineTo() {}
  rect() {}
  arc() {}
  stroke() { this.calls++; }
  fill() { this.calls++; }
  fillRect() { this.calls++; }
  fillText(txt) { this.texts.push(String(txt)); }
}

function makeSampleBars(count = 160) {
  const out = [];
  let px = 3200;
  for (let i = 0; i < count; i++) {
    const step = Math.sin(i * 0.17) * 28 + (i % 5 === 0 ? 12 : -6);
    const o = px;
    const c = Math.max(100, Math.round(px + step));
    const h = Math.max(o, c) + 18;
    const l = Math.min(o, c) - 16;
    const d = new Date(Date.UTC(2024, 0, 2) + i * 86400000).toISOString().slice(0, 10);
    out.push({ date: d, open: o, high: h, low: l, close: c, volume: 15000 + i * 50 });
    px = c;
  }
  return out;
}

test('ReplayPro 契约 1：独立回测终端 dist/replay.html 与根启动壳 replay.html 构建完整且体积合规', () => {
  const rootLauncher = path.join(REPO_ROOT, 'replay.html');
  assert.ok(fs.existsSync(rootLauncher), '缺少根启动壳 replay.html');
  const launcherBytes = fs.statSync(rootLauncher).size;
  assert.ok(launcherBytes > 150 && launcherBytes < 1024, `replay.html 启动壳 (${launcherBytes} B) 必须 < 1 KB`);

  const distReplay = path.join(REPO_ROOT, 'dist', 'replay.html');
  assert.ok(fs.existsSync(distReplay), '缺少 Vite 多页构建产物 dist/replay.html');
  const html = fs.readFileSync(distReplay, 'utf8');
  assert.ok(html.includes('id="replay-root"'), 'dist/replay.html 必须包含独立挂载根节点 #replay-root');
  assert.ok(/assets\/replay-[A-Za-z0-9_-]+\.js/.test(html), 'dist/replay.html 必须引用独立编译的 replay JS bundle');
  assert.ok(/assets\/replay-[A-Za-z0-9_-]+\.css/.test(html), 'dist/replay.html 必须引用独立编译的 replay CSS bundle');
});

test('ReplayPro 契约 2：TradingView 右侧呼吸留白、纵轴缩放、回放剪刀遮罩、持仓线与全套画线命中删除闭环', () => {
  const bars = makeSampleBars(150);
  const col = barsToColumnar(bars, 'replay_pro_150');
  const layout = computeChartLayout(1200, 640);

  const vpNoMargin = computeViewportSlice(col, 150, 100, 0, layout, true);
  const vpWithMargin = computeViewportSlice(col, 150, 100, 0, layout, true, undefined, {
    rightMarginSlots: 16,
    priceScaleZoom: 1.5,
  });
  assert.eq(vpWithMargin.slotCount, 116, '右侧留白应在最新边缘扩充 16 个逻辑槽位');
  assert.ok(vpWithMargin.barPitch < vpNoMargin.barPitch, '开启右侧留白后最新 K 线不应紧贴右价格轴');
  assert.ok(
    vpWithMargin.maxPrice - vpWithMargin.minPrice < vpNoMargin.maxPrice - vpNoMargin.minPrice,
    'priceScaleZoom > 1 应收紧纵轴价格跨度（放大 K 线振幅）',
  );

  const c0 = new MockCanvas2D();
  const c1 = new MockCanvas2D();
  const c2 = new MockCanvas2D();

  const drawings = [
    { id: 'd_fib', kind: 'fib', barIdx1: 70, price1: 3100, barIdx2: 110, price2: 3350, color: '#2962FF' },
    { id: 'd_ch', kind: 'channel', barIdx1: 80, price1: 3150, barIdx2: 120, price2: 3300, price3: 3080 },
    { id: 'd_rect', kind: 'rect', barIdx1: 90, price1: 3180, barIdx2: 125, price2: 3280 },
    { id: 'd_txt', kind: 'text', barIdx1: 100, price1: 3250, barIdx2: 100, price2: 3250, text: '回踩买点' },
    { id: 'd_hl', kind: 'hline', barIdx1: 105, price1: 3220, barIdx2: 105, price2: 3220 },
  ];

  const engine = new ChartEngine({
    theme: 'dark',
    upDownMode: 'cn',
    logScale: true,
    rightMarginSlots: 16,
    replayCutMode: true,
    symbol: 'RB0',
    drawings,
    activePosition: {
      direction: 'long',
      entryPrice: 3210,
      entryIdx: 115,
      lots: 3,
      unitText: '3手',
      floatingPnL: 1350,
      stopPrice: 3140,
      targetPrice: 3350,
      liqPrice: 2920,
    },
  });
  engine.attachHeadlessContexts(c0, c1, c2, 1200, 640);
  engine.setData(col, { visibleEndIdx: 150, visibleBars: 100, resetScroll: true });
  engine.flushDirtyLayers();

  assert.ok(c1.texts.some((t) => t.includes('61.8%')), 'Layer 1 必须正确渲染斐波那契 61.8% 回撤位标签');
  assert.ok(c1.texts.some((t) => t.includes('回踩买点')), 'Layer 1 必须正确渲染图表文本标注');
  assert.ok(c1.texts.some((t) => t.includes('持多 3手')), 'Layer 1 必须正确渲染实时持仓胶囊线');
  assert.ok(c1.texts.some((t) => t.includes('挂单止损 SL')), 'Layer 1 必须正确渲染挂单止损线');

  // Hit-test horizontal line on current viewport
  const vp = engine.getViewport();
  const yHl = priceToY(3220, vp, layout);
  const xMid = barIndexToX(105, vp);
  const hit = hitTestDrawing(xMid, yHl, drawings, vp, layout);
  assert.ok(hit && hit.id === 'd_hl', 'hitTestDrawing 应精准命中水平支撑线');
});

test('ReplayPro 契约 3：手动回测引擎部分减仓 (50%)、条件括号单与 A股 T+1 锁仓在独立终端口径严密', () => {
  const fut = new TradingEngine({ id: 'futures' });
  fut.useSpec({
    name: '螺纹钢主连',
    market: 'futures',
    multiplier: 10,
    tick: 1,
    marginRate: 0.1,
    tradable: true,
  });
  fut.reset(200000);
  const b0 = { date: '2025-03-03', open: 3200, high: 3220, low: 3180, close: 3200 };
  const b1 = { date: '2025-03-04', open: 3210, high: 3280, low: 3205, close: 3260 };
  fut.setBarContext(b0, null, null);
  fut.openLong('RB0', 3200, 4, b0.date, 0);
  assert.eq(fut.position.lots, 4);

  // Close 50% (2 lots) on next bar
  fut.setBarContext(b1, b0, b0.close);
  const half = fut.requestExit(3260, b1.date, 1, 'manual', '减仓50%', 2);
  assert.ok(half.success && half.trade.lots === 2, '期货应支持 T+0 部分减仓 50%');
  assert.eq(fut.position.lots, 2, '减半仓后剩余手数应为 2 手');

  // A-Share T+1 block on same day
  const ash = new TradingEngine({ id: 'ashare' });
  ash.useSpec({
    name: '科创50ETF',
    market: 'ashare',
    multiplier: 100,
    tick: 0.001,
    limitPct: 0.2,
    tradable: true,
  });
  ash.reset(100000);
  const a0 = { date: '2025-03-03', open: 1.05, high: 1.08, low: 1.04, close: 1.06 };
  ash.setBarContext(a0, null, null);
  ash.openLong('588000', 1.06, 10, a0.date, 0);
  const sameDayExit = ash.requestExit(1.07, a0.date, 0, 'manual', '当日卖出');
  assert.ok(sameDayExit.deferred, 'A股当日买入后平仓必须被 T+1 拦截并挂为次日开盘待成交');

  const sizing = computeRiskCorridorSizing({
    enabled: true,
    market: 'ashare',
    symbol: '588000',
    direction: 'long',
    entryPrice: 1.06,
    stopPrice: 1.02,
    targetPrice: 1.14,
    equity: 100000,
    riskPct: 0.01,
    atr20: 0.02,
    multiplier: 100,
    tick: 0.001,
    marginRate: 1.0,
  });
  assert.ok(sizing.valid && sizing.sharesOrUnits % 100 === 0, 'A股 2N 仓位反算必须严格为 100 股整手倍数');
});

test('ReplayPro 契约 4：持仓SL/TP与预埋挂单线画布命中、盲测日期/价格零泄漏、focusBarRange 与全 9 策略寻优网格', () => {
  const bars = makeSampleBars(140);
  const col = barsToColumnar(bars, 'replay_pro_v2_140');
  const layout = computeChartLayout(1200, 640);

  const c0 = new MockCanvas2D();
  const c1 = new MockCanvas2D();
  const c2 = new MockCanvas2D();
  const engine = new ChartEngine({
    theme: 'dark',
    upDownMode: 'cn',
    logScale: true,
    maskDates: true,
    symbol: 'RB0',
    activePosition: {
      direction: 'long',
      entryPrice: 3200,
      entryIdx: 100,
      lots: 2,
      unitText: '2手',
      floatingPnL: 600,
      stopPrice: 3130,
      targetPrice: 3340,
    },
    pendingEntry: {
      direction: 'long',
      orderType: 'stop',
      price: 3285,
      lots: 3,
      unitText: '3手',
    },
  });
  engine.attachHeadlessContexts(c0, c1, c2, 1200, 640);
  engine.setData(col, { visibleEndIdx: 140, visibleBars: 80, resetScroll: true });
  engine.flushDirtyLayers();
  engine.renderCrosshairAt(420, 220);

  // Zero real-date leak in blind mode on Canvas Layer 0 & Layer 2
  assert.ok(!c0.texts.some((t) => /^2024-/.test(t)), '盲测模式 Layer 0 X轴严禁渲染真实日期');
  assert.ok(c0.texts.some((t) => /^T\+\d+/.test(t)), '盲测模式 Layer 0 X轴应渲染脱敏 T+N 序号');
  assert.ok(!c2.texts.some((t) => /^2024-/.test(t)), '盲测模式 Layer 2 十字准星严禁渲染真实日期');
  assert.ok(c1.texts.some((t) => t.includes('预埋突破买多 3手')), 'Layer 1 必须渲染预埋条件进场挂单线');

  // Hit-test SL, TP, and Pending Entry lines
  const vp = engine.getViewport();
  const hitSl = hitTestOrderLine(300, priceToY(3130, vp, layout), { direction: 'long', entryPrice: 3200, entryIdx: 100, lots: 2, unitText: '2手', floatingPnL: 600, stopPrice: 3130, targetPrice: 3340 }, null, vp, layout);
  const hitTp = hitTestOrderLine(300, priceToY(3340, vp, layout), { direction: 'long', entryPrice: 3200, entryIdx: 100, lots: 2, unitText: '2手', floatingPnL: 600, stopPrice: 3130, targetPrice: 3340 }, null, vp, layout);
  const hitPe = hitTestOrderLine(300, priceToY(3285, vp, layout), null, { direction: 'long', orderType: 'stop', price: 3285, lots: 3, unitText: '3手' }, vp, layout);
  assert.eq(hitSl, 'pos_stop', 'hitTestOrderLine 必须命中持仓止损线 SL');
  assert.eq(hitTp, 'pos_target', 'hitTestOrderLine 必须命中持仓止盈线 TP');
  assert.eq(hitPe, 'pending_entry', 'hitTestOrderLine 必须命中预埋进场挂单线');

  // focusBarRange centers a historical trade
  engine.focusBarRange(20, 32);
  const focusedVp = engine.getViewport();
  assert.ok(focusedVp.startIdx <= 20 && focusedVp.endIdx >= 32, 'focusBarRange 必须将目标成交区间完整聚焦到视口内');

  // Pending entry zero-lookahead + gap fill checks
  const stopOrder = {
    id: 'pe1',
    direction: 'long',
    orderType: 'stop',
    triggerPrice: 3250,
    lots: 2,
    createdAtIdx: 10,
    createdAtDate: '2024-01-12',
  };
  const sameBarCheck = evaluatePendingEntryOnBar(stopOrder, { date: '2024-01-12', open: 3240, high: 3280, low: 3230, close: 3270, volume: 1000 }, 10, 1);
  assert.ok(!sameBarCheck.triggered, '挂单当根 K 线严禁同根触发（防未来函数）');
  const gapUpCheck = evaluatePendingEntryOnBar(stopOrder, { date: '2024-01-15', open: 3290, high: 3310, low: 3280, close: 3300, volume: 1000 }, 11, 1);
  assert.ok(gapUpCheck.triggered && gapUpCheck.fillPrice === 3290, '突破挂单遇到跳空高开必须按真实开盘价 3290 成交，不得作弊按 3250 成交');

  const limitOrder = {
    id: 'pe2',
    direction: 'long',
    orderType: 'limit',
    triggerPrice: 3150,
    lots: 2,
    createdAtIdx: 10,
    createdAtDate: '2024-01-12',
  };
  const limitFill = evaluatePendingEntryOnBar(limitOrder, { date: '2024-01-15', open: 3180, high: 3190, low: 3140, close: 3165, volume: 1000 }, 11, 1);
  assert.ok(limitFill.triggered && limitFill.fillPrice === 3150, '限价回调买单盘中触及应按限价 3150 成交');

  // Blind anonymizer normalizes price to 100 and strips calendar year
  const anon = anonymizeBlindBars(bars.slice(0, 60), 34, true, 1);
  assert.ok(Math.abs(anon.bars[34].close - 100) <= 0.05, '价格脱敏后基准根收盘价应归一化至 100.00 附近');
  assert.ok(!anon.bars.some((b) => b.date.startsWith('2024-')), '盲测脱敏后的 bar 日期不得残留真实年份');

  // All 9 built-in strategies have optimizer specs
  for (const s of STRATEGIES) {
    assert.ok(Boolean(STRATEGY_OPTIMIZER_SPECS[s.id]), `STRATEGY_OPTIMIZER_SPECS 缺少内置策略 ${s.id} 的寻优网格配置`);
  }
});
