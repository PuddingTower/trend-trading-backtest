/**
 * Float64Array 对数刻度缓存与视口裁切器 (web/engine/chart/Scales.ts)
 *
 * 核心设计：
 *   1. 利用 ColumnarBars 预缓存的 logOpen/logHigh/logLow/logClose 直接执行线性乘加 (FMA) 映射至像素 Y，
 *      渲染 5,000 根 K 线时每帧 Math.log() 调用次数为 0；
 *   2. 当视口内出现 <= 0 价格（如价差合约）时自动平滑回退线性坐标，绝不产出 NaN；
 *   3. 统一管理 K 线主视口（上 74%）与成交量副图（下 26%）的像素边界。
 */

import type { ColumnarBars } from '../bridge/columnarBars.ts';

export interface ChartLayoutMetrics {
  width: number;
  height: number;
  priceAxisWidth: number;
  timeAxisHeight: number;
  mainWidth: number;
  klineTop: number;
  klineBottom: number;
  klineInnerTop: number;
  klineInnerHeight: number;
  volumeTop: number;
  volumeBottom: number;
  volumeHeight: number;
}

export interface ViewportSlice {
  startIdx: number;
  endIdx: number;
  count: number;
  barPitch: number;
  barWidth: number;
  minPrice: number;
  maxPrice: number;
  minLog: number;
  maxLog: number;
  invSpan: number;
  maxVolume: number;
  useLog: boolean;
}

export function computeChartLayout(width: number, height: number, priceAxisWidth = 76, timeAxisHeight = 26): ChartLayoutMetrics {
  const safeW = Math.max(200, Math.floor(width));
  const safeH = Math.max(180, Math.floor(height));
  const mainWidth = Math.max(120, safeW - priceAxisWidth);
  const plotHeight = Math.max(140, safeH - timeAxisHeight);
  const klineBottom = Math.floor(plotHeight * 0.74);
  const klineTop = 0;
  const padY = 14;
  const klineInnerTop = klineTop + padY;
  const klineInnerHeight = Math.max(40, klineBottom - klineTop - padY * 2);
  const volumeTop = klineBottom + 6;
  const volumeBottom = plotHeight;
  const volumeHeight = Math.max(24, volumeBottom - volumeTop - 4);

  return {
    width: safeW,
    height: safeH,
    priceAxisWidth,
    timeAxisHeight,
    mainWidth,
    klineTop,
    klineBottom,
    klineInnerTop,
    klineInnerHeight,
    volumeTop,
    volumeBottom,
    volumeHeight,
  };
}

export function computeViewportSlice(
  col: ColumnarBars,
  visibleEndIdx: number,
  visibleCount: number,
  scrollOffset: number,
  layout: ChartLayoutMetrics,
  preferLogScale = true,
  extraPrices?: readonly number[],
): ViewportSlice {
  const totalVisible = Math.max(1, Math.min(col.length, visibleEndIdx));
  const endIdx = Math.min(totalVisible - 1, Math.max(0, totalVisible - 1 - Math.round(scrollOffset)));
  const spanBars = Math.max(5, Math.min(totalVisible, Math.round(visibleCount)));
  const startIdx = Math.max(0, endIdx - spanBars + 1);
  const count = Math.max(1, endIdx - startIdx + 1);
  const barPitch = layout.mainWidth / count;
  const barWidth = Math.max(1, Math.min(28, barPitch * 0.72));

  let minPrice = Infinity;
  let maxPrice = -Infinity;
  let candleMinPrice = Infinity;
  let candleMaxPrice = -Infinity;
  let minLog = Infinity;
  let maxLog = -Infinity;
  let maxVolume = 1;

  const { high, low, volume, logHigh, logLow, ma5, ma20, logMa5, logMa20, allPositive } = col;

  for (let i = startIdx; i <= endIdx; i++) {
    const hi = high[i];
    const lo = low[i];
    if (hi > maxPrice) maxPrice = hi;
    if (lo < minPrice) minPrice = lo;
    if (hi > candleMaxPrice) candleMaxPrice = hi;
    if (lo < candleMinPrice) candleMinPrice = lo;

    const m5 = ma5[i];
    if (!Number.isNaN(m5)) {
      if (m5 > maxPrice) maxPrice = m5;
      if (m5 < minPrice) minPrice = m5;
      if (m5 > candleMaxPrice) candleMaxPrice = m5;
      if (m5 < candleMinPrice) candleMinPrice = m5;
    }
    const m20 = ma20[i];
    if (!Number.isNaN(m20)) {
      if (m20 > maxPrice) maxPrice = m20;
      if (m20 < minPrice) minPrice = m20;
      if (m20 > candleMaxPrice) candleMaxPrice = m20;
      if (m20 < candleMinPrice) candleMinPrice = m20;
    }

    if (allPositive) {
      const lhi = logHigh[i];
      const llo = logLow[i];
      if (lhi > maxLog) maxLog = lhi;
      if (llo < minLog) minLog = llo;
      const lm5 = logMa5[i];
      if (!Number.isNaN(lm5)) {
        if (lm5 > maxLog) maxLog = lm5;
        if (lm5 < minLog) minLog = lm5;
      }
      const lm20 = logMa20[i];
      if (!Number.isNaN(lm20)) {
        if (lm20 > maxLog) maxLog = lm20;
        if (lm20 < minLog) minLog = lm20;
      }
    }

    const v = volume[i];
    if (v > maxVolume) maxVolume = v;
  }

  if (extraPrices && extraPrices.length > 0) {
    for (let i = 0; i < extraPrices.length; i++) {
      const p = extraPrices[i];
      if (Number.isFinite(p) && p > 0) {
        if (p > maxPrice) maxPrice = p;
        if (p < minPrice) minPrice = p;
      }
    }
  }

  if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice)) {
    minPrice = 1;
    maxPrice = 2;
  }
  if (maxPrice === minPrice) {
    const delta = Math.max(0.01, Math.abs(minPrice) * 0.02);
    minPrice -= delta;
    maxPrice += delta;
  }

  const useLog = Boolean(preferLogScale && minPrice > 0 && maxPrice > minPrice);

  if (useLog) {
    // Only call Math.log if MA or extraPrices expanded minPrice/maxPrice beyond visible candle bounds
    const rawMinLog = allPositive && minPrice === candleMinPrice ? minLog : Math.log(minPrice);
    const rawMaxLog = allPositive && maxPrice === candleMaxPrice ? maxLog : Math.log(maxPrice);
    const loLog = Math.min(rawMinLog, Number.isFinite(minLog) ? minLog : rawMinLog);
    const hiLog = Math.max(rawMaxLog, Number.isFinite(maxLog) ? maxLog : rawMaxLog);
    const padLog = Math.max(1e-6, (hiLog - loLog) * 0.06);
    minLog = loLog - padLog;
    maxLog = hiLog + padLog;
    minPrice = Math.exp(minLog);
    maxPrice = Math.exp(maxLog);
    const invSpan = 1 / Math.max(1e-9, maxLog - minLog);
    return {
      startIdx,
      endIdx,
      count,
      barPitch,
      barWidth,
      minPrice,
      maxPrice,
      minLog,
      maxLog,
      invSpan,
      maxVolume,
      useLog: true,
    };
  }

  const pad = Math.max(1e-6, (maxPrice - minPrice) * 0.06);
  minPrice -= pad;
  maxPrice += pad;
  const invSpan = 1 / Math.max(1e-9, maxPrice - minPrice);

  return {
    startIdx,
    endIdx,
    count,
    barPitch,
    barWidth,
    minPrice,
    maxPrice,
    minLog: 0,
    maxLog: 0,
    invSpan,
    maxVolume,
    useLog: false,
  };
}

export function barIndexToX(barIdx: number, vp: ViewportSlice): number {
  return (barIdx - vp.startIdx + 0.5) * vp.barPitch;
}

export function xToBarIndex(x: number, vp: ViewportSlice): number {
  const raw = Math.floor(x / vp.barPitch) + vp.startIdx;
  return Math.max(vp.startIdx, Math.min(vp.endIdx, raw));
}

/**
 * 零 Math.log 热路径：直接使用预缓存的 logVal 线性映射至像素 Y。
 */
export function cachedLogToY(logVal: number, vp: ViewportSlice, layout: ChartLayoutMetrics): number {
  const t = (logVal - vp.minLog) * vp.invSpan;
  return layout.klineInnerTop + (1 - t) * layout.klineInnerHeight;
}

export function priceToY(price: number, vp: ViewportSlice, layout: ChartLayoutMetrics): number {
  if (vp.useLog) {
    if (!(price > 0)) return layout.klineBottom;
    const t = (Math.log(price) - vp.minLog) * vp.invSpan;
    return layout.klineInnerTop + (1 - t) * layout.klineInnerHeight;
  }
  const t = (price - vp.minPrice) * vp.invSpan;
  return layout.klineInnerTop + (1 - t) * layout.klineInnerHeight;
}

export function yToPrice(y: number, vp: ViewportSlice, layout: ChartLayoutMetrics): number {
  const norm = 1 - (y - layout.klineInnerTop) / layout.klineInnerHeight;
  if (vp.useLog) {
    return Math.exp(vp.minLog + norm * (vp.maxLog - vp.minLog));
  }
  return vp.minPrice + norm * (vp.maxPrice - vp.minPrice);
}

export function axisTickPrice(t: number, vp: ViewportSlice): number {
  if (vp.useLog) {
    return Math.exp(vp.minLog + t * (vp.maxLog - vp.minLog));
  }
  return vp.minPrice + t * (vp.maxPrice - vp.minPrice);
}
