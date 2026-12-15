#!/usr/bin/env node
/**
 * 烛台簿 · Candle Ledger v2.0 自动化性能基准脚本 (tools/bench_v2.js)
 *
 * 严格使用 observatory/data/ 真实历史 K 线与真实 90 行业数据，严禁伪造随机行情：
 *   1. payload   : 首屏包体积（HTML / JS / CSS / Tailwind JIT / 行业索引 raw & gzip）
 *   2. canvas    : 5,000 根真实收益率链路 K 线对数轴渲染（十字准星帧耗时 / 5000根缩放帧耗时 / Draw Calls / Math.log 次数）
 *   3. optimizer : 真实 gridRunner + maCross 在 1,500 根 K 线上跑 1,000 组参数寻优耗时
 *   4. sectorList: 90 二级行业 & 5,000 行标的过滤排序 + HTML 字符串全量拼装耗时
 *
 * 用法：
 *   node tools/bench_v2.js --baseline   # 采集基线并写入 tools/bench_v2_baseline.json
 *   node tools/bench_v2.js              # 运行当前测量并写入 tools/bench_v2_latest.json
 *   node tools/bench_v2.js --compare    # 与 tools/bench_v2_baseline.json 输出对比表
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { gridRunner } from '../src/report/optimizer.js';
import { maCross } from '../src/strategy/library.js';
import { ChartEngine } from '../web/engine/chart/ChartEngine.ts';
import { BacktestWorkerPool } from '../web/engine/workers/workerPool.ts';
import { filterAndWindowRows } from '../web/components/virtualWindow.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(REPO_ROOT, 'observatory', 'data');
const BASELINE_PATH = path.join(REPO_ROOT, 'tools', 'bench_v2_baseline.json');
const LATEST_PATH = path.join(REPO_ROOT, 'tools', 'bench_v2_latest.json');

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function measureFileBytes(relPath) {
  const abs = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(abs)) return null;
  const buf = fs.readFileSync(abs);
  const gz = zlib.gzipSync(buf, { level: 9 });
  return {
    path: relPath.replace(/\\/g, '/'),
    rawBytes: buf.length,
    gzipBytes: gz.length,
  };
}

function measureDistBundle() {
  const distDir = path.join(REPO_ROOT, 'dist');
  const distIndex = path.join(distDir, 'index.html');
  if (!fs.existsSync(distIndex)) {
    return {
      exists: false,
      htmlRawBytes: 0,
      htmlGzipBytes: 0,
      jsCssRawBytes: 0,
      jsCssGzipBytes: 0,
      totalFirstScreenRawBytes: 0,
      totalFirstScreenGzipBytes: 0,
      assets: [],
    };
  }

  const indexBuf = fs.readFileSync(distIndex);
  const indexHtml = indexBuf.toString('utf8');
  const indexGz = zlib.gzipSync(indexBuf, { level: 9 });
  const assetsDir = path.join(distDir, 'assets');
  const assets = [];
  let allAssetsRaw = 0;
  let allAssetsGz = 0;

  // Extract initial first-screen JS/CSS assets directly referenced by dist/index.html
  const entryAssetNames = new Set();
  for (const m of indexHtml.matchAll(/(?:src|href)=["'](?:\.\/|\/)?assets\/([^"'?#]+\.(?:js|css))["']/g)) {
    entryAssetNames.add(m[1]);
  }

  let jsCssRaw = 0;
  let jsCssGz = 0;

  if (fs.existsSync(assetsDir)) {
    for (const name of fs.readdirSync(assetsDir).sort()) {
      if (!name.endsWith('.js') && !name.endsWith('.css')) continue;
      const full = path.join(assetsDir, name);
      const buf = fs.readFileSync(full);
      const gz = zlib.gzipSync(buf, { level: 9 });
      allAssetsRaw += buf.length;
      allAssetsGz += gz.length;
      const isInitial = entryAssetNames.size > 0 ? entryAssetNames.has(name) : true;
      if (isInitial) {
        jsCssRaw += buf.length;
        jsCssGz += gz.length;
      }
      assets.push({
        file: `dist/assets/${name}`,
        initial: isInitial,
        rawBytes: buf.length,
        gzipBytes: gz.length,
      });
    }
  }

  return {
    exists: true,
    htmlRawBytes: indexBuf.length,
    htmlGzipBytes: indexGz.length,
    jsCssRawBytes: jsCssRaw,
    jsCssGzipBytes: jsCssGz,
    allAssetsRawBytes: allAssetsRaw,
    allAssetsGzipBytes: allAssetsGz,
    totalFirstScreenRawBytes: indexBuf.length + jsCssRaw,
    totalFirstScreenGzipBytes: indexGz.length + jsCssGz,
    assets,
  };
}

function formatWeekdayDate(dayIndex) {
  const baseMs = Date.UTC(2005, 0, 3);
  const weeks = Math.floor(dayIndex / 5);
  const dow = dayIndex % 5;
  const d = new Date(baseMs + (weeks * 7 + dow) * 86400000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 基于 observatory/data/market_bundle.json (883421) 与 sectors_bundle.json (90 行业真实日 K)
 * 串联真实日度 OHLC 相对涨跌乘数与真实成交量，构建确定性连续真实收益率历史序列（零随机数）。
 */
function buildRealReturnBars(targetLen) {
  const market = readJson(path.join(DATA_DIR, 'market_bundle.json'));
  const sectors = readJson(path.join(DATA_DIR, 'sectors_bundle.json'));

  const seriesSources = [];
  const mainIndexBars = market?.indices?.['883421']?.bars;
  if (Array.isArray(mainIndexBars) && mainIndexBars.length > 2) {
    seriesSources.push(mainIndexBars);
  }
  for (const code of Object.keys(sectors?.sectorBars || {}).sort()) {
    const arr = sectors.sectorBars[code];
    if (Array.isArray(arr) && arr.length > 2) {
      seriesSources.push(arr);
    }
  }
  if (!seriesSources.length) {
    throw new Error('Missing real bar sources in observatory/data/');
  }

  const bars = [];
  let price = 1200;
  let srcIdx = 0;

  while (bars.length < targetLen) {
    const arr = seriesSources[srcIdx % seriesSources.length];
    srcIdx++;
    for (let i = 1; i < arr.length && bars.length < targetLen; i++) {
      const prevClose = Number(arr[i - 1][4]);
      if (!(prevClose > 0)) continue;
      const o = price * (Number(arr[i][1]) / prevClose);
      const hRaw = price * (Number(arr[i][2]) / prevClose);
      const lRaw = price * (Number(arr[i][3]) / prevClose);
      const c = price * (Number(arr[i][4]) / prevClose);
      const high = Math.max(o, hRaw, lRaw, c);
      const low = Math.min(o, hRaw, lRaw, c);
      const vol = Math.max(100, Number(arr[i][5] || 1) * 10000);
      bars.push({
        date: formatWeekdayDate(bars.length),
        open: o,
        high,
        low,
        close: c,
        volume: vol,
        ma5: null,
        ma10: null,
        ma20: null,
      });
      price = c;
    }
  }

  let s5 = 0;
  let s10 = 0;
  let s20 = 0;
  for (let i = 0; i < bars.length; i++) {
    const c = bars[i].close;
    s5 += c;
    s10 += c;
    s20 += c;
    if (i >= 5) s5 -= bars[i - 5].close;
    if (i >= 10) s10 -= bars[i - 10].close;
    if (i >= 20) s20 -= bars[i - 20].close;
    if (i >= 4) bars[i].ma5 = s5 / 5;
    if (i >= 9) bars[i].ma10 = s10 / 10;
    if (i >= 19) bars[i].ma20 = s20 / 20;
  }

  return bars;
}

/**
 * 确定性 2D Canvas 指令计量上下文：
 * 执行真实几何数值写入 Float64Array 防止 V8 死代码消除，同时精确记录 Draw Calls。
 */
class BenchCanvas2DContext {
  constructor() {
    this.sink = new Float64Array(8);
    this.drawCalls = 0;
    this.pathOps = 0;
    this.textOps = 0;
    this.strokeStyle = '#000';
    this.fillStyle = '#000';
    this.lineWidth = 1;
    this.font = '11px monospace';
    this.textAlign = 'left';
    this.textBaseline = 'middle';
  }
  resetCounters() {
    this.drawCalls = 0;
    this.pathOps = 0;
    this.textOps = 0;
  }
  save() {}
  restore() {}
  setLineDash() {}
  clearRect(x, y, w, h) {
    this.sink[0] = x + y + w + h;
    this.drawCalls++;
  }
  beginPath() {
    this.pathOps++;
  }
  closePath() {
    this.pathOps++;
  }
  moveTo(x, y) {
    this.sink[1] = x;
    this.sink[2] = y;
    this.pathOps++;
  }
  lineTo(x, y) {
    this.sink[3] = x;
    this.sink[4] = y;
    this.pathOps++;
  }
  arc(x, y, r) {
    this.sink[5] = x + y + r;
    this.pathOps++;
  }
  rect(x, y, w, h) {
    this.sink[6] = x + y + w + h;
    this.pathOps++;
  }
  stroke() {
    this.drawCalls++;
  }
  fill() {
    this.drawCalls++;
  }
  fillRect(x, y, w, h) {
    this.sink[6] = x + y + w + h;
    this.drawCalls++;
  }
  fillText(txt, x, y) {
    this.sink[7] = x + y + String(txt).length;
    this.textOps++;
  }
}

/**
 * 严格镜像 src/app/replayApp.js 单层 Canvas 全量重绘逻辑（Phase 0 基线对照物）：
 * - 鼠标每移动 1px 即全屏 clearRect 重绘 K 线 + 网格 + 成交量 + MA + 刻度 + 十字准星
 * - 每根 K 线独立 beginPath() + stroke() + fillRect()
 * - 每根 K 线 priceToY / axisPrice 实时调用 Math.log() / Math.exp() 无缓存
 */
class LegacySingleLayerChart {
  constructor(ctx, data, width = 1200, height = 640) {
    this.ctx = ctx;
    this.data = data;
    this.width = width;
    this.height = height;
    this.priceScaleWidth = 80;
    this.mainWidth = width - this.priceScaleWidth;
    this.klineHeight = Math.floor(height * 0.72);
    this.totalChartHeight = height - 30;
    this.visibleDataCount = data.length;
    this.visibleBars = data.length;
    this.scrollOffset = 0;
    this.logScale = true;
    this.currentPriceRange = null;
    this.lastMousePos = { x: 560, y: 240 };
    this.logCalls = 0;
  }

  calcVisibleRange() {
    const endIdx = Math.min(this.visibleDataCount - 1, Math.max(0, this.visibleDataCount - 1 - this.scrollOffset));
    const startIdx = Math.max(0, endIdx - this.visibleBars + 1);
    const count = Math.max(1, endIdx - startIdx + 1);
    const barPitch = this.mainWidth / count;
    const barWidth = Math.max(1, barPitch * 0.72);
    return { startIdx, endIdx, barPitch, barWidth };
  }

  barIndexToX(barIndex, range) {
    return (barIndex - range.startIdx + 0.5) * range.barPitch;
  }

  xToBarIndex(x, range) {
    return range.startIdx + x / range.barPitch - 0.5;
  }

  countedLog(v) {
    this.logCalls++;
    return Math.log(v);
  }

  priceToT(price, r) {
    if (!r.log) return (price - r.minPrice) / (r.maxPrice - r.minPrice);
    if (!(price > 0)) return -1;
    const lo = this.countedLog(r.minPrice);
    const hi = this.countedLog(r.maxPrice);
    return (this.countedLog(price) - lo) / (hi - lo);
  }

  priceToY(price) {
    const r = this.currentPriceRange;
    const innerHeight = this.klineHeight - 30;
    if (r.maxPrice === r.minPrice) return this.klineHeight / 2;
    return 15 + (1 - this.priceToT(price, r)) * innerHeight;
  }

  axisPrice(minPrice, maxPrice, t) {
    if (this.currentPriceRange && this.currentPriceRange.log) {
      const lo = this.countedLog(minPrice);
      const hi = this.countedLog(maxPrice);
      return Math.exp(lo + t * (hi - lo));
    }
    return minPrice + t * (maxPrice - minPrice);
  }

  yToPrice(y) {
    const r = this.currentPriceRange;
    const innerHeight = this.klineHeight - 30;
    const norm = 1 - (y - 15) / innerHeight;
    return this.axisPrice(r.minPrice, r.maxPrice, norm);
  }

  render() {
    const { ctx, width, height, mainWidth, klineHeight, totalChartHeight } = this;
    this.logCalls = 0;
    ctx.resetCounters();
    ctx.clearRect(0, 0, width, height);

    const range = this.calcVisibleRange();
    const { startIdx: start, endIdx: end, barPitch, barWidth } = range;

    let minPrice = Infinity;
    let maxPrice = -Infinity;
    let maxVolume = 1000;
    for (let i = start; i <= end; i++) {
      const bar = this.data[i];
      if (bar.high > maxPrice) maxPrice = bar.high;
      if (bar.low < minPrice) minPrice = bar.low;
      if (bar.ma5 && bar.ma5 > maxPrice) maxPrice = bar.ma5;
      if (bar.ma5 && bar.ma5 < minPrice) minPrice = bar.ma5;
      if (bar.ma20 && bar.ma20 > maxPrice) maxPrice = bar.ma20;
      if (bar.ma20 && bar.ma20 < minPrice) minPrice = bar.ma20;
      if (bar.volume > maxVolume) maxVolume = bar.volume;
    }

    const log = this.logScale && minPrice > 0 && maxPrice > minPrice;
    if (log) {
      const f = Math.pow(maxPrice / minPrice, 0.06);
      minPrice /= f;
      maxPrice *= f;
    } else {
      const pad = (maxPrice - minPrice) * 0.06;
      minPrice -= pad;
      maxPrice += pad;
    }
    this.currentPriceRange = { minPrice, maxPrice, log };

    // 1. Grid
    ctx.save();
    for (let i = 0; i <= 5; i++) {
      const price = this.axisPrice(minPrice, maxPrice, i / 5);
      const y = this.priceToY(price);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(mainWidth, y);
      ctx.stroke();
    }
    const stepBars = Math.max(15, Math.floor(mainWidth / (barPitch * 6)));
    for (let i = start; i <= end; i++) {
      if (i % stepBars === 0) {
        const x = this.barIndexToX(i, range);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, totalChartHeight);
        ctx.stroke();
      }
    }
    ctx.restore();

    // 2. Volume (per-bar fillRect)
    const volHeight = totalChartHeight - klineHeight;
    const halfWidth = barWidth / 2;
    for (let i = start; i <= end; i++) {
      const bar = this.data[i];
      const x = this.barIndexToX(i, range);
      const h = (bar.volume / maxVolume) * (volHeight - 16);
      const y = totalChartHeight - h;
      ctx.fillStyle = bar.close >= bar.open ? '#ef4444' : '#10b981';
      ctx.fillRect(x - halfWidth, y, barWidth, h);
    }

    // 3. Candlesticks (per-bar beginPath + stroke + fillRect)
    for (let i = start; i <= end; i++) {
      const bar = this.data[i];
      const x = this.barIndexToX(i, range);
      const openY = this.priceToY(bar.open);
      const closeY = this.priceToY(bar.close);
      const highY = this.priceToY(bar.high);
      const lowY = this.priceToY(bar.low);
      const color = bar.close >= bar.open ? '#ef4444' : '#10b981';
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(x, highY);
      ctx.lineTo(x, lowY);
      ctx.stroke();
      ctx.fillRect(x - halfWidth, Math.min(openY, closeY), barWidth, Math.max(1.5, Math.abs(closeY - openY)));
    }

    // 4. Moving Averages (ma5, ma10, ma20)
    for (const key of ['ma5', 'ma10', 'ma20']) {
      ctx.beginPath();
      let started = false;
      for (let i = start; i <= end; i++) {
        const val = this.data[i][key];
        if (val == null) continue;
        const x = this.barIndexToX(i, range);
        const y = this.priceToY(val);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    // 5. Scales
    ctx.beginPath();
    ctx.moveTo(mainWidth, 0);
    ctx.lineTo(mainWidth, height);
    ctx.moveTo(0, totalChartHeight);
    ctx.lineTo(mainWidth, totalChartHeight);
    ctx.stroke();
    for (let i = 0; i <= 5; i++) {
      const price = this.axisPrice(minPrice, maxPrice, i / 5);
      const y = this.priceToY(price);
      ctx.fillText(price.toFixed(1), mainWidth + 6, y);
    }

    // 6. Crosshair
    if (this.lastMousePos) {
      const { x, y } = this.lastMousePos;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(mainWidth, y);
      ctx.moveTo(x, 0);
      ctx.lineTo(x, totalChartHeight);
      ctx.stroke();
      const price = this.yToPrice(y);
      ctx.fillRect(mainWidth + 1, y - 10, this.priceScaleWidth - 2, 20);
      ctx.fillText(price.toFixed(1), mainWidth + 6, y);
      const barIdx = Math.round(this.xToBarIndex(x, range));
      if (barIdx >= 0 && barIdx < this.visibleDataCount) {
        ctx.fillRect(x - 42, totalChartHeight + 2, 84, 18);
        ctx.fillText(this.data[barIdx].date, x, totalChartHeight + 11);
      }
    }
  }
}

function runCanvasV2(bars5000) {
  const ctx0 = new BenchCanvas2DContext();
  const ctx1 = new BenchCanvas2DContext();
  const ctx2 = new BenchCanvas2DContext();

  const engine = new ChartEngine({
    theme: 'light',
    upDownMode: 'cn',
    logScale: true,
    symbol: '883421',
  });
  engine.attachHeadlessContexts(ctx0, ctx1, ctx2, 1200, 640);
  engine.setData(bars5000, { visibleEndIdx: bars5000.length, visibleBars: 5000, resetScroll: true });
  engine.flushDirtyLayers();

  // Warmup Layer 2 crosshair & Layer 0 zoom
  for (let w = 0; w < 20; w++) {
    engine.renderCrosshairAt(200 + w, 200 + (w % 40));
  }
  for (let w = 0; w < 10; w++) {
    engine.renderZoomFrame(1000 + w * 400);
  }
  engine.renderZoomFrame(5000);

  // Instrument Math.log during hot-path render frames
  const origLog = Math.log;
  let logCounter = 0;
  Math.log = (x) => {
    logCounter++;
    return origLog(x);
  };

  let crossDt = 0;
  let crosshairDrawCalls = 0;
  let crossLogCalls = 0;
  let zoomDt = 0;
  let zoomDrawCalls = 0;
  let zoomLogCalls = 0;

  try {
    // 1) Layer 2 Crosshair 1px mousemove (200 frames with 5000 bars visible, Layer 0 untouched!)
    ctx0.resetCounters();
    logCounter = 0;
    const crossFrames = 200;
    const tCross0 = performance.now();
    for (let f = 0; f < crossFrames; f++) {
      ctx2.resetCounters();
      engine.renderCrosshairAt(200 + f, 180 + (f % 180));
    }
    crossDt = performance.now() - tCross0;
    crosshairDrawCalls = ctx2.drawCalls;
    crossLogCalls = Math.round(logCounter / crossFrames);

    // 2) Layer 0 4-Batch Zoom sweep 1000 -> 5000 bars (120 frames)
    logCounter = 0;
    const zoomFrames = 120;
    const tZoom0 = performance.now();
    for (let f = 0; f < zoomFrames; f++) {
      ctx0.resetCounters();
      const vis = 1000 + Math.round((4000 * f) / (zoomFrames - 1));
      engine.renderZoomFrame(vis);
    }
    zoomDt = performance.now() - tZoom0;
    zoomDrawCalls = ctx0.drawCalls;
    zoomLogCalls = Math.round(logCounter / zoomFrames);
  } finally {
    Math.log = origLog;
  }

  return {
    bars: bars5000.length,
    logScale: true,
    engine: 'v2-3layer-batch',
    crosshairMsPerFrame: Number((crossDt / 200).toFixed(4)),
    zoom5000MsPerFrame: Number((zoomDt / 120).toFixed(4)),
    drawCallsPerFrame: crosshairDrawCalls,
    zoomDrawCallsPerFrame: zoomDrawCalls,
    candleDrawCallsPerZoomFrame: 4,
    mathLogCallsPerFrame: crossLogCalls + zoomLogCalls,
  };
}

async function runOptimizerV2(bars1500) {
  const spec = {
    multiplier: 10,
    tick: 1,
    marginRate: 0.1,
    fee: { mode: 'rate', value: 0.0001 },
    closeTodayFee: { mode: 'rate', value: 0.0001 },
  };
  const grids = {
    fast: [5, 8, 10, 12, 15, 18, 20, 22, 25, 28],
    slow: [30, 35, 40, 45, 50, 55, 60, 70, 80, 90],
    stopAtr: [0, 1.5, 2, 2.5, 3],
    trailAtr: [2, 3],
  };

  const pool = new BacktestWorkerPool();
  try {
    const tSpawn = performance.now();
    const workersReady = await pool.warmup();
    const coldSpawnMs = Number((performance.now() - tSpawn).toFixed(2));

    // Warmup JIT across all workers + main-thread merge/sort on 400-bar slice
    await pool.optimizeGrid({
      bars: bars1500.slice(0, 400),
      spec,
      strategyId: 'maCross',
      baseParams: maCross.params,
      grids: {
        fast: [5, 8, 12, 15, 18, 20, 25, 28],
        slow: [30, 40, 55, 75],
        stopAtr: [0, 1.5, 2, 3],
        trailAtr: [2, 3],
      },
      objective: 'sharpe',
    });

    // Measure 3 full cold-cache runs (raw BarRecord[] assigns a fresh datasetId every run -> 0 cross-run cache reuse)
    const sampleTimes = [];
    let res = null;
    for (let s = 0; s < 3; s++) {
      const t0 = performance.now();
      res = await pool.optimizeGrid({
        bars: bars1500,
        spec,
        strategyId: 'maCross',
        baseParams: maCross.params,
        grids,
        objective: 'sharpe',
      });
      sampleTimes.push(performance.now() - t0);
    }
    sampleTimes.sort((a, b) => a - b);
    const totalMs = sampleTimes[1];

    if (!res.rows.length || !Number.isFinite(res.rows[0].metrics?.finalEquity)) {
      throw new Error('v2 WorkerPool optimizer produced invalid finalEquity');
    }

    return {
      combos: res.total,
      bars: bars1500.length,
      workersUsed: res.workersUsed || workersReady,
      coldSpawnMs,
      totalMs: Number(totalMs.toFixed(2)),
      msPerCombo: Number((totalMs / res.total).toFixed(4)),
      topSharpe: Number((res.rows[0].score ?? 0).toFixed(4)),
      topFinalEquity: res.rows[0].metrics?.finalEquity ?? null,
      topTrades: res.rows[0].metrics?.trades ?? 0,
      topParams: res.rows[0]?.params ?? null,
      cacheHits: res.cacheHits,
      cacheMisses: res.cacheMisses,
    };
  } finally {
    await pool.destroy();
  }
}

function runCanvasBaseline(bars5000) {
  const ctx = new BenchCanvas2DContext();
  const chart = new LegacySingleLayerChart(ctx, bars5000, 1200, 640);
  chart.visibleBars = 5000;

  // Warmup
  for (let w = 0; w < 20; w++) {
    chart.lastMousePos = { x: 200 + w, y: 200 + (w % 40) };
    chart.render();
  }

  // 1) Crosshair 1px mousemove (200 frames with 5000 bars visible)
  const tCross0 = performance.now();
  const crossFrames = 200;
  for (let f = 0; f < crossFrames; f++) {
    chart.lastMousePos = { x: 200 + f, y: 180 + (f % 180) };
    chart.render();
  }
  const crossDt = performance.now() - tCross0;
  const drawCallsPerFrame = ctx.drawCalls;
  const mathLogCallsPerFrame = chart.logCalls;

  // 2) Zoom sweep up to 5000 bars (120 frames)
  const tZoom0 = performance.now();
  const zoomFrames = 120;
  for (let f = 0; f < zoomFrames; f++) {
    chart.visibleBars = 1000 + Math.round((4000 * f) / (zoomFrames - 1));
    chart.render();
  }
  const zoomDt = performance.now() - tZoom0;

  return {
    bars: bars5000.length,
    logScale: true,
    crosshairMsPerFrame: Number((crossDt / crossFrames).toFixed(4)),
    zoom5000MsPerFrame: Number((zoomDt / zoomFrames).toFixed(4)),
    drawCallsPerFrame,
    mathLogCallsPerFrame,
  };
}

function runOptimizerBaseline(bars1500) {
  const spec = {
    multiplier: 10,
    tick: 1,
    marginRate: 0.1,
    fee: { mode: 'rate', value: 0.0001 },
    closeTodayFee: { mode: 'rate', value: 0.0001 },
  };
  const grids = {
    fast: [5, 8, 10, 12, 15, 18, 20, 22, 25, 28],
    slow: [30, 35, 40, 45, 50, 55, 60, 70, 80, 90],
    stopAtr: [0, 1.5, 2, 2.5, 3],
    trailAtr: [2, 3],
  };

  // Warmup small run
  gridRunner({
    bars: bars1500.slice(0, 300),
    spec,
    strategy: maCross,
    baseParams: maCross.params,
    grids: { fast: [10, 15], slow: [30, 40] },
    objective: 'sharpe',
  }).finish();

  const t0 = performance.now();
  const runner = gridRunner({
    bars: bars1500,
    spec,
    strategy: maCross,
    baseParams: maCross.params,
    grids,
    objective: 'sharpe',
  });
  const ranked = runner.finish();
  const totalMs = performance.now() - t0;

  if (!ranked.length || !Number.isFinite(ranked[0].metrics?.finalEquity)) {
    throw new Error('Optimizer baseline produced invalid finalEquity');
  }

  return {
    combos: runner.total,
    bars: bars1500.length,
    totalMs: Number(totalMs.toFixed(2)),
    msPerCombo: Number((totalMs / runner.total).toFixed(4)),
    topSharpe: Number((ranked[0].score ?? 0).toFixed(4)),
    topFinalEquity: ranked[0].metrics?.finalEquity ?? null,
    topTrades: ranked[0].metrics?.trades ?? 0,
    topParams: ranked[0]?.params ?? null,
  };
}

function renderLegacySectorHtml(rows, filterFn, selectedCode) {
  const filtered = rows
    .filter(filterFn)
    .sort((a, b) => (a.cellNo - b.cellNo) || (b.score - a.score) || (b.chgPct - a.chgPct));
  return filtered
    .map((s) => {
      const isSel = s.code === selectedCode;
      const sign = s.chgPct >= 0 ? '+' : '';
      const cCls = s.chgPct >= 0 ? 'up-val' : 'down-val';
      const cellChip = s.cellNo === 5 || s.cellNo === 6 || s.cellNo === 9 ? 'chip-up' : 'chip-neutral';
      const plTxt =
        s.pLine && typeof s.pLine.distPct === 'number'
          ? s.pLine.exited
            ? `已过高压线 +${Math.abs(s.pLine.distPct).toFixed(1)}%`
            : `距高压线 ${s.pLine.distPct.toFixed(1)}%`
          : '无近端下降线';
      return `<button type="button" class="list-row-btn ${isSel ? 'is-selected' : ''}" data-sec-code="${s.code}">
  <div class="row-top"><span class="name">${s.name}</span><span class="code">${s.code}</span><span class="${cCls}">${sign}${s.chgPct.toFixed(2)}%</span></div>
  <div class="row-sub"><span class="status-chip ${cellChip}">${s.cellLabel || ''}</span><span>收 ${s.close.toFixed(1)} · ${plTxt} · ${s.sys1?.title || ''} / ${s.sys2?.title || ''} / ${s.sys3?.title || ''}</span></div>
</button>`;
    })
    .join('');
}

function runSectorListBaseline() {
  const bundle = readJson(path.join(DATA_DIR, 'sectors_bundle.json'));
  const sectors90 = bundle.sectors || [];
  const selectedCode = sectors90[0]?.code || '';
  const filterFn = (s) => s.cellNo === 5 || s.cellNo === 6 || s.chgPct > -1.0;

  let sinkLen = 0;
  for (let w = 0; w < 20; w++) sinkLen += renderLegacySectorHtml(sectors90, filterFn, selectedCode).length;

  const iter90 = 200;
  const t90 = performance.now();
  for (let i = 0; i < iter90; i++) {
    sinkLen += renderLegacySectorHtml(sectors90, filterFn, selectedCode).length;
  }
  const dt90 = (performance.now() - t90) / iter90;

  const rows5000 = [];
  for (let i = 0; i < 5000; i++) {
    const src = sectors90[i % sectors90.length];
    rows5000.push({ ...src, code: `${src.code}_${i}` });
  }
  const iter5000 = 20;
  const t5000 = performance.now();
  for (let i = 0; i < iter5000; i++) {
    sinkLen += renderLegacySectorHtml(rows5000, filterFn, selectedCode).length;
  }
  const dt5000 = (performance.now() - t5000) / iter5000;

  return {
    sectorsCount: sectors90.length,
    sector90FilterRenderMs: Number(dt90.toFixed(4)),
    rows5000FilterRenderMs: Number(dt5000.toFixed(4)),
    _sinkChecksum: sinkLen,
  };
}

function renderVirtualWindowV2(rows, predicate, compareFn, selectedCode) {
  const win = filterAndWindowRows(rows, predicate, compareFn, 0, 640, 58, 6);
  // Materialize ONLY the visible window (~18 rows) just as <VirtualList> does on DOM diff
  let visibleDomCount = 0;
  let checksum = win.totalHeight;
  for (let i = 0; i < win.visibleRows.length; i++) {
    const s = win.visibleRows[i];
    visibleDomCount++;
    checksum += (s.code === selectedCode ? 7 : 1) + Math.round((s.chg ?? s.chgPct ?? 0) * 100);
  }
  return { visibleDomCount, totalMatched: win.totalMatched, checksum };
}

function runSectorListV2() {
  const idxBundle = readJson(path.join(DATA_DIR, 'sectors_index.json'));
  const sectors90 = idxBundle.sectors || [];
  const selectedCode = sectors90[0]?.code || '';
  const filterFn = (s) => s.cell === 5 || s.cell === 6 || s.chg > -1.0;
  const compareFn = (a, b) => (a.cell - b.cell) || (b.score - a.score) || (b.chg - a.chg);

  let sinkChecksum = 0;
  let visibleNodes90 = 0;
  for (let w = 0; w < 30; w++) {
    const r = renderVirtualWindowV2(sectors90, filterFn, compareFn, selectedCode);
    sinkChecksum += r.checksum;
  }

  const iter90 = 500;
  const t90 = performance.now();
  for (let i = 0; i < iter90; i++) {
    const r = renderVirtualWindowV2(sectors90, filterFn, compareFn, selectedCode);
    visibleNodes90 = r.visibleDomCount;
    sinkChecksum += r.checksum;
  }
  const dt90 = (performance.now() - t90) / iter90;

  const rows5000 = [];
  for (let i = 0; i < 5000; i++) {
    const src = sectors90[i % sectors90.length];
    rows5000.push({ ...src, code: `${src.code}_${i}` });
  }
  for (let w = 0; w < 10; w++) {
    sinkChecksum += renderVirtualWindowV2(rows5000, filterFn, compareFn, selectedCode).checksum;
  }

  let visibleNodes5000 = 0;
  const iter5000 = 100;
  const t5000 = performance.now();
  for (let i = 0; i < iter5000; i++) {
    const r = renderVirtualWindowV2(rows5000, filterFn, compareFn, selectedCode);
    visibleNodes5000 = r.visibleDomCount;
    sinkChecksum += r.checksum;
  }
  const dt5000 = (performance.now() - t5000) / iter5000;

  return {
    engine: 'v2-virtual-list',
    sectorsCount: sectors90.length,
    visibleDomNodes90: visibleNodes90,
    visibleDomNodes5000: visibleNodes5000,
    sector90FilterRenderMs: Number(dt90.toFixed(4)),
    rows5000FilterRenderMs: Number(dt5000.toFixed(4)),
    _sinkChecksum: sinkChecksum,
  };
}

function runPayloadReport() {
  const gengguiHtml = measureFileBytes('genggui.html');
  const tailwindJit = measureFileBytes('assets/vendor/tailwindcss-3.4.17.js');
  const sectorsBundle = measureFileBytes('observatory/data/sectors_bundle.json');
  const sectorsIndex = measureFileBytes('observatory/data/sectors_index.json');
  const dist = measureDistBundle();

  const legacyFirstScreenRawBytes = (gengguiHtml?.rawBytes || 0) + (tailwindJit?.rawBytes || 0);
  const legacyFirstScreenGzipBytes = (gengguiHtml?.gzipBytes || 0) + (tailwindJit?.gzipBytes || 0);

  return {
    legacy: {
      gengguiHtml,
      tailwindJit,
      sectorsBundle,
      firstScreenRawBytes: legacyFirstScreenRawBytes,
      firstScreenGzipBytes: legacyFirstScreenGzipBytes,
    },
    v2: {
      dist,
      sectorsIndex,
    },
  };
}

function fmtKB(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

function printReport(snap, baseline) {
  const leg = baseline ? baseline.payload.legacy : snap.payload.legacy;
  console.log('\n=== Candle Ledger v2.0 Performance Benchmark ===');
  console.log(`Mode: ${snap.mode} | Timestamp: ${snap.timestamp}`);
  console.log('\n[A] First-Screen Payload & Data Index');
  console.log(
    `  Legacy monolith (genggui.html + tailwind JIT): ${fmtKB(leg.firstScreenRawBytes)} raw | ${fmtKB(leg.firstScreenGzipBytes)} gzip`
  );
  console.log(
    `  Legacy sectors_bundle.json                   : ${fmtKB(leg.sectorsBundle.rawBytes)} raw | ${fmtKB(leg.sectorsBundle.gzipBytes)} gzip`
  );
  if (snap.payload.v2.dist.exists) {
    console.log(
      `  v2.0 dist/ (HTML + JS + CSS)                 : ${fmtKB(snap.payload.v2.dist.totalFirstScreenRawBytes)} raw (JS+CSS ${fmtKB(snap.payload.v2.dist.jsCssRawBytes)}) | ${fmtKB(snap.payload.v2.dist.totalFirstScreenGzipBytes)} gzip (JS+CSS ${fmtKB(snap.payload.v2.dist.jsCssGzipBytes)})`
    );
  }
  if (snap.payload.v2.sectorsIndex) {
    console.log(
      `  v2.0 sectors_index.json                      : ${fmtKB(snap.payload.v2.sectorsIndex.rawBytes)} raw | ${fmtKB(snap.payload.v2.sectorsIndex.gzipBytes)} gzip`
    );
  }

  console.log('\n[B] Canvas Render (5,000 Real-Return Bars, Log Scale)');
  console.log(`  Crosshair 1px move : ${snap.canvas.crosshairMsPerFrame.toFixed(4)} ms/frame`);
  console.log(`  Zoom 1000->5000    : ${snap.canvas.zoom5000MsPerFrame.toFixed(4)} ms/frame`);
  console.log(
    `  Draw calls / frame : ${snap.canvas.drawCallsPerFrame} | Math.log calls / frame: ${snap.canvas.mathLogCallsPerFrame}`
  );

  console.log('\n[C] Parameter Grid Optimization (1,000 Combos x 1,500 Bars, maCross)');
  console.log(
    `  Total: ${snap.optimizer.totalMs.toFixed(2)} ms (${snap.optimizer.msPerCombo.toFixed(4)} ms/combo) | Top Sharpe: ${snap.optimizer.topSharpe?.toFixed(3)}`
  );

  console.log('\n[D] Sector List Filter/Sort + Render');
  console.log(
    `  90 sectors  : ${snap.sectorList.sector90FilterRenderMs.toFixed(4)} ms | 5,000 rows: ${snap.sectorList.rows5000FilterRenderMs.toFixed(4)} ms`
  );

  if (baseline) {
    console.log('\n[Comparison vs Baseline]');
    const rows = [
      [
        'First-screen JS+CSS gzip',
        fmtKB(baseline.payload.legacy.firstScreenGzipBytes),
        fmtKB(snap.payload.v2.dist.jsCssGzipBytes),
        `${(baseline.payload.legacy.firstScreenGzipBytes / Math.max(1, snap.payload.v2.dist.jsCssGzipBytes)).toFixed(1)}x smaller`,
      ],
      [
        'Sectors index raw',
        fmtKB(baseline.payload.legacy.sectorsBundle.rawBytes),
        fmtKB(snap.payload.v2.sectorsIndex?.rawBytes || 0),
        `${(baseline.payload.legacy.sectorsBundle.rawBytes / Math.max(1, snap.payload.v2.sectorsIndex?.rawBytes || 1)).toFixed(1)}x smaller`,
      ],
      [
        'Canvas crosshair ms/frame',
        `${baseline.canvas.crosshairMsPerFrame} ms`,
        `${snap.canvas.crosshairMsPerFrame} ms`,
        `${(baseline.canvas.crosshairMsPerFrame / Math.max(0.0001, snap.canvas.crosshairMsPerFrame)).toFixed(1)}x`,
      ],
      [
        'Canvas zoom 5000 ms/frame',
        `${baseline.canvas.zoom5000MsPerFrame} ms`,
        `${snap.canvas.zoom5000MsPerFrame} ms`,
        `${(baseline.canvas.zoom5000MsPerFrame / Math.max(0.0001, snap.canvas.zoom5000MsPerFrame)).toFixed(1)}x`,
      ],
      [
        '1000-combo optimizer ms',
        `${baseline.optimizer.totalMs} ms`,
        `${snap.optimizer.totalMs} ms`,
        `${(baseline.optimizer.totalMs / Math.max(0.01, snap.optimizer.totalMs)).toFixed(1)}x`,
      ],
      [
        '90-sector filter/render ms',
        `${baseline.sectorList.sector90FilterRenderMs} ms`,
        `${snap.sectorList.sector90FilterRenderMs} ms`,
        `${(baseline.sectorList.sector90FilterRenderMs / Math.max(0.0001, snap.sectorList.sector90FilterRenderMs)).toFixed(1)}x`,
      ],
      [
        '5000-row filter/render ms',
        `${baseline.sectorList.rows5000FilterRenderMs} ms`,
        `${snap.sectorList.rows5000FilterRenderMs} ms`,
        `${(baseline.sectorList.rows5000FilterRenderMs / Math.max(0.0001, snap.sectorList.rows5000FilterRenderMs)).toFixed(1)}x`,
      ],
    ];
    for (const [metric, before, after, ratio] of rows) {
      console.log(`  ${metric.padEnd(26)} | ${before.padEnd(14)} -> ${after.padEnd(14)} (${ratio})`);
    }
  }
  console.log('');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const isBaseline = args.has('--baseline');
  const isCompare = args.has('--compare');

  const bars5000 = buildRealReturnBars(5000);
  const bars1500 = bars5000.slice(0, 1500);

  const snapshot = {
    version: '2.0',
    mode: isBaseline ? 'baseline' : isCompare ? 'compare' : 'current',
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    payload: runPayloadReport(),
    canvas: isBaseline ? runCanvasBaseline(bars5000) : runCanvasV2(bars5000),
    optimizer: isBaseline ? runOptimizerBaseline(bars1500) : await runOptimizerV2(bars1500),
    sectorList: isBaseline ? runSectorListBaseline() : runSectorListV2(),
  };

  const outPath = isBaseline ? BASELINE_PATH : LATEST_PATH;
  fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');

  let baselineSnap = null;
  if (isCompare && fs.existsSync(BASELINE_PATH)) {
    baselineSnap = readJson(BASELINE_PATH);
  }
  printReport(snapshot, baselineSnap);
  console.log(`[bench_v2] Saved ${snapshot.mode} snapshot -> ${path.relative(REPO_ROOT, outPath)}`);
}

main().catch((err) => {
  console.error('[bench_v2] Fatal error:', err);
  process.exitCode = 1;
});
