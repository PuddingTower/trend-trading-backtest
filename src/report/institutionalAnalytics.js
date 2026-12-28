/**
 * Institutional-Grade Quantitative Analytics Engine (src/report/institutionalAnalytics.js)
 * ======================================================================================
 * Zero-dependency, strictly causal, deterministic pure-ESM analytics suite covering:
 *   1. Calendar Monthly & Annual Returns Matrix (year x 12 + Q1-Q4 + YTD + benchmark alpha + win-month rate)
 *   2. Underwater Drawdown & Top-N Episode Analyzer (continuous DD series + Top-N episodes + Ulcer/Pain Index)
 *   3. Trade Microstructure MAE / MFE & R-Multiple Engine (per-trade MAE/MFE/ETD, entry/exit efficiency, Edge Ratio, R-histogram, SQN, Kelly, holding-PnL corr)
 *   4. Rolling Analytics & Market Regime Attribution (rolling 20/60 Sharpe/Sortino/Vol/WinRate + Long/Short split + causal Bull/Bear/Sideways attribution)
 *   5. Deterministic Block-Bootstrap Monte Carlo Cone (seeded circular block bootstrap, 500 paths, P5/P25/P50/P75/P95 bands, PoP, RoR, P95 MDD, terminal histogram)
 *   6. Walk-Forward OOS & 2D Parameter Sensitivity Surface (rolling purged IS/OOS WFE + 2D stability heatmap plateau/cliff detector)
 *   7. Multi-Strategy Portfolio Combiner & Correlation Matrix (Equal / Inverse-Vol / ERC / HRP, pairwise corr, Diversification Ratio, Sharpe uplift)
 *
 * Strictly zero lookahead bias, NaN/Infinity-proof, compatible with both BacktestEngine and TradingEngine outputs.
 */

import { makeRng } from '../core/rng.js';
import { sampleCovariance, ercWeights, hrpWeights, projectBoxSimplex } from '../core/portfolioOpt.js';
import { gridRunner, walkForward, OBJECTIVES } from './optimizer.js';
import { computeMetrics } from './metrics.js';

const MONTH_LABELS = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const safeNum = (v, fallback = 0) => (finite(v) ? v : fallback);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dayOf = (d) => String(d || '').slice(0, 10);

function mean(xs) {
  if (!xs.length) return 0;
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i];
  return s / xs.length;
}

function sampleStd(xs) {
  const n = xs.length;
  if (n < 2) return 0;
  const m = mean(xs);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const d = xs[i] - m;
    acc += d * d;
  }
  return Math.sqrt(acc / (n - 1));
}

function downsideDev(xs, target = 0) {
  const n = xs.length;
  if (n < 1) return 0;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.min(0, xs[i] - target);
    acc += d * d;
  }
  return Math.sqrt(acc / n);
}

function sortedQuantile(sorted, p) {
  const n = sorted.length;
  if (!n) return null;
  if (n === 1) return sorted[0];
  const pos = clamp(p, 0, 1) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function pearsonCorr(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += a[i]; sy += b[i]; }
  const mx = sx / n, my = sy / n;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = a[i] - mx;
    const dy = b[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  if (!(denom > 0)) return null;
  return clamp(cov / denom, -1, 1);
}

function normalizeEquityPoints(curve) {
  if (!Array.isArray(curve)) return [];
  const out = [];
  for (let i = 0; i < curve.length; i++) {
    const p = curve[i];
    if (!p) continue;
    const eq = Number(p.equity ?? p.close ?? p.value);
    if (!Number.isFinite(eq)) continue;
    const date = String(p.date ?? p.time ?? `bar_${i}`);
    out.push({ idx: Number.isInteger(p.idx) ? p.idx : i, date, equity: eq });
  }
  return out;
}

function extractMonthlyMap(points) {
  // Returns Map<'YYYY-MM', number | null> where ret = monthEndEquity / prevMonthEndEquity - 1.
  // If first month has >= 2 points, its baseline is points[0].equity; if only 1 point, it's baseline-only (null).
  const out = new Map();
  if (points.length < 2) return out;
  const firstMonth = dayOf(points[0].date).slice(0, 7);
  const monthLast = new Map();
  const monthCount = new Map();
  for (let i = 0; i < points.length; i++) {
    const ym = dayOf(points[i].date).slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    monthLast.set(ym, points[i].equity);
    monthCount.set(ym, (monthCount.get(ym) || 0) + 1);
  }
  const keys = [...monthLast.keys()].sort();
  let prevEq = points[0].equity;
  for (const ym of keys) {
    const endEq = monthLast.get(ym);
    if (ym === firstMonth && (monthCount.get(ym) || 0) <= 1) {
      out.set(ym, null);
      prevEq = endEq;
      continue;
    }
    const ret = prevEq > 0 && Number.isFinite(endEq) ? endEq / prevEq - 1 : null;
    out.set(ym, ret !== null && Number.isFinite(ret) ? ret : null);
    prevEq = endEq;
  }
  return out;
}

/* =========================================================================
 * 1. Calendar Monthly & Annual Returns Matrix
 * ========================================================================= */

export function computeCalendarReturnsMatrix({ equityCurve, benchmarkCurve = null, periodsPerYear = 252 } = {}) {
  const pts = normalizeEquityPoints(equityCurve);
  const emptySummary = {
    totalMonths: 0,
    winMonths: 0,
    loseMonths: 0,
    flatMonths: 0,
    winMonthRate: 0,
    bestMonth: null,
    worstMonth: null,
    avgMonthlyReturn: null,
    avgPositiveMonth: null,
    avgNegativeMonth: null,
    monthlyVolatility: null,
    cagr: null,
    benchmarkCagr: null,
    totalAlpha: null,
    annualizedAlpha: null,
  };
  if (pts.length < 2) {
    return {
      usable: false,
      months: MONTH_LABELS,
      years: [],
      rows: [],
      hasBenchmark: false,
      summary: emptySummary,
      note: '权益序列不足 2 个有效点，无法生成月度收益矩阵',
    };
  }

  const stratMap = extractMonthlyMap(pts);
  const benchPts = benchmarkCurve ? normalizeEquityPoints(benchmarkCurve) : [];
  const hasBenchmark = benchPts.length >= 2;
  const benchMap = hasBenchmark ? extractMonthlyMap(benchPts) : new Map();

  const yearSet = new Set();
  for (const ym of stratMap.keys()) yearSet.add(ym.slice(0, 4));
  const years = [...yearSet].sort();

  const allValidMonths = [];
  let bestMonth = null;
  let worstMonth = null;
  const rows = [];

  for (const year of years) {
    const months = new Array(12).fill(null);
    const benchMonths = new Array(12).fill(null);
    const excessMonths = new Array(12).fill(null);
    let yComp = 1;
    let yCount = 0;
    let bComp = 1;
    let bCount = 0;
    let winM = 0;
    let bestY = null;
    let worstY = null;

    for (let m = 0; m < 12; m++) {
      const ym = `${year}-${String(m + 1).padStart(2, '0')}`;
      const r = stratMap.has(ym) ? stratMap.get(ym) : null;
      const b = hasBenchmark && benchMap.has(ym) ? benchMap.get(ym) : null;
      months[m] = r;
      benchMonths[m] = b;
      excessMonths[m] = r !== null && b !== null ? r - b : null;

      if (r !== null) {
        yComp *= (1 + r);
        yCount++;
        if (r > 0) winM++;
        if (bestY === null || r > bestY) bestY = r;
        if (worstY === null || r < worstY) worstY = r;
        allValidMonths.push(r);
        if (!bestMonth || r > bestMonth.value) bestMonth = { year, month: m + 1, value: r };
        if (!worstMonth || r < worstMonth.value) worstMonth = { year, month: m + 1, value: r };
      }
      if (b !== null) {
        bComp *= (1 + b);
        bCount++;
      }
    }

    const quarters = [0, 1, 2, 3].map((q) => {
      const slice = months.slice(q * 3, q * 3 + 3).filter((v) => v !== null);
      if (!slice.length) return null;
      return slice.reduce((acc, v) => acc * (1 + v), 1) - 1;
    });

    const ytd = yCount > 0 ? yComp - 1 : null;
    const benchYtd = bCount > 0 ? bComp - 1 : null;
    const alpha = ytd !== null && benchYtd !== null ? ytd - benchYtd : null;

    rows.push({
      year,
      months,
      benchMonths,
      excessMonths,
      quarters,
      ytd,
      benchYtd,
      alpha,
      winMonths: winM,
      totalMonths: yCount,
      winMonthRate: yCount > 0 ? winM / yCount : 0,
      bestMonth: bestY,
      worstMonth: worstY,
    });
  }

  const posMonths = allValidMonths.filter((v) => v > 0);
  const negMonths = allValidMonths.filter((v) => v < 0);
  const flatMonths = allValidMonths.length - posMonths.length - negMonths.length;

  const ppy = finite(periodsPerYear) && periodsPerYear > 0 ? periodsPerYear : 252;
  const yearsSpan = (pts.length - 1) / ppy;
  const ruined = pts.some((p) => p.equity <= 0);
  const cagr = !ruined && yearsSpan > 0 && pts[0].equity > 0
    ? Math.pow(pts[pts.length - 1].equity / pts[0].equity, 1 / yearsSpan) - 1
    : null;

  let benchmarkCagr = null;
  let totalAlpha = null;
  let annualizedAlpha = null;
  if (hasBenchmark && benchPts[0].equity > 0 && benchPts[benchPts.length - 1].equity > 0) {
    const bSpan = (benchPts.length - 1) / ppy;
    benchmarkCagr = bSpan > 0 ? Math.pow(benchPts[benchPts.length - 1].equity / benchPts[0].equity, 1 / bSpan) - 1 : null;
    const sTot = pts[0].equity > 0 ? pts[pts.length - 1].equity / pts[0].equity - 1 : null;
    const bTot = benchPts[benchPts.length - 1].equity / benchPts[0].equity - 1;
    totalAlpha = sTot !== null ? sTot - bTot : null;
    annualizedAlpha = cagr !== null && benchmarkCagr !== null ? cagr - benchmarkCagr : null;
  }

  return {
    usable: true,
    months: MONTH_LABELS,
    years,
    rows,
    hasBenchmark,
    summary: {
      totalMonths: allValidMonths.length,
      winMonths: posMonths.length,
      loseMonths: negMonths.length,
      flatMonths,
      winMonthRate: allValidMonths.length ? posMonths.length / allValidMonths.length : 0,
      bestMonth,
      worstMonth,
      avgMonthlyReturn: allValidMonths.length ? mean(allValidMonths) : null,
      avgPositiveMonth: posMonths.length ? mean(posMonths) : null,
      avgNegativeMonth: negMonths.length ? mean(negMonths) : null,
      monthlyVolatility: allValidMonths.length >= 2 ? sampleStd(allValidMonths) : null,
      cagr,
      benchmarkCagr,
      totalAlpha,
      annualizedAlpha,
    },
    note: null,
  };
}

/* =========================================================================
 * 2. Underwater Drawdown & Top-N Episode Analyzer
 * ========================================================================= */

export function analyzeUnderwaterDrawdowns({ equityCurve, topN = 5, periodsPerYear = 252 } = {}) {
  const pts = normalizeEquityPoints(equityCurve);
  const limit = Math.max(1, Math.min(50, Math.round(Number(topN) || 5)));
  if (pts.length === 0) {
    return {
      usable: false,
      series: [],
      episodes: [],
      topEpisodes: [],
      summary: {
        maxDrawdownPct: 0,
        maxDrawdownAmount: 0,
        avgDrawdownPct: 0,
        ulcerIndex: 0,
        painIndex: 0,
        longestUnderwaterBars: 0,
        timeUnderWaterRatio: 0,
        currentDrawdownPct: 0,
        currentUnderwaterBars: 0,
        episodeCount: 0,
        recoveredCount: 0,
        unrecoveredCount: 0,
      },
      note: '缺少有效权益序列',
    };
  }

  let peak = pts[0].equity;
  let peakIdx = 0;
  let peakDate = pts[0].date;
  let underwaterBars = 0;
  let activeEp = null;
  const episodes = [];
  const series = new Array(pts.length);

  let ddSqSum = 0;
  let ddAbsSum = 0;
  let underwaterCount = 0;
  let longestUnderwaterBars = 0;
  let maxDDPct = 0;
  let maxDDAmount = 0;

  for (let i = 0; i < pts.length; i++) {
    const { date, equity } = pts[i];
    if (equity >= peak) {
      if (activeEp) {
        activeEp.recoveryIdx = i;
        activeEp.recoveryDate = date;
        activeEp.recovered = true;
        activeEp.durationBars = i - activeEp.peakIdx;
        activeEp.peakToTroughBars = activeEp.troughIdx - activeEp.peakIdx;
        activeEp.troughToRecoveryBars = i - activeEp.troughIdx;
        activeEp.recoveryBars = activeEp.troughToRecoveryBars;
        episodes.push(activeEp);
        activeEp = null;
      }
      peak = equity;
      peakIdx = i;
      peakDate = date;
      underwaterBars = 0;
      series[i] = { idx: i, date, equity, peak, drawdownPct: 0, drawdownAmount: 0, underwaterBars: 0 };
    } else {
      underwaterBars++;
      underwaterCount++;
      if (underwaterBars > longestUnderwaterBars) longestUnderwaterBars = underwaterBars;
      const ddAmt = Math.max(0, peak - equity);
      const ddMag = peak > 0 ? clamp(ddAmt / peak, 0, 1) : 0;
      const ddPct = -ddMag;
      ddSqSum += ddMag * ddMag;
      ddAbsSum += ddMag;
      if (ddMag > maxDDPct) maxDDPct = ddMag;
      if (ddAmt > maxDDAmount) maxDDAmount = ddAmt;

      if (!activeEp) {
        activeEp = {
          rank: 0,
          peakIdx,
          peakDate,
          peakEquity: peak,
          troughIdx: i,
          troughDate: date,
          troughEquity: equity,
          recoveryIdx: null,
          recoveryDate: null,
          recovered: false,
          depthPct: ddMag,
          drawdownPct: ddPct,
          depthAmount: ddAmt,
          peakToTroughBars: i - peakIdx,
          troughToRecoveryBars: null,
          durationBars: i - peakIdx,
          recoveryBars: null,
        };
      } else if (ddMag > activeEp.depthPct || (ddMag === activeEp.depthPct && equity < activeEp.troughEquity)) {
        activeEp.troughIdx = i;
        activeEp.troughDate = date;
        activeEp.troughEquity = equity;
        activeEp.depthPct = ddMag;
        activeEp.drawdownPct = ddPct;
        activeEp.depthAmount = ddAmt;
        activeEp.peakToTroughBars = i - activeEp.peakIdx;
      }
      series[i] = { idx: i, date, equity, peak, drawdownPct: ddPct, drawdownAmount: ddAmt, underwaterBars };
    }
  }

  if (activeEp) {
    activeEp.durationBars = (pts.length - 1) - activeEp.peakIdx;
    activeEp.peakToTroughBars = activeEp.troughIdx - activeEp.peakIdx;
    episodes.push(activeEp);
  }

  const rankedEpisodes = episodes
    .slice()
    .sort((a, b) => (b.depthPct - a.depthPct) || (b.durationBars - a.durationBars) || (a.peakIdx - b.peakIdx))
    .map((ep, k) => ({ ...ep, rank: k + 1 }));

  const n = pts.length;
  const lastPoint = series[n - 1];
  const recoveredCount = rankedEpisodes.filter((e) => e.recovered).length;
  void periodsPerYear;

  return {
    usable: true,
    series,
    episodes: rankedEpisodes,
    topEpisodes: rankedEpisodes.slice(0, limit),
    summary: {
      maxDrawdownPct: maxDDPct,
      maxDrawdownAmount: Math.round(maxDDAmount * 100) / 100,
      avgDrawdownPct: underwaterCount > 0 ? ddAbsSum / underwaterCount : 0,
      ulcerIndex: Math.sqrt(ddSqSum / n),
      painIndex: ddAbsSum / n,
      longestUnderwaterBars,
      timeUnderWaterRatio: underwaterCount / n,
      currentDrawdownPct: lastPoint ? lastPoint.drawdownPct : 0,
      currentUnderwaterBars: lastPoint ? lastPoint.underwaterBars : 0,
      episodeCount: rankedEpisodes.length,
      recoveredCount,
      unrecoveredCount: rankedEpisodes.length - recoveredCount,
    },
    note: null,
  };
}

/* =========================================================================
 * 3. Trade Microstructure MAE / MFE & R-Multiple Engine
 * ========================================================================= */

function normalizeTradeRecord(t, idx, dateToBarIdx) {
  if (!t || typeof t !== 'object') return null;
  const dirRaw = String(t.dir ?? t.direction ?? 'long').toLowerCase();
  const dir = dirRaw === 'short' || dirRaw === '-1' ? 'short' : 'long';
  const entryDate = String(t.entryDate ?? t.entryTime ?? '');
  const exitDate = String(t.exitDate ?? t.exitTime ?? '');
  let entryIdx = Number.isInteger(t.entryIdx) ? t.entryIdx : (Number.isInteger(t.entryIndex) ? t.entryIndex : null);
  let exitIdx = Number.isInteger(t.exitIdx) ? t.exitIdx : (Number.isInteger(t.exitIndex) ? t.exitIndex : null);
  if (entryIdx === null && entryDate && dateToBarIdx.has(entryDate)) entryIdx = dateToBarIdx.get(entryDate);
  if (entryIdx === null && entryDate && dateToBarIdx.has(dayOf(entryDate))) entryIdx = dateToBarIdx.get(dayOf(entryDate));
  if (exitIdx === null && exitDate && dateToBarIdx.has(exitDate)) exitIdx = dateToBarIdx.get(exitDate);
  if (exitIdx === null && exitDate && dateToBarIdx.has(dayOf(exitDate))) exitIdx = dateToBarIdx.get(dayOf(exitDate));

  const entryPrice = Number(t.entryPrice);
  const exitPrice = Number(t.exitPrice);
  const netPnL = Number(t.netPnL);
  if (!Number.isFinite(netPnL)) return null;
  const holdingBars = Number.isFinite(Number(t.holdingBars))
    ? Math.max(0, Number(t.holdingBars))
    : (entryIdx !== null && exitIdx !== null ? Math.max(0, exitIdx - entryIdx) : 0);

  return {
    id: t.id ?? idx + 1,
    symbol: t.symbol ?? '',
    dir,
    entryIdx,
    exitIdx,
    entryDate,
    exitDate,
    entryPrice: Number.isFinite(entryPrice) ? entryPrice : 0,
    exitPrice: Number.isFinite(exitPrice) ? exitPrice : 0,
    lots: Number.isFinite(Number(t.lots)) ? Number(t.lots) : 1,
    netPnL,
    fee: Number.isFinite(Number(t.fee)) ? Number(t.fee) : 0,
    holdingBars,
    initialRisk: Number.isFinite(Number(t.initialRisk)) && Number(t.initialRisk) > 0 ? Number(t.initialRisk) : null,
    exitReason: String(t.exitReason ?? ''),
  };
}

function buildRHistogram(rValues, bucketWidth = 0.5) {
  const bw = finite(bucketWidth) && bucketWidth > 0 ? bucketWidth : 0.5;
  if (!rValues.length) return [];
  const minBin = -3;
  const maxBin = 5;
  const buckets = [];
  // Underflow bucket: < minBin
  buckets.push({ label: `<${minBin}R`, minR: -Infinity, maxR: minBin, count: 0, pnlSum: 0 });
  for (let lo = minBin; lo < maxBin - 1e-9; lo = Math.round((lo + bw) * 1e6) / 1e6) {
    const hi = Math.round((lo + bw) * 1e6) / 1e6;
    buckets.push({ label: `${lo >= 0 ? '+' : ''}${lo.toFixed(1)}..${hi >= 0 ? '+' : ''}${hi.toFixed(1)}R`, minR: lo, maxR: hi, count: 0, pnlSum: 0 });
  }
  buckets.push({ label: `>=+${maxBin}R`, minR: maxBin, maxR: Infinity, count: 0, pnlSum: 0 });

  for (const item of rValues) {
    const r = item.r;
    let placed = false;
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      if (r >= b.minR && r < b.maxR) {
        b.count++;
        b.pnlSum += item.pnl;
        placed = true;
        break;
      }
    }
    if (!placed) {
      const last = buckets[buckets.length - 1];
      last.count++;
      last.pnlSum += item.pnl;
    }
  }
  const total = rValues.length;
  return buckets.map((b) => ({
    label: b.label,
    minR: Number.isFinite(b.minR) ? b.minR : null,
    maxR: Number.isFinite(b.maxR) ? b.maxR : null,
    count: b.count,
    pct: total > 0 ? b.count / total : 0,
    avgPnL: b.count > 0 ? Math.round((b.pnlSum / b.count) * 100) / 100 : 0,
  }));
}

export function analyzeTradeMicrostructure({
  trades = [],
  bars = [],
  capital = 100000,
  riskPerTrade = null,
  rBucketWidth = 0.5,
} = {}) {
  const barList = Array.isArray(bars) ? bars : [];
  const dateToIdx = new Map();
  for (let i = 0; i < barList.length; i++) {
    const d = String(barList[i]?.date ?? '');
    if (d) {
      dateToIdx.set(d, i);
      const dk = dayOf(d);
      if (!dateToIdx.has(dk)) dateToIdx.set(dk, i);
    }
  }

  const normalized = (Array.isArray(trades) ? trades : [])
    .map((t, idx) => normalizeTradeRecord(t, idx, dateToIdx))
    .filter(Boolean);

  if (normalized.length === 0) {
    return {
      usable: false,
      rBasis: 'none',
      riskUnit: 0,
      trades: [],
      rHistogram: [],
      summary: {
        totalTrades: 0,
        wins: 0,
        losses: 0,
        breakeven: 0,
        winRate: 0,
        netPnL: 0,
        grossWin: 0,
        grossLoss: 0,
        avgWin: 0,
        avgLoss: 0,
        expectancy: 0,
        expectancyR: 0,
        sqn: null,
        profitFactor: null,
        profitFactorFinite: 0,
        payoffRatio: null,
        kellyFraction: 0,
        halfKellyFraction: 0,
        maxConsecutiveWins: 0,
        maxConsecutiveLosses: 0,
        avgMaePct: 0,
        avgMfePct: 0,
        medianMaePct: 0,
        medianMfePct: 0,
        avgEtdPct: 0,
        edgeRatio: null,
        avgEntryEfficiency: 0,
        avgExitEfficiency: 0,
        avgHoldingBars: 0,
        avgWinHoldingBars: 0,
        avgLossHoldingBars: 0,
        holdingPnLCorrelation: null,
      },
      note: '无成交记录，无法计算交易微结构与 MAE/MFE',
    };
  }

  let wins = 0, losses = 0, breakeven = 0;
  let grossWin = 0, grossLoss = 0, netPnL = 0;
  let curW = 0, curL = 0, maxCW = 0, maxCL = 0;
  let holdSum = 0, winHoldSum = 0, lossHoldSum = 0;

  for (const t of normalized) {
    netPnL += t.netPnL;
    holdSum += t.holdingBars;
    if (t.netPnL > 0) {
      wins++;
      grossWin += t.netPnL;
      winHoldSum += t.holdingBars;
      curW++;
      curL = 0;
      if (curW > maxCW) maxCW = curW;
    } else if (t.netPnL < 0) {
      losses++;
      grossLoss += Math.abs(t.netPnL);
      lossHoldSum += t.holdingBars;
      curL++;
      curW = 0;
      if (curL > maxCL) maxCL = curL;
    } else {
      breakeven++;
      curW = 0;
      curL = 0;
    }
  }

  const totalTrades = normalized.length;
  const winRate = wins / totalTrades;
  const avgWin = wins > 0 ? grossWin / wins : 0;
  const avgLoss = losses > 0 ? grossLoss / losses : 0;
  const payoffRatio = avgLoss > 0 ? avgWin / avgLoss : null;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : null;
  const profitFactorFinite = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 99.9 : 0);
  const expectancy = netPnL / totalTrades;

  let kellyFraction = 0;
  if (payoffRatio !== null && payoffRatio > 0) {
    const rawKelly = winRate - (1 - winRate) / payoffRatio;
    kellyFraction = clamp(rawKelly, 0, 1);
  }
  const halfKellyFraction = kellyFraction / 2;

  const safeCap = finite(capital) && capital > 0 ? capital : 100000;
  const fixedRisk = finite(riskPerTrade) && riskPerTrade > 0 ? riskPerTrade : null;
  const hasStopRisk = normalized.some((t) => t.initialRisk !== null);
  const fallbackRisk = fixedRisk ?? (avgLoss > 0 ? avgLoss : safeCap * 0.01);
  const rBasis = hasStopRisk ? 'stop' : (fixedRisk ? 'fixedRisk' : (avgLoss > 0 ? 'avgLoss' : 'capital1pct'));

  const enrichedTrades = [];
  const maes = [];
  const mfes = [];
  const etds = [];
  const entryEffs = [];
  const exitEffs = [];
  const rItems = [];
  const holdingArr = [];
  const pnlArr = [];

  for (const t of normalized) {
    const ep = t.entryPrice;
    const xp = t.exitPrice;
    let bestPrice = ep > 0 ? (t.dir === 'long' ? Math.max(ep, xp) : Math.min(ep, xp)) : 0;
    let worstPrice = ep > 0 ? (t.dir === 'long' ? Math.min(ep, xp) : Math.max(ep, xp)) : 0;

    if (ep > 0 && barList.length > 0 && t.entryIdx !== null && t.exitIdx !== null) {
      const lo = clamp(Math.min(t.entryIdx, t.exitIdx), 0, barList.length - 1);
      const hi = clamp(Math.max(t.entryIdx, t.exitIdx), 0, barList.length - 1);
      for (let k = lo; k <= hi; k++) {
        const b = barList[k];
        if (!b) continue;
        const bh = Number(b.high);
        const bl = Number(b.low);
        if (t.dir === 'long') {
          if (Number.isFinite(bh) && bh > bestPrice) bestPrice = bh;
          if (Number.isFinite(bl) && bl < worstPrice) worstPrice = bl;
        } else {
          if (Number.isFinite(bl) && bl < bestPrice) bestPrice = bl;
          if (Number.isFinite(bh) && bh > worstPrice) worstPrice = bh;
        }
      }
    }

    let mfePct = 0;
    let maePct = 0;
    let etdPct = 0;
    let returnPct = 0;
    let entryEfficiency = 0;
    let exitEfficiency = 0;
    let totalEfficiency = 0;

    if (ep > 0) {
      if (t.dir === 'long') {
        mfePct = Math.max(0, (bestPrice - ep) / ep);
        maePct = Math.max(0, (ep - worstPrice) / ep);
        etdPct = Math.max(0, (bestPrice - xp) / ep);
        returnPct = (xp - ep) / ep;
        const span = bestPrice - worstPrice;
        if (span > 1e-12) {
          entryEfficiency = clamp((bestPrice - ep) / span, 0, 1);
          exitEfficiency = clamp((xp - worstPrice) / span, 0, 1);
          totalEfficiency = (xp - ep) / span;
        }
      } else {
        mfePct = Math.max(0, (ep - bestPrice) / ep);
        maePct = Math.max(0, (worstPrice - ep) / ep);
        etdPct = Math.max(0, (xp - bestPrice) / ep);
        returnPct = (ep - xp) / ep;
        const span = worstPrice - bestPrice;
        if (span > 1e-12) {
          entryEfficiency = clamp((ep - bestPrice) / span, 0, 1);
          exitEfficiency = clamp((worstPrice - xp) / span, 0, 1);
          totalEfficiency = (ep - xp) / span;
        }
      }
    }

    const rUnit = t.initialRisk ?? fallbackRisk;
    const rMultiple = rUnit > 0 ? t.netPnL / rUnit : 0;

    maes.push(maePct);
    mfes.push(mfePct);
    etds.push(etdPct);
    entryEffs.push(entryEfficiency);
    exitEffs.push(exitEfficiency);
    rItems.push({ r: rMultiple, pnl: t.netPnL });
    holdingArr.push(t.holdingBars);
    pnlArr.push(t.netPnL);

    enrichedTrades.push({
      id: t.id,
      symbol: t.symbol,
      dir: t.dir,
      entryIdx: t.entryIdx,
      exitIdx: t.exitIdx,
      entryDate: t.entryDate,
      exitDate: t.exitDate,
      entryPrice: ep,
      exitPrice: xp,
      lots: t.lots,
      netPnL: Math.round(t.netPnL * 100) / 100,
      returnPct,
      holdingBars: t.holdingBars,
      maePct,
      mfePct,
      etdPct,
      maePrice: worstPrice,
      mfePrice: bestPrice,
      entryEfficiency,
      exitEfficiency,
      totalEfficiency,
      rMultiple,
      exitReason: t.exitReason,
    });
  }

  const avgMaePct = mean(maes);
  const avgMfePct = mean(mfes);
  const sortedMaes = maes.slice().sort((a, b) => a - b);
  const sortedMfes = mfes.slice().sort((a, b) => a - b);
  const medianMaePct = sortedQuantile(sortedMaes, 0.5) ?? 0;
  const medianMfePct = sortedQuantile(sortedMfes, 0.5) ?? 0;
  const edgeRatio = avgMaePct > 1e-12 ? avgMfePct / avgMaePct : (avgMfePct > 0 ? null : 0);

  const rVals = rItems.map((x) => x.r);
  const expectancyR = mean(rVals);
  const rStd = sampleStd(rVals);
  const sqn = totalTrades >= 2 && rStd > 1e-12 ? Math.sqrt(Math.min(totalTrades, 100)) * (expectancyR / rStd) : null;

  return {
    usable: true,
    rBasis,
    riskUnit: Math.round(fallbackRisk * 100) / 100,
    trades: enrichedTrades,
    rHistogram: buildRHistogram(rItems, rBucketWidth),
    summary: {
      totalTrades,
      wins,
      losses,
      breakeven,
      winRate,
      netPnL: Math.round(netPnL * 100) / 100,
      grossWin: Math.round(grossWin * 100) / 100,
      grossLoss: Math.round(grossLoss * 100) / 100,
      avgWin: Math.round(avgWin * 100) / 100,
      avgLoss: Math.round(avgLoss * 100) / 100,
      expectancy: Math.round(expectancy * 100) / 100,
      expectancyR,
      sqn,
      profitFactor,
      profitFactorFinite,
      payoffRatio,
      kellyFraction,
      halfKellyFraction,
      maxConsecutiveWins: maxCW,
      maxConsecutiveLosses: maxCL,
      avgMaePct,
      avgMfePct,
      medianMaePct,
      medianMfePct,
      avgEtdPct: mean(etds),
      edgeRatio,
      avgEntryEfficiency: mean(entryEffs),
      avgExitEfficiency: mean(exitEffs),
      avgHoldingBars: holdSum / totalTrades,
      avgWinHoldingBars: wins > 0 ? winHoldSum / wins : 0,
      avgLossHoldingBars: losses > 0 ? lossHoldSum / losses : 0,
      holdingPnLCorrelation: pearsonCorr(holdingArr, pnlArr),
    },
    note: null,
  };
}

/* =========================================================================
 * 4. Rolling Analytics & Market Regime Attribution (Strictly Causal)
 * ========================================================================= */

function summarizeDirectionBucket(list, totalNetPnL) {
  const n = list.length;
  if (!n) {
    return {
      trades: 0,
      wins: 0,
      losses: 0,
      winRate: 0,
      netPnL: 0,
      grossWin: 0,
      grossLoss: 0,
      avgPnL: 0,
      profitFactor: null,
      payoffRatio: null,
      avgHoldingBars: 0,
      pnlShare: 0,
    };
  }
  let wins = 0, losses = 0, grossWin = 0, grossLoss = 0, net = 0, hold = 0;
  for (const t of list) {
    net += t.netPnL;
    hold += t.holdingBars;
    if (t.netPnL > 0) { wins++; grossWin += t.netPnL; }
    else if (t.netPnL < 0) { losses++; grossLoss += Math.abs(t.netPnL); }
  }
  const avgWin = wins > 0 ? grossWin / wins : 0;
  const avgLoss = losses > 0 ? grossLoss / losses : 0;
  return {
    trades: n,
    wins,
    losses,
    winRate: wins / n,
    netPnL: Math.round(net * 100) / 100,
    grossWin: Math.round(grossWin * 100) / 100,
    grossLoss: Math.round(grossLoss * 100) / 100,
    avgPnL: Math.round((net / n) * 100) / 100,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    payoffRatio: avgLoss > 0 ? avgWin / avgLoss : null,
    avgHoldingBars: hold / n,
    pnlShare: Math.abs(totalNetPnL) > 1e-9 ? net / Math.abs(totalNetPnL) : 0,
  };
}

export function computeRollingAndRegimeAnalytics({
  equityCurve,
  bars = [],
  trades = [],
  windows = [20, 60],
  periodsPerYear = 252,
  trendMaLen = 60,
  trendSlopeLookback = 20,
  trendThreshold = 0.03,
} = {}) {
  const pts = normalizeEquityPoints(equityCurve);
  const ppy = finite(periodsPerYear) && periodsPerYear > 0 ? periodsPerYear : 252;
  const sqrtPpy = Math.sqrt(ppy);
  const winList = (Array.isArray(windows) && windows.length ? windows : [20, 60])
    .map((w) => Math.max(2, Math.round(Number(w) || 20)));

  const barList = Array.isArray(bars) ? bars : [];
  const dateToIdx = new Map();
  for (let i = 0; i < pts.length; i++) {
    dateToIdx.set(pts[i].date, i);
    const dk = dayOf(pts[i].date);
    if (!dateToIdx.has(dk)) dateToIdx.set(dk, i);
  }
  const normTrades = (Array.isArray(trades) ? trades : [])
    .map((t, i) => normalizeTradeRecord(t, i, dateToIdx))
    .filter(Boolean);

  const totalNet = normTrades.reduce((s, t) => s + t.netPnL, 0);
  const longShort = {
    long: summarizeDirectionBucket(normTrades.filter((t) => t.dir === 'long'), totalNet),
    short: summarizeDirectionBucket(normTrades.filter((t) => t.dir === 'short'), totalNet),
  };

  if (pts.length < 3) {
    const emptyRolling = {};
    for (const w of winList) emptyRolling[w] = [];
    return {
      usable: false,
      windows: winList,
      rolling: emptyRolling,
      longShort,
      regimes: [],
      regimeSeries: [],
      note: '权益序列不足 3 个点，无法计算滚动指标与市场状态归因',
    };
  }

  // Period returns aligned with pts[i] (r[0] = 0, r[i] = eq[i]/eq[i-1] - 1)
  const n = pts.length;
  const rets = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const prev = pts[i - 1].equity;
    const cur = pts[i].equity;
    rets[i] = prev > 0 && Number.isFinite(cur) ? cur / prev - 1 : 0;
  }

  // Group trades by exitIdx for causal trailing trade win-rate
  const tradesByExit = new Map();
  for (const t of normTrades) {
    if (t.exitIdx !== null && t.exitIdx >= 0 && t.exitIdx < n) {
      let arr = tradesByExit.get(t.exitIdx);
      if (!arr) { arr = []; tradesByExit.set(t.exitIdx, arr); }
      arr.push(t);
    }
  }

  // Strictly causal rolling windows
  const rolling = {};
  for (const w of winList) {
    const series = [];
    for (let i = w; i < n; i++) {
      const slice = [];
      let posBars = 0;
      for (let k = i - w + 1; k <= i; k++) {
        const r = rets[k];
        slice.push(r);
        if (r > 0) posBars++;
      }
      const m = mean(slice);
      const sd = sampleStd(slice);
      const dsd = downsideDev(slice, 0);
      const annVol = sd * sqrtPpy;
      const sharpe = sd > 1e-12 ? (m / sd) * sqrtPpy : 0;
      const sortino = dsd > 1e-12 ? (m / dsd) * sqrtPpy : 0;
      const baseEq = pts[i - w].equity;
      const rollingReturn = baseEq > 0 ? pts[i].equity / baseEq - 1 : 0;

      let trCount = 0;
      let trWins = 0;
      for (let k = i - w + 1; k <= i; k++) {
        const closed = tradesByExit.get(k);
        if (!closed) continue;
        for (const tr of closed) {
          trCount++;
          if (tr.netPnL > 0) trWins++;
        }
      }

      series.push({
        idx: i,
        date: pts[i].date,
        sharpe,
        sortino,
        annualizedVol: annVol,
        rollingReturn,
        winRate: posBars / w,
        tradeWinRate: trCount > 0 ? trWins / trCount : null,
      });
    }
    rolling[w] = series;
  }

  // Strictly causal market regime classification at each bar i using ONLY closes[0..i]
  // Prefer price series from bars aligned to pts; fall back to pts.equity if bars missing
  const priceByDate = new Map();
  for (let i = 0; i < barList.length; i++) {
    const c = Number(barList[i]?.close);
    if (Number.isFinite(c) && c > 0) {
      const d = String(barList[i].date || '');
      priceByDate.set(d, c);
      priceByDate.set(dayOf(d), c);
    }
  }
  const refClose = new Float64Array(n);
  let lastValidPx = barList.length && Number(barList[0]?.close) > 0 ? Number(barList[0].close) : pts[0].equity;
  for (let i = 0; i < n; i++) {
    const p = priceByDate.get(pts[i].date) ?? priceByDate.get(dayOf(pts[i].date)) ?? (barList[i]?.close > 0 ? Number(barList[i].close) : null);
    if (p !== null && Number.isFinite(p) && p > 0) lastValidPx = p;
    refClose[i] = lastValidPx > 0 ? lastValidPx : 1;
  }

  const effMa = Math.max(5, Math.round(Number(trendMaLen) || 60));
  const effSlope = Math.max(2, Math.round(Number(trendSlopeLookback) || 20));
  const thr = Math.max(0.001, Number(trendThreshold) || 0.03);

  const regimeSeries = new Array(n);
  let maSum = 0;
  for (let i = 0; i < n; i++) {
    maSum += refClose[i];
    if (i >= effMa) maSum -= refClose[i - effMa];
    const maCount = Math.min(i + 1, effMa);
    const maVal = maSum / maCount;
    const slopeRefIdx = Math.max(0, i - effSlope);
    const mom = refClose[slopeRefIdx] > 0 ? refClose[i] / refClose[slopeRefIdx] - 1 : 0;

    let regime = 'sideways';
    if (i >= Math.min(effSlope, effMa)) {
      if (refClose[i] > maVal && mom >= thr) regime = 'bull';
      else if (refClose[i] < maVal && mom <= -thr) regime = 'bear';
    }
    regimeSeries[i] = { idx: i, date: pts[i].date, regime };
  }

  const REGIME_META = [
    { regime: 'bull', label: '趋势多头 (Bull)' },
    { regime: 'bear', label: '趋势空头 (Bear)' },
    { regime: 'sideways', label: '震荡盘整 (Sideways)' },
  ];

  const buckets = {
    bull: { rets: [], trades: [] },
    bear: { rets: [], trades: [] },
    sideways: { rets: [], trades: [] },
  };
  for (let i = 1; i < n; i++) {
    const rg = regimeSeries[i].regime;
    buckets[rg].rets.push(rets[i]);
  }
  for (const t of normTrades) {
    const idx = t.entryIdx !== null ? clamp(t.entryIdx, 0, n - 1) : 0;
    const rg = regimeSeries[idx]?.regime || 'sideways';
    buckets[rg].trades.push(t);
  }

  const totalReturnBars = Math.max(1, n - 1);
  const regimes = REGIME_META.map(({ regime, label }) => {
    const b = buckets[regime];
    const rCount = b.rets.length;
    const comp = b.rets.reduce((acc, r) => acc * Math.max(0, 1 + r), 1);
    const totRet = rCount > 0 ? comp - 1 : 0;
    const yrs = rCount / ppy;
    const annRet = rCount > 0 && comp > 0 && yrs > 0 ? Math.pow(comp, 1 / yrs) - 1 : null;
    const sd = sampleStd(b.rets);
    const annVol = sd * sqrtPpy;
    const sharpe = sd > 1e-12 ? (mean(b.rets) / sd) * sqrtPpy : 0;
    const winBars = b.rets.filter((r) => r > 0).length;
    const trWins = b.trades.filter((t) => t.netPnL > 0).length;
    const trPnL = b.trades.reduce((s, t) => s + t.netPnL, 0);
    return {
      regime,
      label,
      bars: rCount,
      barShare: rCount / totalReturnBars,
      totalReturn: totRet,
      annualizedReturn: annRet,
      annualizedVol: annVol,
      sharpe,
      winBarRate: rCount > 0 ? winBars / rCount : 0,
      trades: b.trades.length,
      tradeWinRate: b.trades.length > 0 ? trWins / b.trades.length : 0,
      tradePnL: Math.round(trPnL * 100) / 100,
    };
  });

  return {
    usable: true,
    windows: winList,
    rolling,
    longShort,
    regimes,
    regimeSeries,
    note: null,
  };
}

/* =========================================================================
 * 5. Deterministic Block-Bootstrap Monte Carlo Cone (Seeded PRNG, 500 Paths)
 * ========================================================================= */

function buildReturnHistogram(sortedRets, bins = 12) {
  const n = sortedRets.length;
  if (!n) return [];
  const lo = sortedRets[0];
  const hi = sortedRets[n - 1];
  if (!(hi > lo)) {
    return [{
      label: `${(lo * 100).toFixed(1)}%`,
      minRet: lo,
      maxRet: hi,
      count: n,
      pct: 1,
    }];
  }
  const k = Math.max(4, Math.min(24, Math.round(bins)));
  const width = (hi - lo) / k;
  const counts = new Array(k).fill(0);
  for (let i = 0; i < n; i++) {
    const idx = Math.min(k - 1, Math.floor((sortedRets[i] - lo) / width));
    counts[idx]++;
  }
  return counts.map((count, i) => {
    const minRet = lo + i * width;
    const maxRet = i === k - 1 ? hi : lo + (i + 1) * width;
    return {
      label: `${(minRet * 100).toFixed(1)}%..${(maxRet * 100).toFixed(1)}%`,
      minRet,
      maxRet,
      count,
      pct: count / n,
    };
  });
}

export function runBlockBootstrapMonteCarlo({
  equityCurve = null,
  returns = null,
  capital = null,
  paths = 500,
  blockSize = 5,
  horizonBars = null,
  seed = 20261228,
  ruinDrawdownPct = 0.5,
  samplePoints = 120,
} = {}) {
  const pts = equityCurve ? normalizeEquityPoints(equityCurve) : [];
  let rets = [];
  if (Array.isArray(returns) && returns.length) {
    rets = returns.filter((r) => Number.isFinite(r));
  } else if (pts.length >= 2) {
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1].equity;
      const cur = pts[i].equity;
      rets.push(prev > 0 ? cur / prev - 1 : 0);
    }
  }

  const rawCap = Number(capital ?? (pts.length && pts[0].equity > 0 ? pts[0].equity : 100000));
  const safeCap = Number.isFinite(rawCap) && rawCap > 0 ? rawCap : 100000;
  const n = rets.length;
  const nPaths = Math.max(10, Math.min(5000, Math.round(Number(paths) || 500)));
  const effBlock = Math.max(1, Math.min(Math.max(1, n), Math.round(Number(blockSize) || 5)));
  const horizon = Math.max(1, Math.round(Number(horizonBars ?? n) || n));
  const ruinThr = clamp(Number(ruinDrawdownPct) || 0.5, 0.05, 0.99);

  if (n < 5) {
    return {
      usable: false,
      seed,
      paths: nPaths,
      blockSize: effBlock,
      horizonBars: horizon,
      capital: safeCap,
      ruinDrawdownPct: ruinThr,
      cone: { steps: [], dates: [], p5: [], p25: [], p50: [], p75: [], p95: [], actual: [] },
      probOfProfit: 0,
      riskOfRuin: 0,
      p5MaxDrawdown: 0,
      p25MaxDrawdown: 0,
      p50MaxDrawdown: 0,
      p75MaxDrawdown: 0,
      p95MaxDrawdown: 0,
      p99MaxDrawdown: 0,
      terminalReturn: { p5: 0, p25: 0, p50: 0, p75: 0, p95: 0, mean: 0, min: 0, max: 0, actual: 0 },
      terminalEquity: { p5: safeCap, p25: safeCap, p50: safeCap, p75: safeCap, p95: safeCap, mean: safeCap, actual: safeCap },
      terminalHistogram: [],
      note: `收益序列不足 5 期（实际 ${n} 期），无法运行分块自助法蒙特卡洛`,
    };
  }

  // Pick evenly spaced sample steps along [0 .. horizon]
  const maxSamples = Math.max(10, Math.min(240, Math.round(Number(samplePoints) || 120)));
  const stepStride = Math.max(1, Math.ceil(horizon / maxSamples));
  const steps = [];
  for (let t = 0; t <= horizon; t += stepStride) steps.push(t);
  if (steps[steps.length - 1] !== horizon) steps.push(horizon);
  const stepIndexMap = new Int32Array(horizon + 1).fill(-1);
  for (let s = 0; s < steps.length; s++) stepIndexMap[steps[s]] = s;

  const numCols = steps.length;
  const cols = Array.from({ length: numCols }, () => new Float64Array(nPaths));
  const maxDDs = new Float64Array(nPaths);
  const termRets = new Float64Array(nPaths);
  const termEqs = new Float64Array(nPaths);

  const rng = makeRng(seed);
  let profitable = 0;
  let ruinedCount = 0;

  for (let p = 0; p < nPaths; p++) {
    let eq = safeCap;
    let peak = safeCap;
    let pathMaxDD = 0;
    let pathRuined = false;
    cols[0][p] = eq;

    let t = 0;
    while (t < horizon) {
      const start = Math.floor(rng() * n);
      const chunkEnd = Math.min(horizon, t + effBlock);
      for (let offset = 0; t < chunkEnd; t++, offset++) {
        const r = rets[(start + offset) % n];
        const factor = 1 + r;
        eq = factor > 0 ? eq * factor : 0;
        if (eq > peak) peak = eq;
        const dd = peak > 0 ? (peak - eq) / peak : 1;
        if (dd > pathMaxDD) pathMaxDD = dd;
        if (dd >= ruinThr || eq <= 0) pathRuined = true;
        const colIdx = stepIndexMap[t + 1];
        if (colIdx >= 0) cols[colIdx][p] = eq;
      }
    }

    maxDDs[p] = pathMaxDD;
    termEqs[p] = eq;
    termRets[p] = eq / safeCap - 1;
    if (eq > safeCap) profitable++;
    if (pathRuined) ruinedCount++;
  }

  // Actual path sampled at same steps
  const actualPath = new Float64Array(horizon + 1);
  actualPath[0] = safeCap;
  for (let t = 0; t < horizon; t++) {
    const r = t < n ? rets[t] : 0;
    actualPath[t + 1] = actualPath[t] * Math.max(0, 1 + r);
  }

  const p5 = new Array(numCols);
  const p25 = new Array(numCols);
  const p50 = new Array(numCols);
  const p75 = new Array(numCols);
  const p95 = new Array(numCols);
  const actual = new Array(numCols);
  const dates = new Array(numCols);

  for (let c = 0; c < numCols; c++) {
    const sorted = Array.from(cols[c]).sort((a, b) => a - b);
    p5[c] = sortedQuantile(sorted, 0.05) ?? safeCap;
    p25[c] = sortedQuantile(sorted, 0.25) ?? safeCap;
    p50[c] = sortedQuantile(sorted, 0.50) ?? safeCap;
    p75[c] = sortedQuantile(sorted, 0.75) ?? safeCap;
    p95[c] = sortedQuantile(sorted, 0.95) ?? safeCap;
    const step = steps[c];
    actual[c] = actualPath[step];
    dates[c] = pts[step]?.date ?? `T+${step}`;
  }

  const ddSorted = Array.from(maxDDs).sort((a, b) => a - b);
  const retSorted = Array.from(termRets).sort((a, b) => a - b);
  const eqSorted = Array.from(termEqs).sort((a, b) => a - b);
  const actualTermEq = actualPath[horizon];
  const actualTermRet = actualTermEq / safeCap - 1;

  return {
    usable: true,
    seed,
    paths: nPaths,
    blockSize: effBlock,
    horizonBars: horizon,
    capital: safeCap,
    ruinDrawdownPct: ruinThr,
    cone: { steps, dates, p5, p25, p50, p75, p95, actual },
    probOfProfit: profitable / nPaths,
    riskOfRuin: ruinedCount / nPaths,
    p5MaxDrawdown: sortedQuantile(ddSorted, 0.05) ?? 0,
    p25MaxDrawdown: sortedQuantile(ddSorted, 0.25) ?? 0,
    p50MaxDrawdown: sortedQuantile(ddSorted, 0.50) ?? 0,
    p75MaxDrawdown: sortedQuantile(ddSorted, 0.75) ?? 0,
    p95MaxDrawdown: sortedQuantile(ddSorted, 0.95) ?? 0,
    p99MaxDrawdown: sortedQuantile(ddSorted, 0.99) ?? 0,
    terminalReturn: {
      p5: sortedQuantile(retSorted, 0.05) ?? 0,
      p25: sortedQuantile(retSorted, 0.25) ?? 0,
      p50: sortedQuantile(retSorted, 0.50) ?? 0,
      p75: sortedQuantile(retSorted, 0.75) ?? 0,
      p95: sortedQuantile(retSorted, 0.95) ?? 0,
      mean: mean(retSorted),
      min: retSorted[0] ?? 0,
      max: retSorted[retSorted.length - 1] ?? 0,
      actual: actualTermRet,
    },
    terminalEquity: {
      p5: sortedQuantile(eqSorted, 0.05) ?? safeCap,
      p25: sortedQuantile(eqSorted, 0.25) ?? safeCap,
      p50: sortedQuantile(eqSorted, 0.50) ?? safeCap,
      p75: sortedQuantile(eqSorted, 0.75) ?? safeCap,
      p95: sortedQuantile(eqSorted, 0.95) ?? safeCap,
      mean: mean(eqSorted),
      actual: actualTermEq,
    },
    terminalHistogram: buildReturnHistogram(retSorted, 12),
    note: `确定性循环分块自助法（seed=${seed}，${nPaths} 条路径，块长 ${effBlock} 根）保留收益自相关与波动聚集特征`,
  };
}

/* =========================================================================
 * 6. Walk-Forward Out-of-Sample & 2D Parameter Sensitivity Surface
 * ========================================================================= */

export function compute2DSensitivitySurface(rows, { xDim = null, yDim = null, scoreKey = 'score' } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) {
    return {
      usable: false,
      xDim: null,
      yDim: null,
      xValues: [],
      yValues: [],
      matrix: [],
      bestCell: null,
      minScore: null,
      maxScore: null,
      plateauRatio: null,
      stabilityScore: 0,
      stabilityVerdict: 'insufficient',
      emptyCells: 0,
      sweptDims: [],
      note: '缺少寻优结果，无法构建二维参数敏感性曲面',
    };
  }

  const dimSets = new Map();
  for (const r of list) {
    for (const [k, v] of Object.entries(r?.params || {})) {
      if (!dimSets.has(k)) dimSets.set(k, new Set());
      dimSets.get(k).add(String(v));
    }
  }
  const rankedDims = [...dimSets.entries()]
    .map(([k, s]) => ({ k, n: s.size }))
    .sort((a, b) => (b.n - a.n) || a.k.localeCompare(b.k));
  const sweptDims = rankedDims.filter((d) => d.n > 1).map((d) => d.k);
  const allDims = rankedDims.map((d) => d.k);

  const pickX = (xDim && allDims.includes(xDim)) ? xDim : (sweptDims[0] || allDims[0] || null);
  const pickY = (yDim && allDims.includes(yDim) && yDim !== pickX)
    ? yDim
    : (sweptDims.find((k) => k !== pickX) || null);

  if (!pickX || !pickY) {
    return {
      usable: false,
      xDim: pickX,
      yDim: null,
      xValues: [],
      yValues: [],
      matrix: [],
      bestCell: null,
      minScore: null,
      maxScore: null,
      plateauRatio: null,
      stabilityScore: 0,
      stabilityVerdict: 'insufficient',
      emptyCells: 0,
      sweptDims,
      note: '至少需要两个变化参数维度才能构建二维参数敏感性热力曲面',
    };
  }

  const sortVals = (arr) => arr.sort((a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))));
  const xValues = sortVals([...new Set(list.map((r) => r.params?.[pickX]))]);
  const yValues = sortVals([...new Set(list.map((r) => r.params?.[pickY]))]);
  const xIdxMap = new Map(xValues.map((v, i) => [String(v), i]));
  const yIdxMap = new Map(yValues.map((v, i) => [String(v), i]));

  const matrix = yValues.map((yv, yi) => xValues.map((xv, xi) => ({
    xIdx: xi,
    yIdx: yi,
    x: xv,
    y: yv,
    score: null,
    sharpe: null,
    totalReturn: null,
    maxDDPct: null,
    trades: 0,
    params: null,
    count: 0,
    isBest: false,
    inPlateau: false,
  })));

  for (const r of list) {
    const xi = xIdxMap.get(String(r.params?.[pickX]));
    const yi = yIdxMap.get(String(r.params?.[pickY]));
    if (xi === undefined || yi === undefined) continue;
    const cell = matrix[yi][xi];
    cell.count++;
    const rawScore = scoreKey === 'score'
      ? Number(r.score)
      : Number(r.metrics?.[scoreKey] ?? r[scoreKey]);
    if (Number.isFinite(rawScore) && (cell.score === null || rawScore > cell.score)) {
      cell.score = rawScore;
      cell.sharpe = finite(r.metrics?.sharpe) ? r.metrics.sharpe : null;
      cell.totalReturn = finite(r.metrics?.totalReturn) ? r.metrics.totalReturn : null;
      cell.maxDDPct = finite(r.metrics?.maxDDPct) ? r.metrics.maxDDPct : null;
      cell.trades = Number(r.metrics?.trades || 0);
      cell.params = r.params ? { ...r.params } : null;
    }
  }

  const finiteScores = [];
  let bestCell = null;
  let emptyCells = 0;
  for (let yi = 0; yi < yValues.length; yi++) {
    for (let xi = 0; xi < xValues.length; xi++) {
      const c = matrix[yi][xi];
      if (c.count === 0) emptyCells++;
      if (finite(c.score)) {
        finiteScores.push(c.score);
        if (!bestCell || c.score > bestCell.score) bestCell = c;
      }
    }
  }

  if (!bestCell) {
    return {
      usable: false,
      xDim: pickX,
      yDim: pickY,
      xValues,
      yValues,
      matrix,
      bestCell: null,
      minScore: null,
      maxScore: null,
      plateauRatio: null,
      stabilityScore: 0,
      stabilityVerdict: 'insufficient',
      emptyCells,
      sweptDims,
      note: '有效得分为空（全部参数均触发爆仓或无效分数）',
    };
  }

  bestCell.isBest = true;
  const minScore = Math.min(...finiteScores);
  const maxScore = Math.max(...finiteScores);
  const span = maxScore - minScore;
  const flat = span <= 1e-12;
  const band = Math.max(0.35 * span, 0.20 * Math.abs(bestCell.score));
  const plateauThreshold = flat ? bestCell.score : bestCell.score - band;

  for (let yi = 0; yi < yValues.length; yi++) {
    for (let xi = 0; xi < xValues.length; xi++) {
      const c = matrix[yi][xi];
      if (finite(c.score) && c.score >= plateauThreshold) c.inPlateau = true;
    }
  }

  let aliveNeighbors = 0;
  let totalNeighbors = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = bestCell.xIdx + dx;
      const ny = bestCell.yIdx + dy;
      if (nx < 0 || ny < 0 || nx >= xValues.length || ny >= yValues.length) continue;
      totalNeighbors++;
      const nc = matrix[ny][nx];
      if (finite(nc.score) && nc.score >= plateauThreshold) aliveNeighbors++;
    }
  }

  const plateauRatio = totalNeighbors > 0 ? aliveNeighbors / totalNeighbors : 0;
  const globalPlateauRatio = finiteScores.length > 0
    ? finiteScores.filter((s) => s >= plateauThreshold).length / finiteScores.length
    : 0;
  const stabilityScore = flat
    ? 0.5
    : clamp(0.7 * plateauRatio + 0.3 * globalPlateauRatio, 0, 1);

  const stabilityVerdict = flat
    ? 'flat'
    : (plateauRatio >= 0.5 ? 'plateau' : 'cliff');

  return {
    usable: true,
    xDim: pickX,
    yDim: pickY,
    xValues,
    yValues,
    matrix,
    bestCell,
    minScore,
    maxScore,
    plateauRatio,
    stabilityScore,
    stabilityVerdict,
    emptyCells,
    sweptDims,
    note: flat
      ? '全部参数格得分无差异，当前两维对本区间无敏感性'
      : (stabilityVerdict === 'plateau'
          ? `参数高原：最优格周边 ${aliveNeighbors}/${totalNeighbors} 个邻格保持稳健`
          : `孤峰警示：最优格周边仅 ${aliveNeighbors}/${totalNeighbors} 个邻格存活，存在显著过拟合风险`),
  };
}

export function runWalkForwardAndSensitivitySurface({
  bars,
  spec,
  strategy,
  baseParams = {},
  grids = {},
  objective = 'sharpe',
  isLen = null,
  oosLen = null,
  stepLen = null,
  embargoBars = 'auto',
  engineOpts = {},
  periodsPerYear = 252,
  xDim = null,
  yDim = null,
  validate = null,
} = {}) {
  const barList = Array.isArray(bars) ? bars : [];
  const n = barList.length;
  if (n < 40 || !strategy || !spec) {
    return {
      usable: false,
      walkForward: null,
      surface: compute2DSensitivitySurface([], { xDim, yDim }),
      wfe: null,
      positiveOosRatio: 0,
      paramStabilityScore: 0,
      note: '数据不足（至少需要 40 根 K 线）或缺少策略/合约规格',
    };
  }

  const effIs = Math.max(25, Math.round(Number(isLen) || Math.floor(n * 0.45)));
  const effOos = Math.max(15, Math.round(Number(oosLen) || Math.floor(n * 0.15)));
  const effStep = Math.max(10, Math.round(Number(stepLen) || effOos));

  const gridRows = gridRunner({
    bars: barList,
    spec,
    strategy,
    baseParams,
    grids,
    objective,
    engineOpts,
    periodsPerYear,
    validate,
  }).finish();
  const surface = compute2DSensitivitySurface(gridRows, { xDim, yDim, scoreKey: 'score' });

  const wf = walkForward({
    bars: barList,
    spec,
    strategy,
    baseParams,
    grids,
    objective,
    isLen: effIs,
    oosLen: effOos,
    stepLen: effStep,
    engineOpts,
    periodsPerYear,
    embargoBars,
  });

  if (wf.error || !wf.windows?.length) {
    return {
      usable: surface.usable,
      walkForward: {
        usable: false,
        windows: [],
        combinedEquity: [],
        drift: {},
        summary: null,
        error: wf.error || '无法形成有效样本外滚动窗口',
      },
      surface,
      wfe: null,
      positiveOosRatio: 0,
      paramStabilityScore: 0,
      note: wf.error || 'Walk-Forward 样本不足，已输出全区间参数敏感性曲面',
    };
  }

  const windows = wf.windows.map((w, idx) => ({
    index: idx + 1,
    isDateFrom: w.isDateFrom,
    isDateTo: w.isDateTo,
    oosDateFrom: w.oosDateFrom,
    oosDateTo: w.oosDateTo,
    embargoBars: w.embargoBars,
    bestParams: w.best,
    isScore: finite(w.isScore) ? w.isScore : null,
    oosScore: finite(w.oosScore) ? w.oosScore : null,
    isReturn: finite(w.isMetrics?.totalReturn) ? w.isMetrics.totalReturn : null,
    oosReturn: finite(w.oosMetrics?.totalReturn) ? w.oosMetrics.totalReturn : null,
    oosMaxDDPct: finite(w.oosMetrics?.maxDDPct) ? w.oosMetrics.maxDDPct : null,
    oosTrades: Number(w.oosMetrics?.trades || 0),
    oosEndEquity: finite(w.oosEndEquity) ? w.oosEndEquity : null,
  }));

  const driftRates = Object.values(wf.drift || {}).map((d) => safeNum(d.rate, 0));
  const paramStabilityScore = driftRates.length ? clamp(1 - mean(driftRates), 0, 1) : 1;
  const positiveOosRatio = windows.length ? (wf.summary.positiveOosSegments || 0) / windows.length : 0;
  const wfe = finite(wf.summary?.efficiency) ? wf.summary.efficiency : null;

  return {
    usable: true,
    objective: OBJECTIVES[objective]?.label || objective,
    walkForward: {
      usable: true,
      windows,
      combinedEquity: wf.combinedEquity || [],
      drift: wf.drift || {},
      summary: wf.summary,
      error: null,
    },
    surface,
    wfe,
    positiveOosRatio,
    paramStabilityScore,
    note: wfe !== null && wfe >= 0.5
      ? `Walk-Forward 效率比 WFE=${(wfe * 100).toFixed(1)}%，样本外保持度良好`
      : `Walk-Forward 效率比 WFE=${wfe === null ? '--' : (wfe * 100).toFixed(1) + '%'}，需警惕样本外衰减`,
  };
}

/* =========================================================================
 * 7. Multi-Strategy Portfolio Combiner & Correlation Matrix
 * ========================================================================= */

function summarizeEquityMetrics(equityArr, dates, capital, periodsPerYear) {
  const curve = equityArr.map((equity, i) => ({ idx: i, date: dates[i] || `bar_${i}`, equity, inPosition: true }));
  const m = computeMetrics({ equityCurve: curve, trades: [], capital, periodsPerYear, bars: null });
  if (m.error) {
    return {
      totalReturn: 0,
      annualReturn: null,
      annualizedVol: 0,
      sharpe: 0,
      sortino: 0,
      calmar: 0,
      maxDDPct: 0,
      finalEquity: equityArr[equityArr.length - 1] ?? capital,
    };
  }
  return {
    totalReturn: safeNum(m.totalReturn, 0),
    annualReturn: m.annualReturn,
    annualizedVol: safeNum(m.volatility, 0),
    sharpe: m.sharpe,
    sortino: m.sortino,
    calmar: m.calmar,
    maxDDPct: safeNum(m.maxDDPct, 0),
    finalEquity: safeNum(m.finalEquity, capital),
  };
}

export function combineStrategyPortfolios({
  strategies = [],
  mode = 'inverseVol',
  capital = 100000,
  periodsPerYear = 252,
  maxWeight = 1.0,
} = {}) {
  const safeCap = finite(capital) && capital > 0 ? capital : 100000;
  const ppy = finite(periodsPerYear) && periodsPerYear > 0 ? periodsPerYear : 252;
  const sqrtPpy = Math.sqrt(ppy);
  const wMax = clamp(Number(maxWeight) || 1.0, 0.05, 1.0);

  const validInput = (Array.isArray(strategies) ? strategies : []).filter((s) => {
    if (!s || typeof s !== 'object') return false;
    return (Array.isArray(s.equityCurve) && s.equityCurve.length >= 2) ||
      (Array.isArray(s.returns) && s.returns.length >= 2);
  });

  if (validInput.length < 2) {
    return {
      usable: false,
      mode,
      capital: safeCap,
      dates: [],
      combinedEquity: [],
      equalWeightEquity: [],
      constituents: [],
      correlation: { ids: [], labels: [], matrix: [], avgCorrelation: null, minOffDiag: null, maxOffDiag: null },
      portfolioMetrics: null,
      equalWeightMetrics: null,
      diversificationRatio: null,
      avgConstituentSharpe: null,
      weightedConstituentSharpe: null,
      bestConstituentSharpe: null,
      sharpeUplift: null,
      sharpeUpliftVsBest: null,
      volReductionPct: null,
      maxDDReductionPct: null,
      note: '至少需要 2 个有效策略权益序列才能进行多策略组合与相关性分析',
    };
  }

  // Convert each strategy to { id, name, dateMap, dates }
  const parsed = validInput.map((s, idx) => {
    const id = String(s.id ?? `strat_${idx + 1}`);
    const name = String(s.name ?? id);
    let pts;
    if (Array.isArray(s.equityCurve) && s.equityCurve.length >= 2) {
      pts = normalizeEquityPoints(s.equityCurve);
    } else {
      const rArr = s.returns.map((v) => safeNum(Number(v), 0));
      let eq = safeCap;
      pts = [{ idx: 0, date: s.dates?.[0] ?? 'bar_0', equity: eq }];
      for (let i = 0; i < rArr.length; i++) {
        eq = eq * Math.max(0, 1 + rArr[i]);
        pts.push({ idx: i + 1, date: s.dates?.[i + 1] ?? `bar_${i + 1}`, equity: eq });
      }
    }
    const map = new Map();
    for (const p of pts) map.set(p.date, p.equity);
    return { id, name, pts, map, startEq: pts[0]?.equity || safeCap };
  });

  const dateSet = new Set();
  for (const s of parsed) for (const p of s.pts) dateSet.add(p.date);
  const dates = [...dateSet].sort();
  const T = dates.length;
  const N = parsed.length;

  // Forward-fill aligned equity curves & compute aligned period returns (length T - 1)
  const alignedEquities = parsed.map((s) => {
    const eq = new Array(T);
    let last = s.startEq;
    for (let t = 0; t < T; t++) {
      if (s.map.has(dates[t])) last = s.map.get(dates[t]);
      eq[t] = last;
    }
    return eq;
  });

  const retsByStrat = alignedEquities.map((eq) => {
    const r = new Array(Math.max(0, T - 1));
    for (let t = 1; t < T; t++) {
      r[t - 1] = eq[t - 1] > 0 ? eq[t] / eq[t - 1] - 1 : 0;
    }
    return r;
  });

  const annVols = retsByStrat.map((r) => sampleStd(r) * sqrtPpy);
  const stratMetrics = alignedEquities.map((eq, i) =>
    summarizeEquityMetrics(eq, dates, eq[0] > 0 ? eq[0] : safeCap, ppy),
  );

  // Pairwise return correlation matrix
  const corrMatrix = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (_, j) => (i === j ? 1 : pearsonCorr(retsByStrat[i], retsByStrat[j]))),
  );
  const offDiag = [];
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      if (finite(corrMatrix[i][j])) offDiag.push(corrMatrix[i][j]);
    }
  }

  // Return matrix R (rows = time, cols = strategies) for covariance / ERC / HRP
  const R = [];
  for (let t = 0; t < T - 1; t++) R.push(retsByStrat.map((arr) => arr[t]));
  const cov = sampleCovariance(R);

  // Compute weights according to requested mode
  let rawWeights = new Array(N).fill(1 / N);
  if (mode === 'inverseVol') {
    const inv = annVols.map((v) => (v > 1e-12 ? 1 / v : 0));
    const sumInv = inv.reduce((a, b) => a + b, 0);
    rawWeights = sumInv > 0 ? inv.map((x) => x / sumInv) : new Array(N).fill(1 / N);
  } else if (mode === 'erc' && cov) {
    const res = ercWeights(cov);
    if (res?.weights) rawWeights = res.weights;
  } else if (mode === 'hrp' && R.length >= 10) {
    const res = hrpWeights(R);
    if (res?.weights) rawWeights = res.weights;
  }

  // Enforce maxWeight box-simplex constraint cleanly
  const weights = wMax < 1 - 1e-9 && wMax * N >= 1
    ? projectBoxSimplex(rawWeights, { sum: 1, max: wMax })
    : rawWeights;
  const wSum = weights.reduce((a, b) => a + b, 0);
  const normWeights = wSum > 0 ? weights.map((x) => x / wSum) : new Array(N).fill(1 / N);

  // Compound combined & equal-weight portfolios
  const combinedEqArr = new Array(T);
  const equalEqArr = new Array(T);
  combinedEqArr[0] = safeCap;
  equalEqArr[0] = safeCap;
  const combRets = new Array(Math.max(0, T - 1));

  for (let t = 1; t < T; t++) {
    let rComb = 0;
    let rEq = 0;
    for (let i = 0; i < N; i++) {
      const ri = retsByStrat[i][t - 1];
      rComb += normWeights[i] * ri;
      rEq += ri / N;
    }
    combRets[t - 1] = rComb;
    combinedEqArr[t] = combinedEqArr[t - 1] * Math.max(0, 1 + rComb);
    equalEqArr[t] = equalEqArr[t - 1] * Math.max(0, 1 + rEq);
  }

  const portfolioMetrics = summarizeEquityMetrics(combinedEqArr, dates, safeCap, ppy);
  const equalWeightMetrics = summarizeEquityMetrics(equalEqArr, dates, safeCap, ppy);

  // Diversification Ratio = (Sum w_i * sigma_i) / sigma_portfolio
  const weightedVolSum = normWeights.reduce((s, w, i) => s + w * annVols[i], 0);
  const portVol = portfolioMetrics.annualizedVol;
  const diversificationRatio = portVol > 1e-12 ? weightedVolSum / portVol : null;

  // Risk contribution per constituent using covariance matrix
  let riskContribs = normWeights.slice();
  if (cov) {
    const Sw = cov.map((row) => row.reduce((s, v, j) => s + v * normWeights[j], 0));
    const portVar = normWeights.reduce((s, w, i) => s + w * Sw[i], 0);
    if (portVar > 1e-18) {
      riskContribs = normWeights.map((w, i) => (w * Sw[i]) / portVar);
    }
  }

  const validSharpes = stratMetrics.map((m) => m.sharpe).filter(finite);
  const avgConstituentSharpe = validSharpes.length ? mean(validSharpes) : null;
  const weightedConstituentSharpe = stratMetrics.every((m) => finite(m.sharpe))
    ? normWeights.reduce((s, w, i) => s + w * stratMetrics[i].sharpe, 0)
    : avgConstituentSharpe;
  const bestConstituentSharpe = validSharpes.length ? Math.max(...validSharpes) : null;

  const portSharpe = portfolioMetrics.sharpe;
  const sharpeUplift = finite(portSharpe) && finite(avgConstituentSharpe)
    ? portSharpe - avgConstituentSharpe
    : null;
  const sharpeUpliftVsBest = finite(portSharpe) && finite(bestConstituentSharpe)
    ? portSharpe - bestConstituentSharpe
    : null;

  const avgVol = mean(annVols);
  const volReductionPct = avgVol > 1e-12 ? 1 - portVol / avgVol : null;
  const avgMaxDD = mean(stratMetrics.map((m) => m.maxDDPct));
  const maxDDReductionPct = avgMaxDD > 1e-12 ? 1 - portfolioMetrics.maxDDPct / avgMaxDD : null;

  const constituents = parsed.map((s, i) => ({
    id: s.id,
    name: s.name,
    weight: normWeights[i],
    annualizedVol: annVols[i],
    sharpe: stratMetrics[i].sharpe,
    totalReturn: stratMetrics[i].totalReturn,
    maxDDPct: stratMetrics[i].maxDDPct,
    riskContributionPct: riskContribs[i],
    normalizedEquity: alignedEquities[i].map((v) => (alignedEquities[i][0] > 0 ? (v / alignedEquities[i][0]) * 100 : 100)),
  }));

  return {
    usable: true,
    mode,
    capital: safeCap,
    dates,
    combinedEquity: combinedEqArr.map((equity, i) => ({
      idx: i,
      date: dates[i],
      equity,
      normalized: (equity / safeCap) * 100,
    })),
    equalWeightEquity: equalEqArr.map((equity, i) => ({
      idx: i,
      date: dates[i],
      equity,
      normalized: (equity / safeCap) * 100,
    })),
    constituents,
    correlation: {
      ids: parsed.map((s) => s.id),
      labels: parsed.map((s) => s.name),
      matrix: corrMatrix,
      avgCorrelation: offDiag.length ? mean(offDiag) : null,
      minOffDiag: offDiag.length ? Math.min(...offDiag) : null,
      maxOffDiag: offDiag.length ? Math.max(...offDiag) : null,
    },
    portfolioMetrics,
    equalWeightMetrics,
    diversificationRatio,
    avgConstituentSharpe,
    weightedConstituentSharpe,
    bestConstituentSharpe,
    sharpeUplift,
    sharpeUpliftVsBest,
    volReductionPct,
    maxDDReductionPct,
    note: mode === 'inverseVol'
      ? '反波动率风险平价合成（每日再平衡研究口径）'
      : mode === 'erc'
        ? 'Spinu 等风险贡献 (ERC) 合成（每日再平衡研究口径）'
        : mode === 'hrp'
          ? 'López de Prado 层次风险平价 (HRP) 合成（每日再平衡研究口径）'
          : '等权组合合成（每日再平衡研究口径）',
  };
}

/* =========================================================================
 * 8. Unified One-Call Institutional Analytics Bundle for Wave 2 UI Dashboards
 * ========================================================================= */

export function buildInstitutionalAnalyticsBundle({
  equityCurve,
  trades = [],
  bars = [],
  benchmarkCurve = null,
  capital = 100000,
  periodsPerYear = 252,
  topDrawdowns = 5,
  rollingWindows = [20, 60],
  mcPaths = 500,
  mcBlockSize = 5,
  mcSeed = 20261228,
} = {}) {
  return {
    calendar: computeCalendarReturnsMatrix({ equityCurve, benchmarkCurve, periodsPerYear }),
    underwater: analyzeUnderwaterDrawdowns({ equityCurve, topN: topDrawdowns, periodsPerYear }),
    microstructure: analyzeTradeMicrostructure({ trades, bars, capital }),
    rollingRegime: computeRollingAndRegimeAnalytics({
      equityCurve,
      bars,
      trades,
      windows: rollingWindows,
      periodsPerYear,
    }),
    monteCarlo: runBlockBootstrapMonteCarlo({
      equityCurve,
      capital,
      paths: mcPaths,
      blockSize: mcBlockSize,
      seed: mcSeed,
    }),
  };
}
