/**
 * 120fps 三层分层 Canvas 金融图表引擎 (web/engine/chart/ChartEngine.ts)
 *
 * 三层职责严格物理隔离：
 *   · Layer 0 (Base)       : 网格 / 4-Batch K 线 / 2-Batch 成交量 / 均线 / VP / Supertrend / Pivot / 三系统划线
 *                            仅在数据变更或缩放/平移时重绘。
 *   · Layer 1 (Interactive): 因果开平仓连线 / 画线工具 / 交互式 2N 止损走廊手柄拖拽
 *                            仅在拖拽手柄或画线状态变化时重绘。
 *   · Layer 2 (Crosshair)  : 十字准星两根正交线 + 轴价格胶囊 + OHLC 浮标
 *                            鼠标每移动 1px 仅重绘本层（< 0.1ms/帧，零 Math.log，零 K 线遍历）。
 */

import { formatPrice, formatSignedPct } from '../../utils/format.ts';
import { barsToColumnar, type BarRecord, type ColumnarBars } from '../bridge/columnarBars.ts';
import {
  renderBaseLayer0,
  resolveChartPalette,
  type Canvas2DLike,
  type ChartThemePalette,
  type Layer0RenderOptions,
} from './CandleBatcher.ts';
import {
  computeRiskCorridorSizing,
  hitTestCorridorHandle,
  hitTestDrawing,
  hitTestOrderLine,
  renderInteractiveLayer1,
  snapPriceToBarOhlc,
  type ActivePositionOverlay,
  type CausalTradeLink,
  type ChartDrawingItem,
  type CorridorHandleKind,
  type DrawingToolKind,
  type OrderLineDragKind,
  type PendingEntryOverlay,
  type RiskCorridorSizingResult,
  type RiskCorridorState,
} from './RiskCorridor.ts';
import {
  barIndexToX,
  computeChartLayout,
  computeViewportSlice,
  xToBarIndex,
  yToPrice,
  type ChartLayoutMetrics,
  type SubPaneSpec,
  type ViewportSlice,
} from './Scales.ts';

export interface CrosshairSnapshot {
  visible: boolean;
  x: number;
  y: number;
  barIdx: number;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number;
  chgPct: number;
  volume: number;
  cursorPrice: number;
}

export interface ChartEngineConfig {
  theme?: 'light' | 'dark';
  upDownMode?: 'cn' | 'intl';
  logScale?: boolean;
  magnetSnap?: boolean;
  activeTool?: DrawingToolKind;
  drawColor?: string;
  drawLineWidth?: number;
  rightMarginSlots?: number;
  replayCutMode?: boolean;
  maskDates?: boolean;
  symbol?: string;
  tick?: number;
  subPanes?: ReadonlyArray<SubPaneSpec>;
  layer0Options?: Layer0RenderOptions;
  corridor?: RiskCorridorState | null;
  activePosition?: ActivePositionOverlay | null;
  pendingEntry?: PendingEntryOverlay | null;
  causalTrades?: readonly CausalTradeLink[];
  drawings?: readonly ChartDrawingItem[];
  onCorridorChange?: (next: RiskCorridorState, sizing: RiskCorridorSizingResult) => void;
  onOrderLineChange?: (kind: OrderLineDragKind, price: number, committed: boolean) => void;
  onTextPromptRequest?: (barIdx: number, price: number) => void;
  onCrosshairChange?: (snap: CrosshairSnapshot | null) => void;
  onDrawingsChange?: (drawings: ChartDrawingItem[]) => void;
  onSelectedDrawingChange?: (id: string | null) => void;
  onReplayCutPick?: (barIdx: number) => void;
  onToolAutoReset?: () => void;
}

/**
 * 渲染 Layer 2 十字准星层（仅重绘 2 根正交线 + 右轴价格胶囊 + 底轴日期胶囊，< 0.1ms/帧）。
 */
export function renderCrosshairLayer2(
  ctx: Canvas2DLike,
  col: ColumnarBars,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  palette: ChartThemePalette,
  mousePos: { x: number; y: number } | null,
  symbol = '',
  maskDates = false,
  tick?: number,
): CrosshairSnapshot | null {
  ctx.clearRect(0, 0, layout.width, layout.height);
  if (!mousePos || col.length === 0) return null;
  const { x, y } = mousePos;
  if (x < 0 || x > layout.mainWidth || y < 0 || y > layout.volumeBottom) return null;

  const barIdx = xToBarIndex(x, vp);
  const snapX = barIndexToX(barIdx, vp);
  const cursorPrice = y <= layout.klineBottom ? yToPrice(y, vp, layout) : col.close[barIdx];

  // Single stroke call for both orthogonal crosshair lines!
  ctx.save();
  ctx.strokeStyle = palette.textMuted;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(0, y);
  ctx.lineTo(layout.mainWidth, y);
  ctx.moveTo(snapX, 0);
  ctx.lineTo(snapX, layout.volumeBottom);
  ctx.stroke();
  ctx.setLineDash([]);

  // Price axis pill (dynamic decimal precision + JetBrains Mono)
  if (y <= layout.klineBottom) {
    ctx.fillStyle = palette.accent;
    ctx.fillRect(layout.mainWidth + 1, y - 10, layout.priceAxisWidth - 2, 20);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `600 11px ${palette.fontMono}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(formatPrice(cursorPrice, symbol, undefined, tick), layout.mainWidth + 5, y);
  }

  // Date axis pill
  const dateStr = maskDates ? `T+${barIdx + 1}` : (col.dates[barIdx]?.slice(0, 10) || '');
  const pillW = 80;
  const pillX = Math.max(2, Math.min(layout.mainWidth - pillW - 2, snapX - pillW * 0.5));
  ctx.fillStyle = palette.textPrimary;
  ctx.fillRect(pillX, layout.volumeBottom + 2, pillW, layout.timeAxisHeight - 4);
  ctx.fillStyle = palette.bgSurface;
  ctx.font = `600 11px ${palette.fontMono}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(dateStr, pillX + pillW * 0.5, layout.volumeBottom + layout.timeAxisHeight * 0.5);
  ctx.restore();

  const close = col.close[barIdx];
  const prevClose = barIdx > 0 ? col.close[barIdx - 1] : col.open[barIdx];
  const chgPct = prevClose > 0 ? ((close - prevClose) / prevClose) * 100 : 0;

  return {
    visible: true,
    x: snapX,
    y,
    barIdx,
    date: col.dates[barIdx] || '',
    open: col.open[barIdx],
    high: col.high[barIdx],
    low: col.low[barIdx],
    close,
    prevClose,
    chgPct,
    volume: col.volume[barIdx],
    cursorPrice,
  };
}

/**
 * 生产级三层 Canvas 引擎控制器（同时提供无头上下文入口供 tools/bench_v2.js 实测）。
 */
export class ChartEngine {
  private container: HTMLElement | null = null;
  private canvases: [HTMLCanvasElement, HTMLCanvasElement, HTMLCanvasElement] | null = null;
  private ctx0: Canvas2DLike | null = null;
  private ctx1: Canvas2DLike | null = null;
  private ctx2: Canvas2DLike | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;
  private rafId: number | null = null;

  private col: ColumnarBars = barsToColumnar([], 'init_empty');
  private layout: ChartLayoutMetrics = computeChartLayout(960, 520);
  private subPanes: ReadonlyArray<SubPaneSpec> = [];
  private viewport: ViewportSlice = computeViewportSlice(this.col, 0, 120, 0, this.layout, true);
  private themeMode?: 'light' | 'dark';
  private upDownMode?: 'cn' | 'intl';
  private palette: ChartThemePalette = resolveChartPalette();

  public visibleEndIdx = 0;
  public visibleBars = 140;
  public scrollOffset = 0;
  public rightMarginSlots = 0;
  public priceScaleZoom = 1;
  public priceScalePan = 0;
  public logScale = true;
  public magnetSnap = true;
  public activeTool: DrawingToolKind = 'cursor';
  public drawColor = this.palette.accent;
  public drawLineWidth = 1.6;
  public replayCutMode = false;
  public maskDates = false;
  public symbol = '';
  public tick?: number;

  private layer0Options: Layer0RenderOptions = {};
  private corridor: RiskCorridorState | null = null;
  private corridorSizing: RiskCorridorSizingResult | null = null;
  private activePosition: ActivePositionOverlay | null = null;
  private pendingEntry: PendingEntryOverlay | null = null;
  private causalTrades: readonly CausalTradeLink[] = [];
  private drawings: ChartDrawingItem[] = [];
  private draftDrawing: ChartDrawingItem | null = null;
  private selectedDrawingId: string | null = null;
  private replayCutPreviewIdx: number | null = null;

  private mousePos: { x: number; y: number } | null = null;
  private draggingHandle: CorridorHandleKind | null = null;
  private draggingOrderLine: OrderLineDragKind | null = null;
  private draggingDrawing: {
    id: string;
    part: 'body' | 'p1' | 'p2' | 'p3';
    startBarIdx: number;
    startPrice: number;
    orig: ChartDrawingItem;
  } | null = null;
  private panning: { startX: number; startOffset: number } | null = null;
  private yAxisScaling: { startY: number; startZoom: number } | null = null;

  private dirty0 = true;
  private dirty1 = true;
  private dirty2 = true;

  private onCorridorChange?: (next: RiskCorridorState, sizing: RiskCorridorSizingResult) => void;
  private onOrderLineChange?: (kind: OrderLineDragKind, price: number, committed: boolean) => void;
  private onTextPromptRequest?: (barIdx: number, price: number) => void;
  private onCrosshairChange?: (snap: CrosshairSnapshot | null) => void;
  private onDrawingsChange?: (drawings: ChartDrawingItem[]) => void;
  private onSelectedDrawingChange?: (id: string | null) => void;
  private onReplayCutPick?: (barIdx: number) => void;
  private onToolAutoReset?: () => void;

  constructor(config: ChartEngineConfig = {}) {
    this.applyConfig(config);
  }

  /**
   * 绑定无头 2D 上下文（供 Node.js tools/bench_v2.js 与单元测试直接跑生产渲染管线）。
   */
  attachHeadlessContexts(
    ctx0: Canvas2DLike,
    ctx1: Canvas2DLike,
    ctx2: Canvas2DLike,
    width = 1200,
    height = 640,
  ): void {
    this.ctx0 = ctx0;
    this.ctx1 = ctx1;
    this.ctx2 = ctx2;
    this.layout = computeChartLayout(width, height, 76, 26, this.subPanes);
    this.recomputeViewport();
  }

  /**
   * 挂载到真实 DOM 容器，自动创建三层绝对定位堆叠的 HiDPI `<canvas>`。
   */
  mount(container: HTMLElement): void {
    this.unmount();
    this.container = container;
    container.style.position = 'relative';
    container.style.overflow = 'hidden';
    container.style.touchAction = 'none';

    const mkCanvas = (z: number, interactive: boolean): HTMLCanvasElement => {
      const c = document.createElement('canvas');
      c.style.position = 'absolute';
      c.style.inset = '0';
      c.style.width = '100%';
      c.style.height = '100%';
      c.style.zIndex = String(z);
      c.style.pointerEvents = interactive ? 'auto' : 'none';
      container.appendChild(c);
      return c;
    };

    const c0 = mkCanvas(1, false);
    const c1 = mkCanvas(2, false);
    const c2 = mkCanvas(3, true);
    this.canvases = [c0, c1, c2];
    this.ctx0 = c0.getContext('2d') as unknown as Canvas2DLike;
    this.ctx1 = c1.getContext('2d') as unknown as Canvas2DLike;
    this.ctx2 = c2.getContext('2d') as unknown as Canvas2DLike;

    this.palette = resolveChartPalette(this.themeMode, this.upDownMode);
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      this.themeObserver = new MutationObserver(() => {
        this.palette = resolveChartPalette(this.themeMode, this.upDownMode);
        this.invalidate(true, true, true);
      });
      this.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-updown'],
      });
    }

    this.resizeToContainer();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resizeToContainer());
      this.resizeObserver.observe(container);
    }

    c2.addEventListener('pointerdown', this.handlePointerDown);
    c2.addEventListener('pointermove', this.handlePointerMove);
    c2.addEventListener('pointerup', this.handlePointerUp);
    c2.addEventListener('pointerleave', this.handlePointerLeave);
    c2.addEventListener('dblclick', this.handleDblClick);
    c2.addEventListener('wheel', this.handleWheel, { passive: false });
  }

  unmount(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.themeObserver) {
      this.themeObserver.disconnect();
      this.themeObserver = null;
    }
    if (this.canvases) {
      const c2 = this.canvases[2];
      c2.removeEventListener('pointerdown', this.handlePointerDown);
      c2.removeEventListener('pointermove', this.handlePointerMove);
      c2.removeEventListener('pointerup', this.handlePointerUp);
      c2.removeEventListener('pointerleave', this.handlePointerLeave);
      c2.removeEventListener('dblclick', this.handleDblClick);
      c2.removeEventListener('wheel', this.handleWheel);
      for (const c of this.canvases) {
        c.parentNode?.removeChild(c);
      }
      this.canvases = null;
    }
    this.container = null;
  }

  private resizeToContainer(): void {
    if (!this.container || !this.canvases) return;
    const rect = this.container.getBoundingClientRect();
    const w = Math.max(240, Math.floor(rect.width || 800));
    const h = Math.max(200, Math.floor(rect.height || 440));
    const dpr = typeof window !== 'undefined' ? Math.min(3, window.devicePixelRatio || 1) : 1;

    for (const c of this.canvases) {
      c.width = Math.floor(w * dpr);
      c.height = Math.floor(h * dpr);
      const rawCtx = c.getContext('2d');
      rawCtx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    this.layout = computeChartLayout(w, h, 76, 26, this.subPanes);
    this.recomputeViewport();
    this.invalidate(true, true, true);
  }

  applyConfig(cfg: ChartEngineConfig): void {
    if (cfg.subPanes !== undefined) {
      this.subPanes = cfg.subPanes;
      this.layout = computeChartLayout(this.layout.width, this.layout.height, this.layout.priceAxisWidth, this.layout.timeAxisHeight, this.subPanes);
      this.recomputeViewport();
      this.dirty0 = true;
      this.dirty1 = true;
      this.dirty2 = true;
    }
    if (cfg.theme || cfg.upDownMode) {
      if (cfg.theme) this.themeMode = cfg.theme;
      if (cfg.upDownMode) this.upDownMode = cfg.upDownMode;
      this.palette = resolveChartPalette(this.themeMode, this.upDownMode);
      if (!cfg.drawColor) this.drawColor = this.palette.accent;
      this.dirty0 = true;
      this.dirty1 = true;
      this.dirty2 = true;
    }
    if (typeof cfg.logScale === 'boolean' && cfg.logScale !== this.logScale) {
      this.logScale = cfg.logScale;
      this.dirty0 = true;
      this.dirty1 = true;
    }
    if (typeof cfg.magnetSnap === 'boolean') this.magnetSnap = cfg.magnetSnap;
    if (cfg.activeTool) this.activeTool = cfg.activeTool;
    if (cfg.drawColor) this.drawColor = cfg.drawColor;
    if (typeof cfg.drawLineWidth === 'number') this.drawLineWidth = cfg.drawLineWidth;
    if (typeof cfg.rightMarginSlots === 'number' && cfg.rightMarginSlots !== this.rightMarginSlots) {
      this.rightMarginSlots = Math.max(0, Math.min(80, Math.round(cfg.rightMarginSlots)));
      this.dirty0 = true;
      this.dirty1 = true;
    }
    if (typeof cfg.replayCutMode === 'boolean' && cfg.replayCutMode !== this.replayCutMode) {
      this.replayCutMode = cfg.replayCutMode;
      if (!cfg.replayCutMode) this.replayCutPreviewIdx = null;
      this.dirty1 = true;
    }
    if (typeof cfg.maskDates === 'boolean' && cfg.maskDates !== this.maskDates) {
      this.maskDates = cfg.maskDates;
      this.dirty0 = true;
      this.dirty2 = true;
    }
    if (cfg.symbol !== undefined) {
      this.symbol = cfg.symbol;
      this.dirty0 = true;
      this.dirty1 = true;
    }
    if (cfg.tick !== undefined) {
      this.tick = cfg.tick;
      this.dirty0 = true;
      this.dirty1 = true;
      this.dirty2 = true;
    }
    if (cfg.layer0Options !== undefined) {
      this.layer0Options = cfg.layer0Options;
      this.dirty0 = true;
    }
    if (cfg.corridor !== undefined) {
      this.corridor = cfg.corridor;
      this.corridorSizing = cfg.corridor ? computeRiskCorridorSizing(cfg.corridor) : null;
      this.dirty0 = true;
      this.dirty1 = true;
    }
    if (cfg.activePosition !== undefined) {
      this.activePosition = cfg.activePosition ? { ...cfg.activePosition } : null;
      this.dirty1 = true;
    }
    if (cfg.pendingEntry !== undefined) {
      this.pendingEntry = cfg.pendingEntry ? { ...cfg.pendingEntry } : null;
      this.dirty1 = true;
    }
    if (cfg.causalTrades !== undefined) {
      this.causalTrades = cfg.causalTrades;
      this.dirty1 = true;
    }
    if (cfg.drawings !== undefined) {
      this.drawings = [...cfg.drawings];
      this.dirty1 = true;
    }
    if (cfg.onCorridorChange) this.onCorridorChange = cfg.onCorridorChange;
    if (cfg.onOrderLineChange) this.onOrderLineChange = cfg.onOrderLineChange;
    if (cfg.onTextPromptRequest) this.onTextPromptRequest = cfg.onTextPromptRequest;
    if (cfg.onCrosshairChange) this.onCrosshairChange = cfg.onCrosshairChange;
    if (cfg.onDrawingsChange) this.onDrawingsChange = cfg.onDrawingsChange;
    if (cfg.onSelectedDrawingChange) this.onSelectedDrawingChange = cfg.onSelectedDrawingChange;
    if (cfg.onReplayCutPick) this.onReplayCutPick = cfg.onReplayCutPick;
    if (cfg.onToolAutoReset) this.onToolAutoReset = cfg.onToolAutoReset;

    this.recomputeViewport();
    this.scheduleFrame();
  }

  setData(
    bars: readonly BarRecord[] | ColumnarBars,
    opts?: { visibleEndIdx?: number; visibleBars?: number; resetScroll?: boolean },
  ): void {
    this.col = 'datasetId' in bars ? bars : barsToColumnar(bars);
    this.visibleEndIdx = opts?.visibleEndIdx ?? this.col.length;
    if (opts?.visibleBars !== undefined) {
      this.visibleBars = Math.max(10, Math.min(Math.max(10, this.col.length), opts.visibleBars));
    }
    if (opts?.resetScroll) {
      this.scrollOffset = 0;
    }
    this.recomputeViewport();
    this.invalidate(true, true, true);
  }

  setReplayCursor(visibleEndIdx: number, centerAnchor = false): void {
    this.visibleEndIdx = Math.max(1, Math.min(this.col.length, Math.round(visibleEndIdx)));
    if (centerAnchor) {
      this.scrollOffset = 0;
    }
    this.recomputeViewport();
    this.invalidate(true, true, true);
  }

  clearDrawings(): void {
    this.drawings = [];
    this.draftDrawing = null;
    this.selectedDrawingId = null;
    this.onSelectedDrawingChange?.(null);
    this.onDrawingsChange?.([]);
    this.invalidate(false, true, false);
  }

  deleteSelectedDrawing(): boolean {
    if (!this.selectedDrawingId) return false;
    const next = this.drawings.filter((d) => d.id !== this.selectedDrawingId);
    if (next.length === this.drawings.length) return false;
    this.drawings = next;
    this.selectedDrawingId = null;
    this.onSelectedDrawingChange?.(null);
    this.onDrawingsChange?.(this.drawings);
    this.invalidate(false, true, false);
    return true;
  }

  resetPriceScale(): void {
    this.priceScaleZoom = 1;
    this.priceScalePan = 0;
    this.recomputeViewport();
    this.invalidate(true, true, true);
  }

  zoomToLatest(visibleBars?: number): void {
    this.scrollOffset = 0;
    this.priceScaleZoom = 1;
    this.priceScalePan = 0;
    if (typeof visibleBars === 'number') {
      this.visibleBars = Math.max(16, Math.min(Math.max(20, this.visibleEndIdx || this.col.length), Math.round(visibleBars)));
    }
    this.recomputeViewport();
    this.invalidate(true, true, true);
  }

  focusBarRange(startIdx: number, endIdx: number): void {
    const total = Math.max(1, this.visibleEndIdx || this.col.length);
    const lo = Math.max(0, Math.min(total - 1, Math.min(startIdx, endIdx)));
    const hi = Math.max(lo, Math.min(total - 1, Math.max(startIdx, endIdx)));
    const tradeSpan = Math.max(1, hi - lo + 1);
    const targetVisible = Math.max(32, Math.min(Math.max(32, total), Math.max(tradeSpan + 24, Math.round(tradeSpan * 2.6))));
    const mid = Math.round((lo + hi) * 0.5);
    const desiredEnd = Math.min(total - 1, Math.round(mid + targetVisible * 0.45));
    this.visibleBars = targetVisible;
    this.scrollOffset = Math.max(0, Math.min(Math.max(0, total - 10), total - 1 - desiredEnd));
    this.priceScaleZoom = 1;
    this.priceScalePan = 0;
    this.recomputeViewport();
    this.invalidate(true, true, true);
  }

  addDrawing(item: ChartDrawingItem): void {
    this.drawings = [...this.drawings, item];
    this.selectedDrawingId = item.id;
    this.onSelectedDrawingChange?.(item.id);
    this.onDrawingsChange?.(this.drawings);
    this.invalidate(false, true, false);
  }

  exportSnapshotDataUrl(watermark?: string): string | null {
    if (!this.canvases || typeof document === 'undefined') return null;
    const [c0, c1] = this.canvases;
    if (!c0.width || !c0.height) return null;
    this.flushDirtyLayers();
    const out = document.createElement('canvas');
    out.width = c0.width;
    out.height = c0.height;
    const ctx = out.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = this.palette.bgSurface;
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(c0, 0, 0);
    ctx.drawImage(c1, 0, 0);
    if (watermark) {
      const dpr = out.width / Math.max(1, this.layout.width);
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = this.palette.glassBg;
      const boxW = Math.min(this.layout.mainWidth - 20, Math.max(220, watermark.length * 8.5 + 24));
      ctx.fillRect(10, 10, boxW, 26);
      ctx.strokeStyle = this.palette.accent;
      ctx.lineWidth = 1;
      ctx.strokeRect(10, 10, boxW, 26);
      ctx.fillStyle = this.palette.textPrimary;
      ctx.font = `600 12px ${this.palette.fontSans}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(watermark, 18, 23);
      ctx.restore();
    }
    return out.toDataURL('image/png');
  }

  getSelectedDrawingId(): string | null {
    return this.selectedDrawingId;
  }

  getColumnarData(): ColumnarBars {
    return this.col;
  }

  getViewport(): ViewportSlice {
    return this.viewport;
  }

  private recomputeViewport(): void {
    const extra: number[] = [];
    if (this.corridor && this.corridor.enabled) {
      extra.push(this.corridor.entryPrice, this.corridor.stopPrice, this.corridor.targetPrice);
    }
    if (this.layer0Options.threeSystem?.pLine?.proj) {
      extra.push(this.layer0Options.threeSystem.pLine.proj);
    }
    if (this.layer0Options.threeSystem?.macroLine?.proj && this.col.length > 0) {
      const mProj = this.layer0Options.threeSystem.macroLine.proj;
      const lastClose = this.col.close[this.col.length - 1];
      if (lastClose > 0 && mProj <= lastClose * 1.35 && mProj >= lastClose * 0.75) {
        extra.push(mProj);
      }
    }
    if (this.layer0Options.threeSystem?.box20) {
      extra.push(this.layer0Options.threeSystem.box20[0], this.layer0Options.threeSystem.box20[1]);
    }
    this.viewport = computeViewportSlice(
      this.col,
      this.visibleEndIdx || this.col.length,
      this.visibleBars,
      this.scrollOffset,
      this.layout,
      this.logScale,
      extra,
      {
        rightMarginSlots: this.rightMarginSlots,
        priceScaleZoom: this.priceScaleZoom,
        priceScalePan: this.priceScalePan,
      },
    );
  }

  private invalidate(d0: boolean, d1: boolean, d2: boolean): void {
    if (d0) this.dirty0 = true;
    if (d1) this.dirty1 = true;
    if (d2) this.dirty2 = true;
    this.scheduleFrame();
  }

  private scheduleFrame(): void {
    if (typeof requestAnimationFrame !== 'function') return;
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.flushDirtyLayers();
    });
  }

  /**
   * 同步刷新所有标记为 dirty 的图层（准星移动时仅执行 Layer 2）。
   */
  flushDirtyLayers(): void {
    const effTick = this.tick ?? this.layer0Options.tick ?? this.corridor?.tick;
    if (this.dirty0 && this.ctx0) {
      renderBaseLayer0(this.ctx0, this.col, this.viewport, this.layout, this.palette, {
        ...this.layer0Options,
        maskDates: this.maskDates || this.layer0Options.maskDates,
        symbol: this.symbol || this.layer0Options.symbol,
        tick: effTick,
      });
      this.dirty0 = false;
    }
    if (this.dirty1 && this.ctx1) {
      renderInteractiveLayer1(this.ctx1, this.viewport, this.layout, this.palette, {
        symbol: this.symbol,
        tick: effTick,
        corridor: this.corridor,
        corridorSizing: this.corridorSizing,
        activeHandle: this.draggingHandle,
        activeOrderDrag: this.draggingOrderLine,
        activePosition: this.activePosition,
        pendingEntry: this.pendingEntry,
        causalTrades: this.causalTrades,
        drawings: this.drawings,
        draftDrawing: this.draftDrawing,
        selectedDrawingId: this.selectedDrawingId,
        replayCutPreviewIdx: this.replayCutMode ? this.replayCutPreviewIdx : null,
      });
      this.dirty1 = false;
    }
    if (this.dirty2 && this.ctx2) {
      const snap = renderCrosshairLayer2(
        this.ctx2,
        this.col,
        this.viewport,
        this.layout,
        this.palette,
        this.mousePos,
        this.symbol,
        this.maskDates,
        effTick,
      );
      this.dirty2 = false;
      this.onCrosshairChange?.(snap);
    }
  }

  /**
   * 仅更新并同步渲染 Layer 2 十字准星（供 120fps 鼠标移动与 tools/bench_v2.js 帧耗时实测）。
   */
  renderCrosshairAt(x: number, y: number): CrosshairSnapshot | null {
    this.mousePos = { x, y };
    if (!this.ctx2) return null;
    const effTick = this.tick ?? this.layer0Options.tick ?? this.corridor?.tick;
    const snap = renderCrosshairLayer2(
      this.ctx2,
      this.col,
      this.viewport,
      this.layout,
      this.palette,
      this.mousePos,
      this.symbol,
      this.maskDates,
      effTick,
    );
    this.dirty2 = false;
    return snap;
  }

  /**
   * 同步缩放并重绘 Layer 0 + Layer 1（供滚轮缩放与 tools/bench_v2.js 5,000 根 K 线缩放基准实测）。
   */
  renderZoomFrame(nextVisibleBars: number): void {
    this.visibleBars = Math.max(10, Math.min(Math.max(10, this.col.length), Math.round(nextVisibleBars)));
    this.recomputeViewport();
    const effTick = this.tick ?? this.layer0Options.tick ?? this.corridor?.tick;
    if (this.ctx0) {
      renderBaseLayer0(this.ctx0, this.col, this.viewport, this.layout, this.palette, {
        ...this.layer0Options,
        maskDates: this.maskDates || this.layer0Options.maskDates,
        symbol: this.symbol || this.layer0Options.symbol,
        tick: effTick,
      });
      this.dirty0 = false;
    }
    if (this.ctx1 && (this.corridor?.enabled || this.causalTrades.length || this.drawings.length || this.activePosition || this.pendingEntry)) {
      renderInteractiveLayer1(this.ctx1, this.viewport, this.layout, this.palette, {
        symbol: this.symbol,
        tick: effTick,
        corridor: this.corridor,
        corridorSizing: this.corridorSizing,
        activeHandle: this.draggingHandle,
        activeOrderDrag: this.draggingOrderLine,
        activePosition: this.activePosition,
        pendingEntry: this.pendingEntry,
        causalTrades: this.causalTrades,
        drawings: this.drawings,
        draftDrawing: this.draftDrawing,
        selectedDrawingId: this.selectedDrawingId,
        replayCutPreviewIdx: this.replayCutMode ? this.replayCutPreviewIdx : null,
      });
      this.dirty1 = false;
    }
  }

  // -------------------------------------------------------------------------
  // Pointer & Wheel Handlers
  // -------------------------------------------------------------------------

  private localCoords(e: PointerEvent | WheelEvent): { x: number; y: number } {
    const el = this.canvases?.[2];
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private handleDblClick = (e: MouseEvent): void => {
    const pos = this.localCoords(e as unknown as PointerEvent);
    if (pos.x >= this.layout.mainWidth) {
      this.resetPriceScale();
    } else {
      this.zoomToLatest();
    }
  };

  private handlePointerDown = (e: PointerEvent): void => {
    const pos = this.localCoords(e);
    this.mousePos = pos;
    try {
      this.canvases?.[2].setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointer errors
    }

    // 0a. TradingView Bar Replay Cut-Point Selection Mode
    if (this.replayCutMode && pos.x <= this.layout.mainWidth && this.col.length > 0) {
      const pickedIdx = xToBarIndex(pos.x, this.viewport);
      this.replayCutPreviewIdx = null;
      this.onReplayCutPick?.(pickedIdx);
      this.invalidate(false, true, true);
      return;
    }

    // 0b. Right Price-Axis vertical drag zoom (TradingView style)
    if (pos.x > this.layout.mainWidth && pos.y <= this.layout.klineBottom) {
      this.yAxisScaling = { startY: pos.y, startZoom: this.priceScaleZoom };
      return;
    }

    // 1. Corridor Handle Drag check (0ms live risk sizing!)
    const hit = hitTestCorridorHandle(pos.x, pos.y, this.corridor, this.viewport, this.layout);
    if (hit && this.corridor) {
      this.draggingHandle = hit;
      this.invalidate(false, true, true);
      return;
    }

    // 1b. Live Position SL/TP or Pending Entry Line Drag check
    const orderHit = hitTestOrderLine(pos.x, pos.y, this.activePosition, this.pendingEntry, this.viewport, this.layout);
    if (orderHit && this.onOrderLineChange) {
      this.draggingOrderLine = orderHit;
      this.invalidate(false, true, true);
      return;
    }

    // 2. Drawing Tool Creation
    if (this.activeTool !== 'cursor' && this.activeTool !== 'corridor' && pos.x <= this.layout.mainWidth) {
      const pt = this.magnetSnap
        ? snapPriceToBarOhlc(pos.x, pos.y, this.col, this.viewport, this.layout)
        : { barIdx: xToBarIndex(pos.x, this.viewport), price: yToPrice(pos.y, this.viewport, this.layout), snapped: false };

      if (this.activeTool === 'hline') {
        const next: ChartDrawingItem = {
          id: `dr_${Date.now()}`,
          kind: 'hline',
          barIdx1: pt.barIdx,
          price1: pt.price,
          barIdx2: pt.barIdx,
          price2: pt.price,
          color: this.drawColor,
          lineWidth: this.drawLineWidth,
        };
        this.drawings = [...this.drawings, next];
        this.selectedDrawingId = next.id;
        this.onSelectedDrawingChange?.(next.id);
        this.onDrawingsChange?.(this.drawings);
        this.onToolAutoReset?.();
        this.invalidate(false, true, true);
        return;
      }

      if (this.activeTool === 'text') {
        if (this.onTextPromptRequest) {
          this.onTextPromptRequest(pt.barIdx, pt.price);
          this.onToolAutoReset?.();
          this.invalidate(false, true, true);
          return;
        }
        const label = typeof window !== 'undefined' ? window.prompt('输入图表标注文字：', '关键突破位') : '标注';
        if (label && label.trim()) {
          const next: ChartDrawingItem = {
            id: `dr_${Date.now()}`,
            kind: 'text',
            barIdx1: pt.barIdx,
            price1: pt.price,
            barIdx2: pt.barIdx,
            price2: pt.price,
            text: label.trim().slice(0, 32),
            color: this.drawColor,
            lineWidth: this.drawLineWidth,
          };
          this.drawings = [...this.drawings, next];
          this.selectedDrawingId = next.id;
          this.onSelectedDrawingChange?.(next.id);
          this.onDrawingsChange?.(this.drawings);
        }
        this.onToolAutoReset?.();
        this.invalidate(false, true, true);
        return;
      }

      this.draftDrawing = {
        id: `dr_${Date.now()}`,
        kind: this.activeTool,
        barIdx1: pt.barIdx,
        price1: pt.price,
        barIdx2: pt.barIdx,
        price2: pt.price,
        color: this.drawColor,
        lineWidth: this.drawLineWidth,
      };
      this.invalidate(false, true, true);
      return;
    }

    // 2b. Hit-test existing drawings for selection & anchor/body dragging in cursor mode
    if (pos.x <= this.layout.mainWidth) {
      const drHit = hitTestDrawing(pos.x, pos.y, this.drawings, this.viewport, this.layout);
      if (drHit) {
        const found = this.drawings.find((d) => d.id === drHit.id);
        this.selectedDrawingId = drHit.id;
        this.onSelectedDrawingChange?.(drHit.id);
        if (found && !found.locked) {
          this.draggingDrawing = {
            id: found.id,
            part: drHit.part,
            startBarIdx: xToBarIndex(pos.x, this.viewport),
            startPrice: yToPrice(pos.y, this.viewport, this.layout),
            orig: { ...found },
          };
        }
        this.invalidate(false, true, true);
        return;
      }
      if (this.selectedDrawingId !== null) {
        this.selectedDrawingId = null;
        this.onSelectedDrawingChange?.(null);
        this.invalidate(false, true, false);
      }
    }

    // 3. Pan viewport
    this.panning = { startX: pos.x, startOffset: this.scrollOffset };
    this.invalidate(false, false, true);
  };

  private handlePointerMove = (e: PointerEvent): void => {
    const pos = this.localCoords(e);
    this.mousePos = pos;

    // 0a. Replay Cut-Point Hover Preview
    if (this.replayCutMode && pos.x <= this.layout.mainWidth && this.col.length > 0) {
      const hoverIdx = xToBarIndex(pos.x, this.viewport);
      if (hoverIdx !== this.replayCutPreviewIdx) {
        this.replayCutPreviewIdx = hoverIdx;
        this.invalidate(false, true, true);
      } else {
        this.invalidate(false, false, true);
      }
      if (this.canvases?.[2]) this.canvases[2].style.cursor = 'col-resize';
      return;
    }

    // 0b. Right Price-Axis vertical zoom drag
    if (this.yAxisScaling) {
      const dy = pos.y - this.yAxisScaling.startY;
      const factor = Math.exp(-dy * 0.006);
      this.priceScaleZoom = Math.max(0.25, Math.min(6, this.yAxisScaling.startZoom * factor));
      this.recomputeViewport();
      this.invalidate(true, true, true);
      return;
    }

    // 1. Dragging 2N Stop-Loss Corridor Handle -> 0ms recalculate lots & R-multiple on Layer 1 ONLY!
    if (this.draggingHandle && this.corridor) {
      const snapped = this.magnetSnap
        ? snapPriceToBarOhlc(pos.x, pos.y, this.col, this.viewport, this.layout, 8)
        : { price: yToPrice(pos.y, this.viewport, this.layout) };
      const px = Math.max(this.corridor.tick || 0.01, snapped.price);
      const next: RiskCorridorState = { ...this.corridor };

      if (this.draggingHandle === 'entry') {
        const stopOffset = this.corridor.entryPrice - this.corridor.stopPrice;
        const targetOffset = this.corridor.targetPrice - this.corridor.entryPrice;
        next.entryPrice = px;
        next.stopPrice = Math.max(next.tick || 0.01, px - stopOffset);
        next.targetPrice = Math.max(next.tick || 0.01, px + targetOffset);
      } else if (this.draggingHandle === 'stop') {
        next.stopPrice = px;
      } else {
        next.targetPrice = px;
      }

      this.corridor = next;
      this.corridorSizing = computeRiskCorridorSizing(next);
      this.onCorridorChange?.(next, this.corridorSizing);
      this.invalidate(false, true, true);
      return;
    }

    // 1a-2. Dragging live position SL / TP or Pending Entry order line
    if (this.draggingOrderLine) {
      const snapped = this.magnetSnap
        ? snapPriceToBarOhlc(pos.x, pos.y, this.col, this.viewport, this.layout, 7)
        : { price: yToPrice(pos.y, this.viewport, this.layout) };
      const px = Math.max(0.001, snapped.price);
      if (this.draggingOrderLine === 'pos_stop' && this.activePosition) {
        this.activePosition = { ...this.activePosition, stopPrice: px };
      } else if (this.draggingOrderLine === 'pos_target' && this.activePosition) {
        this.activePosition = { ...this.activePosition, targetPrice: px };
      } else if (this.draggingOrderLine === 'pending_entry' && this.pendingEntry) {
        this.pendingEntry = { ...this.pendingEntry, price: px };
      }
      this.onOrderLineChange?.(this.draggingOrderLine, px, false);
      this.invalidate(false, true, true);
      return;
    }

    // 1b. Dragging selected drawing anchor or body
    if (this.draggingDrawing) {
      const pt = this.magnetSnap
        ? snapPriceToBarOhlc(pos.x, pos.y, this.col, this.viewport, this.layout, 9)
        : { barIdx: xToBarIndex(pos.x, this.viewport), price: yToPrice(pos.y, this.viewport, this.layout), snapped: false };
      const { id, part, orig, startBarIdx, startPrice } = this.draggingDrawing;
      this.drawings = this.drawings.map((d) => {
        if (d.id !== id) return d;
        if (part === 'p1') return { ...d, barIdx1: pt.barIdx, price1: pt.price };
        if (part === 'p2') return { ...d, barIdx2: pt.barIdx, price2: pt.price };
        if (part === 'p3') return { ...d, price3: pt.price };
        const dBar = pt.barIdx - startBarIdx;
        if (d.kind === 'hline') {
          return { ...d, price1: pt.price, price2: pt.price };
        }
        const priceRatio = startPrice > 0 && this.logScale ? pt.price / startPrice : null;
        const dPrice = pt.price - startPrice;
        const moveP = (p: number) => Math.max(0.0001, priceRatio !== null ? p * priceRatio : p + dPrice);
        return {
          ...d,
          barIdx1: Math.max(0, orig.barIdx1 + dBar),
          barIdx2: Math.max(0, orig.barIdx2 + dBar),
          price1: moveP(orig.price1),
          price2: moveP(orig.price2),
          price3: orig.price3 !== undefined ? moveP(orig.price3) : undefined,
        };
      });
      this.invalidate(false, true, true);
      return;
    }

    // 2. Active drawing draft
    if (this.draftDrawing) {
      const pt = this.magnetSnap
        ? snapPriceToBarOhlc(pos.x, pos.y, this.col, this.viewport, this.layout)
        : { barIdx: xToBarIndex(pos.x, this.viewport), price: yToPrice(pos.y, this.viewport, this.layout), snapped: false };
      this.draftDrawing = {
        ...this.draftDrawing,
        barIdx2: pt.barIdx,
        price2: pt.price,
        price3: this.draftDrawing.kind === 'channel' ? this.draftDrawing.price1 * 0.96 : undefined,
      };
      this.invalidate(false, true, true);
      return;
    }

    // 3. Panning
    if (this.panning) {
      const deltaBars = Math.round((pos.x - this.panning.startX) / Math.max(1, this.viewport.barPitch));
      const maxScroll = Math.max(0, (this.visibleEndIdx || this.col.length) - 10);
      const nextOffset = Math.max(0, Math.min(maxScroll, this.panning.startOffset + deltaBars));
      if (nextOffset !== this.scrollOffset) {
        this.scrollOffset = nextOffset;
        this.recomputeViewport();
        this.invalidate(true, true, true);
        return;
      }
    }

    // 4. Pure hover: update cursor hint + redraw ONLY Layer 2 Crosshair!
    if (this.canvases?.[2]) {
      if (pos.x > this.layout.mainWidth && pos.y <= this.layout.klineBottom) {
        this.canvases[2].style.cursor = 'ns-resize';
      } else {
        const hoverHandle = hitTestCorridorHandle(pos.x, pos.y, this.corridor, this.viewport, this.layout);
        const hoverOrder = !hoverHandle && this.onOrderLineChange
          ? hitTestOrderLine(pos.x, pos.y, this.activePosition, this.pendingEntry, this.viewport, this.layout)
          : null;
        const hoverDraw = !hoverHandle && !hoverOrder && this.activeTool === 'cursor'
          ? hitTestDrawing(pos.x, pos.y, this.drawings, this.viewport, this.layout)
          : null;
        this.canvases[2].style.cursor = hoverHandle || hoverOrder
          ? 'ns-resize'
          : hoverDraw
            ? 'move'
            : 'crosshair';
      }
    }
    this.invalidate(false, false, true);
  };

  private handlePointerUp = (e: PointerEvent): void => {
    try {
      if (this.canvases?.[2].hasPointerCapture(e.pointerId)) {
        this.canvases[2].releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (this.yAxisScaling) {
      this.yAxisScaling = null;
    }
    if (this.draggingHandle) {
      this.draggingHandle = null;
      this.invalidate(false, true, false);
    }
    if (this.draggingOrderLine) {
      const kind = this.draggingOrderLine;
      const committedPx =
        kind === 'pos_stop'
          ? this.activePosition?.stopPrice
          : kind === 'pos_target'
            ? this.activePosition?.targetPrice
            : this.pendingEntry?.price;
      this.draggingOrderLine = null;
      if (typeof committedPx === 'number' && committedPx > 0) {
        this.onOrderLineChange?.(kind, committedPx, true);
      }
      this.invalidate(false, true, false);
    }
    if (this.draggingDrawing) {
      this.draggingDrawing = null;
      this.onDrawingsChange?.(this.drawings);
      this.invalidate(false, true, false);
    }
    if (this.draftDrawing) {
      const created = this.draftDrawing;
      this.drawings = [...this.drawings, created];
      this.selectedDrawingId = created.id;
      this.draftDrawing = null;
      this.onSelectedDrawingChange?.(created.id);
      this.onDrawingsChange?.(this.drawings);
      this.onToolAutoReset?.();
      this.invalidate(false, true, false);
    }
    this.panning = null;
  };

  private handlePointerLeave = (): void => {
    if (!this.draggingHandle && !this.draggingOrderLine && !this.panning && !this.draftDrawing && !this.draggingDrawing && !this.yAxisScaling) {
      this.mousePos = null;
      if (this.replayCutPreviewIdx !== null) {
        this.replayCutPreviewIdx = null;
        this.invalidate(false, true, true);
      } else {
        this.invalidate(false, false, true);
      }
    }
  };

  private handleWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (this.col.length === 0) return;
    // Cursor-anchored zoom (TradingView style): keep the bar under cursor stable while zooming
    const pos = this.localCoords(e);
    const totalVisible = Math.max(1, this.visibleEndIdx || this.col.length);
    const anchorIdx = xToBarIndex(Math.min(this.layout.mainWidth, Math.max(0, pos.x)), this.viewport);
    const relSlot = this.viewport.slotCount > 0 ? Math.max(0, Math.min(1, pos.x / Math.max(1, this.layout.mainWidth))) : 0.85;

    const factor = e.deltaY > 0 ? 1.14 : 0.88;
    const maxVisible = Math.max(20, totalVisible);
    const nextBars = Math.max(14, Math.min(maxVisible, Math.round(this.visibleBars * factor)));
    if (nextBars !== this.visibleBars) {
      this.visibleBars = nextBars;
      // Preserve anchor bar horizontal position if user is scrolled back or hovering left of latest edge
      if (this.scrollOffset > 0 || relSlot < 0.78) {
        const targetEndIdx = Math.round(anchorIdx + nextBars * (1 - relSlot));
        const maxScroll = Math.max(0, totalVisible - 10);
        this.scrollOffset = Math.max(0, Math.min(maxScroll, totalVisible - 1 - targetEndIdx));
      }
      this.recomputeViewport();
      this.invalidate(true, true, true);
    }
  };
}

export function formatCrosshairHudText(snap: CrosshairSnapshot | null, symbol = '', tick?: number): string {
  if (!snap) return '';
  const chg = formatSignedPct(snap.chgPct);
  return `${snap.date}  开 ${formatPrice(snap.open, symbol, undefined, tick)}  高 ${formatPrice(snap.high, symbol, undefined, tick)}  低 ${formatPrice(snap.low, symbol, undefined, tick)}  收 ${formatPrice(snap.close, symbol, undefined, tick)} (${chg.text})`;
}
