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

export type DrawingToolKind = 'cursor' | 'corridor' | 'hline' | 'segment' | 'ray' | 'ruler' | 'rrbox';
export type CorridorHandleKind = 'entry' | 'stop' | 'target';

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
  color?: string;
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
 * 渲染 Layer 1 交互层：因果开平仓对照连线 + 用户画线 + 交互式 2N 止损走廊手柄与实时手数胶囊。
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
    causalTrades?: readonly CausalTradeLink[];
    drawings?: readonly ChartDrawingItem[];
    draftDrawing?: ChartDrawingItem | null;
  },
): void {
  ctx.clearRect(0, 0, layout.width, layout.height);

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
      ctx.lineWidth = isManual ? 1.8 : 1.4;
      ctx.setLineDash(isManual ? [] : [5, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x1, y1, isManual ? 3.5 : 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x2, y2, isManual ? 3.5 : 2.8, 0, Math.PI * 2);
      ctx.fill();

      if (vp.barPitch >= 3) {
        ctx.font = '10.5px sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        const badge = isManual ? '手动' : '规则';
        const sign = tr.netPnL >= 0 ? '+' : '';
        ctx.fillText(`${badge} ${sign}${Math.round(tr.netPnL)}`, x2 + 4, y2 - 3);
      }
      ctx.restore();
    }
  }

  // 2. User Drawings (Horizontal, Segment, Ray, Ruler, R/R Box)
  const allDrawings = opts.draftDrawing
    ? [...(opts.drawings || []), opts.draftDrawing]
    : opts.drawings || [];

  for (const d of allDrawings) {
    const x1 = barIndexToX(d.barIdx1, vp);
    const y1 = priceToY(d.price1, vp, layout);
    const x2 = barIndexToX(d.barIdx2, vp);
    const y2 = priceToY(d.price2, vp, layout);

    ctx.save();
    ctx.strokeStyle = d.color || palette.accent;
    ctx.lineWidth = 1.5;

    if (d.kind === 'hline') {
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y1);
      ctx.lineTo(layout.mainWidth, y1);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = d.color || palette.accent;
      ctx.font = '11px monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(formatPrice(d.price1, opts.symbol), layout.mainWidth - 8, y1 - 3);
    } else if (d.kind === 'segment') {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    } else if (d.kind === 'ray') {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const edgeX = dx >= 0 ? layout.mainWidth : 0;
      const edgeY = Math.abs(dx) > 1e-3 ? y1 + ((edgeX - x1) / dx) * dy : y2;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(edgeX, edgeY);
      ctx.stroke();
    } else if (d.kind === 'ruler' || d.kind === 'rrbox') {
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const w = Math.max(4, Math.abs(x2 - x1));
      const h = Math.max(4, Math.abs(y2 - y1));
      ctx.fillStyle = 'rgba(99, 91, 255, 0.08)';
      ctx.fillRect(left, top, w, h);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const pct = d.price1 > 0 ? ((d.price2 - d.price1) / d.price1) * 100 : 0;
      const barsSpan = Math.abs(d.barIdx2 - d.barIdx1);
      ctx.fillStyle = palette.textPrimary;
      ctx.font = '11px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(
        `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${barsSpan}根`,
        left + 6,
        Math.max(16, top - 4),
      );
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
