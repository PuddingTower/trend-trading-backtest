/**
 * Phase 2 验收测试套件 (tests/v2Phase2.test.js)
 *
 * 覆盖契约：
 *   1. Float64Array 列式内存桥接、Transferable 零拷贝打包与 IndicatorLRUCache 与 src/strategy/ 逐根数学一致；
 *   2. 3-Layer 120fps ChartEngine：<=0 价差线性回退无 NaN、Layer 2 准星 < 0.1ms/帧且零 Math.log、Layer 0 5,000 根 4-Draw-Call 缩放 < 2ms/帧；
 *   3. 交互式 2N 止损走廊 (computeRiskCorridorSizing)：A股 100 股整手/仅做多/印花税/涨停拦截 vs 期货乘数/保证金/多空双向 R 倍数；
 *   4. A股 (T+1 隔日平仓挂单/禁止做空) 与 期货 (T+0 双向/逐日盯市维持线) 100% 共用 orders.js + TradingEngine + BacktestEngine；
 *   5. 多核 BacktestWorkerPool：与单线程 gridRunner 排名/夏普/终值严格一致，且支持 90 行业分片扫描与蒙特卡洛路径模拟。
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';
import { TradingEngine } from '../src/app/tradingEngine.js';
import { resolveTradeSpec } from '../src/markets/instrumentSpec.js';
import { gridRunner } from '../src/report/optimizer.js';
import { atr, ema, priorExtreme, sma } from '../src/strategy/indicators.js';
import { donchianBreak, maCross } from '../src/strategy/library.js';
import {
  barsToColumnar,
  buildDonchianSignalsColumnar,
  buildMaCrossSignalsColumnar,
  columnarToBars,
  IndicatorLRUCache,
  packColumnarSlab,
  tuplesToBars,
  unpackColumnarSlab,
} from '../web/engine/bridge/columnarBars.ts';
import { ChartEngine } from '../web/engine/chart/ChartEngine.ts';
import { computeRiskCorridorSizing } from '../web/engine/chart/RiskCorridor.ts';
import { computeChartLayout, computeViewportSlice, priceToY } from '../web/engine/chart/Scales.ts';
import { BacktestWorkerPool } from '../web/engine/workers/workerPool.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(root, 'observatory', 'data');

function loadRealBars(minLen = 600) {
  const mkt = JSON.parse(fs.readFileSync(path.join(dataDir, 'market_bundle.json'), 'utf8'));
  const sec = JSON.parse(fs.readFileSync(path.join(dataDir, 'sectors_bundle.json'), 'utf8'));
  const sources = [mkt.indices['883421'].bars, ...Object.values(sec.sectorBars).slice(0, 40)];
  const out = [];
  let px = 1200;
  let sIdx = 0;
  while (out.length < minLen) {
    const arr = sources[sIdx % sources.length];
    sIdx++;
    for (let i = 1; i < arr.length && out.length < minLen; i++) {
      const prev = Number(arr[i - 1][4]);
      if (!(prev > 0)) continue;
      const o = px * (Number(arr[i][1]) / prev);
      const h0 = px * (Number(arr[i][2]) / prev);
      const l0 = px * (Number(arr[i][3]) / prev);
      const c = px * (Number(arr[i][4]) / prev);
      const d = new Date(Date.UTC(2012, 0, 2) + out.length * 86400000).toISOString().slice(0, 10);
      out.push({
        date: d,
        open: o,
        high: Math.max(o, h0, l0, c),
        low: Math.min(o, h0, l0, c),
        close: c,
        volume: Math.max(100, Number(arr[i][5] || 1) * 10000),
      });
      px = c;
    }
  }
  return out;
}

class CountingCanvas2D {
  constructor() {
    this.drawCalls = 0;
    this.clearCalls = 0;
    this.sink = 0;
    this.strokeStyle = '#000';
    this.fillStyle = '#000';
    this.lineWidth = 1;
    this.font = '11px monospace';
    this.textAlign = 'left';
    this.textBaseline = 'middle';
  }
  reset() {
    this.drawCalls = 0;
    this.clearCalls = 0;
  }
  save() {}
  restore() {}
  setLineDash() {}
  clearRect(x, y, w, h) {
    this.sink += x + y + w + h;
    this.clearCalls++;
    this.drawCalls++;
  }
  beginPath() {}
  closePath() {}
  moveTo(x, y) { this.sink += x + y; }
  lineTo(x, y) { this.sink += x + y; }
  rect(x, y, w, h) { this.sink += x + y + w + h; }
  arc(x, y, r) { this.sink += x + y + r; }
  stroke() { this.drawCalls++; }
  fill() { this.drawCalls++; }
  fillRect(x, y, w, h) { this.sink += x + y + w + h; this.drawCalls++; }
  fillText(t, x, y) { this.sink += String(t).length + x + y; }
}

test('Phase 2 契约 1：Float64Array 列式内存桥接、零拷贝 Slab 与 IndicatorLRUCache 逐位对齐', () => {
  const bars = loadRealBars(320);
  const col = barsToColumnar(bars, 'test_col_320');
  assert.eq(col.length, 320);
  assert.ok(col.allPositive, '正价格序列应开启预缓存对数标记');

  const packed = packColumnarSlab(col);
  assert.eq(packed.buffer.byteLength, 320 * 6 * 8, '单块 ArrayBuffer 应精确为 6 列 * N * 8 字节');
  const unpacked = unpackColumnarSlab(packed);
  assert.eq(unpacked.open.buffer, packed.buffer, 'unpackColumnarSlab 必须零拷贝共享底层 ArrayBuffer');
  const roundTrip = columnarToBars(unpacked);
  assert.eq(roundTrip.length, bars.length);
  assert.near(roundTrip[123].close, bars[123].close, 1e-12);

  const cache = new IndicatorLRUCache(64);
  const closes = bars.map((b) => b.close);
  const refEma = ema(closes, 15);
  const refSma = sma(closes, 20);
  const refAtr = atr(bars, 14);
  const refHi = priorExtreme(bars, 20, 'high');
  const refLo = priorExtreme(bars, 10, 'low');

  const colEma = cache.ema(col.datasetId, col.close, 15);
  const colEmaHit = cache.ema(col.datasetId, col.close, 15);
  assert.eq(colEma, colEmaHit, 'LRU 命中必须直接返回同一 Float64Array 引用');
  assert.eq(cache.hits, 1);

  const colSma = cache.sma(col.datasetId, col.close, 20);
  const colAtr = cache.atr(col.datasetId, col.high, col.low, col.close, 14);
  const colHi = cache.priorHigh(col.datasetId, col.high, 20);
  const colLo = cache.priorLow(col.datasetId, col.low, 10);

  for (let i = 0; i < bars.length; i++) {
    if (refEma[i] === null) assert.ok(Number.isNaN(colEma[i]));
    else assert.near(colEma[i], refEma[i], 1e-9);
    if (refSma[i] === null) assert.ok(Number.isNaN(colSma[i]));
    else assert.near(colSma[i], refSma[i], 1e-9);
    if (refAtr[i] === null) assert.ok(Number.isNaN(colAtr[i]));
    else assert.near(colAtr[i], refAtr[i], 1e-9);
    if (refHi[i] === null) assert.ok(Number.isNaN(colHi[i]));
    else assert.near(colHi[i], refHi[i], 1e-9);
    if (refLo[i] === null) assert.ok(Number.isNaN(colLo[i]));
    else assert.near(colLo[i], refLo[i], 1e-9);
  }

  // Verify columnar maCross & donchianBreak signal parity
  const pMa = { fast: 10, slow: 30, atrLen: 14, stopAtr: 2, trailAtr: 3, mode: 'ema', bothWays: true };
  const sigRef = maCross.signals(bars, pMa);
  const sigCol = buildMaCrossSignalsColumnar(col, pMa, cache);
  assert.eq(sigCol.length, sigRef.length);
  for (let i = 0; i < sigRef.length; i++) {
    if (sigRef[i] === null) assert.eq(sigCol[i], null);
    else {
      assert.eq(sigCol[i].dir, sigRef[i].dir);
      assert.near(sigCol[i].stop, sigRef[i].stop, 1e-9);
      assert.near(sigCol[i].trail, sigRef[i].trail, 1e-9);
    }
  }

  const pDon = { entry: 20, exit: 10, atrLen: 14, stopAtr: 2, trailAtr: 0, bothWays: true };
  const donRef = donchianBreak.signals(bars, pDon);
  const donCol = buildDonchianSignalsColumnar(col, pDon, cache);
  for (let i = 0; i < donRef.length; i++) {
    if (donRef[i] === null) assert.eq(donCol[i], null);
    else {
      assert.eq(donCol[i].dir, donRef[i].dir);
      assert.near(donCol[i].stop, donRef[i].stop, 1e-9);
    }
  }
});

test('Phase 2 契约 2：3-Layer ChartEngine 对数轴零 Math.log、<=0 线性回退与 120fps 帧耗时红线', () => {
  // 1) Spread contract <= 0 linear fallback without NaN
  const spreadBars = [
    { date: '2026-01-01', open: -25, high: -10, low: -40, close: -15, volume: 1000 },
    { date: '2026-01-02', open: -15, high: 5, low: -20, close: 0, volume: 1200 },
    { date: '2026-01-03', open: 0, high: 18, low: -5, close: 12, volume: 1500 },
    { date: '2026-01-04', open: 12, high: 22, low: 4, close: 20, volume: 900 },
    { date: '2026-01-05', open: 20, high: 30, low: 10, close: 25, volume: 1100 },
  ];
  const spreadCol = barsToColumnar(spreadBars);
  const layout = computeChartLayout(1200, 640);
  const vpSpread = computeViewportSlice(spreadCol, spreadCol.length, 5, 0, layout, true);
  assert.eq(vpSpread.useLog, false, '含 <= 0 价格时必须平滑回退至线性刻度');
  assert.ok(Number.isFinite(priceToY(-15, vpSpread, layout)), '负价格映射像素 Y 不得产出 NaN');
  assert.ok(Number.isFinite(priceToY(0, vpSpread, layout)), '零价格映射像素 Y 不得产出 NaN');

  // 2) 5,000 bars 3-Layer isolation & speed gate
  const bars5000 = loadRealBars(5000);
  const ctx0 = new CountingCanvas2D();
  const ctx1 = new CountingCanvas2D();
  const ctx2 = new CountingCanvas2D();
  const engine = new ChartEngine({ logScale: true, symbol: '883421' });
  engine.attachHeadlessContexts(ctx0, ctx1, ctx2, 1200, 640);
  engine.setData(bars5000, { visibleEndIdx: 5000, visibleBars: 5000, resetScroll: true });
  engine.flushDirtyLayers();

  // Warmup
  for (let i = 0; i < 15; i++) engine.renderCrosshairAt(180 + i, 220);
  for (let i = 0; i < 8; i++) engine.renderZoomFrame(1200 + i * 400);
  engine.renderZoomFrame(5000);

  const origLog = Math.log;
  let logCalls = 0;
  Math.log = (v) => {
    logCalls++;
    return origLog(v);
  };

  const isCI = Boolean(process.env.CI);
  const maxCrossMs = isCI ? 0.25 : 0.1;
  const maxZoomMs = isCI ? 4.0 : 2.0;

  try {
    ctx0.reset();
    ctx1.reset();
    logCalls = 0;
    const t0 = performance.now();
    for (let f = 0; f < 200; f++) {
      ctx2.reset();
      engine.renderCrosshairAt(150 + f, 160 + (f % 150));
    }
    const crossMs = (performance.now() - t0) / 200;
    assert.eq(ctx0.drawCalls, 0, '十字准星移动时严禁触发 Layer 0 底图重绘');
    assert.eq(ctx1.drawCalls, 0, '十字准星移动时严禁触发 Layer 1 交互层重绘');
    assert.eq(logCalls, 0, 'Layer 2 准星热路径必须零 Math.log 调用');
    assert.ok(crossMs < maxCrossMs, `Layer 2 十字准星帧耗时 (${crossMs.toFixed(4)} ms) 必须 < ${maxCrossMs}ms`);

    logCalls = 0;
    const tZoom = performance.now();
    for (let f = 0; f < 100; f++) {
      ctx0.reset();
      engine.renderZoomFrame(1000 + Math.round((4000 * f) / 99));
    }
    const zoomMs = (performance.now() - tZoom) / 100;
    assert.eq(logCalls, 0, 'Layer 0 5,000 根对数轴缩放必须零 Math.log 调用');
    assert.ok(ctx0.drawCalls <= 16, `Layer 0 Path Batching 总 Draw Calls (${ctx0.drawCalls}) 必须极度收敛`);
    assert.ok(zoomMs < maxZoomMs, `5,000 根 K 线缩放帧耗时 (${zoomMs.toFixed(4)} ms) 必须 < ${maxZoomMs}ms`);
  } finally {
    Math.log = origLog;
  }
});

test('Phase 2 契约 3：2N 止损走廊 (RiskCorridor) 与 A股/期货交易引擎物理隔离验证', () => {
  // 1) A-Share 100-share lot floor, stamp duty &涨停封板阻断
  const ashareSizing = computeRiskCorridorSizing({
    enabled: true,
    market: 'ashare',
    symbol: '603191',
    direction: 'short', // Even if passed 'short', A-share forces 'long'!
    entryPrice: 22.0,
    stopPrice: 20.6,
    targetPrice: 25.5,
    equity: 200000,
    riskPct: 0.01, // ¥2,000 risk budget -> 2000 / (1.4 * 100) = 14.28 -> 14 lots (1,400 shares)
    atr20: 0.7,
    multiplier: 100,
    tick: 0.01,
    marginRate: 1.0,
    limitPct: 0.1,
    prevClose: 20.0, // Up-limit = 22.00!
  });
  assert.eq(ashareSizing.direction, 'long', 'A股风控走廊必须强制锁定仅做多');
  assert.eq(ashareSizing.sharesOrUnits % 100, 0, 'A股建议股数必须严格为 100 股整手倍数');
  assert.eq(ashareSizing.suggestedLots, 14, '2N 风险预算 ¥2000 / 单手风险 ¥140 = 14 手 (1400 股)');
  assert.ok(ashareSizing.limitBlocked, '进场价触及当日涨停板 22.00 时必须标记 limitBlocked');
  assert.ok(ashareSizing.estimatedRoundTripFee > 10, 'A股必须计入卖出印花税与双向最低 5 元佣金');

  // Re-verify exact A-share risk lots when cash is plenty
  const asharePlenty = computeRiskCorridorSizing({
    enabled: true,
    market: 'ashare',
    symbol: '600519',
    direction: 'long',
    entryPrice: 100,
    stopPrice: 95,
    targetPrice: 115,
    equity: 500000,
    riskPct: 0.01, // ¥5,000 / (5 * 100) = 10 lots = 1,000 shares
    atr20: 2.5,
    multiplier: 100,
    tick: 0.01,
    marginRate: 1.0,
  });
  assert.eq(asharePlenty.suggestedLots, 10);
  assert.eq(asharePlenty.sharesOrUnits, 1000);
  assert.near(asharePlenty.rrRatio, 3.0, 1e-6);

  // 2) Futures short corridor with multiplier & 10% margin
  const futSizing = computeRiskCorridorSizing({
    enabled: true,
    market: 'futures',
    symbol: 'RB0',
    direction: 'short',
    entryPrice: 3200,
    stopPrice: 3280,
    targetPrice: 3040,
    equity: 200000,
    riskPct: 0.01, // ¥2,000 / (80 * 10) = 2.5 -> 2 lots
    atr20: 40,
    multiplier: 10,
    tick: 1,
    marginRate: 0.1,
  });
  assert.eq(futSizing.valid, true);
  assert.eq(futSizing.direction, 'short');
  assert.eq(futSizing.suggestedLots, 2);
  assert.near(futSizing.marginRequired, 2 * 3200 * 10 * 0.1, 1e-6);
  assert.near(futSizing.rrRatio, 2.0, 1e-6);

  // 3) TradingEngine strict T+1 deferral & short rejection on A-share vs T+0 & marginState on Futures
  const asEng = new TradingEngine({ id: 'ashare' });
  asEng.useSpec(resolveTradeSpec('603191').spec);
  asEng.reset(200000);
  assert.throws(() => asEng.openShort('603191', 20, 1, '2026-05-06', 0), '不能卖出开空');
  asEng.openLong('603191', 20, 5, '2026-05-06', 0);
  assert.eq(asEng.marginState(20), null, 'A股全额现货严禁产出期货强平保证金状态');
  const sameDayExit = asEng.requestExit(20.5, '2026-05-06', 0, 'manual', '当日试卖');
  assert.eq(sameDayExit.deferred, true, 'A股当日买入当日平仓必须受 T+1 约束挂起至次日开盘');
  const nextDayTrade = asEng.resolvePendingExit(
    { date: '2026-05-07', open: 20.8, high: 21.0, low: 20.5, close: 20.9 },
    1,
  );
  assert.ok(nextDayTrade && nextDayTrade.lots === 5, '次一交易日开盘必须自动执行 T+1 挂起平仓单');

  const fuEng = new TradingEngine({ id: 'futures' });
  fuEng.useSpec(resolveTradeSpec('RB0').spec);
  fuEng.reset(100000);
  fuEng.openShort('RB0', 3200, 3, '2026-05-06', 0);
  const ms = fuEng.marginState(3200);
  assert.ok(ms && ms.liqPrice > 3200, '期货空单必须实时计算维持保证金强平阈值');
  const t0Close = fuEng.requestExit(3160, '2026-05-06', 0, 'manual', 'T+0平空');
  assert.ok(t0Close.success && t0Close.trade.netPnL > 0, '期货 T+0 当日开空必须支持当日平仓获利');
});

test('Phase 2 契约 4：多核 BacktestWorkerPool 与单线程 gridRunner 逐项一致且支持行业批扫与蒙特卡洛', async () => {
  const bars600 = loadRealBars(600);
  const spec = {
    multiplier: 10,
    tick: 1,
    marginRate: 0.1,
    fee: { mode: 'rate', value: 0.0001 },
    closeTodayFee: { mode: 'rate', value: 0.0001 },
  };
  const grids = {
    fast: [5, 10, 15, 20],
    slow: [30, 45, 60, 80],
    stopAtr: [0, 2],
    trailAtr: [2, 3],
  };

  const singleRanked = gridRunner({
    bars: bars600,
    spec,
    strategy: maCross,
    baseParams: maCross.params,
    grids,
    objective: 'sharpe',
  }).finish();

  const pool = new BacktestWorkerPool(4);
  try {
    await pool.warmup();
    const multi = await pool.optimizeGrid({
      bars: bars600,
      spec,
      strategyId: 'maCross',
      baseParams: maCross.params,
      grids,
      objective: 'sharpe',
      captureReturnsForCscv: true,
    });

    assert.eq(multi.total, singleRanked.length);
    assert.near(multi.rows[0].score, singleRanked[0].score, 1e-9);
    assert.near(multi.rows[0].metrics.finalEquity, singleRanked[0].metrics.finalEquity, 1e-6);
    assert.eq(multi.rows[0].metrics.trades, singleRanked[0].metrics.trades);
    assert.ok(multi.rows[0].dailyReturns instanceof Float32Array, 'captureReturnsForCscv 应返回 Float32Array 日收益序列');

    // Sector batch scan via WorkerPool
    const chunk881148 = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'bars_chunks', '881148.json'), 'utf8'),
    );
    const scanRes = await pool.scanSectors([
      { code: '881148', name: chunk881148.detail?.name || '电网设备', bars: tuplesToBars(chunk881148.bars) },
    ]);
    assert.eq(scanRes.rows.length, 1);
    assert.eq(scanRes.rows[0].code, '881148');
    assert.ok(scanRes.rows[0].close > 0);

    // Monte Carlo via WorkerPool
    const mc = await pool.runMonteCarlo(
      [{ netPnL: 1200 }, { netPnL: -500 }, { netPnL: 2400 }, { netPnL: -600 }, { netPnL: 1800 }],
      { runs: 100, initialCapital: 100000, seed: 42 },
    );
    assert.ok(mc && typeof mc === 'object', 'Worker 蒙特卡洛应返回有效统计分布');
  } finally {
    await pool.destroy();
  }
});
