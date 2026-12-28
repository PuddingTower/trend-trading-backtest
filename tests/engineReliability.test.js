/**
 * Engine Reliability & Bug-Fix Regression Test Suite (tests/engineReliability.test.js)
 *
 * Regression coverage for every engine, market-rule, portfolio, optimizer, data-loader,
 * worker-pool, cockpitStore, tradingEngine, rule-schema, and MCP bug fixed.
 */

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { test, assert } from './harness.js';

import { ASHARE_SPEC, tradeCost } from '../src/markets/instrumentSpec.js';
import { rulesFor, aShareCost, futuresCost } from '../src/markets/marketRules.js';
import { parseSymbol } from '../src/markets/symbolMeta.js';
import { BacktestEngine, buyHold } from '../src/core/backtestEngine.js';
import { PortfolioEngine } from '../src/core/portfolioEngine.js';
import { hrpWeights, ercWeights } from '../src/core/portfolioOpt.js';
import { normalizeSpace, rankTpe, tpeRunner } from '../src/report/bayesOptimizer.js';
import { styleFactorReturns } from '../src/report/styleExposure.js';
import { runScenario } from '../src/report/stressTest.js';
import { computeMetrics, benchmarkCompare } from '../src/report/metrics.js';
import { simulatePaths } from '../src/report/monteCarlo.js';
import { donchianBreak, dualThrust, macdTrend } from '../src/strategy/library.js';
import { validateRule, normalizeRule } from '../src/strategy/ruleSchema.js';
import { compileRule } from '../src/strategy/ruleStrategy.js';
import { sma, ema, rsi, priorExtreme, roc } from '../src/strategy/indicators.js';
import { stitch, STITCH_MODES, aggregate } from '../src/data/dominant.js';
import { tradesToCSV } from '../src/data/csvIO.js';
import { backfillIntraday, probeLocalApiAvailable, resetLocalBackendProbe } from '../src/data/sources.js';
import { TradingEngine } from '../src/app/tradingEngine.js';
import { futureInvarianceProbe, rewriteBarsAfter } from '../src/validation/leakProbe.js';
import { BacktestWorkerPool } from '../web/engine/workers/workerPool.ts';
import { computeFastOptimizationMetrics } from '../web/engine/workers/backtestWorker.ts';
import {
  resolveChartPalette,
  resolveLabelLanes,
  renderBaseLayer0,
} from '../web/engine/chart/CandleBatcher.ts';
import { renderCrosshairLayer2, formatCrosshairHudText } from '../web/engine/chart/ChartEngine.ts';
import { renderInteractiveLayer1 } from '../web/engine/chart/RiskCorridor.ts';
import { computeChartLayout, computeViewportSlice } from '../web/engine/chart/Scales.ts';
import { barsToColumnar } from '../web/engine/bridge/columnarBars.ts';
import {
  DEFAULT_SYMBOL_BY_MARKET,
  isSymbolCompatibleWithMarket,
  resolveMarketSymbol,
  resolveBarChunkDir,
  hasIndexedBarChunk,
  fetchBarChunkSafely,
} from '../web/store/cockpitStore.ts';

function makeDailyBars(n = 80, startPx = 100) {
  const out = [];
  let px = startPx;
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(2024, 0, 2) + i * 86400000).toISOString().slice(0, 10);
    const drift = 0.025 * Math.sin(i * 0.22) + 0.003;
    const open = px;
    const close = Math.max(5, open * (1 + drift));
    out.push({
      date: d,
      open,
      high: Math.max(open, close) * 1.005,
      low: Math.min(open, close) * 0.995,
      close,
      volume: 500000,
    });
    px = close;
  }
  return out;
}

/* ---------- 1. ASHARE_SPEC & MarketRules ---------- */

test('Reliability 1: ASHARE_SPEC activates full A-share rules & handles bare numeric stampTax without NaN', () => {
  assert.eq(ASHARE_SPEC.market, 'ashare');
  assert.eq(ASHARE_SPEC.limitPct, 0.10);
  const rules = rulesFor(ASHARE_SPEC);
  assert.eq(rules.name, 'ashare');
  assert.eq(rules.tPlus1, true);
  assert.eq(rules.canOpen('short').ok, false);
  assert.eq(rules.canOpen('long').ok, true);

  // ArenaWorkspace passes bare numeric stampTax (0.0005 * mult)
  const arenaStyleSpec = { ...ASHARE_SPEC, stampTax: 0.0005 };
  const sellCost = aShareCost(arenaStyleSpec, 20, 1, { sell: true });
  const tcSell = tradeCost(arenaStyleSpec, 20, 1, { sell: true });
  assert.ok(Number.isFinite(sellCost) && sellCost > 5);
  assert.ok(Number.isFinite(tcSell) && tcSell > 5);

  // Non-finite input guard
  assert.eq(aShareCost(arenaStyleSpec, NaN, 1), 0);
  assert.eq(futuresCost({ multiplier: 10, fee: { mode: 'fixed', value: 4 } }, NaN, 1), 0);
  assert.eq(tradeCost(null, 100, 1), 0);
});

test('Reliability 2: symbolMeta parses SS600519 as SH exchange (not SZ)', () => {
  const r = parseSymbol('SS600519');
  assert.eq(r.ok, true);
  assert.eq(r.exchange, 'SH');
  assert.eq(r.code, '600519');
});

/* ---------- 2. BacktestEngine Empty / Intraday T+1 / Columnar Limit-Lock ---------- */

test('Reliability 3: BacktestEngine guards empty bars & buyHold([]) without crashing', () => {
  const eng = new BacktestEngine([], ASHARE_SPEC, { capital: 100000 });
  const r1 = eng.run([]);
  assert.eq(r1.trades.length, 0);
  assert.eq(r1.equityCurve.length, 0);

  const engCol = new BacktestEngine([], ASHARE_SPEC, { capital: 100000 });
  const r2 = engCol.runColumnar({ length: 0 }, []);
  assert.eq(r2.trades.length, 0);
  assert.eq(r2.equityCurve.length, 0);

  const bh = buyHold([], ASHARE_SPEC, 100000);
  assert.deep(bh, []);
});

test('Reliability 4: BacktestEngine enforces A-share T+1 on intraday signal_close', () => {
  const bars = [
    { date: '2024-06-03 10:30', open: 10, high: 10.2, low: 9.9, close: 10.1, volume: 10000 },
    { date: '2024-06-03 11:30', open: 10.1, high: 10.3, low: 10.0, close: 10.2, volume: 10000 }, // fills entry
    { date: '2024-06-03 14:00', open: 10.2, high: 10.25, low: 9.95, close: 10.0, volume: 10000 }, // same day close -> blocked by T+1
    { date: '2024-06-04 10:30', open: 10.0, high: 10.4, low: 9.9, close: 10.3, volume: 10000 }, // next day -> allowed
  ];
  const signals = [{ dir: 1 }, { dir: 0 }, { dir: 0 }, null];
  const eng = new BacktestEngine(bars, ASHARE_SPEC, { capital: 100000, lots: 1, rules: rulesFor(ASHARE_SPEC) });
  const res = eng.run(signals);
  assert.eq(res.trades.length, 1);
  // Must NOT exit on 2024-06-03 (same day as entry)
  assert.eq(res.trades[0].entryDate.slice(0, 10), '2024-06-03');
  assert.eq(res.trades[0].exitDate.slice(0, 10), '2024-06-04');
  assert.ok(res.rejected.tPlus1 > 0 || res.rejects.some((r) => String(r.reason).includes('T+1')));
});

/* ---------- 3. PortfolioEngine L2 Impact Fix & Strict Causality ---------- */

test('Reliability 5: PortfolioEngine L2 impact adds delta (not replacing price) and is strictly causal', () => {
  const bars = makeDailyBars(70, 500);
  const spec = { market: 'futures', symbol: 'RB0', multiplier: 10, marginRate: 0.12, tick: 1, fee: { mode: 'fixed', value: 4 } };
  const baseRun = new PortfolioEngine(
    [{ symbol: 'RB0', name: 'RB0', bars, spec, rules: rulesFor(spec), strategy: donchianBreak, params: { entry: 10, exit: 5 } }],
    { capital: 500000, impact: { eta: 0.15, maxParticipation: 0.1 } },
  ).run();

  assert.ok(baseRun.trades.length > 0, 'should produce trades');
  for (const t of baseRun.trades) {
    // Previously _fillPrice overwrote px with ~1 yuan delta instead of ~500 yuan price!
    assert.ok(t.entryPrice > 200 && t.entryPrice < 2000, `sane entryPrice=${t.entryPrice}`);
    assert.ok(t.exitPrice > 200 && t.exitPrice < 2000, `sane exitPrice=${t.exitPrice}`);
  }

  // Must pass strict future invariance probe (volSeries uses i-1, zero lookahead)
  const cutDate = bars[40].date;
  const probe = futureInvarianceProbe({
    base: bars,
    mutated: rewriteBarsAfter(bars, cutDate, { seed: 77 }),
    cutDate,
    run: (sub) => {
      const r = new PortfolioEngine(
        [{ symbol: 'RB0', name: 'RB0', bars: sub, spec, rules: rulesFor(spec), strategy: donchianBreak, params: { entry: 10, exit: 5 } }],
        { capital: 500000, impact: { eta: 0.15, maxParticipation: 0.1 } },
      ).run();
      return { trades: r.trades, equityCurve: r.equityCurve };
    },
  });
  assert.eq(probe.ok, true, probe.note);
});

/* ---------- 4. HRP Bisection & ERC Zero-Variance ---------- */

test('Reliability 6: hrpWeights allocates higher weight to low-vol asset & ercWeights survives zero-variance', () => {
  // Asset 0: 1% vol, Asset 1: 5% vol (uncorrelated) -> low-vol weight must be ~25/26 ≈ 0.96
  const R = [];
  for (let t = 0; t < 120; t++) {
    const a = 0.01 * Math.sin(t * 0.7);
    const b = 0.05 * Math.cos(t * 1.3);
    R.push([a, b]);
  }
  const hrp = hrpWeights(R);
  assert.ok(hrp && Array.isArray(hrp.weights));
  assert.ok(hrp.weights[0] > 0.85, `expected low-vol weight > 0.85, got ${hrp.weights[0]}`);
  assert.near(hrp.weights[0] + hrp.weights[1], 1, 1e-6);

  // ERC on zero-variance diagonal must return finite normalized weights (zero NaN)
  const cov = [[0, 0], [0, 0.0004]];
  const erc = ercWeights(cov);
  assert.ok(erc && erc.weights.every(Number.isFinite));
  assert.near(erc.weights[0] + erc.weights[1], 1, 1e-5);
});

/* ---------- 5. TPE Bayes Optimizer P0 Crash Fix ---------- */

test('Reliability 7: bayesOptimizer accepts Workbench object space { values } and ranks pruned below full', () => {
  const space = normalizeSpace({
    entry: { type: 'choice', values: [10, 20, 30] },
    exit: { type: 'choice', values: [5, 10] },
    stopAtr: { type: 'float', lo: 1.5, hi: 3.0 },
  });
  assert.eq(space.length, 3);
  assert.deep(space[0].options, [10, 20, 30]);

  const bars = makeDailyBars(120);
  const runner = tpeRunner({
    bars,
    spec: ASHARE_SPEC,
    strategy: donchianBreak,
    space: { entry: { type: 'choice', values: [8, 12, 16] }, exit: { type: 'choice', values: [4, 6] } },
    nTrials: 6,
    startup: 3,
    seed: 123,
  });
  const res = runner.finish();
  assert.ok(Array.isArray(res.ranked) && Array.isArray(res.trials));
  assert.ok(res.best !== null);

  // Synthetic rankTpe check: pruned trial with artificially huge score must NEVER beat full trial
  const ranked = rankTpe([
    { params: { a: 1 }, score: 99, pruned: true, metrics: { sharpe: 99 } },
    { params: { a: 2 }, score: 1.2, pruned: false, metrics: { sharpe: 1.2 } },
  ]);
  assert.eq(ranked.best.pruned, false);
  assert.eq(ranked.best.params.a, 2);
});

/* ---------- 6. StyleExposure Alignment & StressTest Window ---------- */

test('Reliability 8: styleFactorReturns preserves asset value alignment when some assets are suspended', () => {
  // 5 assets; asset 0 is missing on day 25; asset 4 has highest drift, asset 1 has lowest
  const N = 40;
  const dates = Array.from({ length: N }, (_, i) => new Date(Date.UTC(2024, 0, 2) + i * 86400000).toISOString().slice(0, 10));
  const mkSeries = (symbol, drift, dropIdx = -1) => {
    const bars = [];
    let px = 100;
    for (let i = 0; i < N; i++) {
      px *= (1 + drift);
      if (i === dropIdx) continue;
      bars.push({ date: dates[i], open: px, high: px, low: px, close: px, volume: 10000 });
    }
    return { symbol, bars };
  };
  const seriesList = [
    mkSeries('A0', 0.001, 25),
    mkSeries('A1', -0.006),
    mkSeries('A2', -0.002),
    mkSeries('A3', 0.000),
    mkSeries('A4', 0.003),
    mkSeries('A5', 0.006),
    mkSeries('A6', 0.010),
  ];
  const res = styleFactorReturns(seriesList, { momLookback: 10, volLookback: 10 });
  assert.ok(res.dates.length > 0);
  // Momentum long-short (top minus bottom) on clean monotone drifts must be strictly positive on day 25
  const idx25 = res.dates.indexOf(dates[25]);
  assert.ok(idx25 >= 0);
  assert.ok(res.factors.momentum[idx25] > 0, `expected positive momentum factor on suspended day, got ${res.factors.momentum[idx25]}`);
});

test('Reliability 9: stressTest.runScenario aligns window returns & guards base <= 0 cleanly', () => {
  const bars = [];
  let px = 100;
  for (let i = 0; i < 200; i++) {
    const d = new Date(Date.UTC(2015, 0, 5) + i * 86400000).toISOString().slice(0, 10);
    px *= (d >= '2015-06-12' && d <= '2015-07-09') ? 0.99 : 1.002;
    bars.push({ date: d, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: 100000 });
  }
  const sc = { id: 'test_2015', name: 'Test 2015', market: 'ashare', from: '2015-06-12', to: '2015-07-09' };
  const r = runScenario({ bars, spec: ASHARE_SPEC, strategy: donchianBreak, scenario: sc, lookback: 40 });
  assert.eq(r.available, true);
  assert.ok(Number.isFinite(r.totalReturn));
  assert.ok(Number.isFinite(r.buyHoldReturn));
  assert.ok(r.buyHoldReturn < 0, `expected negative buyHoldReturn during crash, got ${r.buyHoldReturn}`);
});

/* ---------- 7. Dominant Stitch RATIO & Pure-UTC Weekly Aggregation ---------- */

test('Reliability 10: dominant.stitch RATIO aligns 3+ contracts without double-scaling & weekly uses pure UTC', () => {
  const segs = [
    { contract: 'C1', bars: [{ date: '2024-01-02', open: 100, high: 100, low: 100, close: 100, volume: 10 }] },
    { contract: 'C2', bars: [{ date: '2024-01-03', open: 200, high: 200, low: 200, close: 200, volume: 10 }] },
    { contract: 'C3', bars: [{ date: '2024-01-04', open: 400, high: 400, low: 400, close: 400, volume: 10 }] },
  ];
  const st = stitch(segs, STITCH_MODES.RATIO);
  assert.eq(st.length, 3);
  // Every bar should be scaled continuously to 100 (zero jump at roll boundaries)
  assert.near(st[0].close, 100, 1e-6);
  assert.near(st[1].close, 100, 1e-6);
  assert.near(st[2].close, 100, 1e-6);

  const wk = aggregate([
    { date: '2024-01-02', open: 10, high: 12, low: 9, close: 11, volume: 100 }, // Tue W1
    { date: '2024-01-05', open: 11, high: 15, low: 10, close: 14, volume: 200 }, // Fri W1
    { date: '2024-01-08', open: 14, high: 16, low: 13, close: 15, volume: 150 }, // Mon W2
  ], 'weekly');
  assert.eq(wk.length, 2);
  assert.eq(wk[0].date, '2024-01-05');
  assert.eq(wk[1].date, '2024-01-08');
});

/* ---------- 8. Strategy Indicators, Library & Rule Schema Guards ---------- */

test('Reliability 11: indicators guard period <= 0, dualThrust accepts lookback alias, ruleSchema rejects date field & const<=0', () => {
  assert.deep(sma([1, 2, 3], 0), [null, null, null]);
  assert.deep(ema([1, 2, 3], -5), [null, null, null]);
  assert.deep(rsi([1, 2, 3], 0), [null, null, null]);
  assert.deep(priorExtreme([{ high: 10, low: 5 }], 0, 'high'), [null]);
  assert.deep(roc([1, 2, 3], 0), [null, null, null]);

  const bars = makeDailyBars(50);
  const dt1 = dualThrust.signals(bars, { n: 6, k1: 0.5, k2: 0.5 });
  const dt2 = dualThrust.signals(bars, { lookback: 6, k1: 0.5, k2: 0.5 });
  assert.deep(dt1, dt2);
  assert.eq(macdTrend.signals([], {}).length, 0);

  // ruleSchema rejects non-numeric 'date' field in indicator series & non-positive const period
  const badDateErrors = validateRule({
    schemaVersion: 1, kind: 'rules', id: 'bad_date', name: 'Bad', revision: 1,
    parameters: {},
    series: { s1: { op: 'sma', source: { field: 'date' }, period: { const: 5 } } },
    rules: [{ when: { op: 'greaterThan', left: { field: 'close' }, right: { series: 's1' } }, do: { action: 'long' } }],
  });
  assert.ok(badDateErrors.some((e) => e.code === 'INVALID_SERIES_SOURCE'));

  const badPeriodErrors = validateRule({
    schemaVersion: 1, kind: 'rules', id: 'bad_p', name: 'BadP', revision: 1,
    parameters: {},
    series: { s1: { op: 'sma', source: { field: 'close' }, period: { const: 0 } } },
    rules: [{ when: { op: 'greaterThan', left: { field: 'close' }, right: { series: 's1' } }, do: { action: 'long' } }],
  });
  assert.ok(badPeriodErrors.some((e) => e.code === 'INVALID_SERIES_PERIOD'));

  // v1.1 compilation preserves schemaVersion: 1.1
  const v11 = compileRule({
    schemaVersion: 1.1, kind: 'rules', id: 'v11_keep', name: 'V11', revision: 1,
    parameters: {},
    series: { r1: { op: 'roc', source: { field: 'close' }, period: { const: 5 } } },
    rules: [{ when: { op: 'greaterThan', left: { series: 'r1' }, right: { const: 0 } }, do: { action: 'long' } }],
  });
  assert.eq(v11.schemaVersion, 1.1);
  assert.eq(normalizeRule({ schemaVersion: 1, kind: 'builtin', id: 'unknown_id', revision: 1 }).name, 'unknown_id');
});

/* ---------- 9. Metrics, MonteCarlo, csvIO & TradingEngine Edge Guards ---------- */

test('Reliability 12: metrics/monteCarlo/csvIO/TradingEngine handle 0%, invalid capital & partial close margin precision', () => {
  assert.ok(computeMetrics({ equityCurve: [] }).error);
  assert.eq(benchmarkCompare([], [], 0).alpha, 0);

  const mc = simulatePaths(
    [
      { netPnL: 1000 }, { netPnL: -500 }, { netPnL: 800 }, { netPnL: -200 }, { netPnL: 600 },
      { netPnL: 300 }, { netPnL: -400 }, { netPnL: 900 }, { netPnL: 250 }, { netPnL: -150 },
    ],
    { initialCapital: 100000, runs: 50, seed: 11 },
  );
  assert.ok(!mc.error);
  assert.eq(mc.capital, 100000);
  assert.eq(mc.runs, 50);

  // csvIO must display 0.00% instead of blank string
  const csv = tradesToCSV([{ id: 1, direction: 'long', entryTime: '2024-01-02', exitTime: '2024-01-03', entryPrice: 10, exitPrice: 10, lots: 1, netPnL: 0, pct: 0, fee: 0, holdingBars: 1 }]);
  assert.ok(csv.includes('0.00%'), `expected 0.00% in csv:\n${csv}`);

  // TradingEngine 2-decimal margin precision + non-finite price guard
  const te = new TradingEngine({ id: 'futures' });
  te.reset(100000);
  te.openLong('RB0', 3333.33, 3, '2024-01-02', 0);
  const mBefore = te.position.margin;
  te.requestExit(3340, '2024-01-03', 1, 'partial', '', 1);
  // Remaining margin for 2/3 lots should retain fractional cents (not integer-rounded)
  assert.near(te.position.margin, Math.round((mBefore * (2 / 3)) * 100) / 100, 1e-6);
  assert.ok(Number.isFinite(te.getTotalEquity(NaN)));
  assert.throws(() => te.openLong('RB0', NaN, 1, '2024-01-04', 2), '无效开仓价格');
});

/* ---------- 10. WorkerPool 18-Slot Slab (DSR/MinTRL) & Cache Resilience ---------- */

test('Reliability 13: BacktestWorkerPool preserves perPeriodSr/skew/kurt/sampleT in 18-slot slab for DSR/MinTRL', async () => {
  const bars = makeDailyBars(140);
  const pool = new BacktestWorkerPool(2);
  try {
    const out = await pool.optimizeGrid({
      bars,
      spec: ASHARE_SPEC,
      strategyId: 'donchianBreak',
      baseParams: { entry: 15, exit: 8 },
      grids: { entry: [10, 15, 20], exit: [5, 8] },
      objective: 'sharpe',
    });
    assert.eq(out.total, 6);
    assert.eq(out.rows.length, 6);
    for (const r of out.rows) {
      assert.ok(Number.isFinite(r.metrics.perPeriodSr), `perPeriodSr=${r.metrics.perPeriodSr}`);
      assert.ok(Number.isFinite(r.metrics.skew), `skew=${r.metrics.skew}`);
      assert.ok(Number.isFinite(r.metrics.kurt), `kurt=${r.metrics.kurt}`);
      assert.ok(r.metrics.sampleT > 100, `sampleT=${r.metrics.sampleT}`);
    }
  } finally {
    await pool.destroy();
  }

  // Empty equity guard in computeFastOptimizationMetrics
  const emptyM = computeFastOptimizationMetrics(new Float64Array(0), null, [], 100000, 252, false);
  assert.eq(emptyM.metrics.finalEquity, 100000);
  assert.eq(emptyM.metrics.sharpe, 0);
});

/* ---------- 11. CockpitStore Cross-Market Guard & Safe Chunk Fallback ---------- */

test('Reliability 14: cockpitStore cross-market symbol guards prevent ashare<->futures mismatch', async () => {
  assert.eq(isSymbolCompatibleWithMarket('588000', 'ashare'), true);
  assert.eq(isSymbolCompatibleWithMarket('sh600519', 'ashare'), true);
  assert.eq(isSymbolCompatibleWithMarket('600519.SH', 'ashare'), true);
  assert.eq(isSymbolCompatibleWithMarket('RB0', 'ashare'), false);
  assert.eq(isSymbolCompatibleWithMarket('RB0', 'futures'), true);
  assert.eq(isSymbolCompatibleWithMarket('au2606', 'futures'), true);
  assert.eq(isSymbolCompatibleWithMarket('588000', 'futures'), false);

  assert.eq(resolveMarketSymbol('588000', 'futures'), DEFAULT_SYMBOL_BY_MARKET.futures);
  assert.eq(resolveMarketSymbol('RB0', 'ashare'), DEFAULT_SYMBOL_BY_MARKET.ashare);
  assert.eq(resolveMarketSymbol('rb0', 'futures'), 'RB0');
  assert.eq(hasIndexedBarChunk('601169', { sectors: [], stockPool: [{ code: '600519', name: '茅台', bucket: 'B1', bars: 100, latestDate: '2026-01-01', close: 1500, chgPct: 0, pLineDistPct: 0, underPressure: false }], chunkDir: '', totalBars: 0 }), false);
  assert.eq(hasIndexedBarChunk('600519', { sectors: [], stockPool: [{ code: '600519', name: '茅台', bucket: 'B1', bars: 100, latestDate: '2026-01-01', close: 1500, chgPct: 0, pLineDistPct: 0, underPressure: false }], chunkDir: '', totalBars: 0 }), true);

  // Missing chunk in Node (no fetch available for relative path) returns null cleanly without throwing
  const safeMiss = await fetchBarChunkSafely('601169');
  assert.eq(safeMiss, null);
});

/* ---------- 12. MCP Server Institutional Analytics Tool & Valid Bounded JSON ---------- */

test('Reliability 15: MCP server exposes run_institutional_analytics, respects purgeBars=0 & returns valid bounded JSON', async () => {
  const bars = makeDailyBars(90);
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: {
        name: 'run_institutional_analytics',
        arguments: {
          bars,
          rule: { schemaVersion: 1, kind: 'builtin', id: 'donchianBreak', name: 'Donchian', revision: 1, params: { entry: 10, exit: 5 } },
          mcPaths: 100,
          mcSeed: 2026,
        },
      },
    },
    {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'run_overfit_audit',
        arguments: {
          returnMatrix: [
            Array.from({ length: 120 }, (_, i) => 0.004 + 0.01 * Math.sin(i * 0.5)),
            Array.from({ length: 120 }, (_, i) => -0.002 + 0.01 * Math.cos(i * 0.7)),
          ],
          purgeBars: 0,
          embargoBars: 0,
        },
      },
    },
  ];

  const responses = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['tools/mcp_server.js'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: proc.stdout });
    const out = [];
    rl.on('line', (line) => {
      if (line.trim()) out.push(JSON.parse(line));
      if (out.length === requests.length) {
        proc.stdin.end();
        resolve(out);
      }
    });
    proc.on('error', reject);
    for (const r of requests) proc.stdin.write(`${JSON.stringify(r)}\n`);
  });

  const names = responses[0].result.tools.map((t) => t.name);
  assert.ok(names.includes('run_institutional_analytics'));

  const instPayload = JSON.parse(responses[1].result.content[0].text);
  assert.ok(instPayload.calendarSummary && typeof instPayload.calendarSummary.totalMonths === 'number');
  assert.ok(instPayload.underwaterSummary && typeof instPayload.underwaterSummary.maxDrawdownPct === 'number');
  assert.eq(instPayload.monteCarlo.usable, true);

  const pboPayload = JSON.parse(responses[2].result.content[0].text);
  assert.ok(Number.isFinite(pboPayload.pbo.pbo));
  assert.eq(pboPayload.pbo.purgeBars, 0);
  assert.eq(pboPayload.pbo.embargoBars, 0);
});

/* ---------- 13. runColumnar Limit-Locked Forced Liquidation Parity & Sources Guards ---------- */

test('Reliability 16: runColumnar limit-locked forced liquidation parity & sources.js safe guards', async () => {
  const futSpec = { market: 'futures', symbol: 'RB0', multiplier: 10, marginRate: 0.10, limitPct: 0.05, tick: 1, fee: { mode: 'fixed', value: 4 } };
  const bars = [
    { date: '2024-05-06', open: 1000, high: 1010, low: 995, close: 1000, volume: 10000 },
    { date: '2024-05-07', open: 1000, high: 1005, low: 995, close: 1000, volume: 10000 }, // enters long 1 lot
    { date: '2024-05-08', open: 950, high: 950, low: 950, close: 950, volume: 100 },       // 5% down-limit locked! equity drops below maint
    { date: '2024-05-09', open: 902.5, high: 902.5, low: 902.5, close: 902.5, volume: 100 }, // still limit-locked!
    { date: '2024-05-10', open: 905, high: 920, low: 895, close: 910, volume: 10000 },     // board opens -> liquidates here
  ];
  const signals = [{ dir: 1 }, null, null, null, null];
  const opts = { capital: 1400, lots: 1, maintenanceRatio: 0.75, rules: rulesFor(futSpec) };
  const rObj = new BacktestEngine(bars, futSpec, opts).run(signals);
  const col = {
    length: bars.length,
    dates: bars.map((b) => b.date),
    open: Float64Array.from(bars.map((b) => b.open)),
    high: Float64Array.from(bars.map((b) => b.high)),
    low: Float64Array.from(bars.map((b) => b.low)),
    close: Float64Array.from(bars.map((b) => b.close)),
    volume: Float64Array.from(bars.map((b) => b.volume)),
    isDaily: true,
  };
  const typedSignals = {
    hasSignal: Uint8Array.from([1, 0, 0, 0, 0]),
    dir: Int8Array.from([1, 0, 0, 0, 0]),
    stop: new Float64Array(5).fill(Number.NaN),
    trail: new Float64Array(5).fill(Number.NaN),
  };
  const rCol = new BacktestEngine(bars, futSpec, { ...opts, fastMode: true }).runColumnar(col, typedSignals);
  assert.eq(rCol.fastTradeStats.trades, rObj.trades.length);
  assert.eq(rCol.equityValues.length, rObj.equityCurve.length);
  for (let i = 0; i < rObj.equityCurve.length; i++) {
    assert.near(rCol.equityValues[i], rObj.equityCurve[i].equity, 1e-2, `bar ${i} equity parity`);
  }

  // sources.js backfillIntraday empty guard + resetLocalBackendProbe export
  resetLocalBackendProbe();
  const emptyBf = await backfillIntraday({ bars: [], period: '60m' });
  assert.deep(emptyBf.bars, []);
  assert.eq(emptyBf.exhausted, true);
});

/* ---------- 14. Chart v3.0 Palette Sync, Label Collision Avoidance & Dynamic Precision ---------- */

test('Reliability 17: ChartEngine v3.0 palette tokens, polarity flip & zero legacy hexes', () => {
  const darkCn = resolveChartPalette('dark', 'cn');
  assert.eq(darkCn.bgSurface, '#101217');
  assert.eq(darkCn.accent, '#2F81F7');
  assert.eq(darkCn.up, '#F04E54');
  assert.eq(darkCn.down, '#18B87A');

  const lightCn = resolveChartPalette('light', 'cn');
  assert.eq(lightCn.bgSurface, '#FFFFFF');
  assert.eq(lightCn.accent, '#0052CC');
  assert.eq(lightCn.up, '#C41E28');
  assert.eq(lightCn.down, '#0E7B4E');

  const darkIntl = resolveChartPalette('dark', 'intl');
  assert.eq(darkIntl.up, '#18B87A');
  assert.eq(darkIntl.down, '#F04E54');
});

test('Reliability 18: resolveLabelLanes eliminates callout overlaps & enforces ETF/A-share/Futures decimal precision', () => {
  // 5 overlapping levels clustered around y=200 must separate cleanly by >= 19px inside [30, 380]
  const lanes = resolveLabelLanes(
    [
      { y: 200, payload: 'L1' },
      { y: 201, payload: 'L2' },
      { y: 202, payload: 'L3' },
      { y: 203, payload: 'L4' },
      { y: 204, payload: 'L5' },
    ],
    19,
    30,
    380,
  );
  assert.eq(lanes.length, 5);
  for (let i = 1; i < lanes.length; i++) {
    assert.ok(lanes[i].resolvedY - lanes[i - 1].resolvedY >= 19 - 1e-6, `gap=${lanes[i].resolvedY - lanes[i - 1].resolvedY}`);
  }
  assert.ok(lanes.every((l) => l.resolvedY >= 30 && l.resolvedY <= 380));
  assert.ok(lanes.some((l) => l.displaced));

  // Verify dynamic decimal precision in Layer 0 + Layer 2 + Layer 1 via recording Canvas2D
  const makeRecCtx = () => {
    const texts = [];
    return {
      texts,
      strokeStyle: '', fillStyle: '', lineWidth: 1, font: '',
      textAlign: 'left', textBaseline: 'middle',
      save() {}, restore() {}, setLineDash() {}, clearRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
      rect() {}, arc() {}, stroke() {}, fill() {}, fillRect() {},
      fillText(text, x, y) { texts.push({ text: String(text), x, y }); },
    };
  };

  const etfBars = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    open: 1.234 + i * 0.002,
    high: 1.245 + i * 0.002,
    low: 1.225 + i * 0.002,
    close: 1.239 + i * 0.002,
    volume: 500000,
  }));
  const colEtf = barsToColumnar(etfBars, 'etf_588000');
  const layout = computeChartLayout(960, 520);
  const vpEtf = computeViewportSlice(colEtf, colEtf.length, 30, 0, layout, true);
  const palette = resolveChartPalette('dark', 'cn');

  // Layer 0 with clustered keyLevels + signals on ETF 588000 (must render 3 decimals + non-overlapping labels)
  const ctx0 = makeRecCtx();
  renderBaseLayer0(ctx0, colEtf, vpEtf, layout, palette, {
    symbol: '588000',
    threeSystem: {
      keyLevels: [
        { type: 'high', price: 1.280, label: '阶段前高' },
        { type: 'gap', price: 1.281, label: '向下缺口' },
        { type: 'sup', price: 1.282, label: '箱体上沿' },
      ],
      signals: [
        { barIdx: 24, price: etfBars[24].low, kind: 'B1', label: 'B1' },
        { barIdx: 24, price: etfBars[24].low, kind: 'B2', label: 'B2' },
      ],
    },
  });
  const calloutTexts = ctx0.texts.filter((t) => /阶段前高|向下缺口|箱体上沿/.test(t.text));
  assert.eq(calloutTexts.length, 3);
  assert.ok(calloutTexts.every((t) => /\d+\.\d{3}/.test(t.text)), `ETF callouts must have 3 decimals: ${JSON.stringify(calloutTexts)}`);
  const ys = calloutTexts.map((t) => t.y).sort((a, b) => a - b);
  assert.ok(ys[1] - ys[0] >= 18 && ys[2] - ys[1] >= 18, `callouts must not overlap: ${JSON.stringify(ys)}`);

  const sigTexts = ctx0.texts.filter((t) => t.text === 'B1' || t.text === 'B2');
  assert.eq(sigTexts.length, 2);
  assert.ok(Math.abs(sigTexts[0].y - sigTexts[1].y) >= 16, `signal badges must stagger vertically: ${JSON.stringify(sigTexts)}`);

  // Layer 2 crosshair on ETF 588000 -> 3 decimals; on RB0 -> 0 decimals
  const ctx2Etf = makeRecCtx();
  const snapEtf = renderCrosshairLayer2(ctx2Etf, colEtf, vpEtf, layout, palette, { x: 400, y: 180 }, '588000');
  assert.ok(/\d+\.\d{3}/.test(formatCrosshairHudText(snapEtf, '588000')));
  assert.ok(ctx2Etf.texts.some((t) => /^\d+\.\d{3}$/.test(t.text)));

  const futBars = etfBars.map((b) => ({ ...b, open: b.open * 2800, high: b.high * 2800, low: b.low * 2800, close: b.close * 2800 }));
  const colFut = barsToColumnar(futBars, 'fut_RB0');
  const vpFut = computeViewportSlice(colFut, colFut.length, 30, 0, layout, true);
  const ctx2Fut = makeRecCtx();
  renderCrosshairLayer2(ctx2Fut, colFut, vpFut, layout, palette, { x: 400, y: 180 }, 'RB0');
  assert.ok(ctx2Fut.texts.some((t) => /^[\d,]+$/.test(t.text)), `RB0 axis pill must have 0 decimals: ${JSON.stringify(ctx2Fut.texts)}`);

  // Layer 1 stacked activePosition + corridor + overlapping causalTrades pills
  const ctx1 = makeRecCtx();
  renderInteractiveLayer1(ctx1, vpEtf, layout, palette, {
    symbol: '588000',
    activePosition: {
      direction: 'long', entryPrice: 1.260, entryIdx: 10, lots: 1, unitText: '1手',
      floatingPnL: 150, stopPrice: 1.259, targetPrice: 1.261,
    },
    causalTrades: [
      { source: 'manual', direction: 'long', entryIdx: 5, entryPrice: 1.24, exitIdx: 15, exitPrice: 1.27, lots: 1, netPnL: 300 },
      { source: 'strategy', direction: 'long', entryIdx: 6, entryPrice: 1.245, exitIdx: 15, exitPrice: 1.27, lots: 1, netPnL: 250 },
    ],
  });
  const posPills = ctx1.texts.filter((t) => /持多|SL |TP /.test(t.text)).sort((a, b) => a.y - b.y);
  assert.eq(posPills.length, 3);
  assert.ok(posPills[1].y - posPills[0].y >= 21 && posPills[2].y - posPills[1].y >= 21, `order pills must stack cleanly: ${JSON.stringify(posPills)}`);
  const tradePills = ctx1.texts.filter((t) => /^(多|空|规则) /.test(t.text));
  assert.eq(tradePills.length, 2);
  const dxPill = Math.abs(tradePills[0].x - tradePills[1].x);
  const dyPill = Math.abs(tradePills[0].y - tradePills[1].y);
  assert.ok(dxPill >= 52 || dyPill >= 16, `trade pills must separate cleanly in 2D: ${JSON.stringify(tradePills)}`);
});

/* ---------- 15. Wave 3b Surgical Fixes: Relative chunkDir, initialCapital, Zero-404 Probe & Dense Canvas Guards ---------- */

test('Reliability 19: resolveBarChunkDir resolves relative chunkDir under ./observatory/data/ & BacktestEngine accepts initialCapital', () => {
  assert.eq(resolveBarChunkDir('bars_chunks'), './observatory/data/bars_chunks');
  assert.eq(resolveBarChunkDir('./bars_chunks'), './observatory/data/bars_chunks');
  assert.eq(resolveBarChunkDir('./bars_chunks/'), './observatory/data/bars_chunks');
  assert.eq(resolveBarChunkDir('observatory/data/bars_chunks'), './observatory/data/bars_chunks');
  assert.eq(resolveBarChunkDir('./observatory/data/bars_chunks/'), './observatory/data/bars_chunks');
  assert.eq(resolveBarChunkDir('/observatory/data/bars_chunks/'), '/observatory/data/bars_chunks');
  assert.eq(resolveBarChunkDir(undefined), './observatory/data/bars_chunks');

  const bars = makeDailyBars(30);
  const engInit = new BacktestEngine(bars, ASHARE_SPEC, { initialCapital: 250000 });
  assert.eq(engInit.capital0, 250000);
  const resInit = engInit.run(new Array(30).fill(null));
  assert.eq(resInit.capital, 250000);
  assert.eq(resInit.finalEquity, 250000);

  // Explicit capital still takes precedence over initialCapital
  const engBoth = new BacktestEngine(bars, ASHARE_SPEC, { capital: 300000, initialCapital: 250000 });
  assert.eq(engBoth.capital0, 300000);
});

test('Reliability 20: zero-404 HEAD local backend probe & X-axis edge-clip / dense RB0 trade-badge guards', async () => {
  const localLoc = { hostname: '127.0.0.1', protocol: 'http:', port: '18089' };

  // 1) Static preview server (HTTP 200 without Cache-Control: no-store) -> false (skips /api/kline with 0 404s)
  resetLocalBackendProbe();
  let calls = 0;
  const staticFetch = async (_url, opts) => {
    calls++;
    assert.eq(opts.method, 'HEAD');
    return { ok: true, headers: new Map() };
  };
  assert.eq(await probeLocalApiAvailable(staticFetch, localLoc), false);
  assert.eq(await probeLocalApiAvailable(staticFetch, localLoc), false);
  assert.eq(calls, 1);

  // 2) run_local_server.py on any port (HTTP 200 with Cache-Control: no-store) -> true
  resetLocalBackendProbe();
  const localApiFetch = async () => ({
    ok: true,
    headers: new Map([['cache-control', 'no-store']]),
  });
  assert.eq(await probeLocalApiAvailable(localApiFetch, localLoc), true);
  resetLocalBackendProbe();

  // 3) Left/right-edge X-axis date tick suppression & dense 12-trade streak zero-overlap guard
  const makeRecCtx = () => {
    const texts = [];
    const rects = [];
    return {
      texts, rects,
      strokeStyle: '', fillStyle: '', lineWidth: 1, font: '',
      textAlign: 'left', textBaseline: 'middle',
      save() {}, restore() {}, setLineDash() {}, clearRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
      rect() {}, arc() {}, stroke() {}, fill() {},
      fillRect(x, y, w, h) { rects.push({ x, y, w, h }); },
      fillText(text, x, y) { texts.push({ text: String(text), x, y }); },
    };
  };

  const bars = makeDailyBars(60, 3200);
  const col = barsToColumnar(bars, 'rb0_dense');
  const layout = computeChartLayout(900, 480);
  const vp = computeViewportSlice(col, col.length, 60, 0, layout, true);
  const palette = resolveChartPalette('dark', 'cn');

  const ctx0 = makeRecCtx();
  renderBaseLayer0(ctx0, col, vp, layout, palette, { symbol: 'RB0' });
  const dateTexts = ctx0.texts.filter((t) => /^\d{4}-\d{2}-\d{2}$/.test(t.text));
  assert.ok(dateTexts.length >= 2);
  for (const dt of dateTexts) {
    assert.ok(dt.x >= 34 && dt.x <= layout.mainWidth - 34, `clipped date tick "${dt.text}" at x=${dt.x}`);
  }

  // 12 dense overlapping strategy trades on RB0 -> every drawn badge must be strictly non-overlapping
  const denseTrades = Array.from({ length: 12 }, (_, k) => ({
    source: 'strategy',
    direction: k % 2 === 0 ? 'long' : 'short',
    entryIdx: 20 + k,
    entryPrice: bars[20 + k].close,
    exitIdx: 22 + k,
    exitPrice: bars[22 + k].close,
    lots: 1,
    netPnL: k % 3 === 0 ? 120 : -86 - k * 10,
  }));
  const ctx1 = makeRecCtx();
  renderInteractiveLayer1(ctx1, vp, layout, palette, { symbol: 'RB0', causalTrades: denseTrades });
  const drawnBadges = ctx1.texts.filter((t) => t.text.startsWith('规则 '));
  assert.ok(drawnBadges.length >= 4 && drawnBadges.length <= 12);
  // Check pairwise bounding boxes (approx pillW=58, pillH=16) for zero overlaps
  for (let i = 0; i < drawnBadges.length; i++) {
    for (let j = i + 1; j < drawnBadges.length; j++) {
      const a = drawnBadges[i];
      const b = drawnBadges[j];
      const overlapX = Math.abs(a.x - b.x) < 52;
      const overlapY = Math.abs(a.y - b.y) < 15;
      assert.ok(!(overlapX && overlapY), `dense trade badges overlap: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
});
