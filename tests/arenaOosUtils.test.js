import { test, assert } from './harness.js';
import {
  slicePostWarmupEvaluation,
  normalizeCounterfactualGroup,
  normalizeArenaTrade,
  shouldShowShortSampleWarning,
} from '../web/workspaces/arena/arenaOosUtils.ts';

test('slicePostWarmupEvaluation strips pre-split warmup bars and rebases equity', () => {
  const curve = [
    { date: '2026-01-01', equity: 200000 },
    { date: '2026-01-02', equity: 210000 },
    { date: '2026-01-03', equity: 205000 },
    { date: '2026-01-04', equity: 215000 },
  ];
  const trades = [
    { entryDate: '2026-01-01', exitDate: '2026-01-02', netPnL: 10000 },
    { entryDate: '2026-01-02', exitDate: '2026-01-04', netPnL: 5000 },
  ];
  const out = slicePostWarmupEvaluation(curve, trades, '2026-01-03');
  assert.eq(out.equityCurve.length, 2);
  assert.eq(out.equityCurve[0].date, '2026-01-03');
  assert.eq(out.baseEquity, 205000);
  assert.eq(out.trades.length, 1);
  assert.eq(out.trades[0].exitDate, '2026-01-04');
});

test('normalizeCounterfactualGroup handles legacy avgRet5d and new avgRet5dPct fields', () => {
  const g = normalizeCounterfactualGroup({
    count: 8,
    avgRet5d: -1.55,
    stopHitRate5d: 50.0,
  });
  assert.eq(g.count, 8);
  assert.eq(g.avgRet5dPct, -1.55);
  assert.eq(g.stopHitRatePct, 50.0);
  assert.eq(g.matured5d, 0);
});

test('normalizeArenaTrade maps Python backend action/verdict/pnlPct fields cleanly', () => {
  const t = normalizeArenaTrade({
    date: '2026-12-22',
    code: '600519',
    name: '贵州茅台',
    action: 'SELL',
    actionLabel: '止损平仓',
    price: 1500.5,
    shares: 100,
    pnlPct: -3.2,
    verdict: '触发硬损',
  });
  assert.eq(t.sideLabel, '止损平仓');
  assert.eq(t.pnlPct, -3.2);
  assert.eq(t.reason, '触发硬损');
});

test('shouldShowShortSampleWarning triggers below 30 closed trades or 60 trading days', () => {
  assert.eq(shouldShowShortSampleWarning(2, 7), true);
  assert.eq(shouldShowShortSampleWarning(35, 20), true);
  assert.eq(shouldShowShortSampleWarning(30, 60), false);
});
