#!/usr/bin/env node
/**
 * 策略灵感自动打假与孵化验证引擎 (Strategy Idea Incubator · A3.1)
 * =====================================================================
 * 用法：
 *   node tools/incubate_rule.js --rule-file <candidate.rule.json> \
 *     [--source auto|fixtures|observatory] [--only rbm,au0,600519] \
 *     [--capital 200000] [--is-ratio 0.7] [--mc-runs 200] [--out /tmp/out.json]
 *
 * 铁律：
 *   1. 与主工作台共用同一套 ruleSchema + compileRule + BacktestEngine + rulesFor(spec)
 *      （A 股强制 T+1/仅做多/整手/板锁；期货强制保证金与逐日盯市）。
 *   2. 严禁生成任何虚拟 K 线；优先读取 fixtures/ 真实历史夹具，缺夹具时仅允许降级读取
 *      observatory/data/ 中真实行情日K（market_bundle / arena_etf_bars / sectors_bundle）。
 *   3. 固定输出 IS/OOS 70/30 切分、1x/2x/3x 滑点压力测试、蒙特卡洛 P95 回撤与硬裁决。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BacktestEngine } from '../src/core/backtestEngine.js';
import { validateRule, normalizeRule, ruleHash } from '../src/strategy/ruleSchema.js';
import { compileRule } from '../src/strategy/ruleStrategy.js';
import { aggregate } from '../src/data/dominant.js';
import { computeMetrics } from '../src/report/metrics.js';
import { simulatePaths } from '../src/report/monteCarlo.js';
import { runStressSuite } from '../src/report/stressTest.js';
import { signalPrefixProbe } from '../src/validation/leakProbe.js';
import { rulesFor } from '../src/markets/marketRules.js';
import { resolveTradeSpec } from '../src/markets/instrumentSpec.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(DIR, '..');
const FIX_DIR = path.join(REPO_ROOT, 'fixtures');
const OBS_DATA = path.join(REPO_ROOT, 'observatory', 'data');

const round = (v, d = 4) => (v === null || v === undefined || !Number.isFinite(v)) ? null : Number(v.toFixed(d));
const mean = (arr) => {
  const valid = (arr || []).filter((x) => Number.isFinite(x));
  return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
};

export function resolveSpec(symbol, marketHint = '') {
  const resolved = resolveTradeSpec(String(symbol));
  if (resolved.ok) return resolved.spec;
  const isFutures = marketHint === 'futures' || /^[A-Za-z]{1,3}0?m?$/i.test(String(symbol));
  if (isFutures) {
    return {
      market: 'futures',
      name: String(symbol),
      multiplier: 10,
      tick: 1,
      marginRate: 0.12,
      limitPct: 0.08,
      fee: { mode: 'rate', value: 0.00015 },
      closeTodayFee: { mode: 'rate', value: 0.00015 },
    };
  }
  return {
    market: 'ashare',
    name: String(symbol),
    multiplier: 100,
    tick: 0.01,
    marginRate: 1.0,
    limitPct: 0.10,
    fee: { mode: 'rate', value: 0.00025 },
    closeTodayFee: { mode: 'rate', value: 0.00025 },
  };
}

function normalizeObsBar(raw) {
  if (Array.isArray(raw) && raw.length >= 5) {
    const o = Number(raw[1]), h = Number(raw[2]), l = Number(raw[3]), c = Number(raw[4]);
    const v = Number(raw[5] ?? 0);
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) return null;
    return { date: String(raw[0]), open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : 0 };
  }
  if (raw && typeof raw === 'object' && raw.date) {
    const o = Number(raw.open), h = Number(raw.high), l = Number(raw.low), c = Number(raw.close);
    const v = Number(raw.volume ?? 0);
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) return null;
    return { date: String(raw.date), open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : 0 };
  }
  return null;
}

export function loadRealDatasets({ source = 'auto', only = null, minBars = 90 } = {}) {
  const filter = only ? only.map((x) => x.trim().toLowerCase()).filter(Boolean) : null;
  const matchesFilter = (key, name) => !filter || filter.some((f) => key.toLowerCase().includes(f) || String(name || '').toLowerCase().includes(f));

  const tryFixtures = () => {
    const idxPath = path.join(FIX_DIR, 'index.json');
    if (!fs.existsSync(idxPath)) return [];
    const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    const out = [];
    for (const [fn, meta] of Object.entries(idx)) {
      const sym = meta?.symbol || fn.replace(/\.json$/i, '');
      if (!matchesFilter(fn, sym)) continue;
      const fp = path.join(FIX_DIR, fn);
      if (!fs.existsSync(fp)) continue;
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const bars = (raw.bars || []).map(normalizeObsBar).filter(Boolean);
      if (bars.length < minBars) continue;
      out.push({
        symbol: sym,
        name: meta?.name || sym,
        market: meta?.market || resolveSpec(sym).market,
        source: 'fixtures',
        bars,
      });
    }
    return out;
  };

  const tryObservatory = () => {
    const out = [];
    const seen = new Set();
    const pushBars = (symbol, name, market, rawBars) => {
      if (seen.has(symbol) || !matchesFilter(symbol, name)) return;
      const bars = (rawBars || []).map(normalizeObsBar).filter(Boolean);
      if (bars.length < minBars) return;
      seen.add(symbol);
      out.push({ symbol, name: name || symbol, market, source: 'observatory', bars });
    };

    const etfPath = path.join(OBS_DATA, 'arena_etf_bars.json');
    if (fs.existsSync(etfPath)) {
      const etfDoc = JSON.parse(fs.readFileSync(etfPath, 'utf8'));
      for (const [code, item] of Object.entries(etfDoc.etfBars || {})) {
        const bars = Array.isArray(item) ? item : item?.bars;
        const name = Array.isArray(item) ? code : (item?.name || code);
        pushBars(code, name, 'ashare', bars);
      }
    }

    const secPath = path.join(OBS_DATA, 'sectors_bundle.json');
    if (fs.existsSync(secPath)) {
      const secDoc = JSON.parse(fs.readFileSync(secPath, 'utf8'));
      const poolNames = Object.fromEntries((secDoc.stockPool || []).map((s) => [String(s.code), s.name]));
      const stockEntries = Object.entries(secDoc.stockBars || {});
      for (const [code, rawBars] of stockEntries.slice(0, 12)) {
        pushBars(code, poolNames[code] || code, 'ashare', rawBars);
      }
    }

    return out;
  };

  if (source === 'fixtures') return { sourceUsed: 'fixtures', datasets: tryFixtures() };
  if (source === 'observatory') return { sourceUsed: 'observatory', datasets: tryObservatory() };
  const fix = tryFixtures();
  if (fix.length > 0) return { sourceUsed: 'fixtures', datasets: fix };
  const obs = tryObservatory();
  return { sourceUsed: obs.length > 0 ? 'observatory' : 'none', datasets: obs };
}

function runSingleBacktest(bars, spec, compiled, { capital, slippageTicks, ppy, allowShort }) {
  const effectiveShort = spec.market === 'ashare' ? false : allowShort;
  const signals = compiled.signals(bars, compiled.params || compiled.defaults || {});
  const eng = new BacktestEngine(bars, spec, {
    capital,
    lots: 1,
    slippageTicks,
    allowShort: effectiveShort,
    rules: rulesFor(spec),
    sizing: 'notional',
    notionalPct: 0.25,
  });
  const out = eng.run(signals);
  const metrics = computeMetrics({
    equityCurve: out.equityCurve,
    trades: out.trades,
    capital,
    periodsPerYear: ppy,
    bars,
  });
  return { out, metrics };
}

export function computeComplexityPenalty(ruleDoc) {
  const params = ruleDoc?.parameters && typeof ruleDoc.parameters === 'object'
    ? ruleDoc.parameters
    : (ruleDoc?.params && typeof ruleDoc.params === 'object' ? ruleDoc.params : {});
  const paramCount = Object.keys(params).length;
  const extraSharpeHurdle = paramCount > 3 ? Number(((paramCount - 3) * 0.08).toFixed(4)) : 0;
  return { paramCount, extraSharpeHurdle };
}

function evaluateSplit(bars, spec, compiled, { capital, slippageTicks, ppy, allowShort, isRatio }) {
  const splitIdx = Math.floor(bars.length * isRatio);
  const full = runSingleBacktest(bars, spec, compiled, { capital, slippageTicks, ppy, allowShort });
  const isBars = bars.slice(0, splitIdx);
  const warmup = Math.min(30, splitIdx);
  const oosBarsWithWarmup = bars.slice(splitIdx - warmup);
  const splitDate = bars[splitIdx]?.date || '';
  const isRes = isBars.length >= 60 ? runSingleBacktest(isBars, spec, compiled, { capital, slippageTicks, ppy, allowShort }) : null;
  let oosRes = null;
  if (bars.length - splitIdx >= 40) {
    const rawOos = runSingleBacktest(oosBarsWithWarmup, spec, compiled, { capital, slippageTicks, ppy, allowShort });
    const keptEq = rawOos.out.equityCurve.filter((pt) => String(pt.date || '') >= splitDate);
    const keptTrades = rawOos.out.trades.filter((tr) => String(tr.exitDate || tr.date || '') >= splitDate);
    const rawBaseEq = keptEq.length > 0 ? keptEq[0].equity : capital;
    const baseEq = Number.isFinite(rawBaseEq) && rawBaseEq > 0 ? rawBaseEq : capital;
    oosRes = {
      out: { ...rawOos.out, equityCurve: keptEq, trades: keptTrades },
      metrics: computeMetrics({
        equityCurve: keptEq.length > 1 ? keptEq : rawOos.out.equityCurve,
        trades: keptTrades,
        capital: baseEq,
        periodsPerYear: ppy,
        bars: bars.slice(splitIdx),
      }),
    };
  }
  const slip2x = runSingleBacktest(bars, spec, compiled, { capital, slippageTicks: Math.max(2, slippageTicks * 2), ppy, allowShort });
  const slip3x = runSingleBacktest(bars, spec, compiled, { capital, slippageTicks: Math.max(3, slippageTicks * 3), ppy, allowShort });

  return {
    full,
    isRes,
    oosRes,
    slip2x,
    slip3x,
    splitDate,
  };
}

export function evaluateRuleOnDatasets(ruleDoc, datasets, opts = {}) {
  const capital = Number(opts.capital ?? 200000);
  const isRatio = Math.max(0.5, Math.min(0.85, Number(opts.isRatio ?? 0.7)));
  const baseSlippage = Math.max(1, Number(opts.slippageTicks ?? 1));
  const mcRuns = Math.max(50, Math.min(2000, Number(opts.mcRuns ?? 200)));
  const allowShort = opts.allowShort ?? true;

  const schemaErrors = validateRule(ruleDoc);
  if (schemaErrors.length > 0) {
    return {
      ok: false,
      verdict: 'INVALID',
      verdictLabel: '规则非法',
      verdictReason: `Schema 校验失败：${schemaErrors.slice(0, 3).map((e) => `${e.code}(${e.path}): ${e.message}`).join('；')}`,
      schemaErrors,
      ruleId: ruleDoc?.id || 'invalid',
      ruleName: ruleDoc?.name || '未命名规则',
      ruleHash: null,
      summary: null,
      symbols: [],
      monteCarlo: null,
    };
  }

  const normalized = normalizeRule(ruleDoc);
  const hash = ruleHash(normalized);
  const freqRaw = String(ruleDoc?.metadata?.freq || '').toLowerCase();
  const isIntradayId = /^intraday_|_1h$|_60m$/i.test(String(normalized.id || ''));
  const freq = freqRaw || (isIntradayId ? '60m' : 'daily');
  if (freq === '60m') {
    return {
      ok: false,
      verdict: 'INVALID',
      verdictLabel: '周期不匹配',
      verdictReason: '该规则标记为 60m 日内周期，日线夹具孵化引擎不接受 60m 规则（请走 intraday1h_research.js 口径）。',
      schemaErrors: [],
      ruleId: normalized.id,
      ruleName: normalized.name,
      ruleHash: hash,
      summary: null,
      symbols: [],
      monteCarlo: null,
    };
  }

  let compiled;
  try {
    compiled = compileRule(normalized);
  } catch (err) {
    return {
      ok: false,
      verdict: 'INVALID',
      verdictLabel: '编译失败',
      verdictReason: `规则编译异常：${err.message}`,
      schemaErrors: [],
      ruleId: normalized.id,
      ruleName: normalized.name,
      ruleHash: hash,
      summary: null,
      symbols: [],
      monteCarlo: null,
    };
  }

  if (!Array.isArray(datasets) || datasets.length === 0) {
    throw new Error('NO_REAL_DATASETS: 缺少真实行情数据（请先运行 python tools/fetch_fixtures.py 或提供真实日K数据集）');
  }

  const isMonthly = freq === 'monthly';
  const ppy = isMonthly ? 12 : 252;

  const symbolRows = [];
  const allTrades = [];
  let totalOosTrades = 0;
  let leakProbePassed = true;
  let boardLockCloseTotal = 0;
  const complexity = computeComplexityPenalty(normalized);
  const failureDiagnostics = [];

  for (const ds of datasets) {
    const rawBars = ds.bars || [];
    const bars = isMonthly ? aggregate(rawBars, 'monthly') : rawBars;
    if (bars.length < (isMonthly ? 36 : 90)) continue;
    const symKey = ds.symbol || ds.key || 'UNKNOWN';
    const spec = ds.spec || resolveSpec(symKey, ds.market);
    if (leakProbePassed) {
      try {
        const probe = signalPrefixProbe(compiled, bars.slice(0, Math.min(bars.length, 120)), compiled.params || compiled.defaults || {}, { count: 16 });
        if (!probe.ok) leakProbePassed = false;
      } catch {
        leakProbePassed = false;
      }
    }
    try {
      const stress = runStressSuite({
        bars,
        spec,
        strategy: compiled,
        params: compiled.params || compiled.defaults || {},
        market: spec.market === 'ashare' ? 'aShare' : 'futures',
      });
      boardLockCloseTotal += Number(stress?.summary?.boardLockCloseTotal || 0);
    } catch {
      // stress suite unavailable for synthetic date ranges
    }
    const res = evaluateSplit(bars, spec, compiled, {
      capital,
      slippageTicks: baseSlippage,
      ppy,
      allowShort,
      isRatio,
    });

    const fullM = res.full.metrics;
    const isM = res.isRes?.metrics || null;
    const oosM = res.oosRes?.metrics || null;
    const s2M = res.slip2x.metrics;
    const s3M = res.slip3x.metrics;

    allTrades.push(...(res.full.out.trades || []));
    totalOosTrades += Number(oosM?.trades || 0);

    symbolRows.push({
      symbol: symKey,
      name: ds.name || spec.name,
      market: spec.market,
      bars: bars.length,
      startDate: bars[0]?.date || '',
      splitDate: res.splitDate,
      endDate: bars[bars.length - 1]?.date || '',
      trades: fullM.trades || 0,
      fullReturnPct: round((fullM.totalReturn ?? 0) * 100, 2),
      fullSharpe: round(fullM.sharpe, 3),
      fullMaxDDPct: round((fullM.maxDDPct ?? 0) * 100, 2),
      isReturnPct: isM ? round((isM.totalReturn ?? 0) * 100, 2) : null,
      isSharpe: isM ? round(isM.sharpe, 3) : null,
      oosReturnPct: oosM ? round((oosM.totalReturn ?? 0) * 100, 2) : null,
      oosSharpe: oosM ? round(oosM.sharpe, 3) : null,
      oosTrades: oosM ? (oosM.trades || 0) : 0,
      slip2xReturnPct: round((s2M.totalReturn ?? 0) * 100, 2),
      slip2xSharpe: round(s2M.sharpe, 3),
      slip3xReturnPct: round((s3M.totalReturn ?? 0) * 100, 2),
      slip3xSharpe: round(s3M.sharpe, 3),
      boardLocked: (res.full.out.rejected?.boardLock || 0) + (res.full.out.rejected?.boardLockClose || 0),
    });
  }

  if (symbolRows.length === 0) {
    return {
      ok: false,
      verdict: 'INSUFFICIENT_TRADES',
      verdictLabel: '样本不足',
      verdictReason: '没有满足最低 K 线长度的真实标的，无法评估。',
      schemaErrors: [],
      ruleId: normalized.id,
      ruleName: normalized.name,
      ruleHash: hash,
      summary: null,
      symbols: [],
      monteCarlo: null,
    };
  }

  const totalTrades = allTrades.length;
  const fullAvgRet = mean(symbolRows.map((r) => r.fullReturnPct));
  const fullAvgSharpe = mean(symbolRows.map((r) => r.fullSharpe));
  const fullAvgDD = mean(symbolRows.map((r) => r.fullMaxDDPct));
  const isAvgSharpe = mean(symbolRows.map((r) => r.isSharpe));
  const oosAvgRet = mean(symbolRows.map((r) => r.oosReturnPct));
  const oosAvgSharpe = mean(symbolRows.map((r) => r.oosSharpe));
  const slip2xAvgRet = mean(symbolRows.map((r) => r.slip2xReturnPct));
  const slip2xAvgSharpe = mean(symbolRows.map((r) => r.slip2xSharpe));
  const slip3xAvgSharpe = mean(symbolRows.map((r) => r.slip3xSharpe));

  const oosRows = symbolRows.filter((r) => r.oosReturnPct !== null);
  const oosPositiveRatio = oosRows.length
    ? oosRows.filter((r) => r.oosReturnPct > 0).length / oosRows.length
    : 0;
  const fullPositiveRatio = symbolRows.filter((r) => (r.fullReturnPct ?? 0) > 0).length / symbolRows.length;

  const oosRetention = (Number.isFinite(isAvgSharpe) && isAvgSharpe > 0.05 && Number.isFinite(oosAvgSharpe))
    ? oosAvgSharpe / isAvgSharpe
    : null;

  let mcSummary = null;
  if (totalTrades >= 8) {
    const mc = simulatePaths(allTrades, {
      runs: mcRuns,
      seed: 20261215,
      mode: 'sequence',
      capital,
      ruinPct: 0.5,
      keepBands: false,
    });
    if (!mc.error) {
      mcSummary = {
        runs: mcRuns,
        trades: totalTrades,
        p50MaxDDPct: round((mc.drawdown?.p50 ?? 0) / capital * 100, 2),
        p95MaxDDPct: round((mc.drawdown?.p95 ?? 0) / capital * 100, 2),
        ruinProbPct: round((mc.ruin?.risk ?? 0) * 100, 2),
        p5EndEquity: round(mc.endEquity?.p5, 2),
        p50EndEquity: round(mc.endEquity?.p50, 2),
      };
    }
  }

  // 硬门禁自动打假裁决（含因果探针与复杂度自由度惩罚）
  const oosSharpeHurdle = 0.35 + complexity.extraSharpeHurdle;
  let verdict = 'WATCH';
  let verdictLabel = '观察备选';
  let verdictReason = '';

  if (!leakProbePassed) {
    failureDiagnostics.push('LEAK_DETECTED');
    verdict = 'OVERFIT';
    verdictLabel = '未来函数淘汰';
    verdictReason = '前缀截断一致性探针 signalPrefixProbe 未通过，疑似引用未来 K 线。';
  } else if (totalTrades < 8 || totalOosTrades < 4) {
    failureDiagnostics.push('INSUFFICIENT_TRADES');
    verdict = 'INSUFFICIENT_TRADES';
    verdictLabel = '样本不足';
    verdictReason = `全区间仅 ${totalTrades} 笔成交（样本外仅 ${totalOosTrades} 笔），低于统计最低门禁（全样本 ≥8 且 OOS ≥4），拒绝给结论。`;
  } else if ((fullAvgRet ?? -1) > 0 && ((slip2xAvgRet ?? -1) <= 0 || (slip2xAvgSharpe ?? -1) <= 0)) {
    failureDiagnostics.push('COST_KILLED');
    verdict = 'COST_KILLED';
    verdictLabel = '滑点击穿淘汰';
    verdictReason = `1× 滑点平均收益 ${round(fullAvgRet, 2)}%，但 2× 滑点均值跌至 ${round(slip2xAvgRet, 2)}%（Sharpe ${round(slip2xAvgSharpe, 2)}），属手续费/滑点吞噬型伪有效策略。`;
  } else if (
    (isAvgSharpe !== null && isAvgSharpe > 0.25 && ((oosAvgSharpe ?? -1) <= 0 || (oosRetention !== null && oosRetention < 0.35)))
    || ((oosAvgSharpe ?? -1) <= 0 && (oosAvgRet ?? -1) <= 0)
  ) {
    failureDiagnostics.push('OVERFIT_OOS_LOW');
    verdict = 'OVERFIT';
    verdictLabel = '样本外失效淘汰';
    verdictReason = `样本内 Sharpe ${round(isAvgSharpe, 2)}，样本外跌至 Sharpe ${round(oosAvgSharpe, 2)}（平均收益 ${round(oosAvgRet, 2)}%，正收益标的 ${(oosPositiveRatio * 100).toFixed(0)}%），过拟合或无样本外优势。`;
  } else if (
    (oosAvgSharpe ?? -1) >= oosSharpeHurdle
    && oosPositiveRatio >= 0.5
    && (slip2xAvgSharpe ?? -1) > 0.1
    && (mcSummary === null || (mcSummary.ruinProbPct ?? 100) < 10)
  ) {
    verdict = 'PASS';
    verdictLabel = '通过打假门禁';
    verdictReason = `样本外平均 Sharpe ${round(oosAvgSharpe, 2)}（门槛 ${round(oosSharpeHurdle, 2)}，正收益标的 ${(oosPositiveRatio * 100).toFixed(0)}%），2× 滑点 Sharpe 仍保 ${round(slip2xAvgSharpe, 2)}，蒙特卡洛 P95 回撤 ${mcSummary?.p95MaxDDPct ?? '--'}%，具备进入回测工作台细研资格。`;
  } else {
    if (complexity.extraSharpeHurdle > 0 && (oosAvgSharpe ?? -1) >= 0.35 && (oosAvgSharpe ?? -1) < oosSharpeHurdle) {
      failureDiagnostics.push('COMPLEXITY_HURDLE_MISSED');
    } else {
      failureDiagnostics.push('OVERFIT_OOS_LOW');
    }
    verdict = 'WATCH';
    verdictLabel = '边缘待观察';
    verdictReason = `未触硬淘汰线，但样本外 Sharpe ${round(oosAvgSharpe, 2)}（门槛 ${round(oosSharpeHurdle, 2)}）/ 正收益占比 ${(oosPositiveRatio * 100).toFixed(0)}% / 2×滑点 Sharpe ${round(slip2xAvgSharpe, 2)} 尚未同时达到 PASS 硬门槛。`;
  }

  return {
    ok: true,
    verdict,
    verdictLabel,
    verdictReason,
    schemaErrors: [],
    ruleId: normalized.id,
    ruleName: normalized.name,
    ruleHash: hash,
    freq,
    complexity,
    leakProbePassed,
    boardLockCloseTotal,
    failureDiagnostics,
    summary: {
      symbolCount: symbolRows.length,
      totalTrades,
      totalOosTrades,
      fullAvgReturnPct: round(fullAvgRet, 2),
      fullAvgSharpe: round(fullAvgSharpe, 3),
      fullAvgMaxDDPct: round(fullAvgDD, 2),
      fullPositiveRatioPct: round(fullPositiveRatio * 100, 1),
      isAvgSharpe: round(isAvgSharpe, 3),
      oosAvgReturnPct: round(oosAvgRet, 2),
      oosAvgSharpe: round(oosAvgSharpe, 3),
      oosPositiveRatioPct: round(oosPositiveRatio * 100, 1),
      oosRetention: round(oosRetention, 3),
      slip2xAvgReturnPct: round(slip2xAvgRet, 2),
      slip2xAvgSharpe: round(slip2xAvgSharpe, 3),
      slip3xAvgSharpe: round(slip3xAvgSharpe, 3),
    },
    monteCarlo: mcSummary,
    symbols: symbolRows,
    normalizedRule: normalized,
  };
}

function main() {
  const args = process.argv.slice(2);
  const getArg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  };
  const ruleFile = getArg('--rule-file');
  if (!ruleFile || args.includes('--help') || args.includes('-h')) {
    console.log('用法: node tools/incubate_rule.js --rule-file <path.rule.json> [--source auto|fixtures|observatory] [--only sym1,sym2] [--capital 200000] [--is-ratio 0.7] [--mc-runs 200] [--out result.json]');
    process.exit(ruleFile ? 0 : 1);
  }

  const source = getArg('--source') || 'auto';
  const only = getArg('--only') ? getArg('--only').split(',') : null;
  const capital = Number(getArg('--capital') || 200000);
  const isRatio = Number(getArg('--is-ratio') || 0.7);
  const mcRuns = Number(getArg('--mc-runs') || 200);
  const outPath = getArg('--out');

  const rawRule = JSON.parse(fs.readFileSync(path.resolve(ruleFile), 'utf8'));
  const loaded = loadRealDatasets({ source, only });
  if (loaded.datasets.length === 0) {
    console.error('ERROR: 未找到可用真实日K数据集。请先运行 `python tools/fetch_fixtures.py` 拉取真实夹具。');
    process.exit(2);
  }

  const report = evaluateRuleOnDatasets(rawRule, loaded.datasets, {
    capital,
    isRatio,
    mcRuns,
  });
  report.dataSource = loaded.sourceUsed;
  report.evaluatedAt = new Date().toISOString();

  const text = JSON.stringify(report, null, 2);
  if (outPath) {
    const absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, text + '\n', 'utf8');
    console.log(`[incubate] ${report.ruleId} -> ${report.verdict} (${report.verdictLabel}) | source=${loaded.sourceUsed} (${loaded.datasets.length} symbols) -> ${absOut}`);
  } else {
    console.log(text);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
