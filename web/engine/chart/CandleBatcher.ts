/**
 * Layer 0 底图批量渲染器 (web/engine/chart/CandleBatcher.ts)
 *
 * 关键性能突破：
 *   1. 按涨跌色合并 Path Batching：无论视口内有 120 根还是 5,000 根 K 线，
 *      全部蜡烛影线与实体仅需 4 次 Draw Call（upWicks stroke / downWicks stroke / upBodies fill / downBodies fill）；
 *   2. 成交量柱同样按涨跌色合并为 2 次 fill() Draw Call；
 *   3. 当单根像素间距 < 0.9px（如 5,000 根 K 线缩进 1,120px 宽画布）时，自动执行像素列级 OHLC 聚合（Pixel-Column Decimation），
 *      在保留 100% 真实最高/最低极值尖峰的前提下消除亚像素冗余路径；
 *   4. 原生支持 MA5/10/20/60 均线带、Volume Profile 筹码剖面、Supertrend、Pivot 关键位及三系统几何划线（对数左包高压线 pLine / 20 日水平箱体 box20 / B1·B2·PRE_B·S 信号点）。
 */

import { formatPrice } from '../../utils/format.ts';
import type { ColumnarBars } from '../bridge/columnarBars.ts';
import {
  axisTickPrice,
  barIndexToX,
  cachedLogToY,
  priceToY,
  type ChartLayoutMetrics,
  type ViewportSlice,
} from './Scales.ts';

export interface ChartThemePalette {
  bgSurface: string;
  bgPanel: string;
  gridLine: string;
  axisBorder: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  up: string;
  upSoft: string;
  down: string;
  downSoft: string;
  warn: string;
  ma5: string;
  ma10: string;
  ma20: string;
  ma60: string;
}

export const STRIPE_LIGHT_PALETTE: ChartThemePalette = {
  bgSurface: '#FFFFFF',
  bgPanel: '#F2F3F7',
  gridLine: 'rgba(15, 23, 42, 0.06)',
  axisBorder: 'rgba(15, 23, 42, 0.12)',
  textPrimary: '#141416',
  textSecondary: '#505058',
  textMuted: '#8C8C96',
  accent: '#635BFF',
  up: '#C81E28',
  upSoft: 'rgba(200, 30, 40, 0.20)',
  down: '#167A40',
  downSoft: 'rgba(22, 122, 64, 0.20)',
  warn: '#B45309',
  ma5: '#635BFF',
  ma10: '#D97706',
  ma20: '#0891B2',
  ma60: '#7C3AED',
};

export const NIGHT_DARK_PALETTE: ChartThemePalette = {
  bgSurface: '#161A22',
  bgPanel: '#1E232E',
  gridLine: 'rgba(255, 255, 255, 0.06)',
  axisBorder: 'rgba(255, 255, 255, 0.14)',
  textPrimary: '#F0F2F5',
  textSecondary: '#A4AEBE',
  textMuted: '#6F7A8C',
  accent: '#7C74FF',
  up: '#F16359',
  upSoft: 'rgba(241, 99, 89, 0.24)',
  down: '#22C55E',
  downSoft: 'rgba(34, 197, 94, 0.24)',
  warn: '#F59E0B',
  ma5: '#7C74FF',
  ma10: '#F59E0B',
  ma20: '#22D3EE',
  ma60: '#C084FC',
};

export function resolveChartPalette(theme: 'light' | 'dark' = 'light', upDownMode: 'cn' | 'intl' = 'cn'): ChartThemePalette {
  const base = theme === 'dark' ? { ...NIGHT_DARK_PALETTE } : { ...STRIPE_LIGHT_PALETTE };
  if (upDownMode === 'intl') {
    const tmp = base.up;
    const tmpSoft = base.upSoft;
    base.up = base.down;
    base.upSoft = base.downSoft;
    base.down = tmp;
    base.downSoft = tmpSoft;
  }
  return base;
}

export interface VolumeProfileOverlay {
  bins: ReadonlyArray<{
    low: number;
    high: number;
    ratio: number;
    isPOC?: boolean;
    inVA?: boolean;
  }>;
  pocPrice?: number;
  vah?: number;
  val?: number;
}

export interface SupertrendPointOverlay {
  value: number;
  trend: 1 | -1;
}

export interface PivotLevelOverlay {
  price: number;
  kind: 'high' | 'low';
  firstIdx: number;
  endIdx: number;
  status: 'active' | 'broken';
  touches: number;
}

export interface ThreeSystemOverlay {
  /** 对数左包下降高压线（支持两点锚定或当前延伸投影价） */
  pLine?: {
    x1Idx?: number;
    y1Price?: number;
    x2Idx?: number;
    y2Price?: number;
    proj?: number;
    exited?: boolean;
    label?: string;
  };
  /** 3.0 Avalon 20 日水平箱体 [low, high] */
  box20?: readonly [number, number];
  /** 关键价位线 */
  keyLevels?: ReadonlyArray<{ type?: string; price: number; label: string }>;
  /** B1 / B2 / PRE_B / S 信号标注 */
  signals?: ReadonlyArray<{ barIdx: number; price: number; kind: 'B1' | 'B2' | 'PRE_B' | 'S'; label: string }>;
}

export interface Layer0RenderOptions {
  symbol?: string;
  showMA?: boolean;
  showMA60?: boolean;
  volumeProfile?: VolumeProfileOverlay | null;
  supertrend?: ReadonlyArray<SupertrendPointOverlay | null> | null;
  pivots?: ReadonlyArray<PivotLevelOverlay> | null;
  threeSystem?: ThreeSystemOverlay | null;
}

export interface Canvas2DLike {
  strokeStyle: string;
  fillStyle: string;
  lineWidth: number;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  save(): void;
  restore(): void;
  setLineDash(segments: number[]): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  rect?(x: number, y: number, w: number, h: number): void;
  arc(x: number, y: number, r: number, startAngle?: number, endAngle?: number): void;
  stroke(): void;
  fill(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
}

function appendRectPath(ctx: Canvas2DLike, x: number, y: number, w: number, h: number): void {
  if (typeof ctx.rect === 'function') {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);
  ctx.closePath();
}

function fastBarY(
  price: number,
  logVal: number,
  useFastLog: boolean,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
): number {
  if (useFastLog) {
    return cachedLogToY(logVal, vp, layout);
  }
  return priceToY(price, vp, layout);
}

/**
 * 渲染 Layer 0 底图（网格 + 叠加背景带 + 批量成交量 + 4-Batch 蜡烛线 + 均线 + 三系统划线 + 坐标轴）。
 */
export function renderBaseLayer0(
  ctx: Canvas2DLike,
  col: ColumnarBars,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  palette: ChartThemePalette,
  opts: Layer0RenderOptions = {},
): { candleDrawCalls: number } {
  ctx.clearRect(0, 0, layout.width, layout.height);

  const { startIdx, endIdx, barPitch, barWidth } = vp;
  const halfW = barWidth * 0.5;
  const useFastLog = vp.useLog && col.allPositive;

  // 1. Batched Hairline Grid (1 single stroke call!)
  ctx.save();
  ctx.strokeStyle = palette.gridLine;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let t = 0; t <= 5; t++) {
    const u = t / 5;
    const y = layout.klineInnerTop + (1 - u) * layout.klineInnerHeight;
    ctx.moveTo(0, y);
    ctx.lineTo(layout.mainWidth, y);
  }
  const maxDateTicks = Math.max(2, Math.floor(layout.mainWidth / 96));
  const visibleCount = Math.max(1, endIdx - startIdx + 1);
  const timeStep = Math.max(6, Math.ceil(visibleCount / maxDateTicks));
  const firstTick = Math.ceil(startIdx / timeStep) * timeStep;
  for (let i = firstTick; i <= endIdx; i += timeStep) {
    const x = barIndexToX(i, vp);
    ctx.moveTo(x, 0);
    ctx.lineTo(x, layout.volumeBottom);
  }
  ctx.stroke();
  ctx.restore();

  // 2. Optional 3-System 20-Day Box & Volume Profile Background
  if (opts.threeSystem?.box20) {
    const [boxLo, boxHi] = opts.threeSystem.box20;
    if (boxHi > boxLo && boxLo > 0) {
      const yHi = priceToY(boxHi, vp, layout);
      const yLo = priceToY(boxLo, vp, layout);
      const boxStart = Math.max(startIdx, endIdx - 20);
      const x0 = Math.max(0, barIndexToX(boxStart, vp) - halfW);
      const x1 = Math.min(layout.mainWidth, barIndexToX(endIdx, vp) + halfW + 8);
      ctx.save();
      ctx.fillStyle = 'rgba(99, 91, 255, 0.06)';
      ctx.fillRect(x0, yHi, Math.max(4, x1 - x0), Math.max(2, yLo - yHi));
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x0, yHi);
      ctx.lineTo(x1, yHi);
      ctx.moveTo(x0, yLo);
      ctx.lineTo(x1, yLo);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
  }

  if (opts.volumeProfile && opts.volumeProfile.bins.length > 0) {
    const maxBarPx = Math.min(140, layout.mainWidth * 0.22);
    ctx.save();
    ctx.fillStyle = 'rgba(99, 91, 255, 0.13)';
    ctx.beginPath();
    for (const bin of opts.volumeProfile.bins) {
      if (bin.isPOC) continue;
      const yTop = priceToY(bin.high, vp, layout);
      const yBot = priceToY(bin.low, vp, layout);
      const w = Math.max(1, bin.ratio * maxBarPx);
      appendRectPath(ctx, layout.mainWidth - w, yTop, w, Math.max(1, yBot - yTop - 0.5));
    }
    ctx.fill();

    const pocBin = opts.volumeProfile.bins.find((b) => b.isPOC);
    if (pocBin) {
      const yTop = priceToY(pocBin.high, vp, layout);
      const yBot = priceToY(pocBin.low, vp, layout);
      const w = Math.max(2, pocBin.ratio * maxBarPx);
      ctx.fillStyle = palette.warn;
      ctx.fillRect(layout.mainWidth - w, yTop, w, Math.max(1.5, yBot - yTop));
    }
    ctx.restore();
  }

  // 3. Volume Bars (2 batched fill calls: up-volume & down-volume) & 4-Batch Candlesticks
  const { open, high, low, close, volume, logOpen, logHigh, logLow, logClose } = col;
  const volBaseY = layout.volumeBottom;
  const volScale = layout.volumeHeight / Math.max(1, vp.maxVolume);

  // Pixel-column coalescing when > ~1,300 bars fit into mainWidth (barPitch < 0.85px)
  const stride = barPitch < 0.85 ? Math.max(2, Math.floor(1 / barPitch)) : 1;

  // 3a) Batched Volume (2 draw calls)
  ctx.fillStyle = palette.upSoft;
  ctx.beginPath();
  for (let i = startIdx; i <= endIdx; i += stride) {
    const blockEnd = Math.min(endIdx, i + stride - 1);
    const o = open[i];
    const c = close[blockEnd];
    if (c < o) continue;
    let vMax = volume[i];
    for (let j = i + 1; j <= blockEnd; j++) if (volume[j] > vMax) vMax = volume[j];
    const x = barIndexToX((i + blockEnd) * 0.5, vp);
    const w = Math.max(1, barWidth * stride);
    const h = Math.max(1, vMax * volScale);
    appendRectPath(ctx, x - w * 0.5, volBaseY - h, w, h);
  }
  ctx.fill();

  ctx.fillStyle = palette.downSoft;
  ctx.beginPath();
  for (let i = startIdx; i <= endIdx; i += stride) {
    const blockEnd = Math.min(endIdx, i + stride - 1);
    const o = open[i];
    const c = close[blockEnd];
    if (c >= o) continue;
    let vMax = volume[i];
    for (let j = i + 1; j <= blockEnd; j++) if (volume[j] > vMax) vMax = volume[j];
    const x = barIndexToX((i + blockEnd) * 0.5, vp);
    const w = Math.max(1, barWidth * stride);
    const h = Math.max(1, vMax * volScale);
    appendRectPath(ctx, x - w * 0.5, volBaseY - h, w, h);
  }
  ctx.fill();

  // 3b) 4-Batch Candlesticks: Up-Wicks, Down-Wicks, Up-Bodies, Down-Bodies (4 Draw Calls total!)
  ctx.lineWidth = 1;

  // Call 1: Up Wicks
  ctx.strokeStyle = palette.up;
  ctx.beginPath();
  for (let i = startIdx; i <= endIdx; i += stride) {
    const blockEnd = Math.min(endIdx, i + stride - 1);
    const o = open[i];
    const c = close[blockEnd];
    if (c < o) continue;
    let hiIdx = i;
    let loIdx = i;
    for (let j = i + 1; j <= blockEnd; j++) {
      if (high[j] > high[hiIdx]) hiIdx = j;
      if (low[j] < low[loIdx]) loIdx = j;
    }
    const x = barIndexToX((i + blockEnd) * 0.5, vp);
    const hiY = fastBarY(high[hiIdx], logHigh[hiIdx], useFastLog, vp, layout);
    const loY = fastBarY(low[loIdx], logLow[loIdx], useFastLog, vp, layout);
    ctx.moveTo(x, hiY);
    ctx.lineTo(x, loY);
  }
  ctx.stroke();

  // Call 2: Down Wicks
  ctx.strokeStyle = palette.down;
  ctx.beginPath();
  for (let i = startIdx; i <= endIdx; i += stride) {
    const blockEnd = Math.min(endIdx, i + stride - 1);
    const o = open[i];
    const c = close[blockEnd];
    if (c >= o) continue;
    let hiIdx = i;
    let loIdx = i;
    for (let j = i + 1; j <= blockEnd; j++) {
      if (high[j] > high[hiIdx]) hiIdx = j;
      if (low[j] < low[loIdx]) loIdx = j;
    }
    const x = barIndexToX((i + blockEnd) * 0.5, vp);
    const hiY = fastBarY(high[hiIdx], logHigh[hiIdx], useFastLog, vp, layout);
    const loY = fastBarY(low[loIdx], logLow[loIdx], useFastLog, vp, layout);
    ctx.moveTo(x, hiY);
    ctx.lineTo(x, loY);
  }
  ctx.stroke();

  // Call 3: Up Bodies
  ctx.fillStyle = palette.up;
  ctx.beginPath();
  for (let i = startIdx; i <= endIdx; i += stride) {
    const blockEnd = Math.min(endIdx, i + stride - 1);
    const o = open[i];
    const c = close[blockEnd];
    if (c < o) continue;
    const x = barIndexToX((i + blockEnd) * 0.5, vp);
    const w = Math.max(1, barWidth * stride);
    const oY = fastBarY(o, logOpen[i], useFastLog, vp, layout);
    const cY = fastBarY(c, logClose[blockEnd], useFastLog, vp, layout);
    const topY = cY < oY ? cY : oY;
    const bodyH = Math.max(1.2, Math.abs(cY - oY));
    appendRectPath(ctx, x - w * 0.5, topY, w, bodyH);
  }
  ctx.fill();

  // Call 4: Down Bodies
  ctx.fillStyle = palette.down;
  ctx.beginPath();
  for (let i = startIdx; i <= endIdx; i += stride) {
    const blockEnd = Math.min(endIdx, i + stride - 1);
    const o = open[i];
    const c = close[blockEnd];
    if (c >= o) continue;
    const x = barIndexToX((i + blockEnd) * 0.5, vp);
    const w = Math.max(1, barWidth * stride);
    const oY = fastBarY(o, logOpen[i], useFastLog, vp, layout);
    const cY = fastBarY(c, logClose[blockEnd], useFastLog, vp, layout);
    const topY = cY < oY ? cY : oY;
    const bodyH = Math.max(1.2, Math.abs(cY - oY));
    appendRectPath(ctx, x - w * 0.5, topY, w, bodyH);
  }
  ctx.fill();

  // 4. Moving Averages (MA5, MA10, MA20, optional MA60) — 1 stroke per line, 0 Math.log via logMa*
  if (opts.showMA !== false) {
    const maSpecs: Array<{ series: Float64Array; logSeries: Float64Array; color: string }> = [
      { series: col.ma5, logSeries: col.logMa5, color: palette.ma5 },
      { series: col.ma10, logSeries: col.logMa10, color: palette.ma10 },
      { series: col.ma20, logSeries: col.logMa20, color: palette.ma20 },
    ];
    if (opts.showMA60) {
      maSpecs.push({ series: col.ma60, logSeries: col.logMa60, color: palette.ma60 });
    }
    ctx.lineWidth = 1.25;
    for (const spec of maSpecs) {
      ctx.strokeStyle = spec.color;
      ctx.beginPath();
      let started = false;
      for (let i = startIdx; i <= endIdx; i += stride) {
        const val = spec.series[i];
        if (Number.isNaN(val) || val <= 0) continue;
        const x = barIndexToX(i, vp);
        const y = useFastLog ? cachedLogToY(spec.logSeries[i], vp, layout) : priceToY(val, vp, layout);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      if (started) ctx.stroke();
    }
  }

  // 5. Optional Supertrend Overlay
  if (opts.supertrend && opts.supertrend.length === col.length) {
    ctx.lineWidth = 1.5;
    for (const dir of [1, -1] as const) {
      ctx.strokeStyle = dir === 1 ? palette.up : palette.down;
      ctx.beginPath();
      let penDown = false;
      for (let i = startIdx; i <= endIdx; i++) {
        const pt = opts.supertrend[i];
        if (!pt || pt.trend !== dir) {
          penDown = false;
          continue;
        }
        const x = barIndexToX(i, vp);
        const y = priceToY(pt.value, vp, layout);
        if (!penDown) {
          ctx.moveTo(x, y);
          penDown = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }
  }

  // 6. Optional Pivot Key Levels
  if (opts.pivots && opts.pivots.length > 0) {
    ctx.save();
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    for (const pv of opts.pivots.slice(0, 6)) {
      if (pv.endIdx < startIdx || pv.firstIdx > endIdx) continue;
      const x0 = barIndexToX(Math.max(startIdx, pv.firstIdx), vp);
      const x1 = barIndexToX(Math.min(endIdx, pv.endIdx), vp);
      const y = priceToY(pv.price, vp, layout);
      ctx.strokeStyle = pv.kind === 'high' ? palette.up : palette.down;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  // 7. Optional 3-System Geometric High-Pressure Line (pLine) & Signal Markers
  if (opts.threeSystem?.pLine) {
    const pl = opts.threeSystem.pLine;
    ctx.save();
    ctx.strokeStyle = pl.exited ? palette.up : palette.warn;
    ctx.lineWidth = 1.6;
    if (
      typeof pl.x1Idx === 'number' &&
      typeof pl.y1Price === 'number' &&
      typeof pl.x2Idx === 'number' &&
      typeof pl.y2Price === 'number'
    ) {
      const x1 = barIndexToX(pl.x1Idx, vp);
      const y1 = priceToY(pl.y1Price, vp, layout);
      const x2 = barIndexToX(pl.x2Idx, vp);
      const y2 = priceToY(pl.y2Price, vp, layout);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    } else if (typeof pl.proj === 'number' && pl.proj > 0) {
      // Draw descending high-pressure line from local peak in visible window to current projected pLine value
      let peakIdx = startIdx;
      for (let i = startIdx; i <= Math.max(startIdx, endIdx - 5); i++) {
        if (high[i] > high[peakIdx]) peakIdx = i;
      }
      const x1 = barIndexToX(peakIdx, vp);
      const y1 = priceToY(high[peakIdx], vp, layout);
      const x2 = barIndexToX(endIdx, vp);
      const y2 = priceToY(pl.proj, vp, layout);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.fillStyle = pl.exited ? palette.up : palette.warn;
      ctx.font = '11px monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(
        `${pl.label || '对数高压线'} ${formatPrice(pl.proj, opts.symbol)}`,
        Math.min(layout.mainWidth - 6, x2),
        Math.max(14, y2 - 4),
      );
    }
    ctx.restore();
  }

  if (opts.threeSystem?.keyLevels && opts.threeSystem.keyLevels.length > 0) {
    ctx.save();
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.font = '10.5px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    const drawnLabelYs: number[] = [];
    for (const kl of opts.threeSystem.keyLevels.slice(0, 4)) {
      if (!(kl.price > 0)) continue;
      const y = priceToY(kl.price, vp, layout);
      if (y < layout.klineTop || y > layout.klineBottom) continue;
      ctx.strokeStyle = palette.textMuted;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(layout.mainWidth, y);
      ctx.stroke();
      const labelY = Math.max(12, y - 2);
      if (!drawnLabelYs.some((py) => Math.abs(py - labelY) < 13)) {
        drawnLabelYs.push(labelY);
        ctx.fillStyle = palette.textSecondary;
        ctx.fillText(`${kl.label} ${formatPrice(kl.price, opts.symbol)}`, 8, labelY);
      }
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  if (opts.threeSystem?.signals && opts.threeSystem.signals.length > 0) {
    ctx.save();
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const sig of opts.threeSystem.signals) {
      if (sig.barIdx < startIdx || sig.barIdx > endIdx) continue;
      const x = barIndexToX(sig.barIdx, vp);
      const isSell = sig.kind === 'S';
      const y = isSell
        ? priceToY(high[sig.barIdx], vp, layout) - 14
        : priceToY(low[sig.barIdx], vp, layout) + 14;
      const bg = isSell ? palette.down : sig.kind === 'PRE_B' ? palette.warn : palette.up;
      ctx.fillStyle = bg;
      ctx.fillRect(x - 18, y - 8, 36, 16);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(sig.label || sig.kind, x, y);
    }
    ctx.restore();
  }

  // 8. Axes Border & Labels
  ctx.strokeStyle = palette.axisBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(layout.mainWidth, 0);
  ctx.lineTo(layout.mainWidth, layout.height);
  ctx.moveTo(0, layout.klineBottom);
  ctx.lineTo(layout.mainWidth, layout.klineBottom);
  ctx.moveTo(0, layout.volumeBottom);
  ctx.lineTo(layout.width, layout.volumeBottom);
  ctx.stroke();

  ctx.fillStyle = palette.textMuted;
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let t = 0; t <= 5; t++) {
    const u = t / 5;
    const px = axisTickPrice(u, vp);
    const y = layout.klineInnerTop + (1 - u) * layout.klineInnerHeight;
    ctx.fillText(formatPrice(px, opts.symbol), layout.mainWidth + 6, y);
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const dateY = layout.volumeBottom + layout.timeAxisHeight * 0.5;
  for (let i = firstTick; i <= endIdx; i += timeStep) {
    const x = barIndexToX(i, vp);
    if (x > 36 && x < layout.mainWidth - 36) {
      ctx.fillText(col.dates[i]?.slice(0, 10) || '', x, dateY);
    }
  }

  return { candleDrawCalls: 4 };
}
