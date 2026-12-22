/**
 * Layer 1 交互式 2N 止损走廊、因果成交连线与画线磁吸引擎 (web/engine/chart/RiskCorridor.ts)
 *
 * 杀手级特性 1 —— 画线即风控（交互式 2N 止损走廊）：
 *   在主图上下拖拽进场线、2N 止损线或目标止盈线，0ms 同步反算单笔风险金额、建议手数与盈亏比 R 倍数：
 *     · A股严格遵守：仅做多、1 手 = 100 股整手向下取整、全额现金上限、涨跌停板校验、万 2.5 佣金(最低5元) + 卖出 0.05% 印花税；
 *     · 期货严格遵守：多空双向、合约乘数、保证金占用比例与强平缓冲提示。
 *
 * 杀手级特性 2 —— 手动复盘 × 策略信号同轨因果对照：
 *   在同一 K 线画布并排标注手动复盘开平仓连线与规则引擎进出连线。
 */

import { aShareCost, futuresCost, roundTick } from '../../../src/markets/marketRules.js';
import { formatCompactNumber, formatPrice } from '../../utils/format.ts';
import type { ColumnarBars } from '../bridge/columnarBars.ts';
import type { Canvas2DLike, ChartThemePalette } from './CandleBatcher.ts';
import {
  barIndexToX,
  priceToY,
  xToBarIndex,
  yToPrice,
  type ChartLayoutMetrics,
  type ViewportSlice,
} from './Scales.ts';

export type DrawingToolKind =
  | 'cursor'
  | 'corridor'
  | 'hline'
  | 'segment'
  | 'ray'
  | 'channel'
  | 'fib'
  | 'rect'
  | 'ruler'
  | 'rrbox'
  | 'text';
export type CorridorHandleKind = 'entry' | 'stop' | 'target';
export type OrderLineDragKind = 'pos_stop' | 'pos_target' | 'pending_entry';

export interface ActivePositionOverlay {
  direction: 'long' | 'short';
  entryPrice: number;
  entryIdx: number;
  lots: number;
  unitText: string;
  floatingPnL: number;
  stopPrice?: number | null;
  targetPrice?: number | null;
  liqPrice?: number | null;
}

export interface PendingEntryOverlay {
  direction: 'long' | 'short';
  orderType: 'stop' | 'limit';
  price: number;
  lots: number;
  unitText: string;
  stopPrice?: number | null;
  targetPrice?: number | null;
}

export interface RiskCorridorState {
  enabled: boolean;
  market: 'ashare' | 'futures';
  symbol: string;
  direction: 'long' | 'short';
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  equity: number;
  riskPct: number; // e.g. 0.01 for 1%
  atr20: number;
  multiplier: number; // 100 for A-share, contract multiplier for Futures
  tick: number;
  marginRate: number; // 1.0 for A-share, e.g. 0.10 for Futures
  limitPct?: number | null;
  prevClose?: number | null;
}

export interface RiskCorridorSizingResult {
  valid: boolean;
  reason?: string;
  direction: 'long' | 'short';
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  riskBudgetCash: number;
  stopDistance: number;
  stopPct: number;
  atrMultiple: number | null;
  rrRatio: number;
  suggestedLots: number;
  sharesOrUnits: number;
  unitLabel: string;
  notionalValue: number;
  marginRequired: number;
  marginOccupancyPct: number;
  actualRiskCash: number;
  expectedRewardCash: number;
  estimatedRoundTripFee: number;
  limitBlocked: boolean;
  limitMessage: string | null;
}

export interface ChartDrawingItem {
  id: string;
  kind: Exclude<DrawingToolKind, 'cursor' | 'corridor'>;
  barIdx1: number;
  price1: number;
  barIdx2: number;
  price2: number;
  /** Optional 3rd anchor for parallel channel offset or R/R stop price. */
  price3?: number;
  text?: string;
  color?: string;
  lineWidth?: number;
  locked?: boolean;
}

export interface CausalTradeLink {
  source: 'manual' | 'strategy';
  direction: 'long' | 'short';
  entryIdx: number;
  entryPrice: number;
  exitIdx: number;
  exitPrice: number;
  lots: number;
  netPnL: number;
  tag?: string;
}

/**
 * 0ms 纯函数同步反算 2N 止损走廊风控仓位（严格隔离 A 股 100 股整手/全额/印花税 vs 期货乘数/保证金/双向）。
 */
export function computeRiskCorridorSizing(cfg: RiskCorridorState): RiskCorridorSizingResult {
  const isAShare = cfg.market === 'ashare';
  const dir: 'long' | 'short' = isAShare ? 'long' : cfg.direction;
  const tick = cfg.tick > 0 ? cfg.tick : isAShare ? 0.01 : 1;
  const entryPrice = roundTick(cfg.entryPrice, tick);
  const stopPrice = roundTick(cfg.stopPrice, tick);
  const targetPrice = roundTick(cfg.targetPrice, tick);
  const equity = Math.max(0, Number(cfg.equity) || 0);
  const riskPct = Math.max(0.0005, Math.min(0.5, Number(cfg.riskPct) || 0.01));
  const riskBudgetCash = equity * riskPct;
  const mult = isAShare ? 100 : Math.max(1, Number(cfg.multiplier) || 10);
  const marginRate = isAShare ? 1.0 : Math.max(0.03, Math.min(1, Number(cfg.marginRate) || 0.1));

  const stopValid = dir === 'long' ? stopPrice < entryPrice : stopPrice > entryPrice;
  const stopDistance = Math.abs(entryPrice - stopPrice);
  const rewardDistance = dir === 'long' ? Math.max(0, targetPrice - entryPrice) : Math.max(0, entryPrice - targetPrice);

  if (!(entryPrice > 0) || !stopValid || !(stopDistance > 0)) {
    return {
      valid: false,
      reason: dir === 'long' ? '做多止损价必须低于进场价' : '做空止损价必须高于进场价',
      direction: dir,
      entryPrice,
      stopPrice,
      targetPrice,
      riskBudgetCash,
      stopDistance: 0,
      stopPct: 0,
      atrMultiple: null,
      rrRatio: 0,
      suggestedLots: 0,
      sharesOrUnits: 0,
      unitLabel: isAShare ? '0手 (0股)' : '0手',
      notionalValue: 0,
      marginRequired: 0,
      marginOccupancyPct: 0,
      actualRiskCash: 0,
      expectedRewardCash: 0,
      estimatedRoundTripFee: 0,
      limitBlocked: false,
      limitMessage: null,
    };
  }

  const riskPerLot = stopDistance * mult;
  const rawRiskLots = Math.floor(riskBudgetCash / riskPerLot);
  const perLotMargin = entryPrice * mult * marginRate;
  const maxAffordableLots = perLotMargin > 0 ? Math.floor((equity * 0.98) / perLotMargin) : 0;
  const suggestedLots = Math.max(0, Math.min(rawRiskLots, maxAffordableLots));
  const sharesOrUnits = suggestedLots * mult;

  const notionalValue = entryPrice * sharesOrUnits;
  const marginRequired = notionalValue * marginRate;
  const marginOccupancyPct = equity > 0 ? (marginRequired / equity) * 100 : 0;
  const actualRiskCash = suggestedLots * riskPerLot;
  const expectedRewardCash = suggestedLots * rewardDistance * mult;
  const stopPct = (stopDistance / entryPrice) * 100;
  const atrMultiple = cfg.atr20 > 0 ? stopDistance / cfg.atr20 : null;
  const rrRatio = stopDistance > 0 ? rewardDistance / stopDistance : 0;

  let estimatedRoundTripFee = 0;
  if (suggestedLots > 0) {
    if (isAShare) {
      const aSpec = {
        market: 'ashare',
        multiplier: 100,
        fee: { mode: 'rate', value: 0.00025, min: 5 },
        stampTax: /^(?:51|56|58|159)\d{3,4}$/.test(cfg.symbol) ? null : { mode: 'rate', value: 0.0005 },
        transferFee: { mode: 'rate', value: 0.00001 },
      };
      estimatedRoundTripFee =
        aShareCost(aSpec, entryPrice, suggestedLots, { sell: false }) +
        aShareCost(aSpec, stopPrice, suggestedLots, { sell: true });
    } else {
      const fSpec = {
        market: 'futures',
        multiplier: mult,
        fee: { mode: 'rate', value: 0.0001 },
      };
      estimatedRoundTripFee =
        futuresCost(fSpec, entryPrice, suggestedLots) + futuresCost(fSpec, stopPrice, suggestedLots);
    }
  }

  let limitBlocked = false;
  let limitMessage: string | null = null;
  if (isAShare && cfg.prevClose && cfg.prevClose > 0 && cfg.limitPct && cfg.limitPct > 0) {
    const upLimit = roundTick(cfg.prevClose * (1 + cfg.limitPct), tick);
    const dnLimit = roundTick(cfg.prevClose * (1 - cfg.limitPct), tick);
    if (entryPrice >= upLimit - 1e-6) {
      limitBlocked = true;
      limitMessage = `进场价触及涨停板 ${formatPrice(upLimit, cfg.symbol)}（封板排队买不进）`;
    } else if (stopPrice <= dnLimit + 1e-6) {
      limitMessage = `止损位低于当日跌停价 ${formatPrice(dnLimit, cfg.symbol)}（封跌停面临隔日跳空滑点）`;
    }
  }

  const unitLabel = isAShare
    ? `${suggestedLots}手 (${sharesOrUnits}股)`
    : `${suggestedLots}手 (${sharesOrUnits}单位)`;

  return {
    valid: true,
    direction: dir,
    entryPrice,
    stopPrice,
    targetPrice,
    riskBudgetCash,
    stopDistance,
    stopPct,
    atrMultiple,
    rrRatio,
    suggestedLots,
    sharesOrUnits,
    unitLabel,
    notionalValue,
    marginRequired,
    marginOccupancyPct,
    actualRiskCash,
    expectedRewardCash,
    estimatedRoundTripFee: Math.round(estimatedRoundTripFee * 100) / 100,
    limitBlocked,
    limitMessage,
  };
}

/**
 * OHLC 磁吸吸附：距离当前 K 线 O/H/L/C 任一极值在 thresholdPx 像素内自动吸附。
 */
export function snapPriceToBarOhlc(
  mouseX: number,
  mouseY: number,
  col: ColumnarBars,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  thresholdPx = 12,
): { barIdx: number; price: number; snapped: boolean } {
  const barIdx = xToBarIndex(mouseX, vp);
  const rawPrice = yToPrice(mouseY, vp, layout);
  if (barIdx < 0 || barIdx >= col.length) {
    return { barIdx: 0, price: rawPrice, snapped: false };
  }
  const candidates = [col.open[barIdx], col.high[barIdx], col.low[barIdx], col.close[barIdx]];
  let bestPrice = rawPrice;
  let bestDist = thresholdPx + 1;
  for (const c of candidates) {
    const cy = priceToY(c, vp, layout);
    const d = Math.abs(cy - mouseY);
    if (d <= thresholdPx && d < bestDist) {
      bestDist = d;
      bestPrice = c;
    }
  }
  return { barIdx, price: bestPrice, snapped: bestDist <= thresholdPx };
}

/**
 * 命中测试：判断鼠标 Y 是否落在 2N 止损走廊的某条拖拽手柄上。
 */
export function hitTestCorridorHandle(
  mouseX: number,
  mouseY: number,
  corridor: RiskCorridorState | null,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  tolerancePx = 9,
): CorridorHandleKind | null {
  if (!corridor || !corridor.enabled) return null;
  if (mouseX < 0 || mouseX > layout.mainWidth) return null;

  const handles: Array<{ kind: CorridorHandleKind; y: number }> = [
    { kind: 'stop', y: priceToY(corridor.stopPrice, vp, layout) },
    { kind: 'entry', y: priceToY(corridor.entryPrice, vp, layout) },
    { kind: 'target', y: priceToY(corridor.targetPrice, vp, layout) },
  ];

  let hit: CorridorHandleKind | null = null;
  let best = tolerancePx + 1;
  for (const h of handles) {
    const dist = Math.abs(mouseY - h.y);
    if (dist <= tolerancePx && dist < best) {
      best = dist;
      hit = h.kind;
    }
  }
  return hit;
}

/**
 * 命中测试：判断鼠标 Y 是否落在持仓止损线(SL)、持仓止盈线(TP)或预埋进场挂单线上（支持主图直接拖拽改单）。
 */
export function hitTestOrderLine(
  mouseX: number,
  mouseY: number,
  activePosition: ActivePositionOverlay | null | undefined,
  pendingEntry: PendingEntryOverlay | null | undefined,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  tolerancePx = 8,
): OrderLineDragKind | null {
  if (mouseX < 0 || mouseX > layout.mainWidth || mouseY < layout.klineTop || mouseY > layout.klineBottom) {
    return null;
  }
  const candidates: Array<{ kind: OrderLineDragKind; y: number }> = [];
  if (activePosition?.stopPrice && activePosition.stopPrice > 0) {
    candidates.push({ kind: 'pos_stop', y: priceToY(activePosition.stopPrice, vp, layout) });
  }
  if (activePosition?.targetPrice && activePosition.targetPrice > 0) {
    candidates.push({ kind: 'pos_target', y: priceToY(activePosition.targetPrice, vp, layout) });
  }
  if (pendingEntry?.price && pendingEntry.price > 0) {
    candidates.push({ kind: 'pending_entry', y: priceToY(pendingEntry.price, vp, layout) });
  }
  let hit: OrderLineDragKind | null = null;
  let best = tolerancePx + 1;
  for (const c of candidates) {
    const dist = Math.abs(mouseY - c.y);
    if (dist <= tolerancePx && dist < best) {
      best = dist;
      hit = c.kind;
    }
  }
  return hit;
}

/**
 * 命中测试：判断鼠标是否落在某个已绘制图形上（用于点击选中、拖拽移动与 Delete 精准删线）。
 */
export function hitTestDrawing(
  mouseX: number,
  mouseY: number,
  drawings: readonly ChartDrawingItem[],
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  tolerancePx = 8,
): { id: string; part: 'body' | 'p1' | 'p2' | 'p3' } | null {
  if (!drawings.length || mouseX < 0 || mouseX > layout.mainWidth) return null;

  const distPoint = (x: number, y: number) => Math.hypot(mouseX - x, mouseY - y);
  const distToSeg = (x1: number, y1: number, x2: number, y2: number): number => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) return distPoint(x1, y1);
    const t = Math.max(0, Math.min(1, ((mouseX - x1) * dx + (mouseY - y1) * dy) / lenSq));
    return Math.hypot(mouseX - (x1 + t * dx), mouseY - (y1 + t * dy));
  };

  for (let i = drawings.length - 1; i >= 0; i--) {
    const d = drawings[i];
    const x1 = barIndexToX(d.barIdx1, vp);
    const y1 = priceToY(d.price1, vp, layout);
    const x2 = barIndexToX(d.barIdx2, vp);
    const y2 = priceToY(d.price2, vp, layout);

    if (d.kind === 'hline') {
      if (Math.abs(mouseY - y1) <= tolerancePx) return { id: d.id, part: 'body' };
      continue;
    }
    if (d.kind === 'text') {
      if (mouseX >= x1 - 6 && mouseX <= x1 + 140 && mouseY >= y1 - 24 && mouseY <= y1 + 8) {
        return { id: d.id, part: 'p1' };
      }
      continue;
    }

    if (distPoint(x1, y1) <= tolerancePx + 2) return { id: d.id, part: 'p1' };
    if (distPoint(x2, y2) <= tolerancePx + 2) return { id: d.id, part: 'p2' };

    if (d.kind === 'segment') {
      if (distToSeg(x1, y1, x2, y2) <= tolerancePx) return { id: d.id, part: 'body' };
    } else if (d.kind === 'ray') {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const edgeX = dx >= 0 ? layout.mainWidth : 0;
      const edgeY = Math.abs(dx) > 1e-3 ? y1 + ((edgeX - x1) / dx) * dy : y2;
      if (distToSeg(x1, y1, edgeX, edgeY) <= tolerancePx) return { id: d.id, part: 'body' };
    } else if (d.kind === 'channel') {
      if (distToSeg(x1, y1, x2, y2) <= tolerancePx) return { id: d.id, part: 'body' };
      const dyOff = d.price3 !== undefined ? priceToY(d.price3, vp, layout) - y1 : 40;
      if (distToSeg(x1, y1 + dyOff, x2, y2 + dyOff) <= tolerancePx) return { id: d.id, part: 'p3' };
    } else if (d.kind === 'rect' || d.kind === 'fib' || d.kind === 'ruler' || d.kind === 'rrbox') {
      const left = Math.min(x1, x2);
      const right = Math.max(x1, x2);
      const top = Math.min(y1, y2);
      const bot = Math.max(y1, y2);
      const onEdge =
        (mouseX >= left - tolerancePx &&
          mouseX <= right + tolerancePx &&
          (Math.abs(mouseY - top) <= tolerancePx || Math.abs(mouseY - bot) <= tolerancePx)) ||
        (mouseY >= top - tolerancePx &&
          mouseY <= bot + tolerancePx &&
          (Math.abs(mouseX - left) <= tolerancePx || Math.abs(mouseX - right) <= tolerancePx));
      if (onEdge || (mouseX >= left && mouseX <= right && mouseY >= top && mouseY <= bot)) {
        return { id: d.id, part: 'body' };
      }
    }
  }
  return null;
}

/**
 * 渲染 Layer 1 交互层：因果开平仓对照连线 + 实时持仓/止损止盈线 + 用户画线（选中高亮+锚点）+ 交互式 2N 止损走廊。
 */
export function renderInteractiveLayer1(
  ctx: Canvas2DLike,
  vp: ViewportSlice,
  layout: ChartLayoutMetrics,
  palette: ChartThemePalette,
  opts: {
    symbol?: string;
    corridor?: RiskCorridorState | null;
    corridorSizing?: RiskCorridorSizingResult | null;
    activeHandle?: CorridorHandleKind | null;
    activeOrderDrag?: OrderLineDragKind | null;
    causalTrades?: readonly CausalTradeLink[];
    activePosition?: ActivePositionOverlay | null;
    pendingEntry?: PendingEntryOverlay | null;
    drawings?: readonly ChartDrawingItem[];
    draftDrawing?: ChartDrawingItem | null;
    selectedDrawingId?: string | null;
    replayCutPreviewIdx?: number | null;
  },
): void {
  ctx.clearRect(0, 0, layout.width, layout.height);

  // 0. TradingView Bar Replay Cut-Point Scissors Curtain Preview
  if (typeof opts.replayCutPreviewIdx === 'number' && opts.replayCutPreviewIdx >= vp.startIdx && opts.replayCutPreviewIdx <= vp.endIdx) {
    const cutX = barIndexToX(opts.replayCutPreviewIdx, vp);
    ctx.save();
    ctx.fillStyle = 'rgba(41, 98, 255, 0.14)';
    ctx.fillRect(cutX, 0, Math.max(0, layout.mainWidth - cutX), layout.volumeBottom);
    ctx.strokeStyle = '#2962FF';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(cutX, 0);
    ctx.lineTo(cutX, layout.volumeBottom);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#2962FF';
    ctx.fillRect(Math.max(4, cutX - 66), 6, 132, 22);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('✂ 点击从此处开始回放', Math.max(70, cutX), 17);
    ctx.restore();
  }

  // 1. Manual vs Strategy Causal Trade Connectors
  if (opts.causalTrades && opts.causalTrades.length > 0) {
    for (const tr of opts.causalTrades) {
      if (tr.exitIdx < vp.startIdx || tr.entryIdx > vp.endIdx) continue;
      const x1 = barIndexToX(Math.max(vp.startIdx, tr.entryIdx), vp);
      const y1 = priceToY(tr.entryPrice, vp, layout);
      const x2 = barIndexToX(Math.min(vp.endIdx, tr.exitIdx), vp);
      const y2 = priceToY(tr.exitPrice, vp, layout);

      const isManual = tr.source === 'manual';
      const color = isManual
        ? tr.netPnL >= 0
          ? palette.up
          : palette.down
        : palette.accent;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = isManual ? 2.0 : 1.4;
      ctx.setLineDash(isManual ? [] : [5, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);

      // TradingView-style entry/exit markers (triangles for manual trades)
      ctx.fillStyle = color;
      if (isManual) {
        const upTri = tr.direction === 'long';
        ctx.beginPath();
        ctx.moveTo(x1, upTri ? y1 + 4 : y1 - 4);
        ctx.lineTo(x1 - 5, upTri ? y1 + 12 : y1 - 12);
        ctx.lineTo(x1 + 5, upTri ? y1 + 12 : y1 - 12);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(x1, y1, 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(x2, y2, isManual ? 3.8 : 2.8, 0, Math.PI * 2);
      ctx.fill();

      if (vp.barPitch >= 2.5) {
        const badge = isManual ? (tr.direction === 'long' ? '多' : '空') : '规则';
        const sign = tr.netPnL >= 0 ? '+' : '';
        const text = `${badge} ${sign}${Math.round(tr.netPnL)}`;
        ctx.font = 'bold 10.5px monospace';
        const pillW = Math.max(52, text.length * 6.8 + 10);
        const px = Math.min(layout.mainWidth - pillW - 4, x2 + 5);
        const py = Math.max(12, Math.min(layout.klineBottom - 10, y2 - 14));
        ctx.fillStyle = isManual ? color : 'rgba(99, 91, 255, 0.85)';
        ctx.fillRect(px, py, pillW, 16);
        ctx.fillStyle = '#FFFFFF';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, px + 5, py + 8);
      }
      ctx.restore();
    }
  }

  // 1b. Live Active Position & Bracket Lines (TradingView on-chart draggable order pills)
  if (opts.activePosition) {
    const p = opts.activePosition;
    const drawPosLine = (price: number, color: string, dashed: boolean, label: string, dragging = false) => {
      if (!(price > 0)) return;
      const y = priceToY(price, vp, layout);
      if (y < layout.klineTop || y > layout.klineBottom) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = dragging ? 2.3 : 1.5;
      ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(layout.mainWidth, y);
      ctx.stroke();
      ctx.setLineDash([]);
      const pillW = Math.min(layout.mainWidth - 16, Math.max(130, label.length * 7 + 16));
      ctx.fillStyle = color;
      ctx.fillRect(10, y - 10, pillW, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 11px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 16, y);
      ctx.restore();
    };

    const pnlSign = p.floatingPnL >= 0 ? '+' : '';
    const posColor = p.direction === 'long' ? palette.up : palette.down;
    drawPosLine(
      p.entryPrice,
      posColor,
      false,
      `${p.direction === 'long' ? '持多' : '持空'} ${p.unitText} @ ${formatPrice(p.entryPrice, opts.symbol)} · 浮盈 ${pnlSign}¥${formatCompactNumber(p.floatingPnL, 0)}`,
    );
    if (p.stopPrice && p.stopPrice > 0) {
      drawPosLine(
        p.stopPrice,
        palette.warn,
        true,
        `⇅ 挂单止损 SL ${formatPrice(p.stopPrice, opts.symbol)}`,
        opts.activeOrderDrag === 'pos_stop',
      );
    }
    if (p.targetPrice && p.targetPrice > 0) {
      drawPosLine(
        p.targetPrice,
        palette.accent,
        true,
        `⇅ 挂单止盈 TP ${formatPrice(p.targetPrice, opts.symbol)}`,
        opts.activeOrderDrag === 'pos_target',
      );
    }
    if (p.liqPrice && p.liqPrice > 0) {
      drawPosLine(p.liqPrice, '#EF4444', true, `强平维持线 ${formatPrice(p.liqPrice, opts.symbol)}`);
    }
  }

  // 1c. Pre-armed Pending Entry Order (Buy/Sell Stop or Limit)
  if (opts.pendingEntry && opts.pendingEntry.price > 0) {
    const pe = opts.pendingEntry;
    const y = priceToY(pe.price, vp, layout);
    if (y >= layout.klineTop && y <= layout.klineBottom) {
      const color = '#06B6D4';
      const typeTxt = pe.orderType === 'stop' ? '突破' : '限价';
      const dirTxt = pe.direction === 'long' ? '买多' : '卖空';
      const label = `⇅ 预埋${typeTxt}${dirTxt} ${pe.unitText} @ ${formatPrice(pe.price, opts.symbol)}`;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = opts.activeOrderDrag === 'pending_entry' ? 2.3 : 1.6;
      ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(layout.mainWidth, y);
      ctx.stroke();
      ctx.setLineDash([]);
      const pillW = Math.min(layout.mainWidth - 16, Math.max(150, label.length * 7.2 + 16));
      ctx.fillStyle = color;
      ctx.fillRect(10, y - 10, pillW, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 11px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 16, y);
      ctx.restore();
    }
  }

  // 2. User Drawings (Horizontal, Segment, Ray, Channel, Fib, Rect, Ruler, R/R Box, Text)
  const allDrawings = opts.draftDrawing
    ? [...(opts.drawings || []), opts.draftDrawing]
    : opts.drawings || [];

  for (const d of allDrawings) {
    const isSel = d.id === opts.selectedDrawingId;
    const x1 = barIndexToX(d.barIdx1, vp);
    const y1 = priceToY(d.price1, vp, layout);
    const x2 = barIndexToX(d.barIdx2, vp);
    const y2 = priceToY(d.price2, vp, layout);

    ctx.save();
    const baseColor = d.color || '#2962FF';
    ctx.strokeStyle = baseColor;
    ctx.lineWidth = (d.lineWidth || 1.6) + (isSel ? 0.9 : 0);

    const drawAnchor = (ax: number, ay: number) => {
      if (!isSel) return;
      ctx.save();
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = baseColor;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(ax, ay, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    };

    if (d.kind === 'hline') {
      ctx.setLineDash(isSel ? [] : [5, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y1);
      ctx.lineTo(layout.mainWidth, y1);
      ctx.stroke();
      ctx.setLineDash([]);
      const lbl = formatPrice(d.price1, opts.symbol);
      ctx.fillStyle = baseColor;
      ctx.fillRect(layout.mainWidth + 1, y1 - 9, layout.priceAxisWidth - 2, 18);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '11px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(lbl, layout.mainWidth + 5, y1);
      if (isSel) drawAnchor(layout.mainWidth * 0.5, y1);
    } else if (d.kind === 'segment') {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      drawAnchor(x1, y1);
      drawAnchor(x2, y2);
    } else if (d.kind === 'ray') {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const edgeX = dx >= 0 ? layout.mainWidth : 0;
      const edgeY = Math.abs(dx) > 1e-3 ? y1 + ((edgeX - x1) / dx) * dy : y2;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(edgeX, edgeY);
      ctx.stroke();
      drawAnchor(x1, y1);
      drawAnchor(x2, y2);
    } else if (d.kind === 'channel') {
      const dyOff = d.price3 !== undefined ? priceToY(d.price3, vp, layout) - y1 : 42;
      ctx.fillStyle = 'rgba(41, 98, 255, 0.08)';
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.lineTo(x2, y2 + dyOff);
      ctx.lineTo(x1, y1 + dyOff);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.moveTo(x1, y1 + dyOff);
      ctx.lineTo(x2, y2 + dyOff);
      ctx.stroke();
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, y1 + dyOff * 0.5);
      ctx.lineTo(x2, y2 + dyOff * 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      drawAnchor(x1, y1);
      drawAnchor(x2, y2);
      drawAnchor(x1, y1 + dyOff);
    } else if (d.kind === 'fib') {
      const left = Math.min(x1, x2);
      const right = Math.max(x1, x2, left + 80);
      const fibLevels = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
      const fibColors = ['#787B86', '#F23645', '#FF9800', '#089981', '#2962FF', '#9C27B0', '#787B86'];
      ctx.font = '10.5px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      for (let fIdx = 0; fIdx < fibLevels.length; fIdx++) {
        const r = fibLevels[fIdx];
        const px = d.price2 + (d.price1 - d.price2) * r;
        const fy = priceToY(px, vp, layout);
        ctx.strokeStyle = fibColors[fIdx];
        ctx.lineWidth = r === 0.5 || r === 0.618 ? 1.6 : 1;
        ctx.setLineDash(r === 0 || r === 1 ? [] : [4, 3]);
        ctx.beginPath();
        ctx.moveTo(left, fy);
        ctx.lineTo(right, fy);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = fibColors[fIdx];
        ctx.fillText(`${(r * 100).toFixed(1)}% (${formatPrice(px, opts.symbol)})`, left + 4, fy - 2);
      }
      drawAnchor(x1, y1);
      drawAnchor(x2, y2);
    } else if (d.kind === 'rect') {
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const w = Math.max(4, Math.abs(x2 - x1));
      const h = Math.max(4, Math.abs(y2 - y1));
      ctx.fillStyle = 'rgba(41, 98, 255, 0.10)';
      ctx.fillRect(left, top, w, h);
      ctx.beginPath();
      ctx.moveTo(left, top);
      ctx.lineTo(left + w, top);
      ctx.lineTo(left + w, top + h);
      ctx.lineTo(left, top + h);
      ctx.closePath();
      ctx.stroke();
      drawAnchor(x1, y1);
      drawAnchor(x2, y2);
    } else if (d.kind === 'text') {
      const txt = d.text || '标注';
      ctx.font = 'bold 12px sans-serif';
      const boxW = Math.max(48, txt.length * 11 + 14);
      ctx.fillStyle = 'rgba(30, 34, 45, 0.88)';
      ctx.fillRect(x1 - 4, y1 - 20, boxW, 22);
      ctx.strokeStyle = baseColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x1 - 4, y1 - 20);
      ctx.lineTo(x1 - 4 + boxW, y1 - 20);
      ctx.lineTo(x1 - 4 + boxW, y1 + 2);
      ctx.lineTo(x1 - 4, y1 + 2);
      ctx.closePath();
      ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, x1 + 3, y1 - 9);
      drawAnchor(x1, y1);
    } else if (d.kind === 'ruler' || d.kind === 'rrbox') {
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const w = Math.max(4, Math.abs(x2 - x1));
      const h = Math.max(4, Math.abs(y2 - y1));
      const isUp = d.price2 >= d.price1;
      ctx.fillStyle = isUp ? 'rgba(8, 153, 129, 0.14)' : 'rgba(242, 54, 69, 0.14)';
      ctx.fillRect(left, top, w, h);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const diff = d.price2 - d.price1;
      const pct = d.price1 > 0 ? (diff / d.price1) * 100 : 0;
      const barsSpan = Math.abs(d.barIdx2 - d.barIdx1);
      const badgeText = `${diff >= 0 ? '+' : ''}${formatPrice(Math.abs(diff), opts.symbol)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%) · ${barsSpan}根`;
      const bw = Math.max(150, badgeText.length * 6.8 + 14);
      const bx = Math.max(4, Math.min(layout.mainWidth - bw - 4, left + w * 0.5 - bw * 0.5));
      const by = Math.max(4, top - 24);
      ctx.fillStyle = isUp ? '#089981' : '#F23645';
      ctx.fillRect(bx, by, bw, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 11px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, bx + bw * 0.5, by + 10);
      drawAnchor(x1, y1);
      drawAnchor(x2, y2);
    }
    ctx.restore();
  }

  // 3. Interactive 2N Stop-Loss Corridor
  if (opts.corridor && opts.corridor.enabled) {
    const c = opts.corridor;
    const sizing = opts.corridorSizing || computeRiskCorridorSizing(c);
    const yEntry = priceToY(c.entryPrice, vp, layout);
    const yStop = priceToY(c.stopPrice, vp, layout);
    const yTarget = priceToY(c.targetPrice, vp, layout);

    const corridorLeft = Math.max(0, barIndexToX(Math.max(vp.startIdx, vp.endIdx - 28), vp));
    const corridorWidth = Math.max(120, layout.mainWidth - corridorLeft);

    ctx.save();
    // Reward shaded corridor (Entry <-> Target)
    const rewTop = Math.min(yEntry, yTarget);
    const rewH = Math.abs(yTarget - yEntry);
    ctx.fillStyle = palette.upSoft;
    ctx.fillRect(corridorLeft, rewTop, corridorWidth, Math.max(1, rewH));

    // Risk shaded corridor (Entry <-> 2N Stop)
    const riskTop = Math.min(yEntry, yStop);
    const riskH = Math.abs(yStop - yEntry);
    ctx.fillStyle = palette.downSoft;
    ctx.fillRect(corridorLeft, riskTop, corridorWidth, Math.max(1, riskH));

    const drawHandleLine = (
      y: number,
      color: string,
      dashed: boolean,
      active: boolean,
      label: string,
    ) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = active ? 2.2 : 1.4;
      ctx.setLineDash(dashed ? [5, 3] : []);
      ctx.beginPath();
      ctx.moveTo(corridorLeft, y);
      ctx.lineTo(layout.mainWidth, y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Drag handle pill
      const pillW = Math.min(layout.mainWidth - 16, Math.max(176, label.length * 7.2 + 18));
      const pillX = Math.max(6, layout.mainWidth - pillW - 6);
      ctx.fillStyle = color;
      ctx.fillRect(pillX, y - 10, pillW, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '11px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, pillX + 7, y);
    };

    const atrTag = sizing.atrMultiple !== null ? `${sizing.atrMultiple.toFixed(1)}N` : '止损';
    drawHandleLine(
      yTarget,
      palette.up,
      true,
      opts.activeHandle === 'target',
      `⇅ 目标 ${formatPrice(c.targetPrice, c.symbol)} · ${sizing.rrRatio.toFixed(2)}R (+¥${formatCompactNumber(sizing.expectedRewardCash, 0)})`,
    );
    drawHandleLine(
      yEntry,
      palette.accent,
      false,
      opts.activeHandle === 'entry',
      `⇅ 进场 ${formatPrice(c.entryPrice, c.symbol)} · 建议 ${sizing.unitLabel}`,
    );
    drawHandleLine(
      yStop,
      palette.warn,
      false,
      opts.activeHandle === 'stop',
      `⇅ ${atrTag}止损 ${formatPrice(c.stopPrice, c.symbol)} (-${sizing.stopPct.toFixed(2)}%) · 锁亏 ¥${formatCompactNumber(sizing.actualRiskCash, 0)}`,
    );
    ctx.restore();
  }
}
