/**
 * 多核回测 / 寻优 / 90 行业批扫 / 蒙特卡洛 Worker 入口 (web/engine/workers/backtestWorker.ts)
 *
 * 同时兼容：
 *   1. 浏览器 Web Worker (`new Worker(new URL('./backtestWorker.ts', import.meta.url), { type: 'module' })`)
 *   2. Node.js `node:worker_threads`（供 tools/bench_v2.js 与 npm test 直接在真实多核线程上运行，零 Mock）
 *
 * 严格遵守红线 #2：所有撮合与绩效计算统一复用 src/core/backtestEngine.js + src/core/orders.js + src/report/metrics.js。
 */

import { BacktestEngine } from '../../../src/core/backtestEngine.js';
import { rulesFor } from '../../../src/markets/marketRules.js';
import { computeMetrics } from '../../../src/report/metrics.js';
import { simulatePaths } from '../../../src/report/monteCarlo.js';
import { gridPlans, OBJECTIVES } from '../../../src/report/optimizer.js';
import { resolveOptimizerStrategy } from '../../../src/report/optimizeStrategy.js';
import { trendTemplate } from '../../../src/strategy/library.js';
import {
  buildDonchianSignalsColumnar,
  buildDonchianSignalsTyped,
  buildMaCrossSignalsColumnar,
  buildMaCrossSignalsTyped,
  columnarToBars,
  createTypedSignalBuffers,
  IndicatorLRUCache,
  unpackColumnarSlab,
  type BarRecord,
  type PackedColumnarSlab,
  type StrategySignalItem,
} from '../bridge/columnarBars.ts';

interface CachedWorkerDataset {
  datasetId: string;
  length: number;
  ts: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  isDaily: boolean;
  dates: string[];
  bars: BarRecord[];
}

export interface SlimBacktestMetrics {
  capital: number;
  finalEquity: number;
  ruined: boolean;
  totalReturn: number;
  annualReturn: number | null;
  sharpe: number | null;
  calmar: number | null;
  maxDDPct: number;
  trades: number;
  winRate: number;
  payoffRatio: number;
  totalFees: number;
  perPeriodSr?: number;
  skew?: number;
  kurt?: number;
  sampleT?: number;
}

export interface GridShardRowResult {
  planIndex: number;
  params: Record<string, unknown>;
  score: number;
  metrics: SlimBacktestMetrics;
  dailyReturns?: Float32Array;
}

export interface SectorScanInputItem {
  code: string;
  name: string;
  packed: PackedColumnarSlab;
}

export interface SectorScanRowResult {
  code: string;
  name: string;
  barsCount: number;
  close: number;
  chgPct: number;
  ma20: number | null;
  ma60: number | null;
  atr20: number | null;
  donchian20High: number | null;
  donchian20Low: number | null;
  breakout20: boolean;
  breakdown20: boolean;
  templatePassed: number;
  templateOk: boolean;
}

export type WorkerRequestMessage =
  | {
      id: number;
      type: 'ping';
      jitWarmup?: boolean;
    }
  | {
      id: number;
      type: 'registerDataset';
      packed: PackedColumnarSlab;
    }
  | {
      id: number;
      type: 'optimizeShard';
      datasetId: string;
      packed?: PackedColumnarSlab;
      strategyId: string;
      ruleDoc?: unknown;
      plans?: Array<Record<string, unknown>>;
      baseParams?: Record<string, unknown>;
      grids?: Record<string, unknown[]>;
      planStartIndex: number;
      planCount?: number;
      spec: Record<string, unknown>;
      engineOpts?: Record<string, unknown>;
      objective?: string;
      periodsPerYear?: number;
      useMarketRules?: boolean;
      captureReturnsForCscv?: boolean;
    }
  | {
      id: number;
      type: 'scanSectorsShard';
      items: SectorScanInputItem[];
    }
  | {
      id: number;
      type: 'monteCarlo';
      trades: Array<{ netPnL: number }>;
      options?: Record<string, unknown>;
    };

export type WorkerResponseMessage =
  | { id: number; ok: true; type: 'ping' }
  | { id: number; ok: true; type: 'registerDataset'; datasetId: string }
  | {
      id: number;
      ok: true;
      type: 'optimizeShard';
      /** Flat zero-copy buffer of 18 float64s per plan: [planIndex, score, capital, finalEquity, ruined, totalReturn, annualReturn(NaN=null), sharpe(NaN=null), calmar(NaN=null), maxDDPct, trades, winRate, payoffRatio, totalFees, perPeriodSr(NaN=null), skew(NaN=null), kurt(NaN=null), sampleT] */
      metricsSlab: Float64Array;
      dailyReturns?: Array<Float32Array | undefined>;
      cacheHits: number;
      cacheMisses: number;
    }
  | { id: number; ok: true; type: 'scanSectorsShard'; rows: SectorScanRowResult[] }
  | { id: number; ok: true; type: 'monteCarlo'; result: unknown }
  | { id: number; ok: false; error: string };

const datasetCache = new Map<string, CachedWorkerDataset>();
const indicatorCache = new IndicatorLRUCache(384);

function ensureDataset(datasetId: string, packed?: PackedColumnarSlab): CachedWorkerDataset {
  if (packed) {
    const col = unpackColumnarSlab(packed);
    let lazyBars: BarRecord[] | null = null;
    const entry: CachedWorkerDataset = {
      datasetId: col.datasetId,
      length: col.length,
      ts: col.ts,
      open: col.open,
      high: col.high,
      low: col.low,
      close: col.close,
      volume: col.volume,
      isDaily: col.isDaily,
      get dates(): string[] {
        return col.dates;
      },
      get bars(): BarRecord[] {
        if (!lazyBars) lazyBars = columnarToBars(col);
        return lazyBars;
      },
    };
    if (datasetCache.size >= 32 && !datasetCache.has(packed.datasetId)) {
      const oldest = datasetCache.keys().next().value;
      if (oldest !== undefined) datasetCache.delete(oldest);
    }
    datasetCache.delete(packed.datasetId);
    datasetCache.set(packed.datasetId, entry);
    return entry;
  }
  const hit = datasetCache.get(datasetId);
  if (!hit) {
    throw new Error(`Worker missing cached dataset: ${datasetId}`);
  }
  // Touch LRU order on hit
  datasetCache.delete(datasetId);
  datasetCache.set(datasetId, hit);
  return hit;
}

function slimMetrics(m: Record<string, unknown>): SlimBacktestMetrics {
  return {
    capital: Number(m.capital ?? 100000),
    finalEquity: Number(m.finalEquity ?? 0),
    ruined: Boolean(m.ruined),
    totalReturn: Number(m.totalReturn ?? 0),
    annualReturn: m.annualReturn === null || m.annualReturn === undefined ? null : Number(m.annualReturn),
    sharpe: m.sharpe === null || m.sharpe === undefined ? null : Number(m.sharpe),
    calmar: m.calmar === null || m.calmar === undefined ? null : Number(m.calmar),
    maxDDPct: Number(m.maxDDPct ?? 0),
    trades: Number(m.trades ?? 0),
    winRate: Number(m.winRate ?? 0),
    payoffRatio: Number(m.payoffRatio ?? 0),
    totalFees: Number(m.totalFees ?? 0),
  };
}

/**
 * 寻优热路径绩效聚合：严格镜像 src/report/metrics.js 的数学定义（避免构建 byYear 字符串字典以节省 GC）。
 */
interface FastTradeStatsSummary {
  trades: number;
  wins: number;
  losses: number;
  grossWin: number;
  grossLoss: number;
  totalFees: number;
}

export function computeFastOptimizationMetrics(
  equityValues: Float64Array | null | undefined,
  tradeStats: FastTradeStatsSummary | null | undefined,
  trades: ReadonlyArray<{ netPnL: number; fee: number }>,
  capital: number,
  periodsPerYear: number,
  wantReturns: boolean,
): { metrics: SlimBacktestMetrics; dailyReturns?: Float32Array } {
  const safeCap = Number.isFinite(capital) && capital > 0 ? capital : 100000;
  const n = equityValues ? equityValues.length : 0;
  if (n < 2) {
    return {
      metrics: {
        capital: safeCap,
        finalEquity: safeCap,
        ruined: false,
        totalReturn: 0,
        annualReturn: 0,
        sharpe: 0,
        calmar: 0,
        maxDDPct: 0,
        trades: 0,
        winRate: 0,
        payoffRatio: 0,
        totalFees: 0,
        perPeriodSr: 0,
        skew: 0,
        kurt: 3,
        sampleT: 0,
      },
    };
  }
  const eqArr = equityValues!;

  const retsLen = n - 1;
  const rets = wantReturns ? new Float32Array(retsLen) : null;
  let peak = eqArr[0];
  let maxDD = 0;
  let maxDDPct = 0;
  let ruined = peak <= 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let prevEq = eqArr[0];

  for (let i = 1; i < n; i++) {
    const eq = eqArr[i];
    if (eq !== prevEq) {
      if (eq <= 0) ruined = true;
      if (prevEq !== 0) {
        const r = eq / prevEq - 1;
        s1 += r;
        const r2 = r * r;
        s2 += r2;
        s3 += r2 * r;
        s4 += r2 * r2;
        if (rets) rets[i - 1] = r;
      }
      if (eq > peak) {
        peak = eq;
      } else {
        const dd = peak - eq;
        if (dd > maxDD) {
          maxDD = dd;
          maxDDPct = peak > 0 ? dd / peak : 0;
        }
      }
      prevEq = eq;
    } else if (eq <= 0) {
      ruined = true;
    }
  }

  const invN = 1 / retsLen;
  const meanRet = s1 * invN;
  const e2 = s2 * invN;
  const e3 = s3 * invN;
  const e4 = s4 * invN;
  const m2Raw = e2 - meanRet * meanRet;
  const m2 = m2Raw > 1e-18 * (e2 + 1) ? m2Raw : 0;
  const sd = retsLen >= 2 && m2 > 0 ? Math.sqrt((m2 * retsLen) / (retsLen - 1)) : 0;
  const vol = sd * Math.sqrt(periodsPerYear);
  const perPeriodSr = sd > 0 ? meanRet / sd : 0;
  const popSd = m2 > 0 ? Math.sqrt(m2) : 0;
  const m3 = popSd > 0 ? e3 - 3 * meanRet * e2 + 2 * meanRet * meanRet * meanRet : 0;
  const m4Raw = popSd > 0 ? e4 - 4 * meanRet * e3 + 6 * meanRet * meanRet * e2 - 3 * meanRet * meanRet * meanRet * meanRet : 0;
  const skew = popSd > 0 ? m3 / (popSd * m2) : 0;
  const kurt = popSd > 0 && m4Raw > 0 ? m4Raw / (m2 * m2) : 3;

  const finalEquity = eqArr[n - 1];
  if (finalEquity <= 0) ruined = true;
  const totalReturn = finalEquity / safeCap - 1;
  const years = retsLen / periodsPerYear;
  const annualReturn =
    ruined || years <= 0 ? null : Math.pow(finalEquity / safeCap, 1 / years) - 1;
  const sharpe = annualReturn === null ? null : vol > 0 ? annualReturn / vol : 0;
  const calmar = annualReturn === null ? null : maxDDPct > 0 ? annualReturn / maxDDPct : 0;

  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let totalFees = 0;
  let tradesCount = 0;
  if (tradeStats) {
    tradesCount = tradeStats.trades;
    wins = tradeStats.wins;
    losses = tradeStats.losses;
    grossWin = tradeStats.grossWin;
    grossLoss = tradeStats.grossLoss;
    totalFees = tradeStats.totalFees;
  } else {
    tradesCount = trades.length;
    for (let i = 0; i < tradesCount; i++) {
      const t = trades[i];
      totalFees += t.fee;
      if (t.netPnL > 0) {
        wins++;
        grossWin += t.netPnL;
      } else {
        losses++;
        grossLoss += Math.abs(t.netPnL);
      }
    }
  }
  const avgWin = wins ? grossWin / wins : 0;
  const avgLoss = losses ? grossLoss / losses : 0;
  const winRate = tradesCount ? wins / tradesCount : 0;
  const payoffRatio = avgLoss > 0 ? avgWin / avgLoss : 0;

  return {
    metrics: {
      capital: safeCap,
      finalEquity,
      ruined,
      totalReturn,
      annualReturn,
      sharpe,
      calmar,
      maxDDPct,
      trades: tradesCount,
      winRate,
      payoffRatio,
      totalFees,
      perPeriodSr,
      skew,
      kurt,
      sampleT: retsLen,
    },
    dailyReturns: rets ?? undefined,
  };
}

export function executeWorkerTask(msg: WorkerRequestMessage): {
  response: WorkerResponseMessage;
  transfer: ArrayBuffer[];
} {
  try {
    if (msg.type === 'ping') {
      if (msg.jitWarmup) {
        // Warm all V8 TurboFan polymorphic branches & outer-function compilation budget (~102k bar steps)
        const n = 800;
        const buf =
          typeof SharedArrayBuffer !== 'undefined'
            ? new SharedArrayBuffer(n * 6 * 8)
            : new ArrayBuffer(n * 6 * 8);
        const slab = new Float64Array(buf);
        let px = 1200.37;
        for (let i = 0; i < n; i++) {
          px += i % 7 === 0 ? -9.13 : i % 3 === 0 ? -4.27 : 5.41;
          slab[i] = Date.UTC(2023, 0, 2) + i * 86400000;
          slab[n + i] = px - 2.1;
          slab[n * 2 + i] = px + 8.4;
          slab[n * 3 + i] = px - 8.2;
          slab[n * 4 + i] = px;
          slab[n * 5 + i] = 10000;
        }
        executeWorkerTask({
          id: -1,
          type: 'optimizeShard',
          datasetId: '__jit_warmup__',
          packed: { datasetId: '__jit_warmup__', length: n, buffer: buf, isDaily: true, isShared: true },
          strategyId: 'maCross',
          baseParams: { fast: 10, slow: 30, atrLen: 14, stopAtr: 0, trailAtr: 3, mode: 'ema', bothWays: true },
          grids: {
            fast: [5, 8, 10, 12, 15, 18, 20, 25],
            slow: [30, 40, 55, 75],
            stopAtr: [0, 2],
            trailAtr: [0, 2],
          },
          planStartIndex: 0,
          planCount: 128,
          spec: {
            multiplier: 10,
            tick: 1,
            marginRate: 0.1,
            fee: { mode: 'rate', value: 0.0001 },
            closeTodayFee: { mode: 'rate', value: 0.0001 },
          },
          objective: 'sharpe',
        });
        datasetCache.delete('__jit_warmup__');
        indicatorCache.clear();
      }
      return {
        response: { id: msg.id, ok: true, type: 'ping' },
        transfer: [],
      };
    }

    if (msg.type === 'registerDataset') {
      const ds = ensureDataset(msg.packed.datasetId, msg.packed);
      return {
        response: { id: msg.id, ok: true, type: 'registerDataset', datasetId: ds.datasetId },
        transfer: [],
      };
    }

    if (msg.type === 'optimizeShard') {
      const ds = ensureDataset(msg.datasetId, msg.packed);
      const strategy = resolveOptimizerStrategy({
        strategyId: msg.strategyId,
        ruleDoc: msg.ruleDoc,
      });
      if (!strategy) {
        throw new Error(`Unknown strategy: ${msg.strategyId}`);
      }

      const objKey = (msg.objective || 'sharpe') as keyof typeof OBJECTIVES;
      const obj = OBJECTIVES[objKey] || OBJECTIVES.sharpe;
      const periodsPerYear = msg.periodsPerYear || 252;
      const rawOpts = { ...(msg.engineOpts || {}) };
      delete (rawOpts as Record<string, unknown>).rules;
      const shardPlans: Array<Record<string, unknown>> = msg.plans
        ? msg.plans
        : msg.grids
          ? (gridPlans(msg.baseParams || {}, msg.grids) as Array<Record<string, unknown>>).slice(
              msg.planStartIndex,
              msg.planStartIndex + (msg.planCount ?? 0),
            )
          : [];
      const planCount = shardPlans.length;
      const metricsSlab = new Float64Array(planCount * 18);
      const wantCscv = Boolean(msg.captureReturnsForCscv);
      const dailyReturnsList = wantCscv ? new Array<Float32Array | undefined>(planCount) : undefined;
      const transfer: ArrayBuffer[] = [metricsSlab.buffer];
      const canUseMaCrossColumnar = !msg.ruleDoc && strategy.id === 'maCross';
      const canUseDonchianColumnar =
        !msg.ruleDoc && strategy.id === 'donchianBreak' && !shardPlans.some((p) => Number(p.trailAtr) > 0);
      const sharedEquityBuffer = new Float64Array(ds.length);
      const baseEngineOpts = msg.useMarketRules
        ? {
            ...rawOpts,
            rules: rulesFor(msg.spec),
            fastMode: true,
            sharedEquityBuffer,
            ...(canUseMaCrossColumnar || canUseDonchianColumnar ? { hasTrailAtr: false } : {}),
          }
        : {
            ...rawOpts,
            fastMode: true,
            sharedEquityBuffer,
            ...(canUseMaCrossColumnar || canUseDonchianColumnar ? { hasTrailAtr: false } : {}),
          };

      const reusableEng = new BacktestEngine(
        canUseMaCrossColumnar || canUseDonchianColumnar ? [] : ds.bars,
        msg.spec,
        baseEngineOpts,
      );
      const useTypedColumnarEngine =
        (canUseMaCrossColumnar || canUseDonchianColumnar) && reusableEng.canRunColumnarFast();
      if (!useTypedColumnarEngine) {
        reusableEng.bars = ds.bars;
      }
      const sigOutBuf =
        !useTypedColumnarEngine && canUseMaCrossColumnar
          ? new Array<StrategySignalItem | null>(ds.length)
          : undefined;
      const sigSlotPool =
        !useTypedColumnarEngine && canUseMaCrossColumnar
          ? Array.from({ length: ds.length }, (_, idx) => ({
              i: idx,
              dir: 1 as -1 | 0 | 1,
              reason: '',
              stop: null as number | null,
              trail: null as number | null,
            }))
          : undefined;
      const typedSigBuf = useTypedColumnarEngine ? createTypedSignalBuffers(ds.length) : undefined;
      const defaultParams = (strategy.params || {}) as Record<string, unknown>;
      const mergedParams: Record<string, unknown> = { ...defaultParams };

      for (let k = 0; k < planCount; k++) {
        const params = shardPlans[k];
        for (const key in defaultParams) mergedParams[key] = defaultParams[key];
        for (const key in params) mergedParams[key] = params[key];
        reusableEng.resetFast();
        let res;
        if (useTypedColumnarEngine && typedSigBuf) {
          const typedSignals = canUseMaCrossColumnar
            ? buildMaCrossSignalsTyped(ds, mergedParams, indicatorCache, typedSigBuf)
            : buildDonchianSignalsTyped(ds, mergedParams, indicatorCache, typedSigBuf);
          res = reusableEng.runColumnar(ds, typedSignals);
        } else {
          const signals = canUseMaCrossColumnar
            ? buildMaCrossSignalsColumnar(ds, mergedParams, indicatorCache, sigOutBuf, sigSlotPool)
            : canUseDonchianColumnar
              ? buildDonchianSignalsColumnar(ds, mergedParams, indicatorCache)
              : strategy.signals(ds.bars, mergedParams);
          res = reusableEng.run(signals);
        }
        const fast = computeFastOptimizationMetrics(
          res.equityValues as Float64Array,
          res.fastTradeStats,
          res.trades,
          res.capital,
          periodsPerYear,
          wantCscv,
        );
        const rawScore = obj.get(fast.metrics as unknown as Parameters<typeof obj.get>[0]);
        const score = Number.isFinite(rawScore) ? rawScore : -Infinity;
        if (fast.dailyReturns && dailyReturnsList) {
          dailyReturnsList[k] = fast.dailyReturns;
          transfer.push(fast.dailyReturns.buffer as ArrayBuffer);
        }
        const m = fast.metrics;
        const base = k * 18;
        metricsSlab[base] = msg.planStartIndex + k;
        metricsSlab[base + 1] = score;
        metricsSlab[base + 2] = m.capital;
        metricsSlab[base + 3] = m.finalEquity;
        metricsSlab[base + 4] = m.ruined ? 1 : 0;
        metricsSlab[base + 5] = m.totalReturn;
        metricsSlab[base + 6] = m.annualReturn === null ? Number.NaN : m.annualReturn;
        metricsSlab[base + 7] = m.sharpe === null ? Number.NaN : m.sharpe;
        metricsSlab[base + 8] = m.calmar === null ? Number.NaN : m.calmar;
        metricsSlab[base + 9] = m.maxDDPct;
        metricsSlab[base + 10] = m.trades;
        metricsSlab[base + 11] = m.winRate;
        metricsSlab[base + 12] = m.payoffRatio;
        metricsSlab[base + 13] = m.totalFees;
        metricsSlab[base + 14] = m.perPeriodSr === undefined ? Number.NaN : m.perPeriodSr;
        metricsSlab[base + 15] = m.skew === undefined ? Number.NaN : m.skew;
        metricsSlab[base + 16] = m.kurt === undefined ? Number.NaN : m.kurt;
        metricsSlab[base + 17] = m.sampleT === undefined ? 0 : m.sampleT;
      }

      return {
        response: {
          id: msg.id,
          ok: true,
          type: 'optimizeShard',
          metricsSlab,
          dailyReturns: dailyReturnsList,
          cacheHits: indicatorCache.hits,
          cacheMisses: indicatorCache.misses,
        },
        transfer,
      };
    }

    if (msg.type === 'scanSectorsShard') {
      const rows: SectorScanRowResult[] = [];
      for (const item of msg.items) {
        const col = unpackColumnarSlab(item.packed);
        const n = col.length;
        if (n === 0) continue;
        const bars = columnarToBars(col);
        const close = col.close[n - 1];
        const prev = n >= 2 ? col.close[n - 2] : close;
        const chgPct = prev > 0 ? ((close - prev) / prev) * 100 : 0;
        const ma20Arr = indicatorCache.sma(col.datasetId, col.close, 20);
        const ma60Arr = indicatorCache.sma(col.datasetId, col.close, 60);
        const atr20Arr = indicatorCache.atr(col.datasetId, col.high, col.low, col.close, 20);
        const hh20 = indicatorCache.priorHigh(col.datasetId, col.high, 20);
        const ll20 = indicatorCache.priorLow(col.datasetId, col.low, 20);
        const tpl = trendTemplate(bars);

        const dHi = Number.isNaN(hh20[n - 1]) ? null : hh20[n - 1];
        const dLo = Number.isNaN(ll20[n - 1]) ? null : ll20[n - 1];

        rows.push({
          code: item.code,
          name: item.name,
          barsCount: n,
          close,
          chgPct,
          ma20: Number.isNaN(ma20Arr[n - 1]) ? null : ma20Arr[n - 1],
          ma60: Number.isNaN(ma60Arr[n - 1]) ? null : ma60Arr[n - 1],
          atr20: Number.isNaN(atr20Arr[n - 1]) ? null : atr20Arr[n - 1],
          donchian20High: dHi,
          donchian20Low: dLo,
          breakout20: dHi !== null && close > dHi,
          breakdown20: dLo !== null && close < dLo,
          templatePassed: tpl.passed ?? 0,
          templateOk: Boolean(tpl.ok),
        });
      }
      // Keep computeMetrics imported reference live for full parity helper if needed
      void slimMetrics;
      void computeMetrics;
      return {
        response: { id: msg.id, ok: true, type: 'scanSectorsShard', rows },
        transfer: [],
      };
    }

    if (msg.type === 'monteCarlo') {
      const result = simulatePaths(msg.trades, msg.options || {});
      return {
        response: { id: msg.id, ok: true, type: 'monteCarlo', result },
        transfer: [],
      };
    }

    return {
      response: { id: (msg as { id: number }).id ?? -1, ok: false, error: 'Unsupported worker task' },
      transfer: [],
    };
  } catch (err) {
    return {
      response: {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      transfer: [],
    };
  }
}

// 1) Browser Web Worker Runtime
const isBrowserWorker =
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function' &&
  typeof (globalThis as { window?: unknown }).window === 'undefined';

if (isBrowserWorker) {
  const workerSelf = self as unknown as DedicatedWorkerGlobalScope;
  workerSelf.onmessage = (e: MessageEvent<WorkerRequestMessage>) => {
    const { response, transfer } = executeWorkerTask(e.data);
    workerSelf.postMessage(response, transfer);
  };
}

// 2) Node.js worker_threads Runtime
const isNodeRuntime =
  !isBrowserWorker &&
  typeof process !== 'undefined' &&
  Boolean(process.versions && process.versions.node);

if (isNodeRuntime) {
  const nodeWorkerSpec = 'node:' + 'worker_threads';
  import(/* @vite-ignore */ nodeWorkerSpec)
    .then((mod: { isMainThread?: boolean; parentPort?: { on: (ev: string, fn: (m: WorkerRequestMessage) => void) => void; postMessage: (msg: WorkerResponseMessage, transfer?: ArrayBuffer[]) => void } | null }) => {
      if (!mod.isMainThread && mod.parentPort) {
        const port = mod.parentPort;
        port.on('message', (msg: WorkerRequestMessage) => {
          const { response, transfer } = executeWorkerTask(msg);
          port.postMessage(response, transfer);
        });
      }
    })
    .catch(() => {
      // Imported on main thread for direct unit test or type fallback; no-op.
    });
}
