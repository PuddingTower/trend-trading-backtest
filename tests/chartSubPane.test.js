import { test, assert } from './harness.js';
import { computeChartLayout } from '../web/engine/chart/Scales.ts';
import { alignHigherTimeframeBars } from '../web/engine/chart/mtfAlign.ts';

test('computeChartLayout keeps exact 74/26 split when subPanes is empty and carves subPanes when given', () => {
  const base = computeChartLayout(800, 426);
  assert.eq(base.klineBottom, Math.floor(400 * 0.74));
  assert.eq(base.subPaneBounds.length, 0);

  const withPanes = computeChartLayout(800, 426, 76, 26, [{ id: 'rsi', ratio: 0.16 }]);
  assert.eq(withPanes.subPaneBounds.length, 1);
  assert.eq(withPanes.subPaneBounds[0].id, 'rsi');
  assert.ok(withPanes.subPaneBounds[0].height >= 36);
  assert.ok(withPanes.klineBottom < base.klineBottom);
});

test('alignHigherTimeframeBars never leaks future high/low into in-progress daily bar', () => {
  const ltf = [
    { date: '2025-01-02 10:00', open: 10, high: 10.2, low: 9.9, close: 10.1, volume: 100 },
    { date: '2025-01-02 11:00', open: 10.1, high: 12.0, low: 9.0, close: 11.5, volume: 200 },
  ];
  const htf = [
    { date: '2025-01-01', open: 9.5, high: 10.0, low: 9.4, close: 9.9, volume: 500 },
    { date: '2025-01-02', open: 10, high: 12.0, low: 9.0, close: 11.5, volume: 300 },
  ];
  const alignedAt10 = alignHigherTimeframeBars(ltf, htf, 0);
  assert.eq(alignedAt10.length, 2);
  assert.eq(alignedAt10[1].high, 10.2);
  assert.eq(alignedAt10[1].low, 9.9);
  assert.eq(alignedAt10[1].close, 10.1);
});
