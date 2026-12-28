/**
 * Institutional Quantitative Analytics Test Suite (tests/institutionalAnalytics.test.js)
 *
 * Covers all 7 institutional modules + unified bundle + typed TPE gateway:
 *   1. Calendar Monthly & Annual Returns Matrix
 *   2. Underwater Drawdown & Top-N Episode Analyzer
 *   3. Trade Microstructure MAE / MFE & R-Multiple Engine
 *   4. Rolling Analytics & Market Regime Attribution (incl. strict prefix causality)
 *   5. Deterministic Block-Bootstrap Monte Carlo Cone (seeded PRNG, 500 paths)
 *   6. Walk-Forward OOS & 2D Parameter Sensitivity Surface
 *   7. Multi-Strategy Portfolio Combiner & Correlation Matrix
 *   8. Unified buildInstitutionalAnalyticsBundle & runTypedTpeOptimization
 *   + Full boundary/NaN/0-trade/1-trade/constant-equity/ruined-equity guards
 */

import { test, assert } from './harness.js';
import {
  computeCalendarReturnsMatrix,
  analyzeUnderwaterDrawdowns,
  analyzeTradeMicrostructure,
  computeRollingAndRegimeAnalytics,
  runBlockBootstrapMonteCarlo,
  compute2DSensitivitySurface,
  runWalkForwardAndSensitivitySurface,
  combineStrategyPortfolios,
  buildInstitutionalAnalyticsBundle,
  runTypedTpeOptimization,
} from '../web/engine/analytics/institutionalAnalytics.ts';
import { donchianBreak, maCross } from '../src/strategy/library.js';
import { ASHARE_SPEC } from '../src/markets/instrumentSpec.js';

function makeDate(dayOffset, startY = 2023, startM = 0, startD = 2) {
  const dt = new Date(Date.UTC(startY, startM, startD) + dayOffset * 86400000);
  return dt.toISOString().slice(0, 10);
}

function makeEquitySeries(values, startDay = 0) {
  return values.map((equity, i) => ({
    idx: i,
    date: makeDate(startDay + i),
    equity,
    inPosition: true,
  }));
}

function makeTrendBars(n = 260) {
  const bars = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    // 3 clear regimes: bull (0..99), bear (100..179), sideways (180..n-1)
    let drift = 0;
    if (i < 100) drift = 0.0055 + 0.003 * Math.sin(i * 0.4);
    else if (i < 180) drift = -0.005 + 0.0025 * Math.cos(i * 0.5);
    else drift = 0.004 * Math.sin(i * 0.8);
    const open = px;
    const close = Math.max(10, open * (1 + drift));
    const high = Math.max(open, close) * 1.008;
    const low = Math.min(open, close) * 0.992;
    bars.push({
      date: makeDate(i, 2023, 0, 2),
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 100000 + (i % 7) * 15000,
    });
    px = close;
  }
  return bars;
}

/* =========================================================================
 * 1. Calendar Monthly & Annual Returns Matrix
 * ========================================================================= */

test('Calendar Matrix: multi-year compounding, Q1-Q4, YTD & benchmark excess alpha exact math', () => {
  const equityCurve = [
    { date: '2024-01-02', equity: 100000 },
    { date: '2024-01-31', equity: 110000 }, // Jan: +10%
    { date: '2024-02-28', equity: 99000 },  // Feb: -10%
    { date: '2024-03-29', equity: 108900 }, // Mar: +10% -> Q1 = 1.1*0.9*1.1 - 1 = +8.9%
    { date: '2024-06-28', equity: 119790 }, // Jun: +10% -> Q2 = +10%, 2024 YTD = +19.79%
    { date: '2025-01-31', equity: 107811 }, // 2025 Jan: -10%
    { date: '2025-02-28', equity: 118592.1 }, // 2025 Feb: +10% -> 2025 YTD = -1%
  ];
  const benchmarkCurve = [
    { date: '2024-01-02', equity: 100000 },
    { date: '2024-01-31', equity: 105000 }, // +5% -> excess +5%
    { date: '2024-02-28', equity: 105000 }, // 0% -> excess -10%
    { date: '2024-03-29', equity: 105000 }, // 0% -> excess +10%
    { date: '2024-06-28', equity: 110250 }, // +5% -> bench YTD = +10.25%
    { date: '2025-01-31', equity: 110250 }, // 0%
    { date: '2025-02-28', equity: 110250 }, // 0%
  ];

  const res = computeCalendarReturnsMatrix({ equityCurve, benchmarkCurve, periodsPerYear: 252 });
  assert.eq(res.usable, true);
  assert.eq(res.hasBenchmark, true);
  assert.deep(res.years, ['2024', '2025']);
  assert.eq(res.rows.length, 2);

  const y2024 = res.rows[0];
  assert.near(y2024.months[0], 0.10, 1e-9);
  assert.near(y2024.months[1], -0.10, 1e-9);
  assert.near(y2024.months[2], 0.10, 1e-9);
  assert.eq(y2024.months[3], null);
  assert.near(y2024.months[5], 0.10, 1e-9);
  assert.near(y2024.quarters[0], 0.089, 1e-9);
  assert.near(y2024.quarters[1], 0.10, 1e-9);
  assert.eq(y2024.quarters[2], null);
  assert.near(y2024.ytd, 0.1979, 1e-9);
  assert.near(y2024.benchYtd, 0.1025, 1e-9);
  assert.near(y2024.alpha, 0.1979 - 0.1025, 1e-9);
  assert.near(y2024.excessMonths[0], 0.05, 1e-9);
  assert.eq(y2024.winMonths, 3);
  assert.eq(y2024.totalMonths, 4);
  assert.near(y2024.winMonthRate, 0.75, 1e-9);

  assert.eq(res.summary.totalMonths, 6);
  assert.eq(res.summary.winMonths, 4);
  assert.eq(res.summary.loseMonths, 2);
  assert.near(res.summary.winMonthRate, 4 / 6, 1e-9);
  assert.ok(res.summary.bestMonth && res.summary.bestMonth.value > 0.099);
  assert.ok(res.summary.worstMonth && res.summary.worstMonth.value < -0.099);
});

test('Calendar Matrix: boundary guards (empty, single-point first month, constant & ruined equity)', () => {
  const empty = computeCalendarReturnsMatrix({ equityCurve: [] });
  assert.eq(empty.usable, false);
  assert.eq(empty.rows.length, 0);

  // Single observation in baseline month -> null instead of fake 0%
  const singleFirst = computeCalendarReturnsMatrix({
    equityCurve: [
      { date: '2024-01-31', equity: 100000 },
      { date: '2024-02-28', equity: 105000 },
    ],
  });
  assert.eq(singleFirst.usable, true);
  assert.eq(singleFirst.rows[0].months[0], null);
  assert.near(singleFirst.rows[0].months[1], 0.05, 1e-9);

  // Constant equity -> 0% returns, zero volatility, finite numbers
  const flat = computeCalendarReturnsMatrix({
    equityCurve: [
      { date: '2024-01-02', equity: 100000 },
      { date: '2024-01-31', equity: 100000 },
      { date: '2024-02-28', equity: 100000 },
    ],
  });
  assert.eq(flat.summary.flatMonths, 2);
  assert.eq(flat.summary.winMonthRate, 0);
  assert.near(flat.summary.cagr, 0, 1e-12);

  // Ruined equity -> cagr is null (no NaN)
  const ruined = computeCalendarReturnsMatrix({
    equityCurve: [
      { date: '2024-01-02', equity: 100000 },
      { date: '2024-01-31', equity: 0 },
      { date: '2024-02-28', equity: 0 },
    ],
  });
  assert.eq(ruined.summary.cagr, null);
});

/* =========================================================================
 * 2. Underwater Drawdown & Top-N Episode Analyzer
 * ========================================================================= */

test('Underwater Drawdown: exact peak/trough/recovery & Top-N episode ranking + unrecovered open episode', () => {
  // Episode 1: peak 100 (idx 0) -> trough 80 (idx 2, -20%) -> recovery 105 (idx 4, duration=4, recoveryBars=2)
  // Episode 2: peak 105 (idx 4) -> trough 63 (idx 6, -40%) -> recovery 110 (idx 9, duration=5, recoveryBars=3)
  // Episode 3 (open): peak 110 (idx 9) -> trough 99 (idx 11, -10%, unrecovered)
  const vals = [100, 90, 80, 95, 105, 84, 63, 70, 90, 110, 104, 99];
  const res = analyzeUnderwaterDrawdowns({ equityCurve: makeEquitySeries(vals), topN: 2 });

  assert.eq(res.usable, true);
  assert.eq(res.series.length, vals.length);
  assert.eq(res.episodes.length, 3);
  assert.eq(res.topEpisodes.length, 2);

  // Rank 1 must be the -40% episode
  const r1 = res.topEpisodes[0];
  assert.eq(r1.rank, 1);
  assert.eq(r1.peakIdx, 4);
  assert.eq(r1.troughIdx, 6);
  assert.eq(r1.recoveryIdx, 9);
  assert.eq(r1.recovered, true);
  assert.near(r1.depthPct, 0.40, 1e-9);
  assert.near(r1.drawdownPct, -0.40, 1e-9);
  assert.eq(r1.peakToTroughBars, 2);
  assert.eq(r1.recoveryBars, 3);
  assert.eq(r1.durationBars, 5);

  // Rank 2 must be the -20% episode
  const r2 = res.topEpisodes[1];
  assert.eq(r2.rank, 2);
  assert.near(r2.depthPct, 0.20, 1e-9);
  assert.eq(r2.recovered, true);

  // Rank 3 is the unrecovered -10% episode
  const r3 = res.episodes[2];
  assert.eq(r3.recovered, false);
  assert.eq(r3.recoveryIdx, null);
  assert.eq(r3.recoveryDate, null);
  assert.near(r3.depthPct, 0.10, 1e-9);

  assert.near(res.summary.maxDrawdownPct, 0.40, 1e-9);
  assert.eq(res.summary.recoveredCount, 2);
  assert.eq(res.summary.unrecoveredCount, 1);
  assert.ok(res.summary.ulcerIndex > 0 && Number.isFinite(res.summary.ulcerIndex));
  assert.ok(res.summary.painIndex > 0 && res.summary.painIndex <= res.summary.ulcerIndex + 1e-12);
  assert.near(res.summary.currentDrawdownPct, -0.10, 1e-9);
  assert.eq(res.summary.currentUnderwaterBars, 2);
});

test('Underwater Drawdown: monotonic rising & empty equity edge cases', () => {
  const empty = analyzeUnderwaterDrawdowns({ equityCurve: [] });
  assert.eq(empty.usable, false);

  const rising = analyzeUnderwaterDrawdowns({ equityCurve: makeEquitySeries([100, 102, 105, 110]) });
  assert.eq(rising.usable, true);
  assert.eq(rising.episodes.length, 0);
  assert.eq(rising.summary.maxDrawdownPct, 0);
  assert.eq(rising.summary.ulcerIndex, 0);
  assert.eq(rising.summary.timeUnderWaterRatio, 0);
});

/* =========================================================================
 * 3. Trade Microstructure MAE / MFE & R-Multiple Engine
 * ========================================================================= */

test('Trade Microstructure: hand-verified Long & Short MAE/MFE/ETD, efficiency, Edge Ratio, Kelly & R-histogram', () => {
  const bars = [
    { date: '2024-01-02', open: 100, high: 102, low: 98, close: 100 },
    { date: '2024-01-03', open: 100, high: 120, low: 95, close: 112 }, // Long trade window [0..2]: best=120 (+20%), worst=95 (-5%)
    { date: '2024-01-04', open: 112, high: 115, low: 108, close: 110 }, // Long exit at 110 (+10%), ETD=(120-110)/100=10%
    { date: '2024-01-05', open: 110, high: 115.5, low: 88, close: 99 }, // Short entry 110 -> worst=115.5 (+5% MAE), best=88 (+20% MFE)
    { date: '2024-01-06', open: 99, high: 105, low: 97, close: 104.5 }, // Short exit 104.5 (+5%), ETD=(104.5-88)/110=15%
    { date: '2024-01-07', open: 104.5, high: 106, low: 94, close: 96 }, // Losing long trade
  ];
  // Mix BacktestEngine fields (dir/entryIdx/exitIdx) and TradingEngine fields (direction/entryIndex/exitIndex)
  const trades = [
    { id: 1, dir: 'long', entryIdx: 0, exitIdx: 2, entryDate: '2024-01-02', exitDate: '2024-01-04', entryPrice: 100, exitPrice: 110, lots: 1, netPnL: 1000, holdingBars: 2, initialRisk: 500 },
    { id: 2, direction: 'short', entryIndex: 3, exitIndex: 4, entryTime: '2024-01-05', exitTime: '2024-01-06', entryPrice: 110, exitPrice: 104.5, lots: 1, netPnL: 550, holdingBars: 1, initialRisk: 500 },
    { id: 3, dir: 'long', entryIdx: 4, exitIdx: 5, entryDate: '2024-01-06', exitDate: '2024-01-07', entryPrice: 100, exitPrice: 95, lots: 1, netPnL: -500, holdingBars: 1, initialRisk: 500 },
  ];

  const res = analyzeTradeMicrostructure({ trades, bars, capital: 100000 });
  assert.eq(res.usable, true);
  assert.eq(res.rBasis, 'stop');
  assert.eq(res.trades.length, 3);

  // Trade 1 (long)
  const t1 = res.trades[0];
  assert.near(t1.mfePct, 0.20, 1e-9);
  assert.near(t1.maePct, 0.05, 1e-9);
  assert.near(t1.etdPct, 0.10, 1e-9);
  assert.near(t1.entryEfficiency, (120 - 100) / (120 - 95), 1e-9);
  assert.near(t1.exitEfficiency, (110 - 95) / (120 - 95), 1e-9);
  assert.near(t1.rMultiple, 2.0, 1e-9);

  // Trade 2 (short)
  const t2 = res.trades[1];
  assert.eq(t2.dir, 'short');
  assert.near(t2.mfePct, (110 - 88) / 110, 1e-9);
  assert.near(t2.maePct, (115.5 - 110) / 110, 1e-9);
  assert.near(t2.etdPct, (104.5 - 88) / 110, 1e-9);
  assert.near(t2.rMultiple, 1.1, 1e-9);

  // Summary stats
  assert.eq(res.summary.wins, 2);
  assert.eq(res.summary.losses, 1);
  assert.near(res.summary.winRate, 2 / 3, 1e-9);
  assert.near(res.summary.profitFactor, 1550 / 500, 1e-9);
  assert.near(res.summary.payoffRatio, (1550 / 2) / 500, 1e-9);
  assert.eq(res.summary.maxConsecutiveWins, 2);
  assert.eq(res.summary.maxConsecutiveLosses, 1);
  assert.ok(res.summary.kellyFraction > 0 && res.summary.kellyFraction <= 1);
  assert.near(res.summary.halfKellyFraction, res.summary.kellyFraction / 2, 1e-12);
  assert.ok(res.summary.edgeRatio > 1);
  assert.ok(Number.isFinite(res.summary.sqn));

  // R-histogram total count must equal totalTrades
  const histCount = res.rHistogram.reduce((s, b) => s + b.count, 0);
  assert.eq(histCount, 3);
});

test('Trade Microstructure: 0 trades & 1 trade edge cases produce zero NaN', () => {
  const zero = analyzeTradeMicrostructure({ trades: [], bars: [] });
  assert.eq(zero.usable, false);
  assert.eq(zero.summary.totalTrades, 0);
  assert.eq(zero.summary.kellyFraction, 0);
  assert.eq(zero.summary.holdingPnLCorrelation, null);

  const oneWin = analyzeTradeMicrostructure({
    trades: [{ dir: 'long', entryPrice: 10, exitPrice: 12, netPnL: 200, holdingBars: 3 }],
    bars: [],
    capital: 100000,
  });
  assert.eq(oneWin.usable, true);
  assert.eq(oneWin.rBasis, 'capital1pct');
  assert.eq(oneWin.summary.wins, 1);
  assert.eq(oneWin.summary.profitFactor, null);
  assert.eq(oneWin.summary.sqn, null);
  assert.eq(oneWin.summary.holdingPnLCorrelation, null);
});

/* =========================================================================
 * 4. Rolling Analytics & Market Regime Attribution (Strictly Causal)
 * ========================================================================= */

test('Rolling & Regime Analytics: strict causality (mutating future bars cannot alter past rolling/regime values)', () => {
  const bars = makeTrendBars(220);
  const equityCurve = bars.map((b, i) => ({
    idx: i,
    date: b.date,
    equity: 100000 * (b.close / bars[0].close),
    inPosition: true,
  }));
  const trades = [
    { dir: 'long', entryIdx: 25, exitIdx: 80, entryPrice: bars[25].close, exitPrice: bars[80].close, netPnL: 8000, holdingBars: 55 },
    { dir: 'short', entryIdx: 120, exitIdx: 165, entryPrice: bars[120].close, exitPrice: bars[165].close, netPnL: 6500, holdingBars: 45 },
    { dir: 'long', entryIdx: 190, exitIdx: 205, entryPrice: bars[190].close, exitPrice: bars[205].close, netPnL: -1200, holdingBars: 15 },
  ];

  const full = computeRollingAndRegimeAnalytics({ equityCurve, bars, trades, windows: [20, 60] });
  assert.eq(full.usable, true);
  assert.eq(full.rolling[20].length, 220 - 20);
  assert.eq(full.rolling[60].length, 220 - 60);
  assert.eq(full.regimes.length, 3);

  // Confirm all 3 regimes (bull, bear, sideways) were actually observed on our 3-regime series
  const byKey = Object.fromEntries(full.regimes.map((r) => [r.regime, r]));
  assert.ok(byKey.bull.bars > 20, `bull bars=${byKey.bull.bars}`);
  assert.ok(byKey.bear.bars > 20, `bear bars=${byKey.bear.bars}`);
  assert.ok(byKey.sideways.bars > 10, `sideways bars=${byKey.sideways.bars}`);
  assert.eq(full.longShort.long.trades, 2);
  assert.eq(full.longShort.short.trades, 1);

  // Prefix-truncation causality check at k = 140
  const cutoff = 140;
  const mutBars = bars.map((b, i) => (i > cutoff ? { ...b, close: b.close * 3.7, high: b.high * 4, low: b.low * 2 } : b));
  const mutEq = equityCurve.map((p, i) => (i > cutoff ? { ...p, equity: p.equity * 0.25 } : p));
  const after = computeRollingAndRegimeAnalytics({
    equityCurve: mutEq,
    bars: mutBars,
    trades: trades.filter((t) => t.exitIdx <= cutoff),
    windows: [20, 60],
  });

  // Every regime label for i <= cutoff must be 100% identical
  for (let i = 0; i <= cutoff; i++) {
    assert.eq(after.regimeSeries[i].regime, full.regimeSeries[i].regime, `regime leak at bar ${i}`);
  }
  // Every rolling[20] point for idx <= cutoff must match bit-for-bit
  for (const ptFull of full.rolling[20]) {
    if (ptFull.idx > cutoff) break;
    const ptMut = after.rolling[20].find((x) => x.idx === ptFull.idx);
    assert.ok(ptMut, `missing rolling point ${ptFull.idx}`);
    assert.near(ptMut.sharpe, ptFull.sharpe, 1e-12);
    assert.near(ptMut.sortino, ptFull.sortino, 1e-12);
    assert.near(ptMut.annualizedVol, ptFull.annualizedVol, 1e-12);
    assert.near(ptMut.winRate, ptFull.winRate, 1e-12);
  }
});

/* =========================================================================
 * 5. Deterministic Block-Bootstrap Monte Carlo Cone (500 Paths)
 * ========================================================================= */

test('Block-Bootstrap Monte Carlo: bit-identical determinism, percentile monotonicity & risk metrics', () => {
  const rets = [];
  for (let i = 0; i < 120; i++) {
    rets.push(0.002 + 0.015 * Math.sin(i * 0.7) - (i % 13 === 0 ? 0.025 : 0));
  }
  const r1 = runBlockBootstrapMonteCarlo({ returns: rets, capital: 100000, paths: 500, blockSize: 5, seed: 42 });
  const r2 = runBlockBootstrapMonteCarlo({ returns: rets, capital: 100000, paths: 500, blockSize: 5, seed: 42 });
  const r3 = runBlockBootstrapMonteCarlo({ returns: rets, capital: 100000, paths: 500, blockSize: 5, seed: 99 });

  assert.eq(r1.usable, true);
  assert.eq(r1.paths, 500);
  // Bit-identical under same seed
  assert.deep(r1.cone.p50, r2.cone.p50);
  assert.eq(r1.p95MaxDrawdown, r2.p95MaxDrawdown);
  assert.eq(r1.probOfProfit, r2.probOfProfit);
  // Different seed changes simulated median
  assert.ok(r1.terminalReturn.p50 !== r3.terminalReturn.p50);

  // Strict percentile ordering at every step: P5 <= P25 <= P50 <= P75 <= P95
  for (let i = 0; i < r1.cone.steps.length; i++) {
    assert.ok(r1.cone.p5[i] <= r1.cone.p25[i] + 1e-9);
    assert.ok(r1.cone.p25[i] <= r1.cone.p50[i] + 1e-9);
    assert.ok(r1.cone.p50[i] <= r1.cone.p75[i] + 1e-9);
    assert.ok(r1.cone.p75[i] <= r1.cone.p95[i] + 1e-9);
  }
  assert.ok(r1.p5MaxDrawdown <= r1.p50MaxDrawdown && r1.p50MaxDrawdown <= r1.p95MaxDrawdown);
  assert.ok(r1.probOfProfit >= 0 && r1.probOfProfit <= 1);
  assert.ok(r1.riskOfRuin >= 0 && r1.riskOfRuin <= 1);
  assert.eq(r1.terminalHistogram.reduce((s, b) => s + b.count, 0), 500);

  // Constant equity & short series edge cases
  const flat = runBlockBootstrapMonteCarlo({ returns: new Array(20).fill(0), capital: 50000, paths: 100, seed: 7 });
  assert.eq(flat.usable, true);
  assert.eq(flat.p95MaxDrawdown, 0);
  assert.eq(flat.riskOfRuin, 0);
  assert.eq(flat.terminalEquity.p50, 50000);

  const tooShort = runBlockBootstrapMonteCarlo({ returns: [0.01, -0.01], capital: 100000 });
  assert.eq(tooShort.usable, false);
});

/* =========================================================================
 * 6. Walk-Forward OOS & 2D Parameter Sensitivity Surface
 * ========================================================================= */

test('2D Sensitivity Surface: detects plateau vs cliff vs flat and handles sparse cells', () => {
  // Plateau: wide 3x3 high-score cluster
  const plateauRows = [];
  for (const x of [10, 20, 30]) {
    for (const y of [5, 10, 15]) {
      plateauRows.push({
        params: { fast: x, slow: y },
        score: x === 20 && y === 10 ? 1.50 : 1.40,
        metrics: { sharpe: 1.4, totalReturn: 0.2, maxDDPct: 0.08, trades: 12 },
      });
    }
  }
  const pSurf = compute2DSensitivitySurface(plateauRows, { xDim: 'fast', yDim: 'slow' });
  assert.eq(pSurf.usable, true);
  assert.eq(pSurf.stabilityVerdict, 'plateau');
  assert.eq(pSurf.bestCell.x, 20);
  assert.eq(pSurf.bestCell.y, 10);
  assert.eq(pSurf.bestCell.isBest, true);
  assert.eq(pSurf.emptyCells, 0);

  // Cliff: single spike surrounded by deep negative neighbors
  const cliffRows = [];
  for (const x of [10, 20, 30]) {
    for (const y of [5, 10, 15]) {
      cliffRows.push({
        params: { fast: x, slow: y },
        score: x === 20 && y === 10 ? 2.5 : -1.0,
      });
    }
  }
  const cSurf = compute2DSensitivitySurface(cliffRows);
  assert.eq(cSurf.stabilityVerdict, 'cliff');
  assert.near(cSurf.plateauRatio, 0, 1e-9);

  // Flat: identical scores
  const flatRows = [
    { params: { a: 1, b: 1 }, score: 0.5 },
    { params: { a: 1, b: 2 }, score: 0.5 },
    { params: { a: 2, b: 1 }, score: 0.5 },
    { params: { a: 2, b: 2 }, score: 0.5 },
  ];
  assert.eq(compute2DSensitivitySurface(flatRows).stabilityVerdict, 'flat');
});

test('Walk-Forward OOS + 2D Sensitivity Surface end-to-end execution', () => {
  const bars = makeTrendBars(260);
  const res = runWalkForwardAndSensitivitySurface({
    bars,
    spec: ASHARE_SPEC,
    strategy: maCross,
    baseParams: { fast: 10, slow: 30 },
    grids: { fast: [5, 10, 15], slow: [25, 35, 45] },
    objective: 'sharpe',
    isLen: 100,
    oosLen: 40,
    stepLen: 40,
    embargoBars: 5,
    validate: (p) => p.fast < p.slow,
  });
  assert.eq(res.usable, true);
  assert.ok(res.walkForward && res.walkForward.usable);
  assert.ok(res.walkForward.windows.length >= 2);
  assert.eq(res.surface.usable, true);
  assert.eq(res.surface.xValues.length, 3);
  assert.eq(res.surface.yValues.length, 3);
  assert.ok(res.paramStabilityScore >= 0 && res.paramStabilityScore <= 1);
  assert.ok(res.positiveOosRatio >= 0 && res.positiveOosRatio <= 1);
});

/* =========================================================================
 * 7. Multi-Strategy Portfolio Combiner & Correlation Matrix
 * ========================================================================= */

test('Multi-Strategy Portfolio Combiner: inverse-vol, ERC, HRP, misaligned dates & diversification uplift', () => {
  // Two negatively/weakly correlated strategies with different volatilities
  const rA = [];
  const rB = [];
  const datesA = [];
  const datesB = [];
  let eqA = 100000;
  let eqB = 100000;
  const curveA = [];
  const curveB = [];

  for (let i = 0; i < 160; i++) {
    const d = makeDate(i, 2024, 0, 2);
    const shock = (i % 2 === 0 ? 1 : -1) * 0.012;
    const ra = 0.0012 + shock;       // lower vol
    const rb = 0.0015 - shock * 2.5; // 2.5x higher vol, anti-correlated
    eqA *= (1 + ra);
    eqB *= (1 + rb);
    rA.push(ra);
    rB.push(rb);
    datesA.push(d);
    datesB.push(d);
    // Drop every 17th day from B to test misaligned date union + forward-fill
    curveA.push({ date: d, equity: eqA });
    if (i % 17 !== 5) curveB.push({ date: d, equity: eqB });
  }

  for (const mode of ['equal', 'inverseVol', 'erc', 'hrp']) {
    const res = combineStrategyPortfolios({
      strategies: [
        { id: 'stratA', name: 'Trend-LowVol', equityCurve: curveA },
        { id: 'stratB', name: 'MeanRev-HighVol', equityCurve: curveB },
      ],
      mode,
      capital: 200000,
    });
    assert.eq(res.usable, true, `mode=${mode}`);
    assert.eq(res.dates.length, 160);
    assert.eq(res.combinedEquity.length, 160);
    const wSum = res.constituents.reduce((s, c) => s + c.weight, 0);
    assert.near(wSum, 1, 1e-6);

    // Correlation matrix symmetry & anti-correlation check
    assert.eq(res.correlation.matrix[0][0], 1);
    assert.eq(res.correlation.matrix[1][1], 1);
    assert.near(res.correlation.matrix[0][1], res.correlation.matrix[1][0], 1e-12);
    assert.ok(res.correlation.matrix[0][1] < -0.5, `expected negative corr, got ${res.correlation.matrix[0][1]}`);

    // Diversification Ratio must be strictly > 1 for anti-correlated strategies
    assert.ok(res.diversificationRatio > 1.2, `DR=${res.diversificationRatio} (${mode})`);
    assert.ok(res.sharpeUplift > 0, `expected positive Sharpe uplift (${mode})`);

    // Risk-based modes must allocate MORE weight to the lower-vol strategy A
    if (mode !== 'equal') {
      assert.ok(res.constituents[0].weight > res.constituents[1].weight, `${mode}: low-vol should get higher weight`);
    }
  }

  // Edge case: constant strategy yields null off-diagonal correlation without NaN
  const withConst = combineStrategyPortfolios({
    strategies: [
      { id: 'a', name: 'Active', equityCurve: curveA.slice(0, 40) },
      { id: 'flat', name: 'Flat', equityCurve: curveA.slice(0, 40).map((p) => ({ date: p.date, equity: 100000 })) },
    ],
    mode: 'inverseVol',
  });
  assert.eq(withConst.usable, true);
  assert.eq(withConst.correlation.matrix[0][1], null);
  assert.ok(Number.isFinite(withConst.portfolioMetrics.totalReturn));
});

/* =========================================================================
 * 8. Unified Bundle & Typed TPE Optimization Gateway
 * ========================================================================= */

test('buildInstitutionalAnalyticsBundle & runTypedTpeOptimization execute cleanly end-to-end', () => {
  const bars = makeTrendBars(180);
  const equityCurve = bars.map((b, i) => ({
    idx: i,
    date: b.date,
    equity: 100000 * (b.close / bars[0].close),
    inPosition: true,
  }));
  const trades = [
    { dir: 'long', entryIdx: 10, exitIdx: 70, entryPrice: bars[10].close, exitPrice: bars[70].close, netPnL: 12000, holdingBars: 60 },
    { dir: 'short', entryIdx: 105, exitIdx: 155, entryPrice: bars[105].close, exitPrice: bars[155].close, netPnL: 8500, holdingBars: 50 },
  ];

  const bundle = buildInstitutionalAnalyticsBundle({
    equityCurve,
    trades,
    bars,
    benchmarkCurve: equityCurve,
    capital: 100000,
    mcPaths: 100,
    mcSeed: 1234,
  });
  assert.eq(bundle.calendar.usable, true);
  assert.eq(bundle.underwater.usable, true);
  assert.eq(bundle.microstructure.usable, true);
  assert.eq(bundle.rollingRegime.usable, true);
  assert.eq(bundle.monteCarlo.usable, true);

  // Typed TPE gateway with Workbench object-style space { type: 'choice', values: [...] }
  const tpe = runTypedTpeOptimization({
    bars,
    spec: ASHARE_SPEC,
    strategy: donchianBreak,
    space: {
      entry: { type: 'choice', values: [10, 15, 20, 25] },
      exit: { type: 'choice', values: [5, 10, 15] },
    },
    objective: 'sharpe',
    nTrials: 8,
    startup: 4,
    seed: 2026,
  });
  assert.eq(tpe.spaceNormalized.length, 2);
  assert.ok(tpe.ranked.length >= 1);
  assert.ok(tpe.trials.length >= 1);
  assert.ok(tpe.best !== null);
  assert.eq(tpe.best.pruned, false);
});
