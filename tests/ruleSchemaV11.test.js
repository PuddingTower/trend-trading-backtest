import { test, assert } from './harness.js';
import { validateRule } from '../src/strategy/ruleSchema.js';
import { compileRule } from '../src/strategy/ruleStrategy.js';
import { signalPrefixProbe } from '../src/validation/leakProbe.js';

function makeBars(n = 120) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const dt = new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    const c = 10 + i * 0.05 + Math.sin(i / 6) * 0.4;
    out.push({ date: dt, open: c - 0.1, high: c + 0.3, low: c - 0.3, close: c, volume: 100000 });
  }
  return out;
}

test('ruleSchema v1.1 accepts non-negative lag, roc/slope/std & trailAtr and rejects negative lag', () => {
  const good = {
    schemaVersion: 1.1,
    kind: 'rules',
    id: 'slope_lag_demo',
    name: 'Slope Lag Demo',
    revision: 1,
    series: {
      ma20: { op: 'sma', source: { field: 'close' }, period: { const: 20 } },
      sl10: { op: 'slope', source: { field: 'close' }, period: { const: 10 } },
      sd10: { op: 'std', source: { field: 'close' }, period: { const: 10 } },
      rc5: { op: 'roc', source: { field: 'close' }, period: { const: 5 } },
    },
    rules: [
      {
        when: { op: 'greaterThan', left: { series: 'ma20' }, right: { series: 'ma20', lag: 3 } },
        do: { action: 'long', risk: { trailAtr: { const: 2.5 } } },
      },
    ],
  };
  assert.eq(validateRule(good).length, 0);

  const badLag = structuredClone(good);
  badLag.rules[0].when.right.lag = -1;
  const badRes = validateRule(badLag);
  assert.ok(badRes.length > 0);
  assert.ok(badRes.some((e) => e.code === 'NEGATIVE_LAG_FORBIDDEN'));
});

test('compiled v1.1 rule passes signalPrefixProbe with zero lookahead', () => {
  const rule = {
    schemaVersion: 1.1,
    kind: 'rules',
    id: 'roc_slope_causal',
    name: 'ROC Slope Causal',
    revision: 1,
    series: {
      sl10: { op: 'slope', source: { field: 'close' }, period: { const: 10 } },
      rc5: { op: 'roc', source: { field: 'close' }, period: { const: 5 } },
    },
    rules: [
      {
        when: {
          op: 'and',
          conditions: [
            { op: 'greaterThan', left: { series: 'sl10' }, right: { const: 0 } },
            { op: 'greaterThan', left: { series: 'rc5' }, right: { series: 'rc5', lag: 1 } },
          ],
        },
        do: { action: 'long', risk: { trailAtr: { const: 3 } } },
      },
    ],
  };
  const compiled = compileRule(rule);
  const probe = signalPrefixProbe(compiled, makeBars(120), {}, { count: 20 });
  assert.eq(probe.ok, true);
});
