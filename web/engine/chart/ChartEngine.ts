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
  renderInteractiveLayer1,
  snapPriceToBarOhlc,
  type CausalTradeLink,
  type ChartDrawingItem,
  type CorridorHandleKind,
  type DrawingToolKind,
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
  symbol?: string;
  layer0Options?: Layer0RenderOptions;
  corridor?: RiskCorridorState | null;
  causalTrades?: readonly CausalTradeLink[];
  drawings?: readonly ChartDrawingItem[];
  onCorridorChange?: (next: RiskCorridorState, sizing: RiskCorridorSizingResult) => void;
  onCrosshairChange?: (snap: CrosshairSnapshot | null) => void;
  onDrawingsChange?: (drawings: ChartDrawingItem[]) => void;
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

  // Price axis pill
  if (y <= layout.klineBottom) {
    ctx.fillStyle = palette.accent;
    ctx.fillRect(layout.mainWidth + 1, y - 10, layout.priceAxisWidth - 2, 20);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '11px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(formatPrice(cursorPrice, symbol), layout.mainWidth + 5, y);
  }

  // Date axis pill
  const dateStr = col.dates[barIdx]?.slice(0, 10) || '';
  const pillW = 78;
  const pillX = Math.max(2, Math.min(layout.mainWidth - pillW - 2, snapX - pillW * 0.5));
  ctx.fillStyle = palette.textPrimary;
  ctx.fillRect(pillX, layout.volumeBottom + 2, pillW, layout.timeAxisHeight - 4);
  ctx.fillStyle = palette.bgSurface;
  ctx.font = '11px monospace';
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
  private rafId: number | null = null;

  private col: ColumnarBars = barsToColumnar([], 'init_empty');
  private layout: ChartLayoutMetrics = computeChartLayout(960, 520);
  private viewport: ViewportSlice = computeViewportSlice(this.col, 0, 120, 0, this.layout, true);
  private palette: ChartThemePalette = resolveChartPalette('light', 'cn');

  public visibleEndIdx = 0;
  public visibleBars = 140;
  public scrollOffset = 0;
  public logScale = true;
  public magnetSnap = true;
  public activeTool: DrawingToolKind = 'cursor';
  public symbol = '';

  private layer0Options: Layer0RenderOptions = {};
  private corridor: RiskCorridorState | null = null;
  private corridorSizing: RiskCorridorSizingResult | null = null;
  private causalTrades: readonly CausalTradeLink[] = [];
  private drawings: ChartDrawingItem[] = [];
  private draftDrawing: ChartDrawingItem | null = null;

  private mousePos: { x: number; y: number } | null = null;
  private draggingHandle: CorridorHandleKind | null = null;
  private panning: { startX: number; startOffset: number } | null = null;

  private dirty0 = true;
  private dirty1 = true;
  private dirty2 = true;

  private onCorridorChange?: (next: RiskCorridorState, sizing: RiskCorridorSizingResult) => void;
  private onCrosshairChange?: (snap: CrosshairSnapshot | null) => void;
  private onDrawingsChange?: (drawings: ChartDrawingItem[]) => void;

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
    this.layout = computeChartLayout(width, height);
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

    this.resizeToContainer();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resizeToContainer());
      this.resizeObserver.observe(container);
    }

    c2.addEventListener('pointerdown', this.handlePointerDown);
    c2.addEventListener('pointermove', this.handlePointerMove);
    c2.addEventListener('pointerup', this.handlePointerUp);
    c2.addEventListener('pointerleave', this.handlePointerLeave);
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
    if (this.canvases) {
      const c2 = this.canvases[2];
      c2.removeEventListener('pointerdown', this.handlePointerDown);
      c2.removeEventListener('pointermove', this.handlePointerMove);
      c2.removeEventListener('pointerup', this.handlePointerUp);
      c2.removeEventListener('pointerleave', this.handlePointerLeave);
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

    this.layout = computeChartLayout(w, h);
    this.recomputeViewport();
    this.invalidate(true, true, true);
  }

  applyConfig(cfg: ChartEngineConfig): void {
    if (cfg.theme || cfg.upDownMode) {
      this.palette = resolveChartPalette(cfg.theme ?? 'light', cfg.upDownMode ?? 'cn');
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
    if (cfg.symbol !== undefined) {
      this.symbol = cfg.symbol;
      this.dirty0 = true;
      this.dirty1 = true;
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
    if (cfg.causalTrades !== undefined) {
      this.causalTrades = cfg.causalTrades;
      this.dirty1 = true;
    }
    if (cfg.drawings !== undefined) {
      this.drawings = [...cfg.drawings];
      this.dirty1 = true;
    }
    if (cfg.onCorridorChange) this.onCorridorChange = cfg.onCorridorChange;
    if (cfg.onCrosshairChange) this.onCrosshairChange = cfg.onCrosshairChange;
    if (cfg.onDrawingsChange) this.onDrawingsChange = cfg.onDrawingsChange;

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
    this.onDrawingsChange?.([]);
    this.invalidate(false, true, false);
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
    if (this.dirty0 && this.ctx0) {
      renderBaseLayer0(this.ctx0, this.col, this.viewport, this.layout, this.palette, {
        ...this.layer0Options,
        symbol: this.symbol || this.layer0Options.symbol,
      });
      this.dirty0 = false;
    }
    if (this.dirty1 && this.ctx1) {
      renderInteractiveLayer1(this.ctx1, this.viewport, this.layout, this.palette, {
        symbol: this.symbol,
        corridor: this.corridor,
        corridorSizing: this.corridorSizing,
        activeHandle: this.draggingHandle,
        causalTrades: this.causalTrades,
        drawings: this.drawings,
        draftDrawing: this.draftDrawing,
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
    const snap = renderCrosshairLayer2(
      this.ctx2,
      this.col,
      this.viewport,
      this.layout,
      this.palette,
      this.mousePos,
      this.symbol,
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
    if (this.ctx0) {
      renderBaseLayer0(this.ctx0, this.col, this.viewport, this.layout, this.palette, {
        ...this.layer0Options,
        symbol: this.symbol || this.layer0Options.symbol,
      });
      this.dirty0 = false;
    }
    if (this.ctx1 && (this.corridor?.enabled || this.causalTrades.length || this.drawings.length)) {
      renderInteractiveLayer1(this.ctx1, this.viewport, this.layout, this.palette, {
        symbol: this.symbol,
        corridor: this.corridor,
        corridorSizing: this.corridorSizing,
        activeHandle: this.draggingHandle,
        causalTrades: this.causalTrades,
        drawings: this.drawings,
        draftDrawing: this.draftDrawing,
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

  private handlePointerDown = (e: PointerEvent): void => {
    const pos = this.localCoords(e);
    this.mousePos = pos;
    try {
      this.canvases?.[2].setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointer errors
    }

    // 1. Corridor Handle Drag check (0ms live risk sizing!)
    const hit = hitTestCorridorHandle(pos.x, pos.y, this.corridor, this.viewport, this.layout);
    if (hit && this.corridor) {
      this.draggingHandle = hit;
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
        };
        this.drawings = [...this.drawings, next];
        this.onDrawingsChange?.(this.drawings);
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
      };
      this.invalidate(false, true, true);
      return;
    }

    // 3. Pan viewport
    this.panning = { startX: pos.x, startOffset: this.scrollOffset };
    this.invalidate(false, false, true);
  };

  private handlePointerMove = (e: PointerEvent): void => {
    const pos = this.localCoords(e);
    this.mousePos = pos;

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

    // 2. Active drawing draft
    if (this.draftDrawing) {
      const pt = this.magnetSnap
        ? snapPriceToBarOhlc(pos.x, pos.y, this.col, this.viewport, this.layout)
        : { barIdx: xToBarIndex(pos.x, this.viewport), price: yToPrice(pos.y, this.viewport, this.layout), snapped: false };
      this.draftDrawing = { ...this.draftDrawing, barIdx2: pt.barIdx, price2: pt.price };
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
      const hoverHandle = hitTestCorridorHandle(pos.x, pos.y, this.corridor, this.viewport, this.layout);
      this.canvases[2].style.cursor = hoverHandle
        ? 'ns-resize'
        : this.activeTool !== 'cursor' && this.activeTool !== 'corridor'
          ? 'crosshair'
          : 'crosshair';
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

    if (this.draggingHandle) {
      this.draggingHandle = null;
      this.invalidate(false, true, false);
    }
    if (this.draftDrawing) {
      this.drawings = [...this.drawings, this.draftDrawing];
      this.draftDrawing = null;
      this.onDrawingsChange?.(this.drawings);
      this.invalidate(false, true, false);
    }
    this.panning = null;
  };

  private handlePointerLeave = (): void => {
    if (!this.draggingHandle && !this.panning && !this.draftDrawing) {
      this.mousePos = null;
      this.invalidate(false, false, true);
    }
  };

  private handleWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (this.col.length === 0) return;
    const factor = e.deltaY > 0 ? 1.14 : 0.88;
    const maxVisible = Math.max(20, this.visibleEndIdx || this.col.length);
    const nextBars = Math.max(16, Math.min(maxVisible, Math.round(this.visibleBars * factor)));
    if (nextBars !== this.visibleBars) {
      this.visibleBars = nextBars;
      this.recomputeViewport();
      this.invalidate(true, true, true);
    }
  };
}

export function formatCrosshairHudText(snap: CrosshairSnapshot | null, symbol = ''): string {
  if (!snap) return '';
  const chg = formatSignedPct(snap.chgPct);
  return `${snap.date}  开 ${formatPrice(snap.open, symbol)}  高 ${formatPrice(snap.high, symbol)}  低 ${formatPrice(snap.low, symbol)}  收 ${formatPrice(snap.close, symbol)} (${chg.text})`;
}
