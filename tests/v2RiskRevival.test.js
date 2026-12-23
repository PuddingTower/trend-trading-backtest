import { test, assert } from './harness.js';
import { computeRiskAndStressSnapshot } from '../web/workspaces/workbench/riskStressUtils.ts';
import { ASHARE_SPEC } from '../src/markets/instrumentSpec.js';
import { donchianBreak } from '../src/strategy/library.js';

function makeBars(n = 260) {
  const out = [];
  let p = 10;
  for (let i = 0; i < n; i++) {
    const dt = new Date(Date.UTC(2023, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    p = Math.max(2, p * (1 + Math.sin(i / 11) * 0.02));
    out.push({ date: dt, open: p, high: p * 1.02, low: p * 0.98, close: p * 1.005, volume: 1000000 });
  }
  return out;
}

test('computeRiskAndStressSnapshot returns VaR/CVaR and stress scenarios summary', () => {
  const bars = makeBars(260);
  const eq = bars.map((b, i) => ({ date: b.date, equity: 200000 + i * 120 }));
  const snap = computeRiskAndStressSnapshot({
    equityCurve: eq,
    bars,
    spec: ASHARE_SPEC,
    strategy: donchianBreak,
    params: donchianBreak.params,
    market: 'ashare',
  });
  assert.ok(snap.risk && typeof snap.risk === 'object');
  assert.ok('var95' in snap.risk && 'var99' in snap.risk);
  assert.ok(Array.isArray(snap.stressScenarios));
  assert.ok(snap.styleWarning === null || typeof snap.styleWarning === 'string');
});
