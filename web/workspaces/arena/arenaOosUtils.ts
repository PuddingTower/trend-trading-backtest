export interface OosEquityPoint {
  date?: string;
  equity: number;
}

export interface OosTradeRecord {
  exitDate?: string;
  date?: string;
}

export function slicePostWarmupEvaluation<
  T extends OosEquityPoint,
  R extends OosTradeRecord,
>(
  equityCurve: readonly T[],
  trades: readonly R[],
  splitDate: string,
): { equityCurve: T[]; trades: R[]; baseEquity: number } {
  if (!splitDate) {
    const firstEq = equityCurve[0]?.equity ?? 200000;
    return { equityCurve: equityCurve.slice(), trades: trades.slice(), baseEquity: firstEq };
  }
  const keptCurve = equityCurve.filter((pt) => String(pt.date || '') >= splitDate);
  const keptTrades = trades.filter((tr) => String(tr.exitDate || tr.date || '') >= splitDate);
  const baseEquity = keptCurve.length > 0 ? keptCurve[0].equity : equityCurve[0]?.equity ?? 200000;
  return { equityCurve: keptCurve, trades: keptTrades, baseEquity };
}

export function normalizeCounterfactualGroup(raw: Record<string, unknown> | null | undefined): {
  label: string;
  count: number;
  matured5d: number;
  winRate5dPct: number | null;
  avgRet5dPct: number | null;
  stopHitRatePct: number | null;
} {
  const obj = raw || {};
  const toNumOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  return {
    label: typeof obj.label === 'string' ? obj.label : '',
    count: typeof obj.count === 'number' && Number.isFinite(obj.count) ? obj.count : 0,
    matured5d: typeof obj.matured5d === 'number' && Number.isFinite(obj.matured5d) ? obj.matured5d : 0,
    winRate5dPct: toNumOrNull(obj.winRate5dPct),
    avgRet5dPct: toNumOrNull(obj.avgRet5dPct ?? obj.avgRet5d),
    stopHitRatePct: toNumOrNull(obj.stopHitRatePct ?? obj.stopHitRate5d),
  };
}

export function normalizeArenaTrade(raw: Record<string, unknown> | null | undefined): {
  date: string;
  code: string;
  name: string;
  sideLabel: string;
  price: number | null;
  shares: number | null;
  pnlPct: number | null;
  pnlCash: number | null;
  reason: string;
} {
  const obj = raw || {};
  const toNumOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  return {
    date: String(obj.date || ''),
    code: String(obj.code || ''),
    name: String(obj.name || obj.code || ''),
    sideLabel: String(obj.actionLabel || obj.action || obj.side || ''),
    price: toNumOrNull(obj.price),
    shares: toNumOrNull(obj.shares),
    pnlPct: toNumOrNull(obj.pnlPct),
    pnlCash: toNumOrNull(obj.pnlCash ?? obj.pnl),
    reason: String(obj.verdict || obj.executionDetail || obj.reason || ''),
  };
}

export function shouldShowShortSampleWarning(closedTrades: number, tradingDays: number): boolean {
  return closedTrades < 30 || tradingDays < 60;
}
