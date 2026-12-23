import { test, assert } from './harness.js';
import { BacktestEngine } from '../src/core/backtestEngine.js';
import { PortfolioEngine } from '../src/core/portfolioEngine.js';
import { ASHARE_SPEC } from '../src/markets/instrumentSpec.js';
import { rulesFor } from '../src/markets/marketRules.js';
import { barsToColumnar } from '../web/engine/bridge/columnarBars.ts';

function makeAShareBars() {
  const out = [];
  let p = 10;
  for (let i = 0; i < 60; i++) {
    const dt = new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    p = i === 12 ? p * 1.1 : p * (1 + Math.sin(i / 4) * 0.02);
    out.push({ date: dt, open: p * 0.99, high: p * 1.01, low: p * 0.98, close: p, volume: 1000000 });
  }
  return out;
}

test('runColumnar supports A-share rules parity with run()', () => {
  const bars = makeAShareBars();
  const signals = bars.map((_, i) => (i === 5 ? { dir: 1 } : i === 25 ? { dir: 0 } : null));
  const engFull = new BacktestEngine(bars, ASHARE_SPEC, { capital: 200000, allowShort: false, rules: rulesFor(ASHARE_SPEC) });
  const engFast = new BacktestEngine(bars, ASHARE_SPEC, { capital: 200000, allowShort: false, rules: rulesFor(ASHARE_SPEC), fastMode: true });
  assert.eq(engFast.canRunColumnarFast(), true);
  const full = engFull.run(signals);
  const col = barsToColumnar(bars, 'test-ashare');
  const typed = {
    hasSignal: new Uint8Array(bars.length),
    dir: new Int8Array(bars.length),
    stop: new Float64Array(bars.length).fill(NaN),
    trail: new Float64Array(bars.length).fill(NaN),
  };
  typed.hasSignal[5] = 1; typed.dir[5] = 1;
  typed.hasSignal[25] = 1; typed.dir[25] = 0;
  const fast = engFast.runColumnar(col, typed);
  assert.near(fast.finalEquity, full.finalEquity, 1e-6);
});

test('PortfolioEngine accepts intraday HH:mm bars without throwing error', () => {
  const bars = [];
  for (let d = 0; d < 12; d++) {
    const day = String(d + 2).padStart(2, '0');
    for (const hm of ['10:00', '11:00']) {
      const p = 10 + d * 0.1 + (hm === '11:00' ? 0.05 : 0);
      bars.push({ date: `2025-01-${day} ${hm}`, open: p, high: p + 0.2, low: p - 0.1, close: p + 0.1, volume: 1000 });
    }
  }
  const p = new PortfolioEngine(
    [{ symbol: '600519', bars, spec: ASHARE_SPEC, strategy: { signals: (b) => b.map(() => null) }, params: {} }],
    { capital: 200000 },
  );
  const res = p.run();
  assert.eq(res.error, undefined);
  assert.eq(res.equityCurve.length, bars.length);
});
