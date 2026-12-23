import { fullRiskReport } from '../../../src/report/riskMetrics.js';
import { runStressSuite } from '../../../src/report/stressTest.js';
import { styleExposure } from '../../../src/report/styleExposure.js';

export interface RiskStressArgs {
  equityCurve: Array<{ date: string; equity: number }>;
  bars: Array<Record<string, unknown>>;
  spec: Record<string, unknown>;
  strategy: Record<string, unknown>;
  params: Record<string, unknown>;
  market: 'ashare' | 'futures';
  factorReturns?: { dates: string[]; factors: Record<string, number[]> } | null;
}

export interface StressScenarioRow {
  id: string;
  name: string;
  available: boolean;
  retPct: number | null;
  maxDDPct: number | null;
  boardLockClose: number;
}

export function computeRiskAndStressSnapshot(args: RiskStressArgs): {
  risk: Record<string, unknown>;
  stressScenarios: StressScenarioRow[];
  boardLockCloseTotal: number;
  styleWarning: string | null;
} {
  const risk = fullRiskReport(args.equityCurve, {
    periodsPerYear: 252,
  }) as Record<string, unknown>;

  let stressScenarios: StressScenarioRow[] = [];
  let boardLockCloseTotal = 0;
  try {
    const suite = runStressSuite({
      bars: args.bars,
      spec: args.spec,
      strategy: args.strategy,
      params: args.params,
      market: args.market === 'ashare' ? 'aShare' : 'futures',
    }) as {
      results?: Array<Record<string, unknown>>;
      summary?: { boardLockCloseTotal?: number };
    };
    boardLockCloseTotal = Number(suite?.summary?.boardLockCloseTotal || 0);
    stressScenarios = (suite?.results || [])
      .filter((s) => s.available !== false)
      .map((s) => {
        const rej = (s.rejected || {}) as Record<string, unknown>;
        return {
          id: String(s.scenario || s.id || ''),
          name: String(s.name || s.scenario || ''),
          available: Boolean(s.available),
          retPct: typeof s.totalReturn === 'number' && Number.isFinite(s.totalReturn) ? s.totalReturn * 100 : null,
          maxDDPct: typeof s.maxDDPct === 'number' && Number.isFinite(s.maxDDPct) ? s.maxDDPct * 100 : null,
          boardLockClose: typeof rej.boardLockClose === 'number' ? rej.boardLockClose : 0,
        };
      });
  } catch {
    stressScenarios = [];
  }

  let styleWarning: string | null = null;
  if (args.factorReturns && args.equityCurve.length >= 30) {
    const rets: number[] = [];
    for (let i = 1; i < args.equityCurve.length; i++) {
      const p = args.equityCurve[i - 1].equity;
      rets.push(p > 0 ? args.equityCurve[i].equity / p - 1 : 0);
    }
    const exp = styleExposure({
      strategyReturns: rets,
      factorReturns: args.factorReturns,
    }) as {
      usable?: boolean;
      exposures?: Array<{ factor: string; beta: number }>;
    } | null;
    const sizeExp = exp?.usable ? exp.exposures?.find((e) => e.factor === 'size') : undefined;
    if (sizeExp && typeof sizeExp.beta === 'number' && sizeExp.beta < -0.35) {
      styleWarning = `微盘风格暴露预警 (size beta = ${sizeExp.beta.toFixed(2)})`;
    }
  }

  return { risk, stressScenarios, boardLockCloseTotal, styleWarning };
}
