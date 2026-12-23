/**
 * ② 复盘与回测核心工作台 (web/workspaces/workbench/WorkbenchWorkspace.tsx)
 *
 * 严格兑现 PLAN_V2_COMPASS.md Phase 2 全部硬核架构约束与 8 条红线：
 *   1. A股 (T+1 · 仅做多 · 100股整手 · 涨跌停 · 佣金+印花税) 与 期货 (T+0 · 保证金 · 多空双向 · 逐日盯市强平) 物理级完全隔离；
 *   2. 手动逐根复盘 (TradingEngine) 与 规则自动回测 (BacktestEngine) 100% 共用 src/core/orders.js + src/core/backtestEngine.js；
 *   3. 三层 120fps Canvas (ChartEngine)：Layer 0 (4-Batch 蜡烛线) + Layer 1 (交互式 2N 止损走廊 0ms 手数反算 + 同轨因果连线) + Layer 2 (<0.1ms 十字准星)；
 *   4. 内置多核 Web Worker 网格寻优 (BacktestWorkerPool) + CSCV PBO 过拟合概率审计 + leakProbe 未来函数因果探针 + 盲复盘训练模式。
 */

import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { highLowPivots } from '../../../src/analysis/pivots.js';
import { supertrend } from '../../../src/analysis/supertrend.js';
import { volumeProfile } from '../../../src/analysis/volumeProfile.js';
import { TradingEngine } from '../../../src/app/tradingEngine.js';
import { BacktestEngine } from '../../../src/core/backtestEngine.js';
import { fetchBars } from '../../../src/data/sources.js';
import { ASHARE_SPEC, resolveTradeSpec } from '../../../src/markets/instrumentSpec.js';
import { roundTick, rulesFor } from '../../../src/markets/marketRules.js';
import { parseSymbol } from '../../../src/markets/symbolMeta.js';
import { blindBadge, canReveal, pickBlindSegment } from '../../../src/replay/blind.js';
import { computeMetrics } from '../../../src/report/metrics.js';
import { atr as computeAtrSeries } from '../../../src/strategy/indicators.js';
import { getStrategy, STRATEGIES } from '../../../src/strategy/library.js';
import { cscvPbo } from '../../../src/validation/cscv.js';
import { futureInvarianceProbe, rewriteBarsAfter, signalPrefixProbe } from '../../../src/validation/leakProbe.js';
import { tpeRunner } from '../../../src/report/bayesOptimizer.js';
import { RiskStressDrawerTab } from './RiskStressDrawerTab.tsx';
import {
  buildStrategyGrid,
  computeDataHash,
  loadPersistentJournal,
  recordGridAndComputeDsr,
  savePersistentJournal,
} from './trialJournalStore.ts';
import { ThreePaneShell } from '../../components/ThreePaneShell.tsx';
import { tuplesToBars, type BarRecord } from '../../engine/bridge/columnarBars.ts';
import type { ThreeSystemOverlay } from '../../engine/chart/CandleBatcher.ts';
import { ChartEngine, type CrosshairSnapshot } from '../../engine/chart/ChartEngine.ts';
import {
  computeRiskCorridorSizing,
  type CausalTradeLink,
  type ChartDrawingItem,
  type DrawingToolKind,
  type RiskCorridorState,
} from '../../engine/chart/RiskCorridor.ts';
import { getSharedWorkerPool, type OptimizeGridResponse } from '../../engine/workers/workerPool.ts';
import { navigateTo, type RouteState } from '../../router/router.ts';
import type { CockpitState } from '../../store/cockpitStore.ts';
import {
  formatCompactNumber,
  formatPrice,
  formatSignedPct,
  type AssetPrecisionKind,
} from '../../utils/format.ts';

interface BarChunkJson {
  code?: string;
  detail?: {
    code?: string;
    name?: string;
    close?: number;
    chgPct?: number;
    triggerPrice?: number;
    stopPrice?: number;
    pLine?: { proj?: number; distPct?: number; exited?: boolean };
    box20?: [number, number];
    keyLevels?: Array<{ type: string; price: number; label: string }>;
    sysVerdict?: string;
  };
  bars?: Array<[string, number, number, number, number, number?]>;
}

interface EtfBarsJson {
  etfBars?: Record<string, Array<[string, number, number, number, number, number?]>>;
}

interface MarketBundleJson {
  indices?: Record<
    string,
    {
      name?: string;
      bars?: Array<[string, number, number, number, number, number?]>;
    }
  >;
}

interface BlindSessionState {
  pick: unknown;
  bars: BarRecord[];
  startIdx: number;
  endIdx: number;
  revealIdx: number;
  seed: number;
  rangeLen: number;
  label: string;
}

interface LeakAuditSummary {
  strategyId: string;
  prefixOk: boolean;
  prefixChecked: number;
  prefixNote: string;
  futureOk: boolean;
  futureNote: string;
}

type PeriodKind = 'daily' | 'weekly' | '60m';
type AdjustKind = 'qfq' | 'hfq' | 'none';
type DrawerTabKind = 'compare' | 'trades' | 'optimizer' | 'audit' | 'risk';

const ASHARE_QUICK_PRESETS = [
  { code: '588000', name: '科创50ETF', tag: 'ETF · 3位小数 · 免印花税' },
  { code: '159915', name: '创业板ETF', tag: 'ETF · 3位小数 · ±20%' },
  { code: '510300', name: '沪深300ETF', tag: '宽基ETF · 3位小数' },
  { code: '603191', name: '望变电气', tag: '沪市主板 · ±10%' },
  { code: '688111', name: '金山办公', tag: '科创板 · ±20%' },
  { code: '600519', name: '贵州茅台', tag: '沪市主板 · 100股整手' },
];

const FUTURES_QUICK_PRESETS = [
  { sym: 'RB0', name: '螺纹钢连续', exchange: 'SHFE', mult: 10, tick: 1, fallbackClose: 3156 },
  { sym: 'AU0', name: '沪金连续', exchange: 'SHFE', mult: 1000, tick: 0.02, fallbackClose: 798.24 },
  { sym: 'AG0', name: '沪银连续', exchange: 'SHFE', mult: 15, tick: 1, fallbackClose: 8142 },
  { sym: 'CU0', name: '沪铜连续', exchange: 'SHFE', mult: 5, tick: 10, fallbackClose: 75820 },
  { sym: 'SC0', name: '原油连续', exchange: 'INE', mult: 1000, tick: 0.1, fallbackClose: 541.6 },
  { sym: 'M0', name: '豆粕连续', exchange: 'DCE', mult: 10, tick: 1, fallbackClose: 2896 },
  { sym: 'I0', name: '铁矿石连续', exchange: 'DCE', mult: 100, tick: 0.5, fallbackClose: 768.5 },
  { sym: 'TA0', name: 'PTA连续', exchange: 'CZCE', mult: 5, tick: 2, fallbackClose: 4862 },
];

const staticFetchCache = new Map<string, unknown>();

async function fetchStaticJson<T>(url: string): Promise<T | null> {
  if (staticFetchCache.has(url)) return staticFetchCache.get(url) as T;
  if (typeof fetch !== 'function') return null;
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return null;
    const data = (await res.json()) as T;
    staticFetchCache.set(url, data);
    return data;
  } catch {
    return null;
  }
}

function isFuturesCode(raw = ''): boolean {
  const clean = raw.trim().toUpperCase();
  if (!clean || clean === 'COMM_FUT') return false;
  if (/^(?:SH|SZ|BJ)?\d{6}$/i.test(clean)) return false;
  return /^[A-Z]{1,3}\d{0,4}$/.test(clean);
}

function inferAssetKind(code: string, isFutures: boolean): AssetPrecisionKind {
  if (isFutures) return 'futures';
  if (/^(?:sh|sz)?(?:51|56|58|159)\d{3,4}$/i.test(code)) return 'etf';
  if (/^(?:88|sh000|sz399|comm_fut)/i.test(code)) return 'index';
  return 'ashare';
}

/**
 * 当离线或静态环境中目标品种不在本地分片内时，基于真实市场基准序列 (comm_fut / sh000001) 的真实日度收益率比值，
 * 按目标品种最新收盘价与最小变动价位 (tick) 生成确定性离线基准序列（零随机数）。
 */
function scaleAnchorBarsToPrice(
  anchorBars: readonly BarRecord[],
  targetClose: number,
  tick: number,
): BarRecord[] {
  if (!anchorBars.length) return [];
  const lastClose = anchorBars[anchorBars.length - 1].close || 1;
  const ratio = targetClose > 0 && lastClose > 0 ? targetClose / lastClose : 1;
  return anchorBars.map((b) => {
    const o = roundTick(b.open * ratio, tick);
    const c = roundTick(b.close * ratio, tick);
    const h = roundTick(Math.max(o, c, b.high * ratio), tick);
    const l = roundTick(Math.min(o, c, b.low * ratio), tick);
    return {
      date: b.date,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: Math.max(100, Math.round((b.volume || 12000) * 1.2)),
    };
  });
}

function PctText({ pct }: { pct: number | null | undefined }): VNode {
  const f = formatSignedPct(pct);
  const cls = f.dir === 'up' ? 'tone-up' : f.dir === 'down' ? 'tone-down' : 'tone-flat';
  return <span class={`tabular-nums ${cls}`}>{f.text}</span>;
}

export function WorkbenchWorkspace({
  route,
  store,
}: {
  route: RouteState;
  store: CockpitState;
}): VNode {
  const isFutures = route.market === 'futures';
  const rawQuerySym = (route.query.symbol || '').trim();
  const defaultSymbol = isFutures
    ? isFuturesCode(rawQuerySym)
      ? rawQuerySym.toUpperCase()
      : 'RB0'
    : rawQuerySym && !isFuturesCode(rawQuerySym)
      ? rawQuerySym
      : '588000';

  const [symbol, setSymbol] = useState<string>(defaultSymbol);
  const [symbolInput, setSymbolInput] = useState<string>(defaultSymbol);
  const [period, setPeriod] = useState<PeriodKind>('daily');
  const [adjust, setAdjust] = useState<AdjustKind>('qfq');
  const [bars, setBars] = useState<BarRecord[]>([]);
  const [symbolName, setSymbolName] = useState<string>(defaultSymbol);
  const [dataSourceLabel, setDataSourceLabel] = useState<string>('本地静态分片');
  const [loadingBars, setLoadingBars] = useState<boolean>(false);
  const [threeSysOverlay, setThreeSysOverlay] = useState<ThreeSystemOverlay | null>(null);

  // Chart tools & overlays
  const [activeTool, setActiveTool] = useState<DrawingToolKind>('cursor');
  const [logScale, setLogScale] = useState<boolean>(true);
  const [magnetSnap, setMagnetSnap] = useState<boolean>(true);
  const [showMA, setShowMA] = useState<boolean>(true);
  const [showMA60, setShowMA60] = useState<boolean>(true);
  const [showVP, setShowVP] = useState<boolean>(false);
  const [showSupertrend, setShowSupertrend] = useState<boolean>(false);
  const [showPivots, setShowPivots] = useState<boolean>(false);
  const [showStrategyLinks, setShowStrategyLinks] = useState<boolean>(true);
  const [corridorEnabled, setCorridorEnabled] = useState<boolean>(true);
  const [drawings, setDrawings] = useState<ChartDrawingItem[]>([]);
  const [crosshair, setCrosshair] = useState<CrosshairSnapshot | null>(null);

  // Replay & Blind training state
  const [replayCursor, setReplayCursor] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playSpeedMs, setPlaySpeedMs] = useState<number>(420);
  const [blindSession, setBlindSession] = useState<BlindSessionState | null>(null);

  // Strictly isolated TradingEngine instances per market (Red Line #1 & #2)
  const ashareEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'ashare' }));
  const futuresEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'futures' }));
  const [engineRev, setEngineRev] = useState<number>(0);
  const [orderNotice, setOrderNotice] = useState<string>('');

  // Order & 2N Risk Corridor parameters (separate defaults, zero cross-market pollution)
  const [accountCapital, setAccountCapital] = useState<number>(200000);
  const [riskPct, setRiskPct] = useState<number>(0.01);
  const [orderDir, setOrderDir] = useState<'long' | 'short'>('long');
  const [entryPrice, setEntryPrice] = useState<number>(0);
  const [stopPrice, setStopPrice] = useState<number>(0);
  const [targetPrice, setTargetPrice] = useState<number>(0);
  const [customLots, setCustomLots] = useState<number | null>(null);

  // Strategy & Multi-Core Worker Optimizer / CSCV / leakProbe
  const [strategyId, setStrategyId] = useState<string>('maCross');
  const [drawerOpen, setDrawerOpen] = useState<boolean>(true);
  const [drawerTab, setDrawerTab] = useState<DrawerTabKind>('compare');
  const [optimizing, setOptimizing] = useState<boolean>(false);
  const [optProgress, setOptProgress] = useState<string>('');
  const [optResult, setOptResult] = useState<OptimizeGridResponse | null>(null);
  const [pboSummary, setPboSummary] = useState<{
    pbo: number | null;
    partitions?: number;
    note?: string;
    effectiveTrials?: number;
    rawTrials?: number;
    dsr?: number | null;
    minTrl?: number | null;
  } | null>(null);
  const [useTpeSearch, setUseTpeSearch] = useState<boolean>(false);
  const [leakAudit, setLeakAudit] = useState<LeakAuditSummary | null>(null);

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartEngineRef = useRef<ChartEngine | null>(null);

  // Sync URL symbol changes
  useEffect(() => {
    const nextSym = isFutures
      ? isFuturesCode(rawQuerySym)
        ? rawQuerySym.toUpperCase()
        : 'RB0'
      : rawQuerySym && !isFuturesCode(rawQuerySym)
        ? rawQuerySym
        : '588000';
    setSymbol(nextSym);
    setSymbolInput(nextSym);
    setBlindSession(null);
    setIsPlaying(false);
    if (!isFutures) {
      setOrderDir('long');
    }
  }, [isFutures, rawQuerySym]);

  // Resolve contract/market specification from shared src/markets/instrumentSpec.js
  const tradeSpecInfo = useMemo(() => {
    const resolved = resolveTradeSpec(symbol);
    if (resolved.ok && resolved.spec) {
      // Allow replay training on index symbols by marking tradable in sandbox while keeping warning visible
      const spec = {
        ...resolved.spec,
        market: isFutures ? 'futures' : 'ashare',
        tradable: true,
      };
      return { spec, warning: resolved.warning || null, parsed: resolved.parsed };
    }
    if (isFutures) {
      const preset = FUTURES_QUICK_PRESETS.find((p) => p.sym === symbol) || FUTURES_QUICK_PRESETS[0];
      return {
        spec: {
          name: preset.name,
          market: 'futures',
          multiplier: preset.mult,
          tick: preset.tick,
          marginRate: 0.1,
          fee: { mode: 'rate', value: 0.0001 },
          closeTodayFee: { mode: 'rate', value: 0.0001 },
          allowShortByDefault: true,
          tPlus1: false,
          tradable: true,
        },
        warning: null,
        parsed: null,
      };
    }
    const isEtf = /^(?:51|56|58|159)\d{3,4}$/i.test(symbol);
    return {
      spec: {
        ...ASHARE_SPEC,
        name: symbol,
        market: 'ashare',
        tick: isEtf ? 0.001 : 0.01,
        limitPct: /^(?:68|30|588|159)\d{3,4}$/.test(symbol) ? 0.2 : 0.1,
        stampTax: isEtf ? null : ASHARE_SPEC.stampTax,
        tradable: true,
      },
      warning: null,
      parsed: null,
    };
  }, [symbol, isFutures]);

  const activeEngine = isFutures ? futuresEngineRef.current : ashareEngineRef.current;
  const assetKind = inferAssetKind(symbol, isFutures);
  const specTick = Number(tradeSpecInfo.spec.tick) || (assetKind === 'etf' ? 0.001 : isFutures ? 1 : 0.01);

  // Reset & configure active market's TradingEngine when symbol/spec/capital changes
  useEffect(() => {
    activeEngine.useSpec(tradeSpecInfo.spec);
    activeEngine.reset(accountCapital);
    setOrderNotice('');
    setOptResult(null);
    setPboSummary(null);
    setLeakAudit(null);
    setEngineRev((r) => r + 1);
  }, [activeEngine, tradeSpecInfo.spec, accountCapital]);

  // Load K-line bars (Static Shards Instant First + Live 3-Tier Fallback)
  const loadSymbolBars = async (forceLive = false): Promise<void> => {
    setLoadingBars(true);
    try {
      const snap = store.portalSnapshot;
      const idxData = store.sectorsIndex;

      if (!forceLive && period === 'daily') {
        if (!isFutures && !isFuturesCode(symbol)) {
          // 1) Check bars_chunks/{code}.json ONLY when symbol belongs to sectors_index (zero 404s on static hosts!)
          const hasStaticBarChunk = Boolean(
            idxData &&
              (idxData.sectors.some((s) => s.code === symbol) ||
                idxData.stockPool.some((s) => s.code === symbol)),
          );
          const chunk = hasStaticBarChunk
            ? await fetchStaticJson<BarChunkJson>(`./observatory/data/bars_chunks/${symbol}.json`)
            : null;
          if (chunk?.bars && chunk.bars.length >= 5) {
            const loaded = tuplesToBars(chunk.bars);
            setBars(loaded);
            setSymbolName(chunk.detail?.name || idxData?.stockPool.find((s) => s.code === symbol)?.name || symbol);
            setDataSourceLabel(`静态分片 bars_chunks/${symbol}.json`);
            setThreeSysOverlay({
              pLine: chunk.detail?.pLine?.proj
                ? { proj: chunk.detail.pLine.proj, exited: chunk.detail.pLine.exited, label: '1.0对数高压线' }
                : undefined,
              box20: chunk.detail?.box20,
              keyLevels: chunk.detail?.keyLevels,
            });
            setLoadingBars(false);
            return;
          }

          // 2) Check arena_etf_bars.json
          const etfJson = await fetchStaticJson<EtfBarsJson>('./observatory/data/arena_etf_bars.json');
          const etfTuples = etfJson?.etfBars?.[symbol];
          if (etfTuples && etfTuples.length >= 5) {
            const loaded = tuplesToBars(etfTuples);
            const preset = ASHARE_QUICK_PRESETS.find((p) => p.code === symbol);
            setBars(loaded);
            setSymbolName(preset?.name || symbol);
            setDataSourceLabel('静态场内 ETF 库 (arena_etf_bars.json)');
            setThreeSysOverlay(null);
            setLoadingBars(false);
            return;
          }

          // 3) Check market_bundle.json
          const mktJson = await fetchStaticJson<MarketBundleJson>('./observatory/data/market_bundle.json');
          const idxEntry = mktJson?.indices?.[symbol];
          if (idxEntry?.bars && idxEntry.bars.length >= 5) {
            setBars(tuplesToBars(idxEntry.bars));
            setSymbolName(idxEntry.name || symbol);
            setDataSourceLabel('静态指数包 (market_bundle.json)');
            setThreeSysOverlay(
              symbol === '883421' && idxData?.broadGate
                ? {
                    pLine: {
                      proj: idxData.broadGate.pLineProj,
                      exited: !idxData.broadGate.underPressure,
                      label: '全A高压线',
                    },
                  }
                : null,
            );
            setLoadingBars(false);
            return;
          }
        }
      }

      // Live 3-Tier fetchBars (Local proxy -> Eastmoney -> Tencent ifzq / Sina JSONP)
      const parsed = parseSymbol(symbol);
      if (parsed.ok) {
        const live = await fetchBars({
          market: isFutures ? 'futures' : 'ashare',
          symbol,
          secid: parsed.secid,
          sinaSymbol: (parsed as { sinaCode?: string }).sinaCode || null,
          period,
          adjust: isFutures ? 'none' : adjust,
          withSettlement: isFutures && period === 'daily',
        });
        if (live.ok && Array.isArray(live.bars) && live.bars.length >= 5) {
          setBars(live.bars as BarRecord[]);
          setSymbolName(live.name || (parsed as { name?: string }).name || symbol);
          setDataSourceLabel(`实时直连 (${live.source})`);
          setThreeSysOverlay(null);
          setLoadingBars(false);
          return;
        }
      }

      // Offline deterministic anchor fallback (never blank on airgapped static preview!)
      const mktJson = await fetchStaticJson<MarketBundleJson>('./observatory/data/market_bundle.json');
      const anchorKey = isFutures ? 'comm_fut' : 'sh000001';
      const anchorTuples =
        mktJson?.indices?.[anchorKey]?.bars ||
        snap?.replayReal?.[anchorKey]?.map((b) => [b[0], b[1], b[2], b[3], b[4], 15000] as [string, number, number, number, number, number?]) ||
        [];
      const anchorBars = tuplesToBars(anchorTuples);
      if (isFutures) {
        const liveSnap = snap?.futuresSnap?.find((f) => f.sym === symbol);
        const preset = FUTURES_QUICK_PRESETS.find((p) => p.sym === symbol);
        const refClose = liveSnap?.close || preset?.fallbackClose || 3200;
        setBars(scaleAnchorBarsToPrice(anchorBars, refClose, specTick));
        setSymbolName(liveSnap?.name || preset?.name || tradeSpecInfo.spec.name || symbol);
        setDataSourceLabel('静态商品基准对齐序列 (离线可用)');
      } else {
        const preset = ASHARE_QUICK_PRESETS.find((p) => p.code === symbol);
        const refClose = symbol === '510300' ? 3.948 : symbol === '600519' ? 1528.0 : 24.6;
        setBars(scaleAnchorBarsToPrice(anchorBars, refClose, specTick));
        setSymbolName(preset?.name || symbol);
        setDataSourceLabel('静态大盘基准对齐序列 (离线可用)');
      }
      setThreeSysOverlay(null);
    } finally {
      setLoadingBars(false);
    }
  };

  useEffect(() => {
    void loadSymbolBars(false);
  }, [symbol, isFutures, period, adjust]);

  // Active series (normal bars vs blind-training sliced segment where future bars physically do not exist)
  const activeSeries = blindSession ? blindSession.bars : bars;

  // Position replay cursor when activeSeries or ?date= changes
  useEffect(() => {
    if (!activeSeries.length) {
      setReplayCursor(0);
      return;
    }
    if (blindSession) {
      setReplayCursor(Math.min(activeSeries.length, Math.max(25, Math.floor(activeSeries.length * 0.35))));
      return;
    }
    const targetDate = route.query.date;
    if (targetDate) {
      const idx = activeSeries.findIndex((b) => b.date.slice(0, 10) >= targetDate);
      if (idx >= 5) {
        setReplayCursor(idx + 1);
        return;
      }
    }
    setReplayCursor(activeSeries.length);
  }, [activeSeries, blindSession, route.query.date]);

  const effectiveCursor = Math.max(1, Math.min(activeSeries.length, replayCursor || activeSeries.length));
  const currentBar = activeSeries[effectiveCursor - 1] || null;
  const prevBar = effectiveCursor >= 2 ? activeSeries[effectiveCursor - 2] : null;

  // Keep TradingEngine bar context updated for T+1 & price-limit checks
  useEffect(() => {
    if (currentBar) {
      activeEngine.setBarContext(currentBar, prevBar, prevBar?.close ?? null);
    }
  }, [activeEngine, currentBar, prevBar]);

  // Precompute causal ATR20 up to effectiveCursor & update default 2N Risk Corridor on symbol/bar reset
  const visibleBarsSlice = useMemo(
    () => activeSeries.slice(0, effectiveCursor),
    [activeSeries, effectiveCursor],
  );

  const currentAtr20 = useMemo(() => {
    if (visibleBarsSlice.length < 5) return (currentBar?.close || 10) * 0.02;
    const atrArr = computeAtrSeries(visibleBarsSlice, Math.min(20, visibleBarsSlice.length - 1));
    const lastAtr = atrArr[atrArr.length - 1];
    return typeof lastAtr === 'number' && lastAtr > 0 ? lastAtr : (currentBar?.close || 10) * 0.02;
  }, [visibleBarsSlice, currentBar]);

  useEffect(() => {
    if (!currentBar) return;
    const px = roundTick(currentBar.close, specTick);
    const twoN = Math.max(specTick * 2, currentAtr20 * 2);
    const dir = isFutures ? orderDir : 'long';
    const nextStop =
      dir === 'long'
        ? roundTick(Math.max(specTick, px - twoN), specTick)
        : roundTick(px + twoN, specTick);
    const nextTarget =
      dir === 'long'
        ? roundTick(px + twoN * 2, specTick)
        : roundTick(Math.max(specTick, px - twoN * 2), specTick);
    setEntryPrice(px);
    setStopPrice(nextStop);
    setTargetPrice(nextTarget);
    setCustomLots(null);
  }, [symbol, isFutures, activeSeries.length]);

  const currentEquity = currentBar ? activeEngine.getTotalEquity(currentBar.close) : activeEngine.cash;

  const corridorState: RiskCorridorState | null = useMemo(() => {
    if (!currentBar) return null;
    return {
      enabled: corridorEnabled,
      market: isFutures ? 'futures' : 'ashare',
      symbol,
      direction: isFutures ? orderDir : 'long',
      entryPrice: entryPrice || currentBar.close,
      stopPrice: stopPrice || currentBar.close * 0.95,
      targetPrice: targetPrice || currentBar.close * 1.1,
      equity: Math.max(1000, currentEquity),
      riskPct,
      atr20: currentAtr20,
      multiplier: isFutures ? Number(tradeSpecInfo.spec.multiplier) || 10 : 100,
      tick: specTick,
      marginRate: isFutures ? Number(tradeSpecInfo.spec.marginRate) || 0.1 : 1.0,
      limitPct: !isFutures ? Number(tradeSpecInfo.spec.limitPct) || 0.1 : null,
      prevClose: prevBar?.close ?? null,
    };
  }, [
    corridorEnabled,
    isFutures,
    symbol,
    orderDir,
    entryPrice,
    stopPrice,
    targetPrice,
    currentEquity,
    riskPct,
    currentAtr20,
    tradeSpecInfo.spec,
    specTick,
    prevBar,
    currentBar,
    engineRev,
  ]);

  const corridorSizing = useMemo(
    () => (corridorState ? computeRiskCorridorSizing(corridorState) : null),
    [corridorState],
  );

  // Run shared BacktestEngine on visibleBarsSlice for same-track Strategy vs Manual comparison
  const strategyBacktest = useMemo(() => {
    if (visibleBarsSlice.length < 15) return null;
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const params = {
      ...(strat.params || {}),
      ...(isFutures ? {} : { bothWays: false }),
    };
    const signals = strat.signals(visibleBarsSlice, params);
    const engine = new BacktestEngine(visibleBarsSlice, tradeSpecInfo.spec, {
      initialCapital: accountCapital,
      rules: rulesFor(tradeSpecInfo.spec),
    });
    const runRes = engine.run(signals);
    const metrics = computeMetrics({
      equityCurve: runRes.equityCurve,
      trades: runRes.trades,
      capital: runRes.capital,
    });
    return { strat, params, runRes, metrics };
  }, [visibleBarsSlice, strategyId, isFutures, tradeSpecInfo.spec, accountCapital]);

  // Build same-track CausalTradeLink[] combining Manual trades & Rule Strategy trades
  const causalTrades: CausalTradeLink[] = useMemo(() => {
    const out: CausalTradeLink[] = [];
    for (const tr of activeEngine.tradesHistory) {
      out.push({
        source: 'manual',
        direction: tr.direction === 'short' ? 'short' : 'long',
        entryIdx: tr.entryIndex,
        entryPrice: tr.entryPrice,
        exitIdx: tr.exitIndex,
        exitPrice: tr.exitPrice,
        lots: tr.lots,
        netPnL: tr.netPnL,
        tag: tr.exitTag,
      });
    }
    if (showStrategyLinks && strategyBacktest) {
      for (const st of strategyBacktest.runRes.trades) {
        out.push({
          source: 'strategy',
          direction: st.dir === -1 ? 'short' : 'long',
          entryIdx: st.entryIdx,
          entryPrice: st.entryPrice,
          exitIdx: st.exitIdx,
          exitPrice: st.exitPrice,
          lots: st.lots,
          netPnL: st.netPnL,
          tag: st.reason,
        });
      }
    }
    return out;
  }, [activeEngine.tradesHistory, engineRev, showStrategyLinks, strategyBacktest]);

  // Optional causal technical analysis overlays on visibleBarsSlice
  const vpOverlay = useMemo(() => {
    if (!showVP || visibleBarsSlice.length < 10) return null;
    const vp = volumeProfile(visibleBarsSlice.slice(-160), { bins: 36, tick: specTick });
    if (!vp) return null;
    return {
      bins: vp.bins,
      pocPrice: vp.poc.price,
      vah: vp.vah,
      val: vp.val,
    };
  }, [showVP, visibleBarsSlice, specTick]);

  const stOverlay = useMemo(() => {
    if (!showSupertrend || visibleBarsSlice.length < 15) return null;
    const raw = supertrend(visibleBarsSlice, { period: 10, multiplier: 3 });
    const padded = new Array(activeSeries.length).fill(null);
    for (let i = 0; i < raw.length; i++) {
      padded[i] = raw[i] ? { value: raw[i].value, trend: raw[i].trend as 1 | -1 } : null;
    }
    return padded;
  }, [showSupertrend, visibleBarsSlice, activeSeries.length]);

  const pivotsOverlay = useMemo(() => {
    if (!showPivots || visibleBarsSlice.length < 15) return null;
    return highLowPivots(visibleBarsSlice, { left: 5, right: 5 }).slice(0, 6);
  }, [showPivots, visibleBarsSlice]);

  // Mount 3-Layer ChartEngine once
  useEffect(() => {
    const host = chartHostRef.current;
    if (!host) return;
    const engine = new ChartEngine({
      theme: store.theme,
      upDownMode: store.upDownMode,
      logScale,
      magnetSnap,
      activeTool,
      symbol,
      onCorridorChange: (next) => {
        setEntryPrice(roundTick(next.entryPrice, specTick));
        setStopPrice(roundTick(next.stopPrice, specTick));
        setTargetPrice(roundTick(next.targetPrice, specTick));
      },
      onCrosshairChange: (snap) => setCrosshair(snap),
      onDrawingsChange: (nextDrawings) => setDrawings(nextDrawings),
    });
    engine.mount(host);
    chartEngineRef.current = engine;
    return () => {
      engine.unmount();
      chartEngineRef.current = null;
    };
  }, []);

  // Push series data into ChartEngine
  useEffect(() => {
    const ce = chartEngineRef.current;
    if (!ce) return;
    ce.setData(activeSeries, {
      visibleEndIdx: effectiveCursor,
      visibleBars: Math.min(140, Math.max(30, effectiveCursor)),
      resetScroll: true,
    });
  }, [activeSeries]);

  // Sync replay cursor without resetting zoom
  useEffect(() => {
    chartEngineRef.current?.setReplayCursor(effectiveCursor, false);
  }, [effectiveCursor]);

  // Sync ChartEngine visual config, 2N Risk Corridor & Causal Trade Links
  useEffect(() => {
    chartEngineRef.current?.applyConfig({
      theme: store.theme,
      upDownMode: store.upDownMode,
      logScale,
      magnetSnap,
      activeTool,
      symbol,
      corridor: corridorState,
      causalTrades,
      drawings,
      layer0Options: {
        symbol,
        showMA,
        showMA60,
        volumeProfile: vpOverlay,
        supertrend: stOverlay,
        pivots: pivotsOverlay,
        threeSystem: blindSession ? null : threeSysOverlay,
      },
    });
  }, [
    store.theme,
    store.upDownMode,
    logScale,
    magnetSnap,
    activeTool,
    symbol,
    corridorState,
    causalTrades,
    drawings,
    showMA,
    showMA60,
    vpOverlay,
    stOverlay,
    pivotsOverlay,
    threeSysOverlay,
    blindSession,
  ]);

  // Step forward 1 bar with full shared TradingEngine + orders.js lifecycle!
  const stepForwardOneBar = (): void => {
    if (effectiveCursor >= activeSeries.length) {
      setIsPlaying(false);
      return;
    }
    const nextCursor = effectiveCursor + 1;
    const nextIdx = nextCursor - 1;
    const nextBar = activeSeries[nextIdx];
    const prev = nextIdx > 0 ? activeSeries[nextIdx - 1] : null;
    const notes: string[] = [];

    activeEngine.setBarContext(nextBar, prev, prev?.close ?? null);
    const liq = activeEngine.liquidateAtOpen(nextBar, nextIdx);
    if (liq?.message) notes.push(liq.message);

    const resolvedPending = activeEngine.resolvePendingExit(nextBar, nextIdx);
    if (resolvedPending) {
      notes.push(`隔日开盘成交待平仓单：${resolvedPending.lots} 手 @ ${formatPrice(resolvedPending.exitPrice, symbol, assetKind, specTick)}`);
    }

    const cond = activeEngine.evaluateConditional(nextBar, nextIdx);
    if (cond.closed?.length) {
      const c0 = cond.closed[0];
      notes.push(`触发条件单 (${c0.exitTag || c0.exitReason})：平仓 @ ${formatPrice(c0.exitPrice, symbol, assetKind, specTick)}`);
    }
    if (cond.deferred?.message) {
      notes.push(cond.deferred.message);
    }

    const marginEvt = activeEngine.queueMarginExtreme(nextBar, nextIdx);
    if (marginEvt?.message) notes.push(marginEvt.message);

    if (notes.length > 0) {
      setOrderNotice(notes.join(' ｜ '));
    }
    setReplayCursor(nextCursor);
    setEngineRev((r) => r + 1);
  };

  // Autoplay timer
  useEffect(() => {
    if (!isPlaying) return;
    if (effectiveCursor >= activeSeries.length) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      stepForwardOneBar();
    }, playSpeedMs);
    return () => window.clearTimeout(timer);
  }, [isPlaying, effectiveCursor, activeSeries.length, playSpeedMs]);

  // Start Blind Replay Training (src/replay/blind.js)
  const startBlindTraining = (): void => {
    if (bars.length < 50) {
      setOrderNotice('当前历史 K 线不足 50 根，无法抽取盲复盘区间');
      return;
    }
    const rangeLen = Math.min(110, Math.max(45, Math.floor(bars.length * 0.6)));
    const picked = pickBlindSegment(
      [{ name: `${symbolName} (${symbol})`, symbol: { symbol }, bars }],
      { rangeLen, seed: Date.now() },
    ) as BlindSessionState | null;
    if (!picked) return;
    activeEngine.reset(accountCapital);
    setBlindSession(picked);
    setIsPlaying(false);
    setOrderNotice('🎲 已进入盲复盘训练：后续 K 线已从内存物理截断，推进至最后一根自动揭晓答案');
    setEngineRev((r) => r + 1);
  };

  // Multi-Core Web Worker Parameter Grid Optimization + CSCV PBO
  const handleRunWorkerOptimizer = async (): Promise<void> => {
    if (visibleBarsSlice.length < 40 || optimizing) return;
    setOptimizing(true);
    setDrawerOpen(true);
    setDrawerTab('optimizer');
    setOptProgress('正在分发 Float64Array 列式内存至多核 Worker...');
    try {
      const pool = getSharedWorkerPool();
      const grids = buildStrategyGrid(strategyId);
      const res = await pool.optimizeGrid({
        bars: visibleBarsSlice,
        spec: tradeSpecInfo.spec,
        strategyId,
        baseParams: isFutures ? { bothWays: true } : { bothWays: false },
        grids,
        objective: 'sharpe',
        useMarketRules: true,
        captureReturnsForCscv: true,
        onProgress: (done, total) => setOptProgress(`多核寻优进度 ${done} / ${total}`),
      });
      setOptResult(res);

      // Persist trials in localStorage trialJournal & compute DSR / MinTRL across full grid
      const dataHash = computeDataHash(
        symbol,
        period,
        String(visibleBarsSlice[0]?.date || ''),
        String(visibleBarsSlice[visibleBarsSlice.length - 1]?.date || ''),
      );
      const journal = loadPersistentJournal(typeof localStorage !== 'undefined' ? localStorage : null);
      const dsrStats = recordGridAndComputeDsr({
        journal,
        dataHash,
        strategyId,
        objective: 'sharpe',
        rows: res.rows,
      });
      savePersistentJournal(typeof localStorage !== 'undefined' ? localStorage : null, journal);

      // Compute Purged & Embargoed CSCV Overfitting Probability (PBO) across ALL valid rows (no Top-24 prefilter)
      const allWithRets = res.rows.filter((r) => r.dailyReturns && r.dailyReturns.length >= 32);
      if (allWithRets.length >= 4) {
        const len = allWithRets[0].dailyReturns!.length;
        const blocks = len >= 160 ? 8 : 4;
        const minBlockLen = Math.max(6, Math.floor(len / (blocks * 2)));
        const pbo = cscvPbo(
          allWithRets.map((r) => Array.from(r.dailyReturns!)),
          { blocks, minBlockLen, maxPartitions: 70, purgeBars: 2, embargoBars: 5 },
        );
        setPboSummary({
          pbo: pbo.pbo,
          partitions: pbo.partitions,
          note: pbo.reason || `净化 CSCV (p=2,e=5) ${pbo.blocks} 分块 × ${pbo.partitions} 组合`,
          effectiveTrials: dsrStats.effectiveTrials,
          rawTrials: dsrStats.rawTrials,
          dsr: dsrStats.dsr,
          minTrl: dsrStats.minTrl,
        });
      } else {
        setPboSummary({
          pbo: null,
          note: '样本长度较短，跳过 CSCV 分块秩检验',
          effectiveTrials: dsrStats.effectiveTrials,
          rawTrials: dsrStats.rawTrials,
          dsr: dsrStats.dsr,
          minTrl: dsrStats.minTrl,
        });
      }
    } catch (err) {
      setOptProgress(`寻优异常：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOptimizing(false);
    }
  };

  // Run leakProbe (signalPrefixProbe + futureInvarianceProbe)
  const handleRunLeakProbe = (): void => {
    if (visibleBarsSlice.length < 30) return;
    setDrawerOpen(true);
    setDrawerTab('audit');
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const params = { ...(strat.params || {}), ...(isFutures ? {} : { bothWays: false }) };
    const prefix = signalPrefixProbe(strat, visibleBarsSlice, params, { count: 20 });
    const cutIdx = Math.floor(visibleBarsSlice.length * 0.6);
    const cutDate = String(visibleBarsSlice[cutIdx].date).slice(0, 10);
    const mutated = rewriteBarsAfter(visibleBarsSlice, cutDate, { seed: 99 });
    const runFn = (inputBars: BarRecord[]) => {
      const sigs = strat.signals(inputBars, params);
      return new BacktestEngine(inputBars, tradeSpecInfo.spec, {
        capital: accountCapital,
        rules: rulesFor(tradeSpecInfo.spec),
      }).run(sigs);
    };
    const inv = futureInvarianceProbe({
      run: runFn,
      base: visibleBarsSlice,
      mutated,
      cutDate,
    });
    setLeakAudit({
      strategyId: strat.id,
      prefixOk: Boolean(prefix.ok),
      prefixChecked: prefix.checked,
      prefixNote: prefix.note,
      futureOk: Boolean(inv.ok),
      futureNote: inv.note,
    });
  };

  // Order Execution Helpers (calling shared TradingEngine + orders.js)
  const effectiveLots = Math.max(1, customLots ?? corridorSizing?.suggestedLots ?? 1);

  const execOpenOrder = (dir: 'long' | 'short'): void => {
    if (!currentBar) return;
    try {
      const fillPx = roundTick(currentBar.close, specTick);
      const res =
        dir === 'long'
          ? activeEngine.openLong(symbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1)
          : activeEngine.openShort(symbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1);
      // Automatically attach 2N stop & target bracket via shared orders.js makeBracket!
      if (corridorEnabled && stopPrice > 0) {
        const validBracket = dir === 'long' ? stopPrice < fillPx : stopPrice > fillPx;
        if (validBracket) {
          activeEngine.attachConditional({
            stopPrice,
            targetPrice:
              (dir === 'long' && targetPrice > fillPx) || (dir === 'short' && targetPrice < fillPx)
                ? targetPrice
                : undefined,
          });
        }
      }
      setOrderNotice(res.message);
      setEngineRev((r) => r + 1);
    } catch (err) {
      setOrderNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const execAddPosition = (): void => {
    if (!currentBar) return;
    const addLots = Math.max(1, Math.floor(effectiveLots * 0.5));
    const res = activeEngine.addToPosition(
      symbol,
      roundTick(currentBar.close, specTick),
      addLots,
      currentBar.date,
      effectiveCursor - 1,
    );
    setOrderNotice(res.message);
    setEngineRev((r) => r + 1);
  };

  const execClosePosition = (): void => {
    if (!currentBar) return;
    const res = activeEngine.requestExit(
      roundTick(currentBar.close, specTick),
      currentBar.date,
      effectiveCursor - 1,
      'manual',
      '手动平仓',
    );
    setOrderNotice(
      res.deferred
        ? res.message
        : res.trade
          ? `已平仓 ${res.trade.lots} 手 @ ${formatPrice(res.trade.exitPrice, symbol, assetKind, specTick)}，净盈亏 ¥${formatCompactNumber(res.trade.netPnL, 2)}`
          : res.message || '平仓已提交',
    );
    setEngineRev((r) => r + 1);
  };

  const execAttachBracket = (): void => {
    const res = activeEngine.attachConditional({
      stopPrice: stopPrice > 0 ? stopPrice : undefined,
      targetPrice: targetPrice > 0 ? targetPrice : undefined,
    });
    setOrderNotice(res.message);
    setEngineRev((r) => r + 1);
  };

  const execUndo = (): void => {
    const ok = activeEngine.undo();
    setOrderNotice(ok ? '已撤销上一步交易委托' : '无可撤销记录');
    setEngineRev((r) => r + 1);
  };

  // Blind badge mask check
  const blindInfo = blindSession ? blindBadge(blindSession, effectiveCursor) : null;
  const identityMasked = Boolean(blindSession && !canReveal(blindSession, effectiveCursor));
  const displayTitle = identityMasked
    ? `${blindInfo?.symbolText} (${blindInfo?.dateText})`
    : `${symbolName} (${symbol})`;

  const manualStats = activeEngine.getComprehensiveStatistics(
    currentBar?.close || 0,
    effectiveCursor,
  );
  const pos = activeEngine.position;
  const futuresMargin = isFutures && currentBar ? activeEngine.marginState(currentBar.close) : null;

  // A-share T+1 & Limit Board derived indicators
  const tPlus1Locked =
    !isFutures &&
    Boolean(
      pos &&
        currentBar &&
        (String(pos.entryTime).slice(0, 10) === String(currentBar.date).slice(0, 10) ||
          (pos.lastAddTime && String(pos.lastAddTime).slice(0, 10) === String(currentBar.date).slice(0, 10))),
    );
  const ashareLimitPct = !isFutures ? Number(tradeSpecInfo.spec.limitPct) || 0.1 : null;
  const ashareUpLimit =
    !isFutures && prevBar && ashareLimitPct ? roundTick(prevBar.close * (1 + ashareLimitPct), specTick) : null;
  const ashareDnLimit =
    !isFutures && prevBar && ashareLimitPct ? roundTick(prevBar.close * (1 - ashareLimitPct), specTick) : null;

  // -------------------------------------------------------------------------
  // Left Pane: Symbol Search, Timeframe/Adjust, Watchlist & Strategy Selector
  // -------------------------------------------------------------------------
  const submitCustomSymbol = (e: Event): void => {
    e.preventDefault();
    const clean = symbolInput.trim();
    if (!clean) return;
    if (isFuturesCode(clean) && !isFutures) {
      navigateTo('workbench', { market: 'futures', query: { symbol: clean.toUpperCase() } });
      return;
    }
    if (!isFuturesCode(clean) && isFutures) {
      navigateTo('workbench', { market: 'ashare', query: { symbol: clean } });
      return;
    }
    navigateTo('workbench', {
      market: isFutures ? 'futures' : 'ashare',
      query: { symbol: isFutures ? clean.toUpperCase() : clean },
    });
  };

  const leftPane = (
    <div>
      <div class="ws-section">
        <form onSubmit={submitCustomSymbol} style={{ display: 'flex', gap: '6px', marginBottom: '8px' }}>
          <input
            class="field-input mono"
            value={symbolInput}
            placeholder={isFutures ? '输入合约如 RB0 / AU0' : '输入代码如 600519 / 588000'}
            aria-label="输入标的代码"
            onInput={(e) => setSymbolInput(e.currentTarget.value)}
          />
          <button type="submit" class="action-btn action-btn-primary" style={{ flexShrink: 0 }}>
            载入
          </button>
        </form>

        <div class="ws-wrap" style={{ marginBottom: '6px' }}>
          {(['daily', 'weekly', '60m'] as const).map((p) => (
            <button
              key={p}
              type="button"
              class={`ws-sm-btn ${period === p ? 'is-active' : ''}`}
              onClick={() => setPeriod(p)}
            >
              {p === 'daily' ? '日线' : p === 'weekly' ? '周线' : '60m'}
            </button>
          ))}
          <button
            type="button"
            class="ws-sm-btn"
            onClick={() => void loadSymbolBars(true)}
            title="调用三层降级行情源拉取最新 K 线"
          >
            {loadingBars ? '拉取中...' : '↻ 实时源'}
          </button>
        </div>

        {!isFutures && (
          <div class="ws-wrap">
            {([
              ['qfq', '前复权'],
              ['hfq', '后复权'],
              ['none', '不复权'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                class={`ws-sm-btn ${adjust === k ? 'is-active' : ''}`}
                onClick={() => setAdjust(k)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">同轨策略对照引擎</h3>
          <span class="ws-muted">共用 orders.js</span>
        </div>
        <select
          class="field-input"
          value={strategyId}
          aria-label="选择同轨回测策略"
          onChange={(e) => setStrategyId(e.currentTarget.value)}
          style={{ marginBottom: '8px' }}
        >
          {STRATEGIES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} ({s.id})
            </option>
          ))}
        </select>
        <div class="ws-wrap">
          <button
            type="button"
            class="ws-sm-btn is-primary"
            disabled={optimizing || visibleBarsSlice.length < 40}
            onClick={() => void handleRunWorkerOptimizer()}
          >
            {optimizing ? '寻优中...' : '⚡ 多核寻优 + CSCV'}
          </button>
          <button
            type="button"
            class={`ws-sm-btn ${useTpeSearch ? 'is-active' : ''}`}
            disabled={optimizing || visibleBarsSlice.length < 40}
            onClick={() => {
              setUseTpeSearch((v) => !v);
              if (visibleBarsSlice.length >= 40) {
                const strat = getStrategy(strategyId) || STRATEGIES[0];
                const rawGrid = buildStrategyGrid(strategyId);
                const space = Object.fromEntries(
                  Object.entries(rawGrid).map(([k, vals]) => [k, { type: 'choice', values: vals }]),
                );
                const runner = tpeRunner({
                  bars: visibleBarsSlice,
                  spec: tradeSpecInfo.spec,
                  strategy: strat,
                  space,
                  baseParams: isFutures ? { bothWays: true } : { bothWays: false },
                  nTrials: 18,
                  startup: 6,
                  seed: 7,
                });
                const ranked = runner.finish();
                const best = ranked.best;
                setOptProgress(
                  best
                    ? `贝叶斯 TPE 完成 ${ranked.trials?.length || 18} 组 · 最优参数 ${JSON.stringify(best.params)}`
                    : '贝叶斯 TPE 已完成',
                );
                setDrawerOpen(true);
                setDrawerTab('optimizer');
              }
            }}
          >
            TPE 贝叶斯
          </button>
          <button
            type="button"
            class="ws-sm-btn"
            disabled={visibleBarsSlice.length < 30}
            onClick={handleRunLeakProbe}
          >
            🔍 因果探针
          </button>
        </div>
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">{isFutures ? '主力期货合约池' : 'A股信号与 ETF 池'}</h3>
          <span class="ws-muted tabular-nums">
            {isFutures ? FUTURES_QUICK_PRESETS.length : ASHARE_QUICK_PRESETS.length + (store.sectorsIndex?.stockPool.length || 0)}
          </span>
        </div>

        {isFutures
          ? FUTURES_QUICK_PRESETS.map((fut) => {
              const snapItem = store.portalSnapshot?.futuresSnap?.find((s) => s.sym === fut.sym);
              const px = snapItem?.close ?? fut.fallbackClose;
              return (
                <button
                  key={fut.sym}
                  type="button"
                  class={`data-row ws-row-btn ${symbol === fut.sym ? 'is-selected' : ''}`}
                  onClick={() => navigateTo('workbench', { market: 'futures', query: { symbol: fut.sym } })}
                >
                  <div class="data-row-main">
                    <div>
                      <span style={{ fontWeight: 600, fontSize: '12.5px' }}>{fut.name}</span>
                      <span class="ws-code">{fut.sym}</span>
                    </div>
                    <div class="tabular-nums" style={{ textAlign: 'right' }}>
                      <div style={{ fontWeight: 600 }}>{formatPrice(px, fut.sym, 'futures', fut.tick)}</div>
                      {snapItem && <PctText pct={snapItem.chg} />}
                    </div>
                  </div>
                  <div class="l2-only data-row-meta tabular-nums">
                    <span>{fut.exchange} · 乘数 {fut.mult}</span>
                    <span>跳价 {fut.tick}</span>
                  </div>
                </button>
              );
            })
          : [
              ...ASHARE_QUICK_PRESETS.map((p) => ({
                code: p.code,
                name: p.name,
                close: store.sectorsIndex?.stockPool.find((s) => s.code === p.code)?.close,
                chg: store.sectorsIndex?.stockPool.find((s) => s.code === p.code)?.chg,
                sub: p.tag,
              })),
              ...(store.sectorsIndex?.stockPool || [])
                .filter((s) => !ASHARE_QUICK_PRESETS.some((p) => p.code === s.code))
                .slice(0, 18)
                .map((s) => ({
                  code: s.code,
                  name: s.name,
                  close: s.close,
                  chg: s.chg,
                  sub: `${s.sig} · 止损 ${formatPrice(s.stop, s.code, 'ashare')}`,
                })),
            ].map((item) => (
              <button
                key={item.code}
                type="button"
                class={`data-row ws-row-btn ${symbol === item.code ? 'is-selected' : ''}`}
                onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: item.code } })}
              >
                <div class="data-row-main">
                  <div>
                    <span style={{ fontWeight: 600, fontSize: '12.5px' }}>{item.name}</span>
                    <span class="ws-code">{item.code}</span>
                  </div>
                  <div class="tabular-nums" style={{ textAlign: 'right' }}>
                    {typeof item.close === 'number' && (
                      <div style={{ fontWeight: 600 }}>
                        {formatPrice(item.close, item.code, inferAssetKind(item.code, false))}
                      </div>
                    )}
                    {typeof item.chg === 'number' && <PctText pct={item.chg} />}
                  </div>
                </div>
                <div class="l2-only data-row-meta">{item.sub}</div>
              </button>
            ))}
      </div>
    </div>
  );

  // -------------------------------------------------------------------------
  // Center Pane: Toolbar + 3-Layer 120fps Canvas + Replay Bar + Attribution Drawer
  // -------------------------------------------------------------------------
  const hudBar = crosshair || (currentBar
    ? {
        date: currentBar.date,
        open: currentBar.open,
        high: currentBar.high,
        low: currentBar.low,
        close: currentBar.close,
        chgPct: prevBar && prevBar.close > 0 ? ((currentBar.close - prevBar.close) / prevBar.close) * 100 : 0,
      }
    : null);

  const centerPane = (
    <div class="wb-center-shell">
      {/* Top Drawing & Indicator Strip */}
      <div class="wb-toolbar">
        <div class="ws-wrap">
          {([
            ['cursor', '指针'],
            ['corridor', '2N走廊'],
            ['hline', '水平线'],
            ['segment', '趋势线段'],
            ['ray', '射线'],
            ['ruler', '测量尺'],
            ['rrbox', '盈亏框'],
          ] as const).map(([toolKey, label]) => (
            <button
              key={toolKey}
              type="button"
              class={`ws-sm-btn ${
                toolKey === 'corridor'
                  ? corridorEnabled
                    ? 'is-active'
                    : ''
                  : activeTool === toolKey
                    ? 'is-active'
                    : ''
              }`}
              onClick={() => {
                if (toolKey === 'corridor') {
                  setCorridorEnabled((v) => !v);
                } else {
                  setActiveTool(toolKey);
                }
              }}
            >
              {label}
            </button>
          ))}
          {drawings.length > 0 && (
            <button
              type="button"
              class="ws-sm-btn"
              onClick={() => chartEngineRef.current?.clearDrawings()}
            >
              清空({drawings.length})
            </button>
          )}
        </div>

        <div class="ws-wrap">
          <button type="button" class={`ws-sm-btn ${logScale ? 'is-active' : ''}`} onClick={() => setLogScale((v) => !v)}>
            对数轴
          </button>
          <button type="button" class={`ws-sm-btn ${magnetSnap ? 'is-active' : ''}`} onClick={() => setMagnetSnap((v) => !v)}>
            磁吸
          </button>
          <button type="button" class={`ws-sm-btn ${showMA ? 'is-active' : ''}`} onClick={() => setShowMA((v) => !v)}>
            MA均线
          </button>
          <button type="button" class={`ws-sm-btn ${showVP ? 'is-active' : ''}`} onClick={() => setShowVP((v) => !v)}>
            筹码VP
          </button>
          <button type="button" class={`ws-sm-btn ${showSupertrend ? 'is-active' : ''}`} onClick={() => setShowSupertrend((v) => !v)}>
            Supertrend
          </button>
          <button type="button" class={`ws-sm-btn ${showPivots ? 'is-active' : ''}`} onClick={() => setShowPivots((v) => !v)}>
            Pivot位
          </button>
          <button
            type="button"
            class={`ws-sm-btn ${showStrategyLinks ? 'is-active' : ''}`}
            onClick={() => setShowStrategyLinks((v) => !v)}
          >
            同轨规则
          </button>
        </div>
      </div>

      {/* 3-Layer 120fps Canvas Stage */}
      <div class="wb-canvas-stage">
        <div class="wb-hud tabular-nums">
          <strong>{displayTitle}</strong>
          {hudBar && (
            <>
              <span class="ws-muted">
                {identityMasked ? `第 ${(crosshair?.barIdx ?? effectiveCursor - 1) + 1} 根` : hudBar.date}
              </span>
              <span>开 {formatPrice(hudBar.open, symbol, assetKind, specTick)}</span>
              <span>高 {formatPrice(hudBar.high, symbol, assetKind, specTick)}</span>
              <span>低 {formatPrice(hudBar.low, symbol, assetKind, specTick)}</span>
              <span>收 {formatPrice(hudBar.close, symbol, assetKind, specTick)}</span>
              <PctText pct={hudBar.chgPct} />
            </>
          )}
          {!identityMasked && <span class="ws-muted">· {dataSourceLabel}</span>}
          {blindInfo?.answer && (
            <span class="badge-pill tone-up">🎉 盲复盘揭晓：{blindInfo.answer}</span>
          )}
        </div>
        <div class="wb-canvas-host" ref={chartHostRef} />
      </div>

      {/* Replay Stepper & Blind Mode Control Strip */}
      <div class="wb-replay-bar">
        <div class="ws-wrap">
          <button
            type="button"
            class="ws-sm-btn"
            onClick={() => {
              setIsPlaying(false);
              activeEngine.reset(accountCapital);
              setReplayCursor(Math.min(Math.max(25, Math.floor(activeSeries.length * 0.3)), activeSeries.length));
              setOrderNotice('已重置至区间起点并清空模拟持仓');
              setEngineRev((r) => r + 1);
            }}
          >
            ⏮ 起点
          </button>
          <button
            type="button"
            class="ws-sm-btn"
            disabled={effectiveCursor <= 5}
            onClick={() => {
              setIsPlaying(false);
              setReplayCursor(Math.max(5, effectiveCursor - 1));
            }}
          >
            ◀ 上一根
          </button>
          <button
            type="button"
            class="ws-sm-btn is-primary"
            disabled={effectiveCursor >= activeSeries.length}
            onClick={stepForwardOneBar}
          >
            下一根 ▶
          </button>
          <button
            type="button"
            class={`ws-sm-btn ${isPlaying ? 'is-active' : ''}`}
            disabled={effectiveCursor >= activeSeries.length}
            onClick={() => setIsPlaying((p) => !p)}
          >
            {isPlaying ? '⏸ 暂停' : '⏯ 连播'}
          </button>
          <select
            class="ws-sm-btn"
            value={String(playSpeedMs)}
            aria-label="播放倍速"
            onChange={(e) => setPlaySpeedMs(Number(e.currentTarget.value))}
          >
            <option value="650">1x 慢速</option>
            <option value="320">2x 常速</option>
            <option value="110">6x 极速</option>
          </select>
          <button
            type="button"
            class="ws-sm-btn"
            onClick={() => {
              setIsPlaying(false);
              setReplayCursor(activeSeries.length);
            }}
          >
            🔚 全量
          </button>
          {blindSession ? (
            <button
              type="button"
              class="ws-sm-btn is-active"
              onClick={() => {
                setBlindSession(null);
                setOrderNotice('已退出盲复盘，恢复完整历史序列');
              }}
            >
              退出盲复盘
            </button>
          ) : (
            <button type="button" class="ws-sm-btn" onClick={startBlindTraining}>
              🎲 盲复盘抽题
            </button>
          )}
        </div>

        <div class="ws-wrap tabular-nums">
          <span class="ws-muted">
            进度 {effectiveCursor} / {activeSeries.length} 根 · 2N ={' '}
            {formatPrice(currentAtr20 * 2, symbol, assetKind, specTick)}
          </span>
          <button
            type="button"
            class={`ws-sm-btn ${drawerOpen ? 'is-active' : ''}`}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            {drawerOpen ? '▾ 收起归因抽屉' : '▴ 展开归因抽屉'}
          </button>
        </div>
      </div>

      {/* Collapsible Performance, Multi-Core Optimizer & LeakProbe Drawer */}
      {drawerOpen && (
        <div class="wb-drawer">
          <div class="tab-strip">
            {([
              ['compare', '同轨对照 (手动 vs 规则)'],
              ['trades', `成交明细 (${activeEngine.tradesHistory.length} / ${strategyBacktest?.runRes.trades.length ?? 0})`],
              ['optimizer', '多核 Worker 寻优 & CSCV'],
              ['audit', '因果探针 (leakProbe)'],
              ['risk', 'VaR · 压力 · 风格'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                class={`tab-btn ${drawerTab === k ? 'is-active' : ''}`}
                onClick={() => setDrawerTab(k)}
              >
                {label}
              </button>
            ))}
          </div>

          <div class="wb-drawer-body tabular-nums">
            {drawerTab === 'compare' && (
              <div class="wb-kpi-grid">
                <div class="wb-kpi-box">
                  <div class="ws-kpi-label">手动复盘净值</div>
                  <div class="ws-kpi-val">¥{formatCompactNumber(manualStats.currentEquity, 0)}</div>
                  <div class="ws-muted">
                    <PctText pct={manualStats.returnRate} /> · {manualStats.totalTrades} 笔
                  </div>
                </div>
                <div class="wb-kpi-box">
                  <div class="ws-kpi-label">手动胜率 / 盈亏比</div>
                  <div class="ws-kpi-val">{formatCompactNumber(manualStats.winRate, 1)}%</div>
                  <div class="ws-muted">
                    RR {formatCompactNumber(manualStats.avgProfitRatio, 2)} · 费 ¥{formatCompactNumber(manualStats.totalFees, 1)}
                  </div>
                </div>
                <div class="wb-kpi-box">
                  <div class="ws-kpi-label">同轨策略 ({strategyBacktest?.strat.name || '--'})</div>
                  <div class="ws-kpi-val">
                    ¥{formatCompactNumber(strategyBacktest?.metrics.finalEquity ?? accountCapital, 0)}
                  </div>
                  <div class="ws-muted">
                    <PctText pct={(strategyBacktest?.metrics.totalReturn ?? 0) * 100} /> ·{' '}
                    {strategyBacktest?.metrics.trades ?? 0} 笔
                  </div>
                </div>
                <div class="wb-kpi-box">
                  <div class="ws-kpi-label">规则 Sharpe / Calmar</div>
                  <div class="ws-kpi-val">
                    {formatCompactNumber(strategyBacktest?.metrics.sharpe ?? 0, 2)} /{' '}
                    {formatCompactNumber(strategyBacktest?.metrics.calmar ?? 0, 2)}
                  </div>
                  <div class="ws-muted">
                    最大回撤 -{formatCompactNumber((strategyBacktest?.metrics.maxDDPct ?? 0) * 100, 2)}%
                  </div>
                </div>
                <div class="wb-kpi-box">
                  <div class="ws-kpi-label">执行摩擦审计</div>
                  <div class="ws-kpi-val">
                    ¥{formatCompactNumber(strategyBacktest?.metrics.totalFees ?? 0, 0)}
                  </div>
                  <div class="ws-muted">
                    {isFutures
                      ? `强平 ${strategyBacktest?.runRes.liquidations?.length ?? 0} 次`
                      : `板锁拒单 ${strategyBacktest?.runRes.rejectedOrders?.length ?? 0} 次`}
                  </div>
                </div>
              </div>
            )}

            {drawerTab === 'trades' && (
              <div class="ws-table-wrap">
                <table class="ws-table">
                  <thead>
                    <tr>
                      <th>来源</th>
                      <th>方向</th>
                      <th>开仓</th>
                      <th>平仓</th>
                      <th>手数</th>
                      <th>手续费</th>
                      <th>净盈亏</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeEngine.tradesHistory.map((t) => (
                      <tr key={`m_${t.id}`}>
                        <td><span class="badge-pill ws-chip-accent">手动复盘</span></td>
                        <td>{t.direction === 'long' ? '多' : '空'}</td>
                        <td>{identityMasked ? `#${t.entryIndex + 1}` : t.entryTime} @ {formatPrice(t.entryPrice, symbol, assetKind, specTick)}</td>
                        <td>{identityMasked ? `#${t.exitIndex + 1}` : t.exitTime} @ {formatPrice(t.exitPrice, symbol, assetKind, specTick)}</td>
                        <td>{t.lots}</td>
                        <td>¥{formatCompactNumber(t.fee, 2)}</td>
                        <td class={t.netPnL >= 0 ? 'tone-up' : 'tone-down'}>
                          {t.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(t.netPnL, 2)}
                        </td>
                      </tr>
                    ))}
                    {(strategyBacktest?.runRes.trades || []).slice(-12).map((st, idx) => (
                      <tr key={`s_${idx}`}>
                        <td><span class="badge-pill">规则同轨</span></td>
                        <td>{st.dir === 1 ? '多' : '空'}</td>
                        <td>{identityMasked ? `#${st.entryIdx + 1}` : st.entryDate} @ {formatPrice(st.entryPrice, symbol, assetKind, specTick)}</td>
                        <td>{identityMasked ? `#${st.exitIdx + 1}` : st.exitDate} @ {formatPrice(st.exitPrice, symbol, assetKind, specTick)}</td>
                        <td>{st.lots}</td>
                        <td>¥{formatCompactNumber(st.fee, 2)}</td>
                        <td class={st.netPnL >= 0 ? 'tone-up' : 'tone-down'}>
                          {st.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(st.netPnL, 2)}
                        </td>
                      </tr>
                    ))}
                    {activeEngine.tradesHistory.length === 0 && (strategyBacktest?.runRes.trades.length ?? 0) === 0 && (
                      <tr><td colSpan={7} class="ws-muted">暂无已平仓成交记录</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {drawerTab === 'optimizer' && (
              <div>
                <div class="ws-row" style={{ marginBottom: '8px', flexWrap: 'wrap' }}>
                  <div class="ws-wrap">
                    <span class="badge-pill ws-chip-accent">
                      {optResult
                        ? `${optResult.total} 组完成 · ${optResult.workersUsed} 核并行 · ${formatCompactNumber(optResult.elapsedMs, 1)} ms`
                        : optProgress || '点击左侧「⚡ 多核寻优 + CSCV」启动多线程寻优'}
                    </span>
                    {optResult && (
                      <span class="badge-pill">
                        指标 LRU 命中 {optResult.cacheHits} / 计算 {optResult.cacheMisses}
                      </span>
                    )}
                    {pboSummary && (
                      <>
                        <span
                          class={`badge-pill ${
                            pboSummary.pbo !== null && pboSummary.pbo > 0.5 ? 'tone-up' : 'tone-down'
                          }`}
                        >
                          净化 CSCV PBO:{' '}
                          {pboSummary.pbo !== null ? `${(pboSummary.pbo * 100).toFixed(1)}%` : 'N/A'}
                        </span>
                        {typeof pboSummary.effectiveTrials === 'number' && (
                          <span class="badge-pill tabular-nums">
                            N_eff {pboSummary.effectiveTrials} / Raw {pboSummary.rawTrials ?? pboSummary.effectiveTrials}
                          </span>
                        )}
                        {pboSummary.dsr !== undefined && pboSummary.dsr !== null && (
                          <span class={`badge-pill tabular-nums ${pboSummary.dsr >= 0.95 ? 'tone-down' : 'tone-warn'}`}>
                            DSR {(pboSummary.dsr * 100).toFixed(1)}%
                          </span>
                        )}
                        {pboSummary.minTrl !== undefined && pboSummary.minTrl !== null && (
                          <span class="badge-pill tabular-nums">
                            MinTRL {pboSummary.minTrl} 根
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>
                {optResult && optResult.rows.length > 0 && (
                  <div class="ws-table-wrap">
                    <table class="ws-table">
                      <thead>
                        <tr>
                          <th>排名</th>
                          <th>参数组合</th>
                          <th>Sharpe</th>
                          <th>总收益</th>
                          <th>最大回撤</th>
                          <th>笔数</th>
                        </tr>
                      </thead>
                      <tbody>
                        {optResult.rows.slice(0, 6).map((r) => (
                          <tr key={r.rank}>
                            <td>#{r.rank}</td>
                            <td class="mono">{JSON.stringify(r.params)}</td>
                            <td>{formatCompactNumber(r.metrics.sharpe, 3)}</td>
                            <td><PctText pct={r.metrics.totalReturn * 100} /></td>
                            <td>-{formatCompactNumber(r.metrics.maxDDPct * 100, 2)}%</td>
                            <td>{r.metrics.trades}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {drawerTab === 'risk' && (
              <RiskStressDrawerTab
                equityCurve={(strategyBacktest?.runRes.equityCurve || []).map((p: { date?: string; equity?: number }) => ({
                  date: String(p.date || ''),
                  equity: Number(p.equity ?? accountCapital),
                }))}
                bars={visibleBarsSlice as unknown as Array<Record<string, unknown>>}
                spec={tradeSpecInfo.spec as unknown as Record<string, unknown>}
                strategy={(strategyBacktest?.strat || getStrategy(strategyId) || STRATEGIES[0]) as unknown as Record<string, unknown>}
                params={{ ...(getStrategy(strategyId)?.params || {}), ...(isFutures ? {} : { bothWays: false }) }}
                market={isFutures ? 'futures' : 'ashare'}
              />
            )}

            {drawerTab === 'audit' && (
              <div>
                {leakAudit ? (
                  <div class="wb-kpi-grid">
                    <div class="wb-kpi-box">
                      <div class="ws-kpi-label">前缀一致性 (signalPrefixProbe)</div>
                      <div class={`ws-kpi-val ${leakAudit.prefixOk ? 'tone-down' : 'tone-up'}`}>
                        {leakAudit.prefixOk ? '✓ 零未来泄漏' : '✗ 发现前视偏差'}
                      </div>
                      <div class="ws-muted">{leakAudit.prefixNote}</div>
                    </div>
                    <div class="wb-kpi-box">
                      <div class="ws-kpi-label">未来不变性 (futureInvarianceProbe)</div>
                      <div class={`ws-kpi-val ${leakAudit.futureOk ? 'tone-down' : 'tone-up'}`}>
                        {leakAudit.futureOk ? '✓ 历史净值恒定' : '✗ 引擎未来污染'}
                      </div>
                      <div class="ws-muted">{leakAudit.futureNote}</div>
                    </div>
                  </div>
                ) : (
                  <div class="ws-muted">
                    点击左侧「🔍 因果探针」对当前策略与回测引擎执行双轨未来函数机器断言。
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );

  // -------------------------------------------------------------------------
  // Right Pane: Strictly Isolated A-Share vs Futures Order & 2N Risk Panel
  // -------------------------------------------------------------------------
  const rightPane = !isFutures ? (
    /* ==================== A-SHARE STRICTLY ISOLATED PANEL ==================== */
    <div>
      <div class="ws-section">
        <div class="ws-hair-panel" style={{ borderColor: 'var(--up)', marginBottom: '8px' }}>
          <div style={{ fontWeight: 600, fontSize: '12px', color: 'var(--up)' }}>
            A股现货合规锁 · T+1 · 仅做多 · 100股整手
          </div>
          <div class="ws-muted">
            {assetKind === 'etf' ? '场内 ETF (3位小数 · 免印花税)' : 'A股股票 (卖出 0.05% 印花税 + 万2.5佣金最低¥5)'}
            {tradeSpecInfo.warning ? ` · ${tradeSpecInfo.warning}` : ''}
          </div>
        </div>

        <div class="wb-kpi-grid tabular-nums">
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">账户总权益</div>
            <div class="ws-kpi-val">¥{formatCompactNumber(currentEquity, 0)}</div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">可用全额现金</div>
            <div class="ws-kpi-val">¥{formatCompactNumber(activeEngine.cash, 0)}</div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">持仓市值 / 股数</div>
            <div class="ws-kpi-val">
              {pos ? `${pos.lots * 100} 股` : '空仓'}
            </div>
            <div class="ws-muted">
              {pos && currentBar
                ? `浮盈 ¥${formatCompactNumber(activeEngine.calcFloatingPnL(currentBar.close), 0)}`
                : '无持仓'}
            </div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">T+1 &amp; 涨跌停板</div>
            <div class={`ws-kpi-val ${tPlus1Locked ? 'tone-warn' : ''}`} style={{ fontSize: '13px' }}>
              {pos ? (tPlus1Locked ? '🔒 T+1 锁仓中' : '✓ 可卖出平仓') : '未持仓'}
            </div>
            {ashareUpLimit && ashareDnLimit && (
              <div class="ws-muted">
                涨 {formatPrice(ashareUpLimit, symbol, assetKind, specTick)} / 跌{' '}
                {formatPrice(ashareDnLimit, symbol, assetKind, specTick)}
              </div>
            )}
          </div>
        </div>
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">2N 止损走廊与整手反算</h3>
          <span class="ws-muted">拖拽主图手柄 0ms 联动</span>
        </div>

        <div class="ws-wrap" style={{ marginBottom: '8px' }}>
          {[0.005, 0.01, 0.015, 0.02].map((r) => (
            <button
              key={r}
              type="button"
              class={`ws-sm-btn ${Math.abs(riskPct - r) < 1e-6 ? 'is-active' : ''}`}
              onClick={() => {
                setRiskPct(r);
                setCustomLots(null);
              }}
            >
              风控 {(r * 100).toFixed(1)}%
            </button>
          ))}
        </div>

        <div class="field-grid" style={{ marginBottom: '8px' }}>
          <div>
            <label class="field-label" for="wb-as-entry">买入价</label>
            <input
              id="wb-as-entry"
              class="field-input"
              type="number"
              step={String(specTick)}
              value={entryPrice}
              onInput={(e) => {
                setEntryPrice(Number(e.currentTarget.value) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-as-stop">2N 止损价 (&lt;买价)</label>
            <input
              id="wb-as-stop"
              class="field-input"
              type="number"
              step={String(specTick)}
              value={stopPrice}
              onInput={(e) => {
                setStopPrice(Number(e.currentTarget.value) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-as-target">目标止盈价</label>
            <input
              id="wb-as-target"
              class="field-input"
              type="number"
              step={String(specTick)}
              value={targetPrice}
              onInput={(e) => setTargetPrice(Number(e.currentTarget.value) || 0)}
            />
          </div>
          <div>
            <label class="field-label" for="wb-as-lots">委托手数 (×100股)</label>
            <input
              id="wb-as-lots"
              class="field-input"
              type="number"
              min="1"
              step="1"
              value={effectiveLots}
              onInput={(e) => setCustomLots(Math.max(1, Math.floor(Number(e.currentTarget.value) || 1)))}
            />
          </div>
        </div>

        {corridorSizing && (
          <div class="ws-hair tabular-nums" style={{ fontSize: '12px' }}>
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <span class="ws-muted">2N 建议整手</span>
              <strong style={{ color: 'var(--accent)', fontSize: '14px' }}>{corridorSizing.unitLabel}</strong>
            </div>
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <span class="ws-muted">预计锁亏 / 盈亏比</span>
              <span>
                ¥{formatCompactNumber(corridorSizing.actualRiskCash, 0)} · {corridorSizing.rrRatio.toFixed(2)}R
              </span>
            </div>
            <div class="ws-row">
              <span class="ws-muted">全额市值 / 双边税费</span>
              <span>
                ¥{formatCompactNumber(corridorSizing.notionalValue, 0)} / ¥
                {formatCompactNumber(corridorSizing.estimatedRoundTripFee, 2)}
              </span>
            </div>
            {corridorSizing.limitMessage && (
              <div class="tone-up" style={{ marginTop: '6px', fontWeight: 600 }}>
                {corridorSizing.limitMessage}
              </div>
            )}
            {!corridorSizing.valid && corridorSizing.reason && (
              <div class="tone-up" style={{ marginTop: '6px' }}>{corridorSizing.reason}</div>
            )}
          </div>
        )}
      </div>

      <div class="ws-section">
        <div class="wb-order-grid">
          <button
            type="button"
            class="action-btn action-btn-primary"
            disabled={Boolean(pos) || Boolean(corridorSizing?.limitBlocked)}
            onClick={() => execOpenOrder('long')}
          >
            ▲ 买入开多 ({effectiveLots * 100}股)
          </button>
          <button
            type="button"
            class="action-btn"
            disabled={!pos}
            onClick={execClosePosition}
          >
            卖出平仓 {tPlus1Locked ? '(挂隔日)' : ''}
          </button>
          <button type="button" class="action-btn" disabled={!pos} onClick={execAddPosition}>
            金字塔加仓
          </button>
          <button type="button" class="action-btn" disabled={!pos} onClick={execAttachBracket}>
            更新止损止盈单
          </button>
        </div>
        <button
          type="button"
          class="action-btn"
          style={{ width: '100%', marginTop: '6px' }}
          disabled={activeEngine.actionHistory.length === 0}
          onClick={execUndo}
        >
          ↶ 撤销上一步 ({activeEngine.actionHistory.length})
        </button>
        {orderNotice && <div class="wb-toast" style={{ marginTop: '8px' }}>{orderNotice}</div>}
      </div>
    </div>
  ) : (
    /* ==================== FUTURES STRICTLY ISOLATED PANEL ==================== */
    <div>
      <div class="ws-section">
        <div class="ws-hair-panel" style={{ borderColor: 'var(--accent)', marginBottom: '8px' }}>
          <div style={{ fontWeight: 600, fontSize: '12px', color: 'var(--accent)' }}>
            商品期货保证金锁 · T+0 多空双向 · 逐日盯市
          </div>
          <div class="ws-muted tabular-nums">
            合约乘数 {String(tradeSpecInfo.spec.multiplier)} · 最小跳价 {specTick} · 保证金率{' '}
            {Math.round((Number(tradeSpecInfo.spec.marginRate) || 0.1) * 100)}%
          </div>
        </div>

        <div class="wb-kpi-grid tabular-nums">
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">动态总权益</div>
            <div class="ws-kpi-val">¥{formatCompactNumber(currentEquity, 0)}</div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">可用保证金</div>
            <div class="ws-kpi-val">¥{formatCompactNumber(activeEngine.cash, 0)}</div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">持仓 / 风险度</div>
            <div class="ws-kpi-val" style={{ fontSize: '13.5px' }}>
              {pos ? `${pos.direction === 'long' ? '多' : '空'} ${pos.lots}手` : '空仓'}
            </div>
            <div class="ws-muted">
              {futuresMargin ? `风险度 ${(futuresMargin.riskRatio * 100).toFixed(1)}%` : '占用 0%'}
            </div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">维持强平阈值</div>
            <div class="ws-kpi-val tone-warn" style={{ fontSize: '13.5px' }}>
              {futuresMargin?.liqPrice
                ? formatPrice(futuresMargin.liqPrice, symbol, 'futures', specTick)
                : '--'}
            </div>
            <div class="ws-muted">
              {pos && currentBar
                ? `浮盈 ¥${formatCompactNumber(activeEngine.calcFloatingPnL(currentBar.close), 0)}`
                : '逐日盯市监控'}
            </div>
          </div>
        </div>
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">双向 2N 走廊与保证金反算</h3>
          <span class="ws-muted">拖拽手柄 0ms 联动</span>
        </div>

        <div class="wb-order-grid" style={{ marginBottom: '8px' }}>
          <button
            type="button"
            class={`action-btn ${orderDir === 'long' ? 'wb-btn-up' : ''}`}
            onClick={() => {
              setOrderDir('long');
              if (currentBar) {
                const dist = Math.abs(entryPrice - stopPrice) || currentAtr20 * 2;
                setStopPrice(roundTick(Math.max(specTick, entryPrice - dist), specTick));
                setTargetPrice(roundTick(entryPrice + dist * 2, specTick));
              }
            }}
          >
            ▲ 做多走廊 (Long)
          </button>
          <button
            type="button"
            class={`action-btn ${orderDir === 'short' ? 'wb-btn-down' : ''}`}
            onClick={() => {
              setOrderDir('short');
              if (currentBar) {
                const dist = Math.abs(entryPrice - stopPrice) || currentAtr20 * 2;
                setStopPrice(roundTick(entryPrice + dist, specTick));
                setTargetPrice(roundTick(Math.max(specTick, entryPrice - dist * 2), specTick));
              }
            }}
          >
            ▼ 做空走廊 (Short)
          </button>
        </div>

        <div class="ws-wrap" style={{ marginBottom: '8px' }}>
          {[0.005, 0.01, 0.015, 0.02].map((r) => (
            <button
              key={r}
              type="button"
              class={`ws-sm-btn ${Math.abs(riskPct - r) < 1e-6 ? 'is-active' : ''}`}
              onClick={() => {
                setRiskPct(r);
                setCustomLots(null);
              }}
            >
              风控 {(r * 100).toFixed(1)}%
            </button>
          ))}
        </div>

        <div class="field-grid" style={{ marginBottom: '8px' }}>
          <div>
            <label class="field-label" for="wb-fu-entry">开仓价</label>
            <input
              id="wb-fu-entry"
              class="field-input"
              type="number"
              step={String(specTick)}
              value={entryPrice}
              onInput={(e) => {
                setEntryPrice(Number(e.currentTarget.value) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-fu-stop">
              2N 止损 ({orderDir === 'long' ? '<开仓' : '>开仓'})
            </label>
            <input
              id="wb-fu-stop"
              class="field-input"
              type="number"
              step={String(specTick)}
              value={stopPrice}
              onInput={(e) => {
                setStopPrice(Number(e.currentTarget.value) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-fu-target">目标止盈价</label>
            <input
              id="wb-fu-target"
              class="field-input"
              type="number"
              step={String(specTick)}
              value={targetPrice}
              onInput={(e) => setTargetPrice(Number(e.currentTarget.value) || 0)}
            />
          </div>
          <div>
            <label class="field-label" for="wb-fu-lots">委托手数</label>
            <input
              id="wb-fu-lots"
              class="field-input"
              type="number"
              min="1"
              step="1"
              value={effectiveLots}
              onInput={(e) => setCustomLots(Math.max(1, Math.floor(Number(e.currentTarget.value) || 1)))}
            />
          </div>
        </div>

        {corridorSizing && (
          <div class="ws-hair tabular-nums" style={{ fontSize: '12px' }}>
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <span class="ws-muted">2N 建议手数</span>
              <strong style={{ color: 'var(--accent)', fontSize: '14px' }}>{corridorSizing.suggestedLots} 手</strong>
            </div>
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <span class="ws-muted">预计锁亏 / 盈亏比</span>
              <span>
                ¥{formatCompactNumber(corridorSizing.actualRiskCash, 0)} · {corridorSizing.rrRatio.toFixed(2)}R
              </span>
            </div>
            <div class="ws-row">
              <span class="ws-muted">保证金占用 / 占比</span>
              <span>
                ¥{formatCompactNumber(corridorSizing.marginRequired, 0)} (
                {formatCompactNumber(corridorSizing.marginOccupancyPct, 1)}%)
              </span>
            </div>
            {!corridorSizing.valid && corridorSizing.reason && (
              <div class="tone-warn" style={{ marginTop: '6px' }}>{corridorSizing.reason}</div>
            )}
          </div>
        )}
      </div>

      <div class="ws-section">
        <div class="wb-order-grid">
          <button
            type="button"
            class="action-btn wb-btn-up"
            disabled={Boolean(pos)}
            onClick={() => execOpenOrder('long')}
          >
            ▲ 买多开仓 ({effectiveLots}手)
          </button>
          <button
            type="button"
            class="action-btn wb-btn-down"
            disabled={Boolean(pos)}
            onClick={() => execOpenOrder('short')}
          >
            ▼ 卖空开仓 ({effectiveLots}手)
          </button>
          <button type="button" class="action-btn" disabled={!pos} onClick={execAddPosition}>
            金字塔加仓
          </button>
          <button
            type="button"
            class="action-btn action-btn-primary"
            disabled={!pos}
            onClick={execClosePosition}
          >
            一键平仓 (T+0)
          </button>
        </div>
        <div class="wb-order-grid" style={{ marginTop: '6px' }}>
          <button type="button" class="action-btn" disabled={!pos} onClick={execAttachBracket}>
            挂括号止损止盈
          </button>
          <button
            type="button"
            class="action-btn"
            disabled={activeEngine.actionHistory.length === 0}
            onClick={execUndo}
          >
            ↶ 撤销 ({activeEngine.actionHistory.length})
          </button>
        </div>
        {orderNotice && <div class="wb-toast" style={{ marginTop: '8px' }}>{orderNotice}</div>}
      </div>
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      title="② 复盘与回测"
      subtitle={
        isFutures
          ? '商品期货独立模式 · T+0 双向保证金 · 逐日盯市强平 × 多核回测'
          : 'A股现货独立模式 · T+1 仅做多 · 100股整手 × 涨跌停与印花税'
      }
      topActions={
        <div class="ws-wrap">
          <a
            href={`./replay.html?market=${isFutures ? 'futures' : 'ashare'}&symbol=${encodeURIComponent(symbol)}&period=${period}`}
            class="ws-sm-btn is-primary"
            title="进入全新重构的独立全屏 TradingView 级手动回测与 K 线回放终端"
          >
            ▶ 独立专业回测终端 ↗
          </a>
          <div class="market-lock-bar" role="group" aria-label="市场账户物理隔离切换">
            <button
              type="button"
              class={`market-lock-btn ${!isFutures ? 'is-active' : ''}`}
              title="A股账户 (T+1 · 仅做多 · 100股整手 · 印花税)"
              onClick={() =>
                navigateTo('workbench', {
                  market: 'ashare',
                  query: { symbol: isFuturesCode(symbol) ? '588000' : symbol },
                })
              }
            >
              <span>A股 T+1</span>
              <span class="lock-detail"> · 仅做多 · 100股整手 · 印花税</span>
            </button>
            <button
              type="button"
              class={`market-lock-btn ${isFutures ? 'is-active' : ''}`}
              title="期货账户 (T+0 · 保证金 · 多空双向 · 强平)"
              onClick={() =>
                navigateTo('workbench', {
                  market: 'futures',
                  query: { symbol: isFuturesCode(symbol) ? symbol : 'RB0' },
                })
              }
            >
              <span>期货 T+0</span>
              <span class="lock-detail"> · 保证金 · 多空双向 · 强平</span>
            </button>
          </div>
        </div>
      }
      leftTitle={isFutures ? '期货合约与策略' : 'A股标的与策略'}
      leftMeta={period === 'daily' ? '日线' : period === 'weekly' ? '周线' : '60m'}
      rightTitle={isFutures ? '期货双向风控与下单' : 'A股做多风控与下单'}
      rightMeta={isFutures ? 'T+0 保证金' : 'T+1 仅做多'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
