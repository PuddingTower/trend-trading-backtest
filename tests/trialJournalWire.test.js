import { test, assert } from './harness.js';
import {
  computeDataHash,
  loadPersistentJournal,
  savePersistentJournal,
  buildStrategyGrid,
  recordGridAndComputeDsr,
} from '../web/workspaces/workbench/trialJournalStore.ts';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
}

test('trialJournalStore persists entries across reloads and computes DSR/MinTRL', () => {
  const store = memoryStorage();
  const h = computeDataHash('600519', 'daily', '2022-01-01', '2026-12-01');
  const j1 = loadPersistentJournal(store);
  const res1 = recordGridAndComputeDsr({
    journal: j1,
    dataHash: h,
    strategyId: 'donchianBreak',
    objective: 'sharpe',
    rows: [
      { params: { entry: 20, exit: 10 }, score: 1.2, metrics: { perPeriodSr: 0.08, skew: 0.2, kurt: 3.5, sampleT: 500 } },
      { params: { entry: 40, exit: 20 }, score: 0.5, metrics: { perPeriodSr: 0.03, skew: -0.1, kurt: 3.2, sampleT: 500 } },
      { params: { entry: 55, exit: 15 }, score: 0.9, metrics: { perPeriodSr: 0.06, skew: 0.1, kurt: 3.1, sampleT: 500 } },
    ],
  });
  savePersistentJournal(store, j1);
  assert.ok(res1.effectiveTrials >= 2);
  assert.ok(res1.dsr !== null && res1.dsr >= 0 && res1.dsr <= 1);
  assert.ok(res1.minTrl !== null && res1.minTrl > 0);

  const j2 = loadPersistentJournal(store);
  const res2 = recordGridAndComputeDsr({
    journal: j2,
    dataHash: h,
    strategyId: 'maCross',
    objective: 'sharpe',
    rows: [
      { params: { fast: 5, slow: 20 }, score: 0.4, metrics: { perPeriodSr: 0.02, skew: 0, kurt: 3, sampleT: 500 } },
      { params: { fast: 10, slow: 60 }, score: 0.7, metrics: { perPeriodSr: 0.04, skew: 0, kurt: 3, sampleT: 500 } },
    ],
  });
  assert.ok(res2.rawTrials >= 5);
});

test('buildStrategyGrid covers more than just maCross and donchianBreak', () => {
  const g1 = buildStrategyGrid('donchianBreak');
  const g2 = buildStrategyGrid('maCross');
  const g3 = buildStrategyGrid('dualThrust');
  assert.ok(Array.isArray(g1.entry));
  assert.ok(Array.isArray(g2.fast));
  assert.ok(Object.keys(g3).length > 0);
});
