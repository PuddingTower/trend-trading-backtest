import { test, assert } from './harness.js';
import { computeComplexityPenalty, evaluateRuleOnDatasets } from '../tools/incubate_rule.js';
import { ASHARE_SPEC } from '../src/markets/instrumentSpec.js';

function synthBars(n = 220) {
  const out = [];
  let c = 10;
  for (let i = 0; i < n; i++) {
    const dt = new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    c = Math.max(2, c * (1 + Math.sin(i / 8) * 0.015 + 0.0006));
    out.push({ date: dt, open: c * 0.998, high: c * 1.015, low: c * 0.985, close: c, volume: 2000000 });
  }
  return out;
}

test('computeComplexityPenalty penalizes rules with more than 3 free parameters', () => {
  const simple = computeComplexityPenalty({ parameters: { a: { default: 10 }, b: { default: 20 } } });
  const complex = computeComplexityPenalty({
    parameters: { a: { default: 1 }, b: { default: 2 }, c: { default: 3 }, d: { default: 4 }, e: { default: 5 } },
  });
  assert.eq(simple.paramCount, 2);
  assert.eq(simple.extraSharpeHurdle, 0);
  assert.eq(complex.paramCount, 5);
  assert.near(complex.extraSharpeHurdle, 0.16, 1e-9);
});

test('evaluateRuleOnDatasets returns leakProbePassed and failureDiagnostics', () => {
  const rule = {
    schemaVersion: 1,
    kind: 'builtin',
    id: 'donchianBreak',
    name: 'Test Donchian',
    revision: 1,
    params: { entry: 20, exit: 10, stopAtr: 2 },
  };
  const res = evaluateRuleOnDatasets(rule, [{ key: '600519', name: '贵州茅台', spec: ASHARE_SPEC, bars: synthBars(220) }]);
  assert.eq(typeof res.leakProbePassed, 'boolean');
  assert.ok(Array.isArray(res.failureDiagnostics));
  assert.ok(res.complexity && typeof res.complexity.paramCount === 'number');
});
