import { createJournal } from '../../../src/validation/trialJournal.js';
import { deflatedSharpe, minBacktestLength } from '../../../src/validation/statTests.js';

const STORAGE_KEY = 'cl_trial_journal_v1';

export function computeDataHash(
  symbol: string,
  period: string,
  startDate: string,
  endDate: string,
): string {
  return `${symbol}|${period}|${startDate}|${endDate}`;
}

export function loadPersistentJournal(
  storage: Pick<Storage, 'getItem'> | null,
): ReturnType<typeof createJournal> {
  if (!storage) return createJournal([]);
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return createJournal([]);
    const parsed = JSON.parse(raw);
    return createJournal(Array.isArray(parsed) ? parsed : []);
  } catch {
    return createJournal([]);
  }
}

export function savePersistentJournal(
  storage: Pick<Storage, 'setItem'> | null,
  journal: ReturnType<typeof createJournal>,
): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, journal.toJSONString());
  } catch {
    // quota full: degrade silently without blocking optimization
  }
}

export function buildStrategyGrid(strategyId: string): Record<string, unknown[]> {
  if (strategyId === 'donchianBreak') {
    return { entry: [10, 15, 20, 30, 40, 55], exit: [5, 10, 15, 20], stopAtr: [1.5, 2, 2.5] };
  }
  if (strategyId === 'maCross') {
    return { fast: [5, 8, 10, 12, 15, 20], slow: [25, 30, 40, 50, 60, 80], stopAtr: [0, 2, 2.5], trailAtr: [2, 3] };
  }
  if (strategyId === 'dualThrust') {
    return { lookback: [3, 4, 5, 6], k1: [0.4, 0.5, 0.6, 0.7], k2: [0.4, 0.5, 0.6, 0.7] };
  }
  if (strategyId === 'macdTrend') {
    return { fast: [8, 12, 16], slow: [21, 26, 34], signal: [7, 9, 12], stopAtr: [2, 2.5, 3] };
  }
  return { stopAtr: [1.5, 2.0, 2.5, 3.0], trailAtr: [2.0, 3.0, 4.0] };
}

export function recordGridAndComputeDsr(args: {
  journal: ReturnType<typeof createJournal>;
  dataHash: string;
  strategyId: string;
  objective: string;
  rows: Array<{
    params: Record<string, unknown>;
    score: number;
    metrics: { perPeriodSr?: number; skew?: number; kurt?: number; sampleT?: number };
  }>;
}): { effectiveTrials: number; rawTrials: number; dsr: number | null; minTrl: number | null } {
  const { journal, dataHash, strategyId, objective, rows } = args;
  for (const r of rows) {
    journal.record({
      strategy: strategyId,
      params: r.params,
      objective,
      value: r.score,
      dataHash,
      source: 'workbench-grid',
    });
  }
  const counts = journal.nFor({ dataHash });
  const trials = rows
    .filter((r) => Number.isFinite(r.metrics?.perPeriodSr) && Number.isFinite(r.metrics?.sampleT))
    .map((r) => ({
      sr: Number(r.metrics.perPeriodSr),
      skew: Number.isFinite(r.metrics.skew) ? Number(r.metrics.skew) : 0,
      kurt: Number.isFinite(r.metrics.kurt) ? Number(r.metrics.kurt) : 3,
      T: Number(r.metrics.sampleT),
    }));
  const dsrRes = deflatedSharpe(trials, { nTrials: counts.effective });
  const best = trials.length > 0 ? trials.reduce((a, b) => (b.sr > a.sr ? b : a), trials[0]) : null;
  const minTrl = best
    ? minBacktestLength({ sr: best.sr, skew: best.skew, kurt: best.kurt, alpha: 0.95 })
    : null;
  return {
    effectiveTrials: counts.effective,
    rawTrials: counts.raw,
    dsr: dsrRes ? dsrRes.dsr : null,
    minTrl: typeof minTrl === 'number' && Number.isFinite(minTrl) ? Math.ceil(minTrl) : null,
  };
}
