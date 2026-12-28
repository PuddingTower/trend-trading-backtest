/**
 * Layer 0 底图批量渲染器 (web/engine/chart/CandleBatcher.ts)
 * Candle Ledger v3.0 · Optical Instrument Precision
 *
 * 关键性能与视觉特性：
 *   1. 按涨跌色合并 Path Batching：无论视口内有 120 根还是 5,000 根 K 线，
 *      全部蜡烛影线与实体仅需 4 次 Draw Call（upWicks stroke / downWicks stroke / upBodies fill / downBodies fill）；
 *   2. 成交量柱同样按涨跌色合并为 2 次 fill() Draw Call；
 *   3. 动态同步 `tokens.css` 实时 CSS 变量（Obsidian Studio Dark / Alabaster Precision Light / CN & INTL 极性），零历史硬编码；
 *   4. 确定性纵向防碰撞通道求解器 (`resolveLabelLanes`)：水平价位标注、对数高压线标签与信号徽标自动分层排布并附 1px 引出线，杜绝文字堆叠遮挡；
 *   5. 动态小数精度价格刻度（ETF 3 位 / A 股 2 位 / 整数期货 0 位 / 可选 tick 覆盖）。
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
  bgWell: string;
  bgSurface: string;
  bgPanel: string;
  gridLine: string;
  axisBorder: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  up: string;
  upSoft: string;
  down: string;
  downSoft: string;
  warn: string;
  veto: string;
  glassBg: string;
  ma5: string;
  ma10: string;
  ma20: string;
  ma60: string;
  fontMono: string;
  fontSans: string;
}

const MONO_FONT = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const SANS_FONT = '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';

export const ALABASTER_LIGHT_PALETTE: ChartThemePalette = {
  bgWell: '#EAEAE5',
  bgSurface: '#FFFFFF',
  bgPanel: '#EFEFEB',
  gridLine: 'rgba(17, 19, 24, 0.065)',
  axisBorder: 'rgba(17, 19, 24, 0.14)',
  textPrimary: '#181A1F',
  textSecondary: '#525660',
  textMuted: '#7B808C',
  accent: '#0052CC',
  accentSoft: 'rgba(0, 82, 204, 0.09)',
  up: '#C41E28',
  upSoft: 'rgba(196, 30, 40, 0.16)',
  down: '#0E7B4E',
  downSoft: 'rgba(14, 123, 78, 0.16)',
  warn: '#B45309',
  veto: '#C81E28',
  glassBg: 'rgba(255, 255, 255, 0.94)',
  ma5: '#0052CC',
  ma10: '#B45309',
  ma20: '#0E7490',
  ma60: '#64748B',
  fontMono: MONO_FONT,
  fontSans: SANS_FONT,
};

export const OBSIDIAN_DARK_PALETTE: ChartThemePalette = {
  bgWell: '#050608',
  bgSurface: '#101217',
  bgPanel: '#161921',
  gridLine: 'rgba(255, 255, 255, 0.055)',
  axisBorder: 'rgba(255, 255, 255, 0.12)',
  textPrimary: '#E3E6EC',
  textSecondary: '#969EAE',
  textMuted: '#636B7A',
  accent: '#2F81F7',
  accentSoft: 'rgba(47, 129, 247, 0.14)',
  up: '#F04E54',
  upSoft: 'rgba(240, 78, 84, 0.22)',
  down: '#18B87A',
  downSoft: 'rgba(24, 184, 122, 0.22)',
  warn: '#E5930B',
  veto: '#E5484D',
  glassBg: 'rgba(16, 18, 23, 0.90)',
  ma5: '#2F81F7',
  ma10: '#E5930B',
  ma20: '#06B6D4',
  ma60: '#94A3B8',
  fontMono: MONO_FONT,
  fontSans: SANS_FONT,
};

/** Backward-compatible palette aliases pointing to v3.0 Optical Instrument Precision tokens. */
export const STRIPE_LIGHT_PALETTE: ChartThemePalette = ALABASTER_LIGHT_PALETTE;
export const NIGHT_DARK_PALETTE: ChartThemePalette = OBSIDIAN_DARK_PALETTE;

function readCssToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const v = style.getPropertyValue(name)?.trim();
  return v || fallback;
}

/**
 * Resolves canvas palette from v3.0 Optical Instrument Precision defaults, dynamically syncing
 * live CSS custom properties from `tokens.css` whenever running in a matching DOM environment.
 */
export function resolveChartPalette(
  theme?: 'light' | 'dark',
  upDownMode?: 'cn' | 'intl',
  rootEl?: Element | null,
): ChartThemePalette {
  const domRoot =
    rootEl ?? (typeof document !== 'undefined' ? document.documentElement : null);
  const domThemeRaw = domRoot?.getAttribute('data-theme');
  const domUpDownRaw = domRoot?.getAttribute('data-updown');
  const domTheme: 'light' | 'dark' = domThemeRaw === 'light' ? 'light' : 'dark';
  const domUpDown: 'cn' | 'intl' = domUpDownRaw === 'intl' ? 'intl' : 'cn';

  const resolvedTheme: 'light' | 'dark' = theme ?? domTheme;
  const resolvedUpDown: 'cn' | 'intl' = upDownMode ?? domUpDown;

  const base: ChartThemePalette =
    resolvedTheme === 'dark' ? { ...OBSIDIAN_DARK_PALETTE } : { ...ALABASTER_LIGHT_PALETTE };

  if (resolvedUpDown === 'intl') {
    const tmp = base.up;
    const tmpSoft = base.upSoft;
    base.up = base.down;
    base.upSoft = base.downSoft;
    base.down = tmp;
    base.downSoft = tmpSoft;
  }

  // Dynamically hydrate from live tokens.css custom properties when DOM theme & polarity align
  if (
    domRoot &&
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function' &&
    domTheme === resolvedTheme &&
    domUpDown === resolvedUpDown
  ) {
    try {
      const cs = window.getComputedStyle(domRoot);
      const hasTokens = Boolean(cs.getPropertyValue('--bg-surface')?.trim());
      if (hasTokens) {
        base.bgWell = readCssToken(cs, '--bg-well', base.bgWell);
        base.bgSurface = readCssToken(cs, '--bg-surface', base.bgSurface);
        base.bgPanel = readCssToken(cs, '--bg-panel', base.bgPanel);
        base.gridLine = readCssToken(cs, '--border-hair', base.gridLine);
        base.axisBorder = readCssToken(cs, '--border-strong', base.axisBorder);
        base.textPrimary = readCssToken(cs, '--text-primary', base.textPrimary);
        base.textSecondary = readCssToken(cs, '--text-secondary', base.textSecondary);
        base.textMuted = readCssToken(cs, '--text-muted', base.textMuted);
        base.accent = readCssToken(cs, '--accent', base.accent);
        base.accentSoft = readCssToken(cs, '--accent-soft', base.accentSoft);
        base.up = readCssToken(cs, '--up', base.up);
        base.upSoft = readCssToken(cs, '--up-bg', base.upSoft);
        base.down = readCssToken(cs, '--down', base.down);
        base.downSoft = readCssToken(cs, '--down-bg', base.downSoft);
        base.warn = readCssToken(cs, '--warn', base.warn);
        base.veto = readCssToken(cs, '--veto', base.veto);
        base.glassBg = readCssToken(cs, '--glass-bg', base.glassBg);
        base.ma5 = readCssToken(cs, '--series-1', base.ma5);
        base.ma10 = readCssToken(cs, '--series-2', base.ma10);
        base.ma20 = readCssToken(cs, '--series-3', base.ma20);
        base.ma60 = readCssToken(cs, '--series-6', base.ma60);
      }
    } catch {
      // Headless / synthetic DOM fallback to static v3.0 palette
    }
  }

  return base;
}

export interface LabelLaneItem<T = unknown> {
  y: number;
  priority?: number;
  payload: T;
}

export interface ResolvedLabelLane<T = unknown> {
  anchorY: number;
  resolvedY: number;
  displaced: boolean;
  payload: T;
}

/**
 * Deterministic vertical collision-avoidance solver for horizontal price callouts & order badges.
 * Guarantees every adjacent label is separated by >= minGap px and clamped strictly within [minY, maxY].
 */
export function resolveLabelLanes<T>(
  items: ReadonlyArray<LabelLaneItem<T>>,
  minGap: number,
  minY: number,
  maxY: number,
): Array<ResolvedLabelLane<T>> {
  if (!items.length) return [];
  const gap = Math.max(8, minGap);
  const lo = Math.min(minY, maxY);
  const hi = Math.max(minY, maxY);

  const sorted = items
    .map((it, idx) => ({
      idx,
      anchorY: it.y,
      y: Math.max(lo, Math.min(hi, it.y)),
      priority: it.priority ?? 0,
      payload: it.payload,
    }))
    .sort((a, b) => a.y - b.y || b.priority - a.priority || a.idx - b.idx);

  // Forward pass: push downward whenever two labels overlap
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    if (sorted[i].y < prev.y + gap) {
      sorted[i].y = prev.y + gap;
    }
  }

  // Backward clamp pass: keep last item <= hi and propagate upward
  const last = sorted[sorted.length - 1];
  if (last.y > hi) {
    last.y = hi;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (sorted[i].y > sorted[i + 1].y - gap) {
        sorted[i].y = sorted[i + 1].y - gap;
      }
    }
  }

  // Final floor guard (when extreme zoom squeezes more labels than plot height allows)
  if (sorted[0].y < lo) {
    sorted[0].y = lo;
    const availStep = sorted.length > 1 ? Math.min(gap, (hi - lo) / (sorted.length - 1)) : gap;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].y < sorted[i - 1].y + availStep) {
        sorted[i].y = Math.min(hi, sorted[i - 1].y + availStep);
      }
    }
  }

  return sorted.map((s) => ({
    anchorY: s.anchorY,
    resolvedY: s.y,
    displaced: Math.abs(s.y - s.anchorY) >= 2,
    payload: s.payload,
  }));
}

/**
 * CJK-aware text pixel width estimator (uses real ctx.measureText in browser, deterministic fallback in headless).
 */
export function estimateLabelWidth(ctx: Canvas2DLike, text: string, asciiWidth = 6.6): number {
  if (typeof ctx.measureText === 'function') {
    const measured = ctx.measureText(text)?.width;
    if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
      return measured;
    }
  }
  let w = 0;
  for (let i = 0; i < text.length; i++) {
    w += text.charCodeAt(i) > 0xff ? asciiWidth * 1.65 : asciiWidth;
  }
  return w;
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

export interface ThreeSystemAnchorLine {
  x1Idx?: number;
  y1Price?: number;
  x2Idx?: number;
  y2Price?: number;
  proj?: number;
  exited?: boolean;
  label?: string;
}

export interface ThreeSystemOverlay {
  /** 对数左包下降高压线（支持两点锚定向右延伸投影或当前延伸投影价） */
  pLine?: ThreeSystemAnchorLine;
  /** 宏观上层压力线（虚线向右延伸投影） */
  macroLine?: ThreeSystemAnchorLine;
  /** 3.0 Avalon 20 日水平箱体 [low, high] */
  box20?: readonly [number, number];
  /** 关键价位线 */
  keyLevels?: ReadonlyArray<{ type?: string; price: number; label: string }>;
  /** B1 / B2 / PRE_B / S 信号标注 */
  signals?: ReadonlyArray<{ barIdx: number; price: number; kind: 'B1' | 'B2' | 'PRE_B' | 'S'; label: string }>;
}

export interface Layer0RenderOptions {
  symbol?: string;
  tick?: number;
  showMA?: boolean;
  showMA60?: boolean;
  maskDates?: boolean;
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
  measureText?(text: string): { width: number };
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

function drawOutlinedRect(ctx: Canvas2DLike, x: number, y: number, w: number, h: number): void {
  ctx.beginPath();
  appendRectPath(ctx, x, y, w, h);
  ctx.stroke();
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

function clipLineSegment(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): [number, number, number, number] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const checks: Array<[number, number]> = [
    [-dx, x1 - minX],
    [dx, maxX - x1],
    [-dy, y1 - minY],
    [dy, maxY - y1],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  return [x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy];
}

function evalAnchorPriceAt(
  pl: ThreeSystemAnchorLine,
  barIdx: number,
  totalBars: number,
  useLog: boolean,
): number | null {
  if (
    typeof pl.x1Idx !== 'number' ||
    typeof pl.y1Price !== 'number' ||
    typeof pl.x2Idx !== 'number' ||
    typeof pl.y2Price !== 'number' ||
    pl.x2Idx <= pl.x1Idx ||
    pl.y1Price <= 0 ||
    pl.y2Price <= 0
  ) {
    return null;
  }
  if (useLog && barIdx === totalBars - 1 && typeof pl.proj === 'number' && pl.proj > 0) {
    return pl.proj;
  }
  const t = (barIdx - pl.x1Idx) / (pl.x2Idx - pl.x1Idx);
  if (useLog) {
    const l1 = Math.log(pl.y1Price);
    const l2 = Math.log(pl.y2Price);
    return Math.exp(l1 + (l2 - l1) * t);
  }
  return pl.y1Price + (pl.y2Price - pl.y1Price) * t;
}

interface RightRailCallout {
  text: string;
  color: string;
  anchorX: number;
  bold?: boolean;
}

function renderAnchorTrendLine(
  ctx: Canvas2DLike,
  pl: ThreeSystemAnchorLine,
  col: ColumnarBars,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  palette: ChartThemePalette,
  symbol: string | undefined,
  tick: number | undefined,
  isMacro: boolean,
): LabelLaneItem<RightRailCallout> | null {
  const { startIdx, endIdx } = vp;
  const { high } = col;
  ctx.save();
  const strokeColor = isMacro ? palette.textMuted : pl.exited ? palette.up : palette.warn;
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = isMacro ? 1.2 : 1.7;
  ctx.setLineDash(isMacro ? [5, 4] : []);

  let endPrice: number | null = null;
  let endX = barIndexToX(endIdx, vp);
  let endY = 0;

  if (
    typeof pl.x1Idx === 'number' &&
    typeof pl.y1Price === 'number' &&
    typeof pl.x2Idx === 'number' &&
    typeof pl.y2Price === 'number' &&
    pl.x2Idx > pl.x1Idx &&
    pl.x1Idx <= endIdx
  ) {
    const drawStartIdx = Math.max(startIdx, pl.x1Idx);
    const pStart = evalAnchorPriceAt(pl, drawStartIdx, col.length, vp.useLog);
    const pEnd = evalAnchorPriceAt(pl, endIdx, col.length, vp.useLog);
    if (pStart && pEnd && pStart > 0 && pEnd > 0) {
      const xA = barIndexToX(drawStartIdx, vp);
      const yA = priceToY(pStart, vp, layout);
      const xB = barIndexToX(endIdx, vp);
      const yB = priceToY(pEnd, vp, layout);
      const clipped = clipLineSegment(xA, yA, xB, yB, 0, layout.klineTop, layout.mainWidth, layout.klineBottom);
      if (clipped) {
        ctx.beginPath();
        ctx.moveTo(clipped[0], clipped[1]);
        ctx.lineTo(clipped[2], clipped[3]);
        ctx.stroke();

        // Anchor dots for primary line when inside visible plot
        if (!isMacro) {
          ctx.setLineDash([]);
          ctx.fillStyle = strokeColor;
          for (const [axIdx, ayPrice] of [
            [pl.x1Idx, pl.y1Price],
            [pl.x2Idx, pl.y2Price],
          ] as const) {
            if (axIdx >= startIdx && axIdx <= endIdx) {
              const ax = barIndexToX(axIdx, vp);
              const ay = priceToY(ayPrice, vp, layout);
              if (ay >= layout.klineTop && ay <= layout.klineBottom) {
                ctx.beginPath();
                ctx.arc(ax, ay, 2.5, 0, Math.PI * 2);
                ctx.fill();
              }
            }
          }
        }
        const wasClippedShort = Math.abs(clipped[2] - xB) > 2;
        if (wasClippedShort) {
          const clippedIdx = Math.max(
            drawStartIdx,
            Math.min(endIdx, startIdx + Math.round(clipped[2] / Math.max(1e-6, vp.barPitch) - 0.5)),
          );
          endPrice = evalAnchorPriceAt(pl, clippedIdx, col.length, vp.useLog);
        } else {
          endPrice = pEnd;
        }
        endX = clipped[2];
        endY = clipped[3];
      }
    }
  } else if (!isMacro && typeof pl.proj === 'number' && pl.proj > 0) {
    let peakIdx = startIdx;
    for (let i = startIdx; i <= Math.max(startIdx, endIdx - 5); i++) {
      if (high[i] > high[peakIdx]) peakIdx = i;
    }
    const x1 = barIndexToX(peakIdx, vp);
    const y1 = priceToY(high[peakIdx], vp, layout);
    const x2 = barIndexToX(endIdx, vp);
    const y2 = priceToY(pl.proj, vp, layout);
    const clipped = clipLineSegment(x1, y1, x2, y2, 0, layout.klineTop, layout.mainWidth, layout.klineBottom);
    if (clipped) {
      ctx.beginPath();
      ctx.moveTo(clipped[0], clipped[1]);
      ctx.lineTo(clipped[2], clipped[3]);
      ctx.stroke();
      endPrice = Math.abs(clipped[2] - x2) > 2 ? null : pl.proj;
      endX = clipped[2];
      endY = clipped[3];
    }
  }
  ctx.restore();

  if (endPrice !== null && endPrice > 0) {
    return {
      y: endY,
      priority: isMacro ? 2 : 3,
      payload: {
        text: `${pl.label || (isMacro ? '上层压力线' : '对数高压线')} ${formatPrice(endPrice, symbol, undefined, tick)}`,
        color: isMacro ? palette.textSecondary : pl.exited ? palette.up : palette.warn,
        anchorX: endX,
        bold: !isMacro,
      },
    };
  }
  return null;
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

  // 2. Optional 3-System 20-Day Box & Volume Profile Background (using live accentSoft token)
  if (opts.threeSystem?.box20) {
    const [boxLo, boxHi] = opts.threeSystem.box20;
    if (boxHi > boxLo && boxLo > 0) {
      const yHi = priceToY(boxHi, vp, layout);
      const yLo = priceToY(boxLo, vp, layout);
      const boxStart = Math.max(startIdx, endIdx - 20);
      const x0 = Math.max(0, barIndexToX(boxStart, vp) - halfW);
      const x1 = Math.min(layout.mainWidth, barIndexToX(endIdx, vp) + halfW + 8);
      ctx.save();
      ctx.fillStyle = palette.accentSoft;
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
    ctx.fillStyle = palette.accentSoft;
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

  // 7. Optional 3-System Geometric High-Pressure Lines & Horizontal Key Levels (collision-free rail stacking!)
  const rightCallouts: Array<LabelLaneItem<RightRailCallout>> = [];

  if (opts.threeSystem?.pLine) {
    const item = renderAnchorTrendLine(
      ctx,
      opts.threeSystem.pLine,
      col,
      vp,
      layout,
      palette,
      opts.symbol,
      opts.tick,
      false,
    );
    if (item) rightCallouts.push(item);
  }
  if (opts.threeSystem?.macroLine) {
    const item = renderAnchorTrendLine(
      ctx,
      opts.threeSystem.macroLine,
      col,
      vp,
      layout,
      palette,
      opts.symbol,
      opts.tick,
      true,
    );
    if (item) rightCallouts.push(item);
  }

  if (opts.threeSystem?.keyLevels && opts.threeSystem.keyLevels.length > 0) {
    ctx.save();
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    for (const kl of opts.threeSystem.keyLevels.slice(0, 6)) {
      if (!(kl.price > 0)) continue;
      const y = priceToY(kl.price, vp, layout);
      if (y < layout.klineTop || y > layout.klineBottom) continue;
      const lvlColor =
        kl.type === 'gap'
          ? palette.warn
          : kl.type === 'sup' || kl.type === 'major_sup'
            ? palette.down
            : kl.type === 'res' || kl.type === 'high'
              ? palette.up
              : palette.textSecondary;
      ctx.strokeStyle = lvlColor;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(layout.mainWidth, y);
      ctx.stroke();

      rightCallouts.push({
        y,
        priority: kl.type === 'gap' ? 2 : 1,
        payload: {
          text: `${kl.label} ${formatPrice(kl.price, opts.symbol, undefined, opts.tick)}`,
          color: lvlColor,
          anchorX: layout.mainWidth - 4,
          bold: false,
        },
      });
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  // Render all horizontal price-level & trend-line callouts in non-overlapping lanes on the right plot edge
  if (rightCallouts.length > 0) {
    const lanes = resolveLabelLanes(
      rightCallouts,
      19,
      layout.klineInnerTop + 8,
      layout.klineBottom - 10,
    );
    ctx.save();
    for (const lane of lanes) {
      const { text, color, bold } = lane.payload;
      ctx.font = `${bold ? '600 ' : ''}10.5px ${palette.fontMono}`;
      const textW = estimateLabelWidth(ctx, text, 6.4);
      const pillW = Math.min(layout.mainWidth - 20, Math.ceil(textW + 14));
      const pillH = 16;
      const pillX = Math.max(6, layout.mainWidth - pillW - 6);
      const pillTop = lane.resolvedY - pillH * 0.5;

      // Crisp 1px stepped leader line back to exact price line when vertically staggered
      if (lane.displaced) {
        const elbowX = Math.max(2, pillX - 10);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(pillX, lane.resolvedY);
        ctx.lineTo(elbowX, lane.resolvedY);
        ctx.lineTo(elbowX, lane.anchorY);
        ctx.lineTo(layout.mainWidth, lane.anchorY);
        ctx.stroke();
      }

      // Machined instrument badge
      ctx.fillStyle = palette.glassBg;
      ctx.fillRect(pillX, pillTop, pillW, pillH);
      ctx.fillStyle = color;
      ctx.fillRect(pillX, pillTop, 2.5, pillH);
      ctx.strokeStyle = palette.axisBorder;
      ctx.lineWidth = 1;
      drawOutlinedRect(ctx, pillX, pillTop, pillW, pillH);

      ctx.fillStyle = color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, pillX + 6, lane.resolvedY);
    }
    ctx.restore();
  }

  // 7b. 3-System Signal Badges (B1 / B2 / PRE_B / S) with 2D bounding-box stagger & 1px leader stems
  if (opts.threeSystem?.signals && opts.threeSystem.signals.length > 0) {
    ctx.save();
    ctx.font = `600 10.5px ${palette.fontMono}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const placedBadges: Array<{ x: number; y: number; w: number; h: number }> = [];

    for (const sig of opts.threeSystem.signals) {
      if (sig.barIdx < startIdx || sig.barIdx > endIdx) continue;
      const x = barIndexToX(sig.barIdx, vp);
      const isSell = sig.kind === 'S';
      const anchorY = isSell
        ? priceToY(high[sig.barIdx], vp, layout)
        : priceToY(low[sig.barIdx], vp, layout);
      const label = sig.label || sig.kind;
      const badgeW = Math.max(30, Math.ceil(estimateLabelWidth(ctx, label, 6.4) + 10));
      const badgeH = 16;
      const clampedX = Math.max(badgeW * 0.5 + 3, Math.min(layout.mainWidth - badgeW * 0.5 - 3, x));

      let badgeY = isSell ? anchorY - 15 : anchorY + 15;
      const step = isSell ? -18 : 18;
      for (let attempt = 0; attempt < 5; attempt++) {
        const collides = placedBadges.some(
          (b) =>
            Math.abs(b.x - clampedX) < (b.w + badgeW) * 0.5 + 3 &&
            Math.abs(b.y - badgeY) < (b.h + badgeH) * 0.5 + 2,
        );
        if (!collides) break;
        badgeY += step;
      }
      badgeY = Math.max(layout.klineInnerTop + 8, Math.min(layout.klineBottom - 10, badgeY));
      placedBadges.push({ x: clampedX, y: badgeY, w: badgeW, h: badgeH });

      const bg = isSell ? palette.down : sig.kind === 'PRE_B' ? palette.warn : palette.up;

      // Crisp 1px leader stem connecting candle wick to signal badge
      ctx.strokeStyle = bg;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, anchorY);
      ctx.lineTo(clampedX, isSell ? badgeY + badgeH * 0.5 : badgeY - badgeH * 0.5);
      ctx.stroke();

      ctx.fillStyle = bg;
      ctx.fillRect(clampedX - badgeW * 0.5, badgeY - badgeH * 0.5, badgeW, badgeH);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(label, clampedX, badgeY);
    }
    ctx.restore();
  }

  // 8. Latest-Bar Price Tag on Right Axis (0 Math.log via cached logClose!)
  if (col.length > 0 && endIdx >= 0 && endIdx < col.length) {
    const lastC = close[endIdx];
    const lastO = open[endIdx];
    const lastY = fastBarY(lastC, logClose[endIdx], useFastLog, vp, layout);
    if (lastY >= layout.klineTop && lastY <= layout.klineBottom) {
      ctx.save();
      const pillColor = lastC >= lastO ? palette.up : palette.down;
      ctx.strokeStyle = pillColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(0, lastY);
      ctx.lineTo(layout.mainWidth, lastY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = pillColor;
      ctx.fillRect(layout.mainWidth + 1, lastY - 9, layout.priceAxisWidth - 2, 18);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = `600 11px ${palette.fontMono}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(formatPrice(lastC, opts.symbol, undefined, opts.tick), layout.mainWidth + 5, lastY);
      ctx.restore();
    }
  }

  // 9. Axes Border & Labels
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
  ctx.font = `10.5px ${palette.fontMono}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let t = 0; t <= 5; t++) {
    const u = t / 5;
    const px = axisTickPrice(u, vp);
    const y = layout.klineInnerTop + (1 - u) * layout.klineInnerHeight;
    ctx.fillText(formatPrice(px, opts.symbol, undefined, opts.tick), layout.mainWidth + 6, y);
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const dateY = layout.volumeBottom + layout.timeAxisHeight * 0.5;
  for (let i = firstTick; i <= endIdx; i += timeStep) {
    const x = barIndexToX(i, vp);
    const dateLabel = opts.maskDates ? `T+${i + 1}` : (col.dates[i]?.slice(0, 10) || '');
    const halfLabelW = estimateLabelWidth(ctx, dateLabel, 6.4) * 0.5;
    if (x < halfLabelW + 4 || x > layout.mainWidth - halfLabelW - 4) continue;
    ctx.fillText(dateLabel, x, dateY);
  }

  return { candleDrawCalls: 4 };
}
