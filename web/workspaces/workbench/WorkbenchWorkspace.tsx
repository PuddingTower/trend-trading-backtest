/**
 * 02 复盘与回测核心工作台 (web/workspaces/workbench/WorkbenchWorkspace.tsx)
 *
 * Candle Ledger v3.0 · Optical Instrument Precision:
 *   1. A股 (T+1 · 仅做多 · 100股整手 · 涨跌停 · 佣金+印花税) 与 期货 (T+0 · 保证金 · 多空双向 · 逐日盯市强平) 物理级隔离；
 *   2. 手动逐根复盘 (TradingEngine) 与 规则自动回测 (BacktestEngine) 100% 共用 src/core/orders.js + src/core/backtestEngine.js；
 *   3. 三层 120fps Canvas (ChartEngine)：4-Batch 蜡烛线 + 交互式 2N 风控走廊 0ms 仓位反算 + 同轨因果连线；
 *   4. 8 席机构级量化分析抽屉：净值回撤 / 月度热力 / MAE-MFE / 500 路径蒙特卡洛 / 滚动归因 / WFE 与 2D 曲面 (含 TPE 贝叶斯 & 多核 Worker) / 多策略组合器 / 因果审计 (leakProbe + 9 大黑天鹅压力)。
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
import { HardwareLed, Icon } from '../../components/Icons.tsx';
import { StatusStamp } from '../../components/InstitutionalPrimitives.tsx';
import { ThreePaneShell } from '../../components/ThreePaneShell.tsx';
import { runTypedTpeOptimization } from '../../engine/analytics/institutionalAnalytics.ts';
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
import {
  isSymbolCompatibleWithMarket,
  resolveMarketSymbol,
  type CockpitState,
  type MarketKey,
} from '../../store/cockpitStore.ts';
import {
  formatCompactNumber,
  formatPrice,
  formatSignedPct,
  inferPriceDecimals,
  type AssetPrecisionKind,
} from '../../utils/format.ts';
import {
  InstitutionalAnalyticsDrawer,
  type AnalyticsDrawerTab,
  type LeakAuditSummary,
  type PboSummaryState,
  type TpeRunState,
} from './InstitutionalAnalyticsDrawer.tsx';
import {
  buildStrategyGrid,
  computeDataHash,
  loadPersistentJournal,
  recordGridAndComputeDsr,
  savePersistentJournal,
} from './trialJournalStore.ts';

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

type PeriodKind = 'daily' | 'weekly' | '60m';
type AdjustKind = 'qfq' | 'hfq' | 'none';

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

function inferAssetKind(code: string, isFutures: boolean): AssetPrecisionKind {
  if (isFutures) return 'futures';
  if (/^(?:sh|sz)?(?:51|56|58|159)\d{3,4}$/i.test(code)) return 'etf';
  if (/^(?:88|sh000|sz399|comm_fut)/i.test(code)) return 'index';
  return 'ashare';
}

function formatInputPrice(val: number, decimals: number): string {
  if (!Number.isFinite(val) || val <= 0) return '';
  return val.toFixed(decimals);
}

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
  const marketKey: MarketKey = isFutures ? 'futures' : 'ashare';
  const rawQuerySym = (route.query.symbol || '').trim();
  const routeResolvedSymbol = resolveMarketSymbol(rawQuerySym, marketKey);

  const [symbol, setSymbol] = useState<string>(routeResolvedSymbol);
  const [symbolInput, setSymbolInput] = useState<string>(routeResolvedSymbol);
  const [period, setPeriod] = useState<PeriodKind>('daily');
  const [adjust, setAdjust] = useState<AdjustKind>('qfq');
  const [bars, setBars] = useState<BarRecord[]>([]);
  const [barsOwnerKey, setBarsOwnerKey] = useState<string>('');
  const [symbolName, setSymbolName] = useState<string>(routeResolvedSymbol);
  const [dataSourceLabel, setDataSourceLabel] = useState<string>('本地静态分片');
  const [loadingBars, setLoadingBars] = useState<boolean>(false);
  const [threeSysOverlay, setThreeSysOverlay] = useState<ThreeSystemOverlay | null>(null);

  // Guard strictly compatible symbol synchronously so cross-market switches never leak stale A-share/Futures codes
  const activeSymbol = isSymbolCompatibleWithMarket(symbol, marketKey) ? symbol : routeResolvedSymbol;
  const activeOwnerKey = `${marketKey}:${activeSymbol}:${period}:${isFutures ? 'none' : adjust}`;

  // Chart tools & overlays (mobile <768px defaults 2N corridor off so candles stay uncluttered; 1-click toggleable)
  const [activeTool, setActiveTool] = useState<DrawingToolKind>('cursor');
  const [logScale, setLogScale] = useState<boolean>(true);
  const [magnetSnap, setMagnetSnap] = useState<boolean>(true);
  const [showMA, setShowMA] = useState<boolean>(true);
  const [showMA60, setShowMA60] = useState<boolean>(true);
  const [showVP, setShowVP] = useState<boolean>(false);
  const [showSupertrend, setShowSupertrend] = useState<boolean>(false);
  const [showPivots, setShowPivots] = useState<boolean>(false);
  const [showStrategyLinks, setShowStrategyLinks] = useState<boolean>(true);
  const [corridorEnabled, setCorridorEnabled] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  );
  const [drawings, setDrawings] = useState<ChartDrawingItem[]>([]);
  const [crosshair, setCrosshair] = useState<CrosshairSnapshot | null>(null);

  // Replay & Blind training state (playSpeedMs=320 matches <option value="320">2x 常速</option> — never blank!)
  const [replayCursor, setReplayCursor] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playSpeedMs, setPlaySpeedMs] = useState<number>(320);
  const [blindSession, setBlindSession] = useState<BlindSessionState | null>(null);

  // Strictly isolated TradingEngine instances per market
  const ashareEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'ashare' }));
  const futuresEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'futures' }));
  const loadSeqRef = useRef<number>(0);
  const [engineRev, setEngineRev] = useState<number>(0);
  const [orderNotice, setOrderNotice] = useState<string>('');

  // Order & 2N Risk Corridor parameters
  const [accountCapital, setAccountCapital] = useState<number>(200000);
  const [riskPct, setRiskPct] = useState<number>(0.01);
  const [orderDir, setOrderDir] = useState<'long' | 'short'>('long');
  const [entryPrice, setEntryPrice] = useState<number>(0);
  const [stopPrice, setStopPrice] = useState<number>(0);
  const [targetPrice, setTargetPrice] = useState<number>(0);
  const [entryInputStr, setEntryInputStr] = useState<string>('');
  const [stopInputStr, setStopInputStr] = useState<string>('');
  const [targetInputStr, setTargetInputStr] = useState<string>('');
  const [customLots, setCustomLots] = useState<number | null>(null);

  // Strategy & 8-Tab Institutional Analytics Drawer
  const [strategyId, setStrategyId] = useState<string>('maCross');
  const [drawerOpen, setDrawerOpen] = useState<boolean>(true);
  const [drawerExpanded, setDrawerExpanded] = useState<boolean>(false);
  const [drawerTab, setDrawerTab] = useState<AnalyticsDrawerTab>('overview');
  const [optimizing, setOptimizing] = useState<boolean>(false);
  const [optProgress, setOptProgress] = useState<string>('');
  const [optResult, setOptResult] = useState<OptimizeGridResponse | null>(null);
  const [tpeState, setTpeState] = useState<TpeRunState | null>(null);
  const [pboSummary, setPboSummary] = useState<PboSummaryState | null>(null);
  const [leakAudit, setLeakAudit] = useState<LeakAuditSummary | null>(null);

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartEngineRef = useRef<ChartEngine | null>(null);

  // Synchronize URL symbol / market changes with cross-market compatibility lock
  useEffect(() => {
    const nextSym = resolveMarketSymbol(rawQuerySym, marketKey);
    setSymbol(nextSym);
    setSymbolInput(nextSym);
    setBlindSession(null);
    setIsPlaying(false);
    if (!isFutures) {
      setOrderDir('long');
    }
  }, [isFutures, marketKey, rawQuerySym]);

  const assetKind = inferAssetKind(activeSymbol, isFutures);

  // Resolve contract/market specification from shared src/markets/instrumentSpec.js
  // Enforces ETF 3-decimal tick (0.001) & stamp-tax exemption cleanly.
  const tradeSpecInfo = useMemo(() => {
    const isEtf = !isFutures && assetKind === 'etf';
    const resolved = resolveTradeSpec(activeSymbol);
    if (resolved.ok && resolved.spec) {
      const spec = {
        ...resolved.spec,
        market: marketKey,
        tick: isEtf ? 0.001 : Number(resolved.spec.tick) || (isFutures ? 1 : 0.01),
        limitPct: isEtf
          ? /^(?:588|159)\d{3}$/.test(activeSymbol)
            ? 0.2
            : 0.1
          : resolved.spec.limitPct,
        stampTax: isEtf ? null : resolved.spec.stampTax,
        tradable: true,
      };
      return { spec, warning: resolved.warning || null, parsed: resolved.parsed };
    }
    if (isFutures) {
      const preset = FUTURES_QUICK_PRESETS.find((p) => p.sym === activeSymbol) || FUTURES_QUICK_PRESETS[0];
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
    return {
      spec: {
        ...ASHARE_SPEC,
        name: activeSymbol,
        market: 'ashare',
        tick: isEtf ? 0.001 : 0.01,
        limitPct: /^(?:68|30|588|159)\d{3,4}$/.test(activeSymbol) ? 0.2 : 0.1,
        stampTax: isEtf ? null : ASHARE_SPEC.stampTax,
        tradable: true,
      },
      warning: null,
      parsed: null,
    };
  }, [activeSymbol, assetKind, isFutures, marketKey]);

  const activeEngine = isFutures ? futuresEngineRef.current : ashareEngineRef.current;
  const specTick = Number(tradeSpecInfo.spec.tick) || (assetKind === 'etf' ? 0.001 : isFutures ? 1 : 0.01);
  const priceDecimals = inferPriceDecimals(activeSymbol, assetKind, specTick);

  const syncCorridorPrices = (en: number, st: number, tg: number, dec = priceDecimals): void => {
    setEntryPrice(en);
    setStopPrice(st);
    setTargetPrice(tg);
    setEntryInputStr(formatInputPrice(en, dec));
    setStopInputStr(formatInputPrice(st, dec));
    setTargetInputStr(formatInputPrice(tg, dec));
  };

  // Reset & configure active market's TradingEngine when symbol/spec/capital changes
  useEffect(() => {
    activeEngine.useSpec(tradeSpecInfo.spec);
    activeEngine.reset(accountCapital);
    setOrderNotice('');
    setOptResult(null);
    setTpeState(null);
    setPboSummary(null);
    setLeakAudit(null);
    setEngineRev((r) => r + 1);
  }, [activeEngine, tradeSpecInfo.spec, accountCapital]);

  // Load K-line bars with request-id cancellation & strict cross-market symbol guard
  const loadSymbolBars = async (forceLive = false): Promise<void> => {
    const targetMarket: MarketKey = isFutures ? 'futures' : 'ashare';
    const targetSym = resolveMarketSymbol(activeSymbol, targetMarket);
    if (!isSymbolCompatibleWithMarket(targetSym, targetMarket)) return;

    const reqId = ++loadSeqRef.current;
    const ownerTag = `${targetMarket}:${targetSym}:${period}:${targetMarket === 'futures' ? 'none' : adjust}`;
    setLoadingBars(true);

    const commitLoaded = (
      nextBars: BarRecord[],
      nextName: string,
      sourceLbl: string,
      overlay: ThreeSystemOverlay | null,
    ): boolean => {
      if (loadSeqRef.current !== reqId) return false;
      setBars(nextBars);
      setBarsOwnerKey(ownerTag);
      setSymbolName(nextName);
      setDataSourceLabel(sourceLbl);
      setThreeSysOverlay(overlay);
      setLoadingBars(false);
      return true;
    };

    try {
      const snap = store.portalSnapshot;
      const idxData = store.sectorsIndex;

      if (!forceLive && period === 'daily' && targetMarket === 'ashare') {
        const hasStaticBarChunk = Boolean(
          idxData &&
            (idxData.sectors.some((s) => s.code === targetSym) ||
              idxData.stockPool.some((s) => s.code === targetSym)),
        );
        const chunk = hasStaticBarChunk
          ? await fetchStaticJson<BarChunkJson>(`./observatory/data/bars_chunks/${targetSym}.json`)
          : null;
        if (loadSeqRef.current !== reqId) return;
        if (chunk?.bars && chunk.bars.length >= 5) {
          commitLoaded(
            tuplesToBars(chunk.bars),
            chunk.detail?.name || idxData?.stockPool.find((s) => s.code === targetSym)?.name || targetSym,
            `静态分片 bars_chunks/${targetSym}`,
            {
              pLine: chunk.detail?.pLine?.proj
                ? { proj: chunk.detail.pLine.proj, exited: chunk.detail.pLine.exited, label: '对数高压线' }
                : undefined,
              box20: chunk.detail?.box20,
              keyLevels: chunk.detail?.keyLevels,
            },
          );
          return;
        }

        const etfJson = await fetchStaticJson<EtfBarsJson>('./observatory/data/arena_etf_bars.json');
        if (loadSeqRef.current !== reqId) return;
        const etfTuples = etfJson?.etfBars?.[targetSym];
        if (etfTuples && etfTuples.length >= 5) {
          const preset = ASHARE_QUICK_PRESETS.find((p) => p.code === targetSym);
          commitLoaded(tuplesToBars(etfTuples), preset?.name || targetSym, '场内 ETF 快照库', null);
          return;
        }

        const mktJson = await fetchStaticJson<MarketBundleJson>('./observatory/data/market_bundle.json');
        if (loadSeqRef.current !== reqId) return;
        const idxEntry = mktJson?.indices?.[targetSym];
        if (idxEntry?.bars && idxEntry.bars.length >= 5) {
          commitLoaded(
            tuplesToBars(idxEntry.bars),
            idxEntry.name || targetSym,
            '静态指数包',
            targetSym === '883421' && idxData?.broadGate
              ? {
                  pLine: {
                    proj: idxData.broadGate.pLineProj,
                    exited: !idxData.broadGate.underPressure,
                    label: '全A高压线',
                  },
                }
              : null,
          );
          return;
        }
      }

      // Live 3-Tier fetchBars (strictly guarded by targetMarket & reqId)
      const parsed = parseSymbol(targetSym);
      if (parsed.ok) {
        const live = await fetchBars({
          market: targetMarket,
          symbol: targetSym,
          secid: parsed.secid,
          sinaSymbol: (parsed as { sinaCode?: string }).sinaCode || null,
          period,
          adjust: targetMarket === 'futures' ? 'none' : adjust,
          withSettlement: targetMarket === 'futures' && period === 'daily',
        });
        if (loadSeqRef.current !== reqId) return;
        if (live.ok && Array.isArray(live.bars) && live.bars.length >= 5) {
          commitLoaded(
            live.bars as BarRecord[],
            live.name || (parsed as { name?: string }).name || targetSym,
            `实时直连 (${live.source})`,
            null,
          );
          return;
        }
      }

      // Deterministic offline anchor fallback
      const mktJson = await fetchStaticJson<MarketBundleJson>('./observatory/data/market_bundle.json');
      if (loadSeqRef.current !== reqId) return;
      const anchorKey = targetMarket === 'futures' ? 'comm_fut' : 'sh000001';
      const anchorTuples =
        mktJson?.indices?.[anchorKey]?.bars ||
        snap?.replayReal?.[anchorKey]?.map(
          (b) => [b[0], b[1], b[2], b[3], b[4], 15000] as [string, number, number, number, number, number?],
        ) ||
        [];
      const anchorBars = tuplesToBars(anchorTuples);
      if (targetMarket === 'futures') {
        const liveSnap = snap?.futuresSnap?.find((f) => f.sym === targetSym);
        const preset = FUTURES_QUICK_PRESETS.find((p) => p.sym === targetSym);
        const refClose = liveSnap?.close || preset?.fallbackClose || 3156;
        commitLoaded(
          scaleAnchorBarsToPrice(anchorBars, refClose, specTick),
          liveSnap?.name || preset?.name || tradeSpecInfo.spec.name || targetSym,
          '静态商品基准对齐序列',
          null,
        );
      } else {
        const preset = ASHARE_QUICK_PRESETS.find((p) => p.code === targetSym);
        const refClose = targetSym === '510300' ? 3.948 : targetSym === '600519' ? 1528.0 : 24.6;
        commitLoaded(
          scaleAnchorBarsToPrice(anchorBars, refClose, specTick),
          preset?.name || targetSym,
          '静态大盘基准对齐序列',
          null,
        );
      }
    } finally {
      if (loadSeqRef.current === reqId) setLoadingBars(false);
    }
  };

  useEffect(() => {
    void loadSymbolBars(false);
  }, [activeSymbol, isFutures, period, adjust]);

  // Only expose bars belonging to the active market/symbol to prevent stale cross-market 2N anchors
  const matchedBars = barsOwnerKey === activeOwnerKey ? bars : [];
  const activeSeries = blindSession ? blindSession.bars : matchedBars;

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
  const currentBar = activeSeries.length > 0 ? activeSeries[effectiveCursor - 1] || null : null;
  const prevBar = effectiveCursor >= 2 && activeSeries.length > 0 ? activeSeries[effectiveCursor - 2] : null;

  useEffect(() => {
    if (currentBar) {
      activeEngine.setBarContext(currentBar, prevBar, prevBar?.close ?? null);
    }
  }, [activeEngine, currentBar, prevBar]);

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

  // Re-anchor 2N Risk Corridor strictly to the active series' real close & ATR on every market/symbol/bars change
  // Eliminates the +600pt floating RB0 corridor bug!
  useEffect(() => {
    if (!activeSeries.length) {
      syncCorridorPrices(0, 0, 0, priceDecimals);
      return;
    }
    const anchorBar = activeSeries[Math.min(activeSeries.length - 1, Math.max(0, effectiveCursor - 1))];
    if (!anchorBar || !(anchorBar.close > 0)) return;
    const atrSeries =
      activeSeries.length >= 5
        ? computeAtrSeries(activeSeries, Math.min(20, activeSeries.length - 1))
        : [];
    const anchorAtrRaw = atrSeries[Math.min(atrSeries.length - 1, Math.max(0, effectiveCursor - 1))];
    const anchorAtr =
      typeof anchorAtrRaw === 'number' && anchorAtrRaw > 0 ? anchorAtrRaw : anchorBar.close * 0.02;
    const px = roundTick(anchorBar.close, specTick);
    const twoN = Math.max(specTick * 2, anchorAtr * 2);
    const dir = isFutures ? orderDir : 'long';
    const nextStop =
      dir === 'long'
        ? roundTick(Math.max(specTick, px - twoN), specTick)
        : roundTick(px + twoN, specTick);
    const nextTarget =
      dir === 'long'
        ? roundTick(px + twoN * 2, specTick)
        : roundTick(Math.max(specTick, px - twoN * 2), specTick);
    syncCorridorPrices(px, nextStop, nextTarget, priceDecimals);
    setCustomLots(null);
  }, [activeSymbol, isFutures, activeSeries, specTick, priceDecimals]);

  const currentEquity = currentBar ? activeEngine.getTotalEquity(currentBar.close) : activeEngine.cash;

  const corridorState: RiskCorridorState | null = useMemo(() => {
    if (!currentBar || !(entryPrice > 0) || !(stopPrice > 0)) return null;
    // Extra safety guard: ensure corridor is within plausible band of currentBar.close (never floating +/-50% off-scale)
    const ratio = entryPrice / Math.max(1e-6, currentBar.close);
    if (ratio < 0.4 || ratio > 2.2) return null;
    return {
      enabled: corridorEnabled,
      market: marketKey,
      symbol: activeSymbol,
      direction: isFutures ? orderDir : 'long',
      entryPrice,
      stopPrice,
      targetPrice: targetPrice || currentBar.close * (orderDir === 'short' && isFutures ? 0.9 : 1.1),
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
    marketKey,
    activeSymbol,
    isFutures,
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

  // Shared BacktestEngine on visibleBarsSlice for same-track Strategy vs Manual comparison
  const strategyBacktest = useMemo(() => {
    if (visibleBarsSlice.length < 15) return null;
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const params = {
      ...(strat.params || {}),
      ...(isFutures ? {} : { bothWays: false }),
    };
    const signals = strat.signals(visibleBarsSlice, params);
    const engine = new BacktestEngine(visibleBarsSlice, tradeSpecInfo.spec, {
      capital: accountCapital,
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

  const manualEquityCurve = useMemo(() => {
    if (!visibleBarsSlice.length) return [];
    return activeEngine.buildFloatingEquitySeries(visibleBarsSlice) as Array<{ date: string; equity: number }>;
  }, [activeEngine, visibleBarsSlice, engineRev]);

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

  const vpOverlay = useMemo(() => {
    if (!showVP || visibleBarsSlice.length < 10) return null;
    const vp = volumeProfile(visibleBarsSlice.slice(-160), { bins: 36, tick: specTick });
    if (!vp) return null;
    return { bins: vp.bins, pocPrice: vp.poc.price, vah: vp.vah, val: vp.val };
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
      symbol: activeSymbol,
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

  useEffect(() => {
    const ce = chartEngineRef.current;
    if (!ce) return;
    ce.setData(activeSeries, {
      visibleEndIdx: effectiveCursor,
      visibleBars: Math.min(140, Math.max(30, effectiveCursor)),
      resetScroll: true,
    });
  }, [activeSeries]);

  useEffect(() => {
    chartEngineRef.current?.setReplayCursor(effectiveCursor, false);
  }, [effectiveCursor]);

  useEffect(() => {
    chartEngineRef.current?.applyConfig({
      theme: store.theme,
      upDownMode: store.upDownMode,
      logScale,
      magnetSnap,
      activeTool,
      symbol: activeSymbol,
      corridor: corridorState,
      causalTrades,
      drawings,
      onCorridorChange: (next) => {
        const en = roundTick(next.entryPrice, specTick);
        const st = roundTick(next.stopPrice, specTick);
        const tg = roundTick(next.targetPrice, specTick);
        syncCorridorPrices(en, st, tg, priceDecimals);
      },
      layer0Options: {
        symbol: activeSymbol,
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
    activeSymbol,
    specTick,
    priceDecimals,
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
      notes.push(
        `隔日开盘成交待平仓单：${resolvedPending.lots} 手 @ ${formatPrice(resolvedPending.exitPrice, activeSymbol, assetKind, specTick)}`,
      );
    }

    const cond = activeEngine.evaluateConditional(nextBar, nextIdx);
    if (cond.closed?.length) {
      const c0 = cond.closed[0];
      notes.push(
        `触发条件单 (${c0.exitTag || c0.exitReason})：平仓 @ ${formatPrice(c0.exitPrice, activeSymbol, assetKind, specTick)}`,
      );
    }
    if (cond.deferred?.message) notes.push(cond.deferred.message);

    const marginEvt = activeEngine.queueMarginExtreme(nextBar, nextIdx);
    if (marginEvt?.message) notes.push(marginEvt.message);

    if (notes.length > 0) setOrderNotice(notes.join(' | '));
    setReplayCursor(nextCursor);
    setEngineRev((r) => r + 1);
  };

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

  // Start Blind Training
  const startBlindTraining = (): void => {
    if (matchedBars.length < 50) {
      setOrderNotice('当前历史 K 线不足 50 根，无法抽取盲测区间');
      return;
    }
    const rangeLen = Math.min(110, Math.max(45, Math.floor(matchedBars.length * 0.6)));
    const picked = pickBlindSegment(
      [{ name: `${symbolName} (${activeSymbol})`, symbol: { symbol: activeSymbol }, bars: matchedBars }],
      { rangeLen, seed: Date.now() },
    ) as BlindSessionState | null;
    if (!picked) return;
    activeEngine.reset(accountCapital);
    setBlindSession(picked);
    setIsPlaying(false);
    setOrderNotice('已进入盲测训练：后续 K 线已物理截断，推进至最后一根自动结算。');
    setEngineRev((r) => r + 1);
  };

  // Multi-Core Web Worker Parameter Grid Optimization + Purged CSCV PBO + DSR/MinTRL
  const handleRunWorkerOptimizer = async (): Promise<void> => {
    if (visibleBarsSlice.length < 40 || optimizing) return;
    setOptimizing(true);
    setDrawerOpen(true);
    setDrawerTab('wfe');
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

      const dataHash = computeDataHash(
        activeSymbol,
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

  // Typed Non-Throwing TPE Bayes Optimization (fixes P0 TypeError: e is not iterable!)
  const handleRunTpeOptimizer = (): void => {
    if (visibleBarsSlice.length < 40 || optimizing) return;
    setDrawerOpen(true);
    setDrawerTab('wfe');
    try {
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const strat = getStrategy(strategyId) || STRATEGIES[0];
      const rawGrid = buildStrategyGrid(strategyId);
      const space = Object.entries(rawGrid).map(([name, options]) => ({
        name,
        type: 'choice' as const,
        options,
      }));
      const res = runTypedTpeOptimization({
        bars: visibleBarsSlice,
        spec: tradeSpecInfo.spec as unknown as Record<string, unknown>,
        strategy: strat,
        space,
        baseParams: isFutures ? { bothWays: true } : { bothWays: false },
        objective: 'sharpe',
        engineOpts: { capital: accountCapital, rules: rulesFor(tradeSpecInfo.spec) },
        nTrials: 18,
        startup: 6,
        seed: 7,
      });
      const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      setTpeState({
        summary: {
          ranked: res.ranked,
          trials: res.trials,
          best: res.best,
          pruned: res.pruned,
          evaluated: res.evaluated,
          savings: res.savings,
        },
        plateau: res.plateau,
        pareto: res.pareto,
        elapsedMs,
      });
      setOptProgress(
        res.best
          ? `TPE 贝叶斯完成 ${res.trials.length} 组 · 最优参数 ${JSON.stringify(res.best.params)}`
          : 'TPE 贝叶斯寻优已完成',
      );
    } catch (err) {
      setOptProgress(`TPE 异常：${err instanceof Error ? err.message : String(err)}`);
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

  // Order Execution Helpers
  const effectiveLots = Math.max(1, customLots ?? corridorSizing?.suggestedLots ?? 1);

  const execOpenOrder = (dir: 'long' | 'short'): void => {
    if (!currentBar) return;
    try {
      const fillPx = roundTick(currentBar.close, specTick);
      const res =
        dir === 'long'
          ? activeEngine.openLong(activeSymbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1)
          : activeEngine.openShort(activeSymbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1);
      if (stopPrice > 0) {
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
      activeSymbol,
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
          ? `已平仓 ${res.trade.lots} 手 @ ${formatPrice(res.trade.exitPrice, activeSymbol, assetKind, specTick)}，净盈亏 ¥${formatCompactNumber(res.trade.netPnL, 2)}`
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
    : `${symbolName} (${activeSymbol})`;

  const manualStats = activeEngine.getComprehensiveStatistics(currentBar?.close || 0, effectiveCursor);
  const pos = activeEngine.position;
  const futuresMargin = isFutures && currentBar ? activeEngine.marginState(currentBar.close) : null;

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
  // Left Pane: Symbol Search, Timeframe/Adjust, Strategy Engine & Pool
  // -------------------------------------------------------------------------
  const submitCustomSymbol = (e: Event): void => {
    e.preventDefault();
    const clean = symbolInput.trim();
    if (!clean) return;
    const nextMarket: MarketKey = isSymbolCompatibleWithMarket(clean, 'futures') ? 'futures' : 'ashare';
    navigateTo('workbench', {
      market: nextMarket,
      query: { symbol: resolveMarketSymbol(clean, nextMarket) },
    });
  };

  const leftPane = (
    <div>
      <div class="ws-section">
        <form onSubmit={submitCustomSymbol} style={{ display: 'flex', gap: '6px', marginBottom: '8px' }}>
          <input
            class="field-input mono"
            value={symbolInput}
            placeholder={isFutures ? '合约代码如 RB0 / AU0' : '代码如 600519 / 588000'}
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
              class={`ws-sm-btn${period === p ? ' is-active' : ''}`}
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
            <Icon name="refresh" size={13} />
            <span>{loadingBars ? '拉取中' : '实时源'}</span>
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
                class={`ws-sm-btn${adjust === k ? ' is-active' : ''}`}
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
          <h3 class="ws-h3">同轨策略引擎</h3>
          <span class="ws-muted mono">orders.js</span>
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
              {s.name}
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
            <Icon name="bolt" size={13} />
            <span>{optimizing ? '寻优中...' : '多核寻优'}</span>
          </button>
          <button
            type="button"
            class="ws-sm-btn"
            disabled={optimizing || visibleBarsSlice.length < 40}
            onClick={handleRunTpeOptimizer}
          >
            <Icon name="target" size={13} />
            <span>TPE 贝叶斯</span>
          </button>
          <button
            type="button"
            class="ws-sm-btn"
            disabled={visibleBarsSlice.length < 30}
            onClick={handleRunLeakProbe}
          >
            <Icon name="probe" size={13} />
            <span>因果审计</span>
          </button>
        </div>
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">{isFutures ? '主力期货合约池' : 'A股信号与 ETF 池'}</h3>
          <span class="ws-muted tabular-nums">
            {isFutures
              ? FUTURES_QUICK_PRESETS.length
              : ASHARE_QUICK_PRESETS.length + (store.sectorsIndex?.stockPool.length || 0)}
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
                  class={`data-row ws-row-btn${activeSymbol === fut.sym ? ' is-selected' : ''}`}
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
                  sub: `${s.sig} · 止损位 ${formatPrice(s.stop, s.code, inferAssetKind(s.code, false))}`,
                })),
            ].map((item) => (
              <button
                key={item.code}
                type="button"
                class={`data-row ws-row-btn${activeSymbol === item.code ? ' is-selected' : ''}`}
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
  // Center Pane: Single-Row Toolbar + 3-Layer 120fps Canvas + Transport + 8-Tab Drawer
  // -------------------------------------------------------------------------
  const hudBar =
    crosshair ||
    (currentBar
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
      <div class="wb-toolbar">
        <div class="ws-wrap" style={{ flexWrap: 'nowrap' }}>
          {([
            ['cursor', '指针'],
            ['corridor', '2N走廊'],
            ['hline', '水平线'],
            ['segment', '线段'],
            ['ray', '射线'],
            ['ruler', '尺'],
            ['rrbox', '盈亏框'],
          ] as const).map(([toolKey, label]) => (
            <button
              key={toolKey}
              type="button"
              class={`ws-sm-btn${
                toolKey === 'corridor'
                  ? corridorEnabled
                    ? ' is-active'
                    : ''
                  : activeTool === toolKey
                    ? ' is-active'
                    : ''
              }`}
              onClick={() => {
                if (toolKey === 'corridor') setCorridorEnabled((v) => !v);
                else setActiveTool(toolKey);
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
              <Icon name="trash" size={12} />
              <span>{drawings.length}</span>
            </button>
          )}
        </div>

        <div class="ws-wrap" style={{ flexWrap: 'nowrap' }}>
          <button type="button" class={`ws-sm-btn${logScale ? ' is-active' : ''}`} onClick={() => setLogScale((v) => !v)}>
            LOG
          </button>
          <button type="button" class={`ws-sm-btn${magnetSnap ? ' is-active' : ''}`} onClick={() => setMagnetSnap((v) => !v)}>
            磁吸
          </button>
          <button type="button" class={`ws-sm-btn${showMA ? ' is-active' : ''}`} onClick={() => setShowMA((v) => !v)}>
            MA
          </button>
          <button type="button" class={`ws-sm-btn${showVP ? ' is-active' : ''}`} onClick={() => setShowVP((v) => !v)}>
            VP
          </button>
          <button type="button" class={`ws-sm-btn${showSupertrend ? ' is-active' : ''}`} onClick={() => setShowSupertrend((v) => !v)}>
            ST
          </button>
          <button type="button" class={`ws-sm-btn${showPivots ? ' is-active' : ''}`} onClick={() => setShowPivots((v) => !v)}>
            Pivot
          </button>
          <button
            type="button"
            class={`ws-sm-btn${showStrategyLinks ? ' is-active' : ''}`}
            onClick={() => setShowStrategyLinks((v) => !v)}
          >
            同轨规则
          </button>
        </div>
      </div>

      <div class="wb-canvas-stage">
        <div class="wb-hud tabular-nums">
          <strong>{displayTitle}</strong>
          {hudBar && (
            <>
              <span class="ws-muted mono">
                {identityMasked ? `T+${(crosshair?.barIdx ?? effectiveCursor - 1) + 1}` : hudBar.date}
              </span>
              <span>开 {formatPrice(hudBar.open, activeSymbol, assetKind, specTick)}</span>
              <span>高 {formatPrice(hudBar.high, activeSymbol, assetKind, specTick)}</span>
              <span>低 {formatPrice(hudBar.low, activeSymbol, assetKind, specTick)}</span>
              <span>收 {formatPrice(hudBar.close, activeSymbol, assetKind, specTick)}</span>
              <PctText pct={hudBar.chgPct} />
            </>
          )}
          {!identityMasked && <span class="ws-muted">{dataSourceLabel}</span>}
          {blindInfo?.answer && (
            <StatusStamp kind="pass" code="盲测结算" label={blindInfo.answer} />
          )}
        </div>
        <div class="wb-canvas-host" ref={chartHostRef} />
      </div>

      <div class="wb-replay-bar">
        <div class="ws-wrap" style={{ flexWrap: 'nowrap' }}>
          <button
            type="button"
            class="ws-sm-btn"
            title="回到区间起点"
            onClick={() => {
              setIsPlaying(false);
              activeEngine.reset(accountCapital);
              setReplayCursor(Math.min(Math.max(25, Math.floor(activeSeries.length * 0.3)), activeSeries.length));
              setOrderNotice('已重置至区间起点并清空模拟持仓');
              setEngineRev((r) => r + 1);
            }}
          >
            <Icon name="skipStart" size={13} />
            <span>起点</span>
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
            <Icon name="stepBack" size={13} />
            <span>上根</span>
          </button>
          <button
            type="button"
            class="ws-sm-btn is-primary"
            disabled={effectiveCursor >= activeSeries.length}
            onClick={stepForwardOneBar}
          >
            <span>下根</span>
            <Icon name="stepForward" size={13} />
          </button>
          <button
            type="button"
            class={`ws-sm-btn${isPlaying ? ' is-active' : ''}`}
            disabled={effectiveCursor >= activeSeries.length}
            onClick={() => setIsPlaying((p) => !p)}
          >
            <Icon name={isPlaying ? 'pause' : 'play'} size={13} />
            <span>{isPlaying ? '暂停' : '连播'}</span>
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
            <Icon name="skipEnd" size={13} />
            <span>全量</span>
          </button>
          {blindSession ? (
            <button
              type="button"
              class="ws-sm-btn is-active"
              onClick={() => {
                setBlindSession(null);
                setOrderNotice('已退出盲测训练，恢复完整历史序列');
              }}
            >
              退出盲测
            </button>
          ) : (
            <button type="button" class="ws-sm-btn" onClick={startBlindTraining}>
              <Icon name="shuffle" size={13} />
              <span>盲测训练</span>
            </button>
          )}
        </div>

        <div class="ws-wrap tabular-nums" style={{ flexWrap: 'nowrap' }}>
          <span class="ws-muted mono">
            {effectiveCursor}/{activeSeries.length} · 2N {formatPrice(currentAtr20 * 2, activeSymbol, assetKind, specTick)}
          </span>
          <button
            type="button"
            class={`ws-sm-btn${drawerOpen ? ' is-active' : ''}`}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            <Icon name={drawerOpen ? 'chevronDown' : 'chevronRight'} size={13} />
            <span>{drawerOpen ? '收起分析' : '机构分析'}</span>
          </button>
        </div>
      </div>

      {drawerOpen && (
        <InstitutionalAnalyticsDrawer
          activeTab={drawerTab}
          onSelectTab={setDrawerTab}
          expanded={drawerExpanded}
          onToggleExpanded={() => setDrawerExpanded((v) => !v)}
          onClose={() => setDrawerOpen(false)}
          theme={store.theme}
          upDownMode={store.upDownMode}
          isFutures={isFutures}
          symbol={activeSymbol}
          assetKind={assetKind}
          specTick={specTick}
          spec={tradeSpecInfo.spec as unknown as Record<string, unknown>}
          accountCapital={accountCapital}
          visibleBars={visibleBarsSlice}
          strategyId={strategyId}
          strategyBacktest={strategyBacktest}
          manualStats={manualStats}
          manualTrades={activeEngine.tradesHistory}
          manualEquityCurve={manualEquityCurve}
          identityMasked={identityMasked}
          optimizing={optimizing}
          optProgress={optProgress}
          optResult={optResult}
          tpeState={tpeState}
          pboSummary={pboSummary}
          leakAudit={leakAudit}
          onRunWorkerOptimizer={() => void handleRunWorkerOptimizer()}
          onRunTpeOptimizer={handleRunTpeOptimizer}
          onRunLeakProbe={handleRunLeakProbe}
          onFocusBarRange={(s, e) => chartEngineRef.current?.focusBarRange(s, e)}
        />
      )}
    </div>
  );

  // -------------------------------------------------------------------------
  // Right Pane: Strictly Isolated A-Share (T+1) vs Futures (T+0) Risk Panel
  // -------------------------------------------------------------------------
  const rightPane = !isFutures ? (
    <div>
      <div class="ws-section">
        <div class="ws-hair-panel" style={{ borderLeft: '2px solid var(--up)', marginBottom: '8px' }}>
          <div class="ws-row" style={{ marginBottom: '2px' }}>
            <span style={{ fontWeight: 600, fontSize: '12px', color: 'var(--up)' }}>
              A 股现货 · T+1 · 仅做多 · 100股整手
            </span>
            <HardwareLed tone="live" />
          </div>
          <div class="ws-muted">
            {assetKind === 'etf'
              ? '场内 ETF（3位小数 · 免印花税）'
              : 'A 股股票（卖出 0.05% 印花税 + 万2.5佣金最低¥5）'}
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
            <div class="ws-kpi-label">持仓股数</div>
            <div class="ws-kpi-val">{pos ? `${pos.lots * 100} 股` : '空仓'}</div>
            <div class="ws-muted">
              {pos && currentBar
                ? `浮盈 ¥${formatCompactNumber(activeEngine.calcFloatingPnL(currentBar.close), 0)}`
                : '无持仓'}
            </div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">T+1 与涨跌停</div>
            <div class={`ws-kpi-val ${tPlus1Locked ? 'tone-warn' : ''}`} style={{ fontSize: '13px' }}>
              {pos ? (tPlus1Locked ? 'T+1 锁仓' : '可卖出平仓') : '未持仓'}
            </div>
            {ashareUpLimit && ashareDnLimit && (
              <div class="ws-muted mono" style={{ whiteSpace: 'nowrap', fontSize: '10.5px' }}>
                涨{formatPrice(ashareUpLimit, activeSymbol, assetKind, specTick)} / 跌
                {formatPrice(ashareDnLimit, activeSymbol, assetKind, specTick)}
              </div>
            )}
          </div>
        </div>
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">2N 风控走廊与整手反算</h3>
          <span class="ws-muted mono">0ms 联动</span>
        </div>

        <div class="ws-wrap" style={{ marginBottom: '8px' }}>
          {[0.005, 0.01, 0.015, 0.02].map((r) => (
            <button
              key={r}
              type="button"
              class={`ws-sm-btn${Math.abs(riskPct - r) < 1e-6 ? ' is-active' : ''}`}
              onClick={() => {
                setRiskPct(r);
                setCustomLots(null);
              }}
            >
              {(r * 100).toFixed(1)}%
            </button>
          ))}
        </div>

        <div class="field-grid" style={{ marginBottom: '8px' }}>
          <div>
            <label class="field-label" for="wb-as-entry">买入价</label>
            <input
              id="wb-as-entry"
              class="field-input mono"
              type="number"
              step={String(specTick)}
              value={entryInputStr}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                setEntryInputStr(raw);
                setEntryPrice(Number(raw) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-as-stop">止损位 (2N)</label>
            <input
              id="wb-as-stop"
              class="field-input mono"
              type="number"
              step={String(specTick)}
              value={stopInputStr}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                setStopInputStr(raw);
                setStopPrice(Number(raw) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-as-target">目标止盈位</label>
            <input
              id="wb-as-target"
              class="field-input mono"
              type="number"
              step={String(specTick)}
              value={targetInputStr}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                setTargetInputStr(raw);
                setTargetPrice(Number(raw) || 0);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-as-lots">委托手数 (×100股)</label>
            <input
              id="wb-as-lots"
              class="field-input mono"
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
              <strong style={{ color: 'var(--accent)', fontSize: '13.5px' }}>{corridorSizing.unitLabel}</strong>
            </div>
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <span class="ws-muted">预计锁亏 / 盈亏比</span>
              <span class="mono">
                ¥{formatCompactNumber(corridorSizing.actualRiskCash, 0)} · {corridorSizing.rrRatio.toFixed(2)}R
              </span>
            </div>
            <div class="ws-row">
              <span class="ws-muted">全额市值 / 双边税费</span>
              <span class="mono">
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
          <button type="button" class="action-btn" disabled={!pos} onClick={execClosePosition}>
            卖出平仓 {tPlus1Locked ? '(隔日)' : ''}
          </button>
          <button type="button" class="action-btn" disabled={!pos} onClick={execAddPosition}>
            金字塔加仓
          </button>
          <button type="button" class="action-btn" disabled={!pos} onClick={execAttachBracket}>
            更新止损位
          </button>
        </div>
        <button
          type="button"
          class="action-btn"
          style={{ width: '100%', marginTop: '6px' }}
          disabled={activeEngine.actionHistory.length === 0}
          onClick={execUndo}
        >
          <Icon name="undo" size={14} />
          <span>撤销上一步 ({activeEngine.actionHistory.length})</span>
        </button>
        {orderNotice && <div class="wb-toast" style={{ marginTop: '8px' }}>{orderNotice}</div>}
      </div>
    </div>
  ) : (
    <div>
      <div class="ws-section">
        <div class="ws-hair-panel" style={{ borderLeft: '2px solid var(--accent)', marginBottom: '8px' }}>
          <div class="ws-row" style={{ marginBottom: '2px' }}>
            <span style={{ fontWeight: 600, fontSize: '12px', color: 'var(--accent)' }}>
              商品期货 · T+0 双向保证金 · 逐日盯市
            </span>
            <HardwareLed tone="accent" />
          </div>
          <div class="ws-muted tabular-nums mono">
            乘数 {String(tradeSpecInfo.spec.multiplier)} · 跳价 {specTick} · 保证金{' '}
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
            <div class="ws-kpi-label">持仓与风险度</div>
            <div class="ws-kpi-val" style={{ fontSize: '13.5px' }}>
              {pos ? `${pos.direction === 'long' ? '多' : '空'} ${pos.lots}手` : '空仓'}
            </div>
            <div class="ws-muted mono">
              {futuresMargin ? `风险度 ${(futuresMargin.riskRatio * 100).toFixed(1)}%` : '占用 0%'}
            </div>
          </div>
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">维持强平线</div>
            <div class="ws-kpi-val tone-warn mono" style={{ fontSize: '13.5px' }}>
              {futuresMargin?.liqPrice
                ? formatPrice(futuresMargin.liqPrice, activeSymbol, 'futures', specTick)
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
          <h3 class="ws-h3">2N 风控走廊与保证金反算</h3>
          <span class="ws-muted mono">0ms 联动</span>
        </div>

        <div class="wb-order-grid" style={{ marginBottom: '8px' }}>
          <button
            type="button"
            class={`action-btn${orderDir === 'long' ? ' wb-btn-up' : ''}`}
            onClick={() => {
              setOrderDir('long');
              if (currentBar) {
                const dist = Math.abs(entryPrice - stopPrice) || currentAtr20 * 2;
                syncCorridorPrices(
                  entryPrice || roundTick(currentBar.close, specTick),
                  roundTick(Math.max(specTick, (entryPrice || currentBar.close) - dist), specTick),
                  roundTick((entryPrice || currentBar.close) + dist * 2, specTick),
                );
              }
            }}
          >
            ▲ 做多走廊
          </button>
          <button
            type="button"
            class={`action-btn${orderDir === 'short' ? ' wb-btn-down' : ''}`}
            onClick={() => {
              setOrderDir('short');
              if (currentBar) {
                const dist = Math.abs(entryPrice - stopPrice) || currentAtr20 * 2;
                syncCorridorPrices(
                  entryPrice || roundTick(currentBar.close, specTick),
                  roundTick((entryPrice || currentBar.close) + dist, specTick),
                  roundTick(Math.max(specTick, (entryPrice || currentBar.close) - dist * 2), specTick),
                );
              }
            }}
          >
            ▼ 做空走廊
          </button>
        </div>

        <div class="ws-wrap" style={{ marginBottom: '8px' }}>
          {[0.005, 0.01, 0.015, 0.02].map((r) => (
            <button
              key={r}
              type="button"
              class={`ws-sm-btn${Math.abs(riskPct - r) < 1e-6 ? ' is-active' : ''}`}
              onClick={() => {
                setRiskPct(r);
                setCustomLots(null);
              }}
            >
              {(r * 100).toFixed(1)}%
            </button>
          ))}
        </div>

        <div class="field-grid" style={{ marginBottom: '8px' }}>
          <div>
            <label class="field-label" for="wb-fu-entry">开仓价</label>
            <input
              id="wb-fu-entry"
              class="field-input mono"
              type="number"
              step={String(specTick)}
              value={entryInputStr}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                setEntryInputStr(raw);
                setEntryPrice(Number(raw) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-fu-stop">止损位 (2N)</label>
            <input
              id="wb-fu-stop"
              class="field-input mono"
              type="number"
              step={String(specTick)}
              value={stopInputStr}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                setStopInputStr(raw);
                setStopPrice(Number(raw) || 0);
                setCustomLots(null);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-fu-target">目标止盈位</label>
            <input
              id="wb-fu-target"
              class="field-input mono"
              type="number"
              step={String(specTick)}
              value={targetInputStr}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                setTargetInputStr(raw);
                setTargetPrice(Number(raw) || 0);
              }}
            />
          </div>
          <div>
            <label class="field-label" for="wb-fu-lots">委托手数</label>
            <input
              id="wb-fu-lots"
              class="field-input mono"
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
              <strong style={{ color: 'var(--accent)', fontSize: '13.5px' }}>{corridorSizing.suggestedLots} 手</strong>
            </div>
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <span class="ws-muted">预计锁亏 / 盈亏比</span>
              <span class="mono">
                ¥{formatCompactNumber(corridorSizing.actualRiskCash, 0)} · {corridorSizing.rrRatio.toFixed(2)}R
              </span>
            </div>
            <div class="ws-row">
              <span class="ws-muted">保证金占用</span>
              <span class="mono">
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
            ▲ 买多 ({effectiveLots}手)
          </button>
          <button
            type="button"
            class="action-btn wb-btn-down"
            disabled={Boolean(pos)}
            onClick={() => execOpenOrder('short')}
          >
            ▼ 卖空 ({effectiveLots}手)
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
            更新止损位
          </button>
          <button
            type="button"
            class="action-btn"
            disabled={activeEngine.actionHistory.length === 0}
            onClick={execUndo}
          >
            <Icon name="undo" size={14} />
            <span>撤销 ({activeEngine.actionHistory.length})</span>
          </button>
        </div>
        {orderNotice && <div class="wb-toast" style={{ marginTop: '8px' }}>{orderNotice}</div>}
      </div>
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      workspaceCode="02"
      title="复盘与回测"
      subtitle={isFutures ? '商品期货 · T+0 双向保证金' : 'A 股现货 · T+1 仅做多'}
      topActions={
        <div class="ws-wrap">
          <div class="market-lock-bar" role="group" aria-label="市场账户物理隔离切换">
            <button
              type="button"
              class={`market-lock-btn${!isFutures ? ' is-active' : ''}`}
              title="A股账户 (T+1 · 仅做多 · 100股整手 · 印花税)"
              onClick={() =>
                navigateTo('workbench', {
                  market: 'ashare',
                  query: { symbol: resolveMarketSymbol(activeSymbol, 'ashare') },
                })
              }
            >
              <HardwareLed tone={!isFutures ? 'live' : 'idle'} />
              <span>A股 T+1</span>
            </button>
            <button
              type="button"
              class={`market-lock-btn${isFutures ? ' is-active' : ''}`}
              title="期货账户 (T+0 · 保证金 · 多空双向 · 强平)"
              onClick={() =>
                navigateTo('workbench', {
                  market: 'futures',
                  query: { symbol: resolveMarketSymbol(activeSymbol, 'futures') },
                })
              }
            >
              <HardwareLed tone={isFutures ? 'accent' : 'idle'} />
              <span>期货 T+0</span>
            </button>
          </div>
          <a
            href={`./replay.html?market=${marketKey}&symbol=${encodeURIComponent(activeSymbol)}&period=${period}`}
            class="ws-sm-btn is-primary"
            title="打开独立全屏回放终端"
          >
            <Icon name="replay" size={13} />
            <span>打开回放终端</span>
            <Icon name="arrowUpRight" size={12} />
          </a>
        </div>
      }
      leftTitle={isFutures ? '期货合约与策略' : 'A股标的与策略'}
      leftMeta={period === 'daily' ? '日线' : period === 'weekly' ? '周线' : '60m'}
      rightTitle={isFutures ? '期货双向风控' : 'A股做多风控'}
      rightMeta={isFutures ? 'T+0 保证金' : 'T+1 仅做多'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
