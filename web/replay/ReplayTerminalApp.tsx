/**
 * Candle Ledger Replay v3.0 — Unified Optical Instrument Precision Terminal
 *
 * Independent standalone page (`/replay.html`), visually & functionally unified with Candle Ledger v3.0:
 *   - Unified Obsidian Studio Dark / Alabaster Precision Light & CN/INTL polarity synced with `cl_v2_prefs`
 *   - Responsive 390x844 mobile drawer (`rightOpen` auto-collapsed <=960px + `.tv-mobile-drawer-backdrop`)
 *   - Institutional Tearsheet in bottom dock (Equity+Underwater, Monthly Matrix, MAE/MFE, Monte Carlo Cone, 2D Surface & TPE)
 *   - 100% shared core engines: ChartEngine + TradingEngine + BacktestEngine + WorkerPool + institutionalAnalytics
 */

import type { VNode } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { TradingEngine } from '../../src/app/tradingEngine.js';
import { BacktestEngine } from '../../src/core/backtestEngine.js';
import { barsToCSV, downloadText, parseCSV, tradesToCSV } from '../../src/data/csvIO.js';
import { roundTick, rulesFor } from '../../src/markets/marketRules.js';
import { blindBadge, canReveal } from '../../src/replay/blind.js';
import { computeMetrics } from '../../src/report/metrics.js';
import { atr as computeAtrSeries } from '../../src/strategy/indicators.js';
import { getStrategy, STRATEGIES } from '../../src/strategy/library.js';
import { cscvPbo } from '../../src/validation/cscv.js';
import { futureInvarianceProbe, rewriteBarsAfter, signalPrefixProbe } from '../../src/validation/leakProbe.js';
import { BrandMark, HardwareLed, Icon } from '../components/Icons.tsx';
import {
  buildInstitutionalAnalyticsBundle,
  compute2DSensitivitySurface,
  runTypedTpeOptimization,
  runWalkForwardAndSensitivitySurface,
  type TradeRecordLike,
  type WalkForwardAndSurfaceResult,
} from '../engine/analytics/institutionalAnalytics.ts';
import type { BarRecord } from '../engine/bridge/columnarBars.ts';
import type { ThreeSystemOverlay } from '../engine/chart/CandleBatcher.ts';
import { ChartEngine, type CrosshairSnapshot } from '../engine/chart/ChartEngine.ts';
import {
  computeRiskCorridorSizing,
  type ActivePositionOverlay,
  type CausalTradeLink,
  type ChartDrawingItem,
  type DrawingToolKind,
  type OrderLineDragKind,
  type PendingEntryOverlay,
  type RiskCorridorState,
} from '../engine/chart/RiskCorridor.ts';
import { getSharedWorkerPool, type OptimizeGridResponse } from '../engine/workers/workerPool.ts';
import { formatCompactNumber, formatPrice, formatSignedPct, inferPriceDecimals } from '../utils/format.ts';
import {
  EquityUnderwaterCanvas,
  MaeMfeScatterCanvas,
  MonteCarloConeCanvas,
  MonthlyReturnsHeatmap,
  RMultipleHistogramSvg,
  SensitivitySurfaceHeatmap,
} from '../workspaces/workbench/AnalyticsCharts.tsx';
import {
  ASHARE_REPLAY_PRESETS,
  buildBlindTrainingSession,
  buildReplayReviewMarkdown,
  computeCausalOverlays,
  evaluatePendingEntryOnBar,
  FUTURES_REPLAY_PRESETS,
  inferReplayAssetKind,
  isFuturesSymbol,
  loadDrawingsForKey,
  loadPinnedSymbols,
  loadReplayBars,
  loadReplayPrefs,
  loadSectorsStockCatalog,
  resolveReplaySpec,
  saveDrawingsForKey,
  savePinnedSymbols,
  saveReplayPrefs,
  STRATEGY_OPTIMIZER_SPECS,
  type BlindSessionEnhanced,
  type PendingEntryOrder,
  type ReplayAdjust,
  type ReplayJournalNote,
  type ReplayMarket,
  type ReplayPeriod,
  type ReplayPresetItem,
} from './replayHelpers.tsx';
import { IndicatorsModal, ShortcutsModal, SymbolSearchModal, TextAnnotationModal, ToolSvg } from './ReplayModals.tsx';

type RightTabKind = 'trade' | 'watchlist' | 'strategy';
type BottomTabKind = 'positions' | 'trades' | 'equity' | 'tester' | 'journal';
type TearsheetSubTab = 'underwater' | 'calendar' | 'maemfe' | 'montecarlo';

interface LeakAuditSummary {
  strategyId: string;
  prefixOk: boolean;
  prefixNote: string;
  futureOk: boolean;
  futureNote: string;
}

interface ReplayStepSnapshot {
  cursor: number;
  engineState: Record<string, unknown>;
  pendingEntry: PendingEntryOrder | null;
}

function isEditableEl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function readInitialParams(): { market: ReplayMarket; symbol: string; period: ReplayPeriod } {
  if (typeof window === 'undefined') return { market: 'futures', symbol: 'RB0', period: 'daily' };
  const qs = new URLSearchParams(window.location.search);
  const rawSym = (qs.get('symbol') || '').trim();
  const rawMkt = (qs.get('market') || '').trim().toLowerCase();
  const rawPer = (qs.get('period') || 'daily').trim().toLowerCase();

  let market: ReplayMarket = rawMkt === 'ashare' ? 'ashare' : rawMkt === 'futures' ? 'futures' : 'futures';
  if (!rawMkt && rawSym) {
    market = isFuturesSymbol(rawSym) ? 'futures' : 'ashare';
  }
  const symbol = rawSym
    ? market === 'futures'
      ? rawSym.toUpperCase()
      : rawSym
    : market === 'futures'
      ? 'RB0'
      : '588000';
  const period: ReplayPeriod =
    rawPer === 'weekly' || rawPer === 'monthly' || rawPer === '4h' || rawPer === '60m' ? rawPer : 'daily';
  return { market, symbol, period };
}

const JOURNAL_STORAGE_KEY = 'candle_replay_pro_journal_v1';

function loadJournalNotes(): Record<string, ReplayJournalNote> {
  try {
    const raw = localStorage.getItem(JOURNAL_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, ReplayJournalNote>) : {};
  } catch {
    return {};
  }
}

function restoreEngineSnapshot(engine: TradingEngine, snap: Record<string, unknown>): void {
  engine.cash = Number(snap.cash) || engine.initialCapital;
  engine.position = snap.position ? JSON.parse(JSON.stringify(snap.position)) : null;
  engine.tradesHistory = Array.isArray(snap.tradesHistory) ? JSON.parse(JSON.stringify(snap.tradesHistory)) : [];
  engine.tradeMarkers = Array.isArray(snap.tradeMarkers) ? JSON.parse(JSON.stringify(snap.tradeMarkers)) : [];
  engine.equitySnapshots = Array.isArray(snap.equitySnapshots) ? JSON.parse(JSON.stringify(snap.equitySnapshots)) : [];
  engine.pendingLiquidation = snap.pendingLiquidation ? JSON.parse(JSON.stringify(snap.pendingLiquidation)) : null;
  engine.pendingExit = snap.pendingExit ? JSON.parse(JSON.stringify(snap.pendingExit)) : null;
}

function formatNumInput(v: number, dec: number): string {
  if (!Number.isFinite(v) || v <= 0) return '';
  return v.toFixed(dec);
}

export function ReplayTerminalApp(): VNode {
  const init = useMemo(() => readInitialParams(), []);
  const initPrefs = useMemo(() => loadReplayPrefs(), []);

  // Theme & Persisted Preferences (synced with main SPA `cl_v2_prefs`)
  const [theme, setTheme] = useState<'dark' | 'light'>(initPrefs.theme);
  const [upDownMode, setUpDownMode] = useState<'cn' | 'intl'>(initPrefs.upDownMode);
  const [logScale, setLogScale] = useState<boolean>(initPrefs.logScale);
  const [magnetSnap, setMagnetSnap] = useState<boolean>(initPrefs.magnetSnap);
  const [playSpeedMs, setPlaySpeedMs] = useState<number>(initPrefs.playSpeedMs);
  const [accountCapital, setAccountCapital] = useState<number>(initPrefs.accountCapital);
  const [riskPct, setRiskPct] = useState<number>(initPrefs.riskPct);
  const [showMA, setShowMA] = useState<boolean>(initPrefs.showMA);
  const [showMA60, setShowMA60] = useState<boolean>(initPrefs.showMA60);
  const [showVP, setShowVP] = useState<boolean>(initPrefs.showVP);
  const [showSupertrend, setShowSupertrend] = useState<boolean>(initPrefs.showSupertrend);
  const [showPivots, setShowPivots] = useState<boolean>(initPrefs.showPivots);
  const [autoAttachBracket, setAutoAttachBracket] = useState<boolean>(initPrefs.autoAttachBracket);
  const [blindPoolMode, setBlindPoolMode] = useState<'pool' | 'current'>(initPrefs.blindPoolMode);
  const [blindNormalizePrice, setBlindNormalizePrice] = useState<boolean>(initPrefs.blindNormalizePrice);

  // Market & Instrument State
  const [market, setMarket] = useState<ReplayMarket>(init.market);
  const [symbol, setSymbol] = useState<string>(init.symbol);
  const [symbolName, setSymbolName] = useState<string>(init.symbol);
  const [period, setPeriod] = useState<ReplayPeriod>(init.period);
  const [adjust, setAdjust] = useState<ReplayAdjust>('qfq');
  const [bars, setBars] = useState<BarRecord[]>([]);
  const [loadingBars, setLoadingBars] = useState<boolean>(false);
  const [dataSourceLabel, setDataSourceLabel] = useState<string>('初始化中...');
  const [threeSysOverlay, setThreeSysOverlay] = useState<ThreeSystemOverlay | null>(null);
  const [extraStocks, setExtraStocks] = useState<ReplayPresetItem[]>([]);
  const [pinnedCodes, setPinnedCodes] = useState<string[]>(() => loadPinnedSymbols());
  const [csvDragOver, setCsvDragOver] = useState<boolean>(false);

  // Chart Engine & Drawing Tools State (v3.0 Optical Blue `#2F81F7`)
  const [activeTool, setActiveTool] = useState<DrawingToolKind>('cursor');
  const [drawColor, setDrawColor] = useState<string>('#2F81F7');
  const [showStrategyLinks, setShowStrategyLinks] = useState<boolean>(false);
  const [corridorEnabled, setCorridorEnabled] = useState<boolean>(false);
  const [corridorPinned, setCorridorPinned] = useState<boolean>(false);
  const [drawings, setDrawings] = useState<ChartDrawingItem[]>([]);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [crosshair, setCrosshair] = useState<CrosshairSnapshot | null>(null);
  const [pendingTextAnchor, setPendingTextAnchor] = useState<{ barIdx: number; price: number } | null>(null);

  // Bar Replay & Blind Session State
  const [replayCursor, setReplayCursor] = useState<number>(0);
  const [replayCutMode, setReplayCutMode] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [blindSession, setBlindSession] = useState<BlindSessionEnhanced | null>(null);
  const [blindRevealedEarly, setBlindRevealedEarly] = useState<boolean>(false);

  // Isolated Trading Engines + Atomic Rewind Stack + Pending Entry Order
  const ashareEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'ashare' }));
  const futuresEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'futures' }));
  const stepSnapshotsRef = useRef<ReplayStepSnapshot[]>([]);
  const loadSeqRef = useRef<number>(0);
  const [engineRev, setEngineRev] = useState<number>(0);
  const [toastMsg, setToastMsg] = useState<string>('');
  const [pendingEntry, setPendingEntry] = useState<PendingEntryOrder | null>(null);

  // Order & 2N Risk Corridor Controls
  const [orderDir, setOrderDir] = useState<'long' | 'short'>('long');
  const [entryPrice, setEntryPrice] = useState<number>(0);
  const [stopPrice, setStopPrice] = useState<number>(0);
  const [targetPrice, setTargetPrice] = useState<number>(0);
  const [customLots, setCustomLots] = useState<number | null>(null);
  const [trailPct, setTrailPct] = useState<number>(0);
  const [pendingTriggerInput, setPendingTriggerInput] = useState<number>(0);
  const [pendingOrderType, setPendingOrderType] = useState<'stop' | 'limit'>('stop');

  // Strategy Tester, Editable Params, Optimizer, WFE & Institutional Tearsheet
  const [strategyId, setStrategyId] = useState<string>('maCross');
  const [customStrategyParams, setCustomStrategyParams] = useState<Record<string, number>>({});
  const [optimizing, setOptimizing] = useState<boolean>(false);
  const [optProgress, setOptProgress] = useState<string>('');
  const [optResult, setOptResult] = useState<OptimizeGridResponse | null>(null);
  const [wfResult, setWfResult] = useState<WalkForwardAndSurfaceResult | null>(null);
  const [pboSummary, setPboSummary] = useState<{ pbo: number | null; note?: string } | null>(null);
  const [leakAudit, setLeakAudit] = useState<LeakAuditSummary | null>(null);
  const [tearsheetSubTab, setTearsheetSubTab] = useState<TearsheetSubTab>('underwater');
  const [tearsheetSource, setTearsheetSource] = useState<'auto' | 'manual' | 'strategy'>('auto');
  const [journalMap, setJournalMap] = useState<Record<string, ReplayJournalNote>>(() => loadJournalNotes());
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState<string>('');
  const [tagDraft, setTagDraft] = useState<string>('趋势突破');

  // Layout Panels: Mobile `<=960px` defaults `rightOpen = false` so K-line canvas keeps full viewport width!
  const [rightOpen, setRightOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth > 960 : true,
  );
  const [rightTab, setRightTab] = useState<RightTabKind>('trade');
  const [bottomOpen, setBottomOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth > 640 : true,
  );
  const [bottomTab, setBottomTab] = useState<BottomTabKind>('positions');
  const [bottomHeight, setBottomHeight] = useState<number>(240);
  const [zenMode, setZenMode] = useState<boolean>(false);
  const [symbolModalOpen, setSymbolModalOpen] = useState<boolean>(false);
  const [indicatorsModalOpen, setIndicatorsModalOpen] = useState<boolean>(false);
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState<boolean>(false);

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartEngineRef = useRef<ChartEngine | null>(null);
  const csvFileInputRef = useRef<HTMLInputElement | null>(null);
  const dockDragRef = useRef<{ startY: number; startH: number } | null>(null);

  const isFutures = market === 'futures';
  const activeEngine = isFutures ? futuresEngineRef.current : ashareEngineRef.current;
  const assetKind = blindSession?.priceNormalized ? 'ashare' : inferReplayAssetKind(symbol, market);
  const baseSpecInfo = useMemo(() => resolveReplaySpec(symbol, market), [symbol, market]);
  const activeSpec = useMemo(() => {
    if (blindSession?.priceNormalized) {
      return {
        ...baseSpecInfo.spec,
        tick: blindSession.blindTick,
        multiplier: isFutures ? 10 : 100,
        marginRate: isFutures ? 0.1 : 1.0,
      };
    }
    return baseSpecInfo.spec;
  }, [baseSpecInfo.spec, blindSession, isFutures]);
  const specTick = Number(activeSpec.tick) || (assetKind === 'etf' ? 0.001 : isFutures ? 1 : 0.01);
  const priceDecimals = inferPriceDecimals(symbol, assetKind, specTick);

  const allPresets = useMemo(() => {
    const merged = [...FUTURES_REPLAY_PRESETS, ...ASHARE_REPLAY_PRESETS, ...extraStocks];
    const known = new Set(merged.map((x) => x.code));
    const customPinned: ReplayPresetItem[] = pinnedCodes
      .filter((code) => !known.has(code))
      .map((code) => {
        const fut = isFuturesSymbol(code);
        return {
          code,
          name: `自定义 ${code}`,
          market: fut ? 'futures' : 'ashare',
          exchange: fut ? 'FUT' : code.startsWith('6') || code.startsWith('5') ? 'SH' : 'SZ',
          tag: '自选收藏',
          tick: fut ? 1 : /^(?:51|56|58|159)/.test(code) ? 0.001 : 0.01,
          mult: fut ? 10 : 100,
        };
      });
    return [...customPinned, ...merged];
  }, [extraStocks, pinnedCodes]);

  const drawingBucketKey = blindSession ? '' : `${market}:${symbol}:${period}`;

  // Persist user preferences (syncing theme & polarity to both Replay and main SPA `cl_v2_prefs`)
  useEffect(() => {
    saveReplayPrefs({
      theme,
      upDownMode,
      logScale,
      magnetSnap,
      playSpeedMs,
      accountCapital,
      riskPct,
      showMA,
      showMA60,
      showVP,
      showSupertrend,
      showPivots,
      autoAttachBracket,
      blindPoolMode,
      blindNormalizePrice,
    });
  }, [
    theme,
    upDownMode,
    logScale,
    magnetSnap,
    playSpeedMs,
    accountCapital,
    riskPct,
    showMA,
    showMA60,
    showVP,
    showSupertrend,
    showPivots,
    autoAttachBracket,
    blindPoolMode,
    blindNormalizePrice,
  ]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-updown', upDownMode);
  }, [theme, upDownMode]);

  // Cross-tab synchronization with main SPA `cl_v2_prefs`
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== 'cl_v2_prefs' || !e.newValue) return;
      try {
        const p = JSON.parse(e.newValue) as Record<string, unknown>;
        if (p.theme === 'dark' || p.theme === 'light') setTheme(p.theme);
        if (p.upDownMode === 'cn' || p.upDownMode === 'intl') setUpDownMode(p.upDownMode);
      } catch {
        // ignore
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.set('market', market);
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('period', period);
    window.history.replaceState(null, '', url.toString());
  }, [market, symbol, period]);

  useEffect(() => {
    void loadSectorsStockCatalog().then((items) => {
      if (items.length) setExtraStocks(items);
    });
  }, []);

  useEffect(() => {
    if (blindSession) {
      setDrawings([]);
      setSelectedDrawingId(null);
      return;
    }
    setDrawings(loadDrawingsForKey(drawingBucketKey));
    setSelectedDrawingId(null);
  }, [drawingBucketKey, blindSession]);

  const handleDrawingsChanged = useCallback(
    (next: ChartDrawingItem[]) => {
      setDrawings(next);
      if (drawingBucketKey) saveDrawingsForKey(drawingBucketKey, next);
    },
    [drawingBucketKey],
  );

  useEffect(() => {
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const spec = STRATEGY_OPTIMIZER_SPECS[strat.id];
    const next: Record<string, number> = {};
    if (spec) {
      for (const f of spec.fields) {
        const v = Number(strat.params?.[f.key]);
        if (Number.isFinite(v)) next[f.key] = v;
      }
    }
    setCustomStrategyParams(next);
    setOptResult(null);
    setWfResult(null);
    setPboSummary(null);
    setLeakAudit(null);
  }, [strategyId]);

  useEffect(() => {
    activeEngine.useSpec(activeSpec);
    activeEngine.reset(accountCapital);
    stepSnapshotsRef.current = [];
    setPendingEntry(null);
    setOptResult(null);
    setWfResult(null);
    setPboSummary(null);
    setLeakAudit(null);
    setEngineRev((r) => r + 1);
  }, [activeEngine, activeSpec, accountCapital]);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(''), 4400);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const togglePinSymbol = useCallback(
    (code: string) => {
      setPinnedCodes((prev) => {
        const exists = prev.includes(code);
        const next = exists ? prev.filter((c) => c !== code) : [code, ...prev];
        savePinnedSymbols(next);
        showToast(exists ? `已从自选移除 ${code}` : `已收藏 ${code} 至自选池顶部`);
        return next;
      });
    },
    [showToast],
  );

  const fetchCurrentSymbol = useCallback(
    async (forceLive = false) => {
      const reqId = ++loadSeqRef.current;
      setLoadingBars(true);
      try {
        const res = await loadReplayBars({
          symbol,
          market,
          period,
          adjust,
          tick: specTick,
          forceLive,
        });
        if (loadSeqRef.current !== reqId) return;
        setBars(res.bars);
        setSymbolName(res.name);
        setDataSourceLabel(res.caveat ? `${res.sourceLabel} · ${res.caveat}` : res.sourceLabel);
        setThreeSysOverlay(res.threeSystem);
        if (forceLive) {
          showToast(
            res.bars.length
              ? `已同步 ${res.name} (${res.bars.length} 根 · ${res.sourceLabel})`
              : '行情同步失败，请检查网络',
          );
        }
      } finally {
        if (loadSeqRef.current === reqId) setLoadingBars(false);
      }
    },
    [symbol, market, period, adjust, specTick, showToast],
  );

  useEffect(() => {
    setBlindSession(null);
    setBlindRevealedEarly(false);
    setIsPlaying(false);
    setReplayCutMode(false);
    setCorridorPinned(false);
    setPendingEntry(null);
    stepSnapshotsRef.current = [];
    if (!isFutures) setOrderDir('long');
    void fetchCurrentSymbol(false);
  }, [fetchCurrentSymbol, isFutures]);

  const activeSeries = blindSession ? blindSession.bars : bars;

  useEffect(() => {
    if (!activeSeries.length) {
      setReplayCursor(0);
      return;
    }
    if (blindSession) {
      setReplayCursor(Math.min(activeSeries.length, Math.max(30, blindSession.revealIdx || 35)));
      return;
    }
    setReplayCursor(activeSeries.length);
  }, [activeSeries, blindSession]);

  const effectiveCursor = Math.max(1, Math.min(activeSeries.length, replayCursor || activeSeries.length));
  const currentBar = activeSeries[effectiveCursor - 1] || null;
  const prevBar = effectiveCursor >= 2 ? activeSeries[effectiveCursor - 2] : null;
  const visibleBarsSlice = useMemo(() => activeSeries.slice(0, effectiveCursor), [activeSeries, effectiveCursor]);

  useEffect(() => {
    if (currentBar) {
      activeEngine.setBarContext(currentBar, prevBar, prevBar?.close ?? null);
    }
  }, [activeEngine, currentBar, prevBar]);

  const currentAtr20 = useMemo(() => {
    if (visibleBarsSlice.length < 5) return (currentBar?.close || 10) * 0.02;
    const arr = computeAtrSeries(visibleBarsSlice, Math.min(20, visibleBarsSlice.length - 1));
    const last = arr[arr.length - 1];
    return typeof last === 'number' && last > 0 ? last : (currentBar?.close || 10) * 0.02;
  }, [visibleBarsSlice, currentBar]);

  const recenterCorridor = useCallback(
    (dirOverride?: 'long' | 'short', unpin = true) => {
      if (!currentBar) return;
      const px = roundTick(currentBar.close, specTick);
      const twoN = Math.max(specTick * 2, currentAtr20 * 2);
      const dir = isFutures ? (dirOverride ?? orderDir) : 'long';
      setEntryPrice(px);
      setStopPrice(dir === 'long' ? roundTick(Math.max(specTick, px - twoN), specTick) : roundTick(px + twoN, specTick));
      setTargetPrice(
        dir === 'long' ? roundTick(px + twoN * 2, specTick) : roundTick(Math.max(specTick, px - twoN * 2), specTick),
      );
      setPendingTriggerInput(
        dir === 'long'
          ? roundTick(px + currentAtr20 * 0.6, specTick)
          : roundTick(Math.max(specTick, px - currentAtr20 * 0.6), specTick),
      );
      setCustomLots(null);
      if (unpin) setCorridorPinned(false);
    },
    [currentBar, specTick, currentAtr20, isFutures, orderDir],
  );

  // Auto-follow latest bar price & live 2N whenever flat and unpinned
  useEffect(() => {
    if (!currentBar || activeEngine.position || corridorPinned) return;
    const px = roundTick(currentBar.close, specTick);
    const twoN = Math.max(specTick * 2, currentAtr20 * 2);
    const dir = isFutures ? orderDir : 'long';
    setEntryPrice(px);
    setStopPrice(dir === 'long' ? roundTick(Math.max(specTick, px - twoN), specTick) : roundTick(px + twoN, specTick));
    setTargetPrice(
      dir === 'long' ? roundTick(px + twoN * 2, specTick) : roundTick(Math.max(specTick, px - twoN * 2), specTick),
    );
  }, [activeSeries, effectiveCursor, currentBar?.close, currentAtr20, specTick, isFutures, orderDir, corridorPinned, activeEngine.position]);

  const currentEquity = currentBar ? activeEngine.getTotalEquity(currentBar.close) : activeEngine.cash;
  const pos = activeEngine.position;
  const futuresMargin = isFutures && currentBar ? activeEngine.marginState(currentBar.close) : null;

  const corridorState: RiskCorridorState | null = useMemo(() => {
    if (!currentBar) return null;
    return {
      enabled: corridorEnabled,
      market,
      symbol,
      direction: isFutures ? orderDir : 'long',
      entryPrice: entryPrice || currentBar.close,
      stopPrice: stopPrice || currentBar.close * 0.95,
      targetPrice: targetPrice || currentBar.close * 1.1,
      equity: Math.max(1000, currentEquity),
      riskPct,
      atr20: currentAtr20,
      multiplier: isFutures ? Number(activeSpec.multiplier) || 10 : 100,
      tick: specTick,
      marginRate: isFutures ? Number(activeSpec.marginRate) || 0.1 : 1.0,
      limitPct: !isFutures ? Number(activeSpec.limitPct) || 0.1 : null,
      prevClose: prevBar?.close ?? null,
    };
  }, [
    corridorEnabled,
    market,
    symbol,
    isFutures,
    orderDir,
    entryPrice,
    stopPrice,
    targetPrice,
    currentEquity,
    riskPct,
    currentAtr20,
    activeSpec,
    specTick,
    prevBar,
    currentBar,
    engineRev,
  ]);

  const corridorSizing = useMemo(
    () => (corridorState ? computeRiskCorridorSizing(corridorState) : null),
    [corridorState],
  );

  const effectiveLots = Math.max(1, customLots ?? corridorSizing?.suggestedLots ?? 1);

  const activePositionOverlay: ActivePositionOverlay | null = useMemo(() => {
    if (!pos || !currentBar) return null;
    const stopOrder = (pos.orders || []).find((o: { kind?: string; price?: number }) => o.kind === 'stop');
    const tpOrder = (pos.orders || []).find((o: { kind?: string; price?: number }) => o.kind === 'take_profit');
    return {
      direction: pos.direction === 'short' ? 'short' : 'long',
      entryPrice: pos.entryPrice,
      entryIdx: pos.entryIndex,
      lots: pos.lots,
      unitText: isFutures ? `${pos.lots}手` : `${pos.lots * 100}股`,
      floatingPnL: activeEngine.calcFloatingPnL(currentBar.close),
      stopPrice: stopOrder?.price ?? pos.stop ?? null,
      targetPrice: tpOrder?.price ?? null,
      liqPrice: futuresMargin?.liqPrice ?? null,
    };
  }, [pos, currentBar, isFutures, activeEngine, futuresMargin, engineRev]);

  const pendingEntryOverlay: PendingEntryOverlay | null = useMemo(() => {
    if (!pendingEntry || pos) return null;
    return {
      direction: pendingEntry.direction,
      orderType: pendingEntry.orderType,
      price: pendingEntry.triggerPrice,
      lots: pendingEntry.lots,
      unitText: isFutures ? `${pendingEntry.lots}手` : `${pendingEntry.lots * 100}股`,
      stopPrice: pendingEntry.stopPrice ?? null,
      targetPrice: pendingEntry.targetPrice ?? null,
    };
  }, [pendingEntry, pos, isFutures]);

  // Same-track Strategy Backtest
  const strategyBacktest = useMemo(() => {
    if (visibleBarsSlice.length < 15) return null;
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const params = {
      ...(strat.params || {}),
      ...customStrategyParams,
      ...(isFutures ? {} : { bothWays: false }),
    };
    const signals = strat.signals(visibleBarsSlice, params);
    const engine = new BacktestEngine(visibleBarsSlice, activeSpec, {
      capital: accountCapital,
      rules: rulesFor(activeSpec),
    });
    const runRes = engine.run(signals);
    const metrics = computeMetrics({
      equityCurve: runRes.equityCurve,
      trades: runRes.trades,
      capital: runRes.capital,
    });
    return { strat, params, runRes, metrics };
  }, [visibleBarsSlice, strategyId, customStrategyParams, isFutures, activeSpec, accountCapital]);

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

  const { vpOverlay, stOverlay, pivotsOverlay } = useMemo(
    () =>
      computeCausalOverlays(visibleBarsSlice, activeSeries.length, specTick, {
        vp: showVP,
        supertrend: showSupertrend,
        pivots: showPivots,
      }),
    [visibleBarsSlice, activeSeries.length, specTick, showVP, showSupertrend, showPivots],
  );

  const blindInfo = blindSession ? blindBadge(blindSession, effectiveCursor) : null;
  const identityMasked = Boolean(blindSession && !blindRevealedEarly && !canReveal(blindSession, effectiveCursor));

  // On-chart Drag Handler for Live Position SL/TP & Pending Entry Order Line
  const handleOrderLineDrag = useCallback(
    (kind: OrderLineDragKind, rawPrice: number, committed: boolean) => {
      const px = roundTick(rawPrice, specTick);
      if (kind === 'pending_entry') {
        setPendingEntry((prev) => (prev ? { ...prev, triggerPrice: px } : null));
        setPendingTriggerInput(px);
        if (committed) showToast(`已调整预埋挂单价至 ${formatPrice(px, symbol, assetKind, specTick)}`);
        return;
      }
      if (!activeEngine.position) return;
      const curPos = activeEngine.position;
      const isLongPos = curPos.direction === 'long';
      if (kind === 'pos_stop') {
        setStopPrice(px);
        if (committed) {
          if ((isLongPos && px >= curPos.entryPrice * 1.5) || (!isLongPos && px <= curPos.entryPrice * 0.5)) {
            showToast('止损位偏离异常，已放弃修改');
            setEngineRev((r) => r + 1);
            return;
          }
          const tpOrder = (curPos.orders || []).find((o: { kind?: string; price?: number }) => o.kind === 'take_profit');
          const res = activeEngine.attachConditional({
            stopPrice: px,
            targetPrice: tpOrder?.price,
            trailPct: trailPct > 0 ? trailPct / 100 : undefined,
          });
          showToast(res.success ? `已更新止损位 SL → ${formatPrice(px, symbol, assetKind, specTick)}` : res.message);
          setEngineRev((r) => r + 1);
        }
      } else if (kind === 'pos_target') {
        setTargetPrice(px);
        if (committed) {
          const slOrder = (curPos.orders || []).find((o: { kind?: string; price?: number }) => o.kind === 'stop');
          const res = activeEngine.attachConditional({
            stopPrice: slOrder?.price ?? curPos.stop,
            targetPrice: px,
            trailPct: trailPct > 0 ? trailPct / 100 : undefined,
          });
          showToast(res.success ? `已更新止盈位 TP → ${formatPrice(px, symbol, assetKind, specTick)}` : res.message);
          setEngineRev((r) => r + 1);
        }
      }
    },
    [specTick, symbol, assetKind, activeEngine, trailPct, showToast],
  );

  // Mount 3-Layer 120fps ChartEngine
  useEffect(() => {
    const host = chartHostRef.current;
    if (!host) return;
    const engine = new ChartEngine({
      theme,
      upDownMode,
      logScale,
      magnetSnap,
      activeTool,
      drawColor,
      rightMarginSlots: 16,
      symbol,
      onCrosshairChange: (snap) => setCrosshair(snap),
      onSelectedDrawingChange: (id) => setSelectedDrawingId(id),
      onToolAutoReset: () => setActiveTool('cursor'),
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
      visibleBars: Math.min(130, Math.max(35, effectiveCursor)),
      resetScroll: true,
    });
  }, [activeSeries]);

  useEffect(() => {
    chartEngineRef.current?.setReplayCursor(effectiveCursor, false);
  }, [effectiveCursor]);

  const handleCutPointPicked = useCallback(
    (barIdx: number) => {
      const targetCursor = Math.max(15, Math.min(activeSeries.length, barIdx + 1));
      setIsPlaying(false);
      setReplayCutMode(false);
      activeEngine.reset(accountCapital);
      stepSnapshotsRef.current = [];
      setPendingEntry(null);
      setCorridorPinned(false);
      setReplayCursor(targetCursor);
      setEngineRev((r) => r + 1);
      const cutDate = identityMasked ? `T+${targetCursor}` : activeSeries[targetCursor - 1]?.date || `#${targetCursor}`;
      showToast(`已从 ${cutDate} 切入回放（账户已重置，按 Space 逐根推进）`);
    },
    [activeSeries, activeEngine, accountCapital, identityMasked, showToast],
  );

  useEffect(() => {
    chartEngineRef.current?.applyConfig({
      theme,
      upDownMode,
      logScale,
      magnetSnap,
      activeTool,
      drawColor,
      rightMarginSlots: 16,
      replayCutMode,
      maskDates: identityMasked,
      symbol,
      corridor: corridorState,
      activePosition: activePositionOverlay,
      pendingEntry: pendingEntryOverlay,
      causalTrades,
      drawings,
      onCorridorChange: (next) => {
        setCorridorPinned(true);
        setEntryPrice(roundTick(next.entryPrice, specTick));
        setStopPrice(roundTick(next.stopPrice, specTick));
        setTargetPrice(roundTick(next.targetPrice, specTick));
      },
      onOrderLineChange: handleOrderLineDrag,
      onTextPromptRequest: (barIdx, price) => setPendingTextAnchor({ barIdx, price }),
      onDrawingsChange: handleDrawingsChanged,
      onReplayCutPick: handleCutPointPicked,
      layer0Options: {
        symbol,
        showMA,
        showMA60,
        maskDates: identityMasked,
        volumeProfile: vpOverlay,
        supertrend: stOverlay,
        pivots: pivotsOverlay,
        threeSystem: blindSession ? null : threeSysOverlay,
      },
    });
  }, [
    theme,
    upDownMode,
    logScale,
    magnetSnap,
    activeTool,
    drawColor,
    replayCutMode,
    identityMasked,
    symbol,
    corridorState,
    activePositionOverlay,
    pendingEntryOverlay,
    causalTrades,
    drawings,
    specTick,
    handleOrderLineDrag,
    handleDrawingsChanged,
    handleCutPointPicked,
    showMA,
    showMA60,
    vpOverlay,
    stOverlay,
    pivotsOverlay,
    threeSysOverlay,
    blindSession,
  ]);

  const attachBracketForEntry = useCallback(
    (dir: 'long' | 'short', fillPx: number, overrideSl?: number, overrideTp?: number, overrideTrail?: number) => {
      const twoN = Math.max(specTick * 2, currentAtr20 * 2);
      const rawSl = overrideSl ?? stopPrice;
      const rawTp = overrideTp ?? targetPrice;
      const slValid = dir === 'long' ? rawSl > 0 && rawSl < fillPx : rawSl > fillPx;
      const tpValid = dir === 'long' ? rawTp > fillPx : rawTp > 0 && rawTp < fillPx;
      const sl = slValid
        ? roundTick(rawSl, specTick)
        : dir === 'long'
          ? roundTick(Math.max(specTick, fillPx - twoN), specTick)
          : roundTick(fillPx + twoN, specTick);
      const tp = tpValid
        ? roundTick(rawTp, specTick)
        : dir === 'long'
          ? roundTick(fillPx + twoN * 2, specTick)
          : roundTick(Math.max(specTick, fillPx - twoN * 2), specTick);
      const tr = overrideTrail ?? trailPct;
      activeEngine.attachConditional({
        stopPrice: sl,
        targetPrice: tp,
        trailPct: tr > 0 ? tr / 100 : undefined,
      });
      setStopPrice(sl);
      setTargetPrice(tp);
    },
    [specTick, currentAtr20, stopPrice, targetPrice, trailPct, activeEngine],
  );

  const stepForwardBars = useCallback(
    (steps = 1, stopOnEvent = false) => {
      let cur = effectiveCursor;
      let curPending = pendingEntry;
      const notes: string[] = [];
      let hitEvent = false;

      for (let s = 0; s < steps; s++) {
        if (cur >= activeSeries.length) {
          setIsPlaying(false);
          break;
        }
        stepSnapshotsRef.current.push({
          cursor: cur,
          engineState: activeEngine.captureState(),
          pendingEntry: curPending ? { ...curPending } : null,
        });
        if (stepSnapshotsRef.current.length > 240) stepSnapshotsRef.current.shift();

        const nextCursor = cur + 1;
        const nextIdx = nextCursor - 1;
        const nextBar = activeSeries[nextIdx];
        const prev = nextIdx > 0 ? activeSeries[nextIdx - 1] : null;

        activeEngine.setBarContext(nextBar, prev, prev?.close ?? null);

        if (!activeEngine.position && curPending) {
          const trig = evaluatePendingEntryOnBar(curPending, nextBar, nextIdx, specTick);
          if (trig.triggered) {
            try {
              const res =
                curPending.direction === 'long'
                  ? activeEngine.openLong(symbol, trig.fillPrice, curPending.lots, nextBar.date, nextIdx)
                  : activeEngine.openShort(symbol, trig.fillPrice, curPending.lots, nextBar.date, nextIdx);
              if (autoAttachBracket || curPending.stopPrice || curPending.targetPrice) {
                attachBracketForEntry(
                  curPending.direction,
                  trig.fillPrice,
                  curPending.stopPrice,
                  curPending.targetPrice,
                  curPending.trailPct,
                );
              }
              notes.push(`挂单触发成交：${res.message}`);
              curPending = null;
              hitEvent = true;
            } catch (err) {
              notes.push(`挂单触发受阻：${err instanceof Error ? err.message : String(err)}`);
              hitEvent = true;
            }
          }
        }

        const liq = activeEngine.liquidateAtOpen(nextBar, nextIdx);
        if (liq?.message) {
          notes.push(liq.message);
          hitEvent = true;
        }

        const resolvedPending = activeEngine.resolvePendingExit(nextBar, nextIdx);
        if (resolvedPending) {
          notes.push(
            `开盘成交挂起平仓：${resolvedPending.lots} 手 @ ${formatPrice(resolvedPending.exitPrice, symbol, assetKind, specTick)}`,
          );
          hitEvent = true;
        }

        const cond = activeEngine.evaluateConditional(nextBar, nextIdx);
        if (cond.closed?.length) {
          const c0 = cond.closed[0];
          notes.push(
            `触发 ${c0.exitTag || c0.exitReason}：平仓 @ ${formatPrice(c0.exitPrice, symbol, assetKind, specTick)} (${c0.netPnL >= 0 ? '+' : ''}¥${Math.round(c0.netPnL)})`,
          );
          hitEvent = true;
        }
        if (cond.deferred?.message) {
          notes.push(cond.deferred.message);
          hitEvent = true;
        }

        const marginEvt = activeEngine.queueMarginExtreme(nextBar, nextIdx);
        if (marginEvt?.message) {
          notes.push(marginEvt.message);
          hitEvent = true;
        }

        cur = nextCursor;
        if (stopOnEvent && hitEvent) break;
      }

      setPendingEntry(curPending);
      if (notes.length > 0) {
        showToast(notes.join(' | '));
      } else if (stopOnEvent) {
        showToast(`已快进 ${cur - effectiveCursor} 根 K 线，暂未触发挂单或止损位事件`);
      }
      setReplayCursor(cur);
      setEngineRev((r) => r + 1);
    },
    [
      effectiveCursor,
      pendingEntry,
      activeSeries,
      activeEngine,
      specTick,
      symbol,
      assetKind,
      autoAttachBracket,
      attachBracketForEntry,
      showToast,
    ],
  );

  const stepBackwardBars = useCallback(
    (steps = 1) => {
      setIsPlaying(false);
      let restored = false;
      let targetCursor = Math.max(5, effectiveCursor - steps);

      if (stepSnapshotsRef.current.length > 0) {
        let lastSnap: ReplayStepSnapshot | undefined;
        for (let i = 0; i < steps && stepSnapshotsRef.current.length > 0; i++) {
          lastSnap = stepSnapshotsRef.current.pop();
        }
        if (lastSnap) {
          restoreEngineSnapshot(activeEngine, lastSnap.engineState);
          setPendingEntry(lastSnap.pendingEntry);
          targetCursor = lastSnap.cursor;
          restored = true;
        }
      } else if (activeEngine.position && activeEngine.position.entryIndex >= targetCursor) {
        showToast('已到达开仓点之前且无更早快照，请先平仓或重置后再大幅回退');
        return;
      }

      setReplayCursor(targetCursor);
      setEngineRev((r) => r + 1);
      if (restored && steps > 1) {
        showToast(`已原子回退至第 ${targetCursor} 根（持仓与资金同步恢复）`);
      }
    },
    [effectiveCursor, activeEngine, showToast],
  );

  const jumpToCursorSafe = useCallback(
    (nextCursor: number, reasonLabel?: string) => {
      const clamped = Math.max(10, Math.min(activeSeries.length, Math.round(nextCursor)));
      if (clamped === effectiveCursor) return;
      setIsPlaying(false);
      if (clamped > effectiveCursor && clamped - effectiveCursor <= 40 && (activeEngine.position || pendingEntry)) {
        stepForwardBars(clamped - effectiveCursor, false);
        return;
      }
      if (activeEngine.position || activeEngine.tradesHistory.length > 0 || pendingEntry) {
        activeEngine.reset(accountCapital);
        setPendingEntry(null);
        stepSnapshotsRef.current = [];
        setReplayCursor(clamped);
        setEngineRev((r) => r + 1);
        showToast(`${reasonLabel || `已跳转至第 ${clamped} 根`}（为保持因果严谨，模拟账户已重置）`);
        return;
      }
      stepSnapshotsRef.current = [];
      setReplayCursor(clamped);
      if (reasonLabel) showToast(reasonLabel);
    },
    [activeSeries.length, effectiveCursor, activeEngine, pendingEntry, stepForwardBars, accountCapital, showToast],
  );

  useEffect(() => {
    if (!isPlaying) return;
    if (effectiveCursor >= activeSeries.length) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => stepForwardBars(1), playSpeedMs);
    return () => window.clearTimeout(timer);
  }, [isPlaying, effectiveCursor, activeSeries.length, playSpeedMs, stepForwardBars]);

  const execOpenOrder = useCallback(
    (dir: 'long' | 'short') => {
      if (!currentBar) return;
      if (dir === 'short' && !isFutures) {
        showToast('A股现货模式禁止卖空，请切换至期货 T+0 账户');
        return;
      }
      try {
        const fillPx = roundTick(currentBar.close, specTick);
        const res =
          dir === 'long'
            ? activeEngine.openLong(symbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1)
            : activeEngine.openShort(symbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1);
        setPendingEntry(null);
        if (autoAttachBracket) attachBracketForEntry(dir, fillPx);
        showToast(res.message);
        setEngineRev((r) => r + 1);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [currentBar, isFutures, specTick, activeEngine, symbol, effectiveLots, effectiveCursor, autoAttachBracket, attachBracketForEntry, showToast],
  );

  const execArmPendingEntry = useCallback(
    (dir: 'long' | 'short', orderType: 'stop' | 'limit', triggerPx: number) => {
      if (!currentBar) return;
      if (activeEngine.position) {
        showToast('已有持仓，请先平仓再预埋新进场单');
        return;
      }
      if (dir === 'short' && !isFutures) {
        showToast('A股现货模式不支持卖空挂单');
        return;
      }
      const px = roundTick(triggerPx, specTick);
      if (!(px > 0)) {
        showToast('请输入有效的挂单触发价');
        return;
      }
      const twoN = Math.max(specTick * 2, currentAtr20 * 2);
      const sl = dir === 'long' ? roundTick(Math.max(specTick, px - twoN), specTick) : roundTick(px + twoN, specTick);
      const tp = dir === 'long' ? roundTick(px + twoN * 2, specTick) : roundTick(Math.max(specTick, px - twoN * 2), specTick);
      setPendingEntry({
        id: `pe_${Date.now()}`,
        direction: dir,
        orderType,
        triggerPrice: px,
        lots: effectiveLots,
        stopPrice: autoAttachBracket ? sl : undefined,
        targetPrice: autoAttachBracket ? tp : undefined,
        trailPct: trailPct > 0 ? trailPct : undefined,
        createdAtIdx: effectiveCursor - 1,
        createdAtDate: currentBar.date,
      });
      setPendingTriggerInput(px);
      showToast(
        `已预埋${orderType === 'stop' ? '突破' : '限价'}${dir === 'long' ? '买多' : '卖空'}单 @ ${formatPrice(px, symbol, assetKind, specTick)}`,
      );
    },
    [currentBar, activeEngine.position, isFutures, specTick, currentAtr20, effectiveLots, autoAttachBracket, trailPct, effectiveCursor, symbol, assetKind, showToast],
  );

  const execAddPosition = useCallback(() => {
    if (!currentBar || !pos) return;
    const addLots = Math.max(1, Math.floor(effectiveLots * 0.5));
    const res = activeEngine.addToPosition(
      symbol,
      roundTick(currentBar.close, specTick),
      addLots,
      currentBar.date,
      effectiveCursor - 1,
    );
    showToast(res.message);
    setEngineRev((r) => r + 1);
  }, [currentBar, pos, effectiveLots, activeEngine, symbol, specTick, effectiveCursor, showToast]);

  const execClosePosition = useCallback(
    (ratio = 1) => {
      if (!currentBar || !pos) return;
      const qty = Math.max(1, Math.min(pos.lots, Math.round(pos.lots * ratio)));
      const res = activeEngine.requestExit(
        roundTick(currentBar.close, specTick),
        currentBar.date,
        effectiveCursor - 1,
        'manual',
        ratio < 1 ? `减仓${Math.round(ratio * 100)}%` : '手动平仓',
        qty,
      );
      showToast(
        res.deferred
          ? res.message
          : res.trade
            ? `已平仓 ${res.trade.lots} 手 @ ${formatPrice(res.trade.exitPrice, symbol, assetKind, specTick)}，净盈亏 ${res.trade.netPnL >= 0 ? '+' : ''}¥${formatCompactNumber(res.trade.netPnL, 2)}`
            : res.message || '平仓已执行',
      );
      setEngineRev((r) => r + 1);
    },
    [currentBar, pos, activeEngine, specTick, effectiveCursor, symbol, assetKind, showToast],
  );

  const execMoveStopToBreakeven = useCallback(() => {
    if (!currentBar || !pos) return;
    const isLongPos = pos.direction === 'long';
    const bePrice = roundTick(isLongPos ? pos.entryPrice + specTick : Math.max(specTick, pos.entryPrice - specTick), specTick);
    const favorable = isLongPos ? currentBar.close > bePrice : currentBar.close < bePrice;
    if (!favorable) {
      showToast('当前价尚未脱离成本区，暂不适合推至保本位');
      return;
    }
    const tpOrder = (pos.orders || []).find((o: { kind?: string; price?: number }) => o.kind === 'take_profit');
    const res = activeEngine.attachConditional({
      stopPrice: bePrice,
      targetPrice: tpOrder?.price,
      trailPct: trailPct > 0 ? trailPct / 100 : undefined,
    });
    setStopPrice(bePrice);
    showToast(res.success ? `止损位已推至保本位 ${formatPrice(bePrice, symbol, assetKind, specTick)}` : res.message);
    setEngineRev((r) => r + 1);
  }, [currentBar, pos, specTick, activeEngine, trailPct, symbol, assetKind, showToast]);

  const execReversePosition = useCallback(() => {
    if (!currentBar || !pos) return;
    if (!isFutures) {
      showToast('A股 T+1 现货模式不支持一键反手');
      return;
    }
    const prevDir = pos.direction === 'long' ? 'long' : 'short';
    const nextDir: 'long' | 'short' = prevDir === 'long' ? 'short' : 'long';
    const lotsToFlip = pos.lots;
    const px = roundTick(currentBar.close, specTick);
    const exitRes = activeEngine.requestExit(px, currentBar.date, effectiveCursor - 1, 'manual', '反手平仓', lotsToFlip);
    if (!exitRes.success) {
      showToast(exitRes.message || '反手平仓失败');
      return;
    }
    try {
      const openRes =
        nextDir === 'long'
          ? activeEngine.openLong(symbol, px, lotsToFlip, currentBar.date, effectiveCursor - 1)
          : activeEngine.openShort(symbol, px, lotsToFlip, currentBar.date, effectiveCursor - 1);
      setOrderDir(nextDir);
      if (autoAttachBracket) attachBracketForEntry(nextDir, px, 0, 0);
      showToast(`已反手${nextDir === 'long' ? '做多' : '做空'}：${openRes.message}`);
      setEngineRev((r) => r + 1);
    } catch (err) {
      showToast(`已平旧仓，但反向开仓失败：${err instanceof Error ? err.message : String(err)}`);
      setEngineRev((r) => r + 1);
    }
  }, [currentBar, pos, isFutures, specTick, activeEngine, effectiveCursor, symbol, autoAttachBracket, attachBracketForEntry, showToast]);

  const execUndo = useCallback(() => {
    const ok = activeEngine.undo();
    showToast(ok ? '已撤销上一步委托' : '无可撤销记录');
    setEngineRev((r) => r + 1);
  }, [activeEngine, showToast]);

  const importCsvText = useCallback(
    (text: string, filename = 'custom.csv') => {
      try {
        const parsed = parseCSV(text);
        const importedBars = parsed.bars as BarRecord[];
        const cleanName = parsed.detectedSymbol || filename.replace(/\.csv$/i, '');
        setBlindSession(null);
        setBlindRevealedEarly(false);
        setIsPlaying(false);
        setPendingEntry(null);
        stepSnapshotsRef.current = [];
        setBars(importedBars);
        setSymbolName(`CSV · ${cleanName}`);
        setDataSourceLabel(`本地 CSV (${filename} · ${importedBars.length} 根)`);
        setThreeSysOverlay(null);
        activeEngine.reset(accountCapital);
        setEngineRev((r) => r + 1);
        showToast(`已导入 ${filename}（${importedBars.length} 根 K 线），可点击截点回放开始练习`);
      } catch (err) {
        showToast(`CSV 导入失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [activeEngine, accountCapital, showToast],
  );

  const handleCsvFile = useCallback(
    (file: File | null | undefined) => {
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => importCsvText(String(reader.result || ''), file.name);
      reader.readAsText(file, 'utf-8');
    },
    [importCsvText],
  );

  const startBlindTraining = useCallback(async () => {
    setIsPlaying(false);
    setReplayCutMode(false);
    const session = await buildBlindTrainingSession({
      market,
      period,
      adjust,
      currentSymbol: symbol,
      currentName: symbolName,
      currentBars: bars,
      origTick: specTick,
      poolMode: blindPoolMode,
      normalizePrice: blindNormalizePrice,
      seed: Date.now(),
    });
    if (!session) {
      showToast('当前历史 K 线不足 50 根，无法抽取盲测区间');
      return;
    }
    activeEngine.reset(accountCapital);
    stepSnapshotsRef.current = [];
    setPendingEntry(null);
    setCorridorPinned(false);
    setBlindRevealedEarly(false);
    setBlindSession(session);
    setEngineRev((r) => r + 1);
    showToast(
      `盲测训练开始（${blindPoolMode === 'pool' ? '多标的题库' : '当前标的波段'}${blindNormalizePrice ? ' · 价格基准 100 脱敏' : ''}）`,
    );
  }, [market, period, adjust, symbol, symbolName, bars, specTick, blindPoolMode, blindNormalizePrice, activeEngine, accountCapital, showToast]);

  // Multi-Core Worker Optimizer + CSCV PBO
  const handleRunOptimizer = async () => {
    if (visibleBarsSlice.length < 40 || optimizing) return;
    setOptimizing(true);
    setBottomOpen(true);
    setBottomTab('tester');
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const optSpec = STRATEGY_OPTIMIZER_SPECS[strat.id] || STRATEGY_OPTIMIZER_SPECS.maCross;
    setOptProgress(`分发列式 Float64Array 至多核 Worker (${strat.name})...`);
    try {
      const pool = getSharedWorkerPool();
      const res = await pool.optimizeGrid({
        bars: visibleBarsSlice,
        spec: activeSpec,
        strategyId: strat.id,
        baseParams: { ...(strat.params || {}), ...(isFutures ? { bothWays: true } : { bothWays: false }) },
        grids: optSpec.grids,
        objective: 'sharpe',
        useMarketRules: true,
        captureReturnsForCscv: true,
        onProgress: (done, total) => setOptProgress(`多核网格寻优 ${done} / ${total}`),
      });
      setOptResult(res);
      const topRets = res.rows.filter((r) => r.dailyReturns && r.dailyReturns.length >= 32);
      if (topRets.length >= 4) {
        const len = topRets[0].dailyReturns!.length;
        const blocks = len >= 160 ? 8 : 4;
        const pbo = cscvPbo(
          topRets.map((r) => Array.from(r.dailyReturns!)),
          { blocks, minBlockLen: Math.max(6, Math.floor(len / (blocks * 2))), maxPartitions: 70, purgeBars: 2, embargoBars: 5 },
        );
        setPboSummary({
          pbo: pbo.pbo,
          note: pbo.reason || `净化 CSCV ${pbo.blocks} 分块 × ${pbo.partitions} 组合`,
        });
      } else {
        setPboSummary({ pbo: null, note: '样本偏短，未计算 PBO' });
      }
    } catch (err) {
      setOptProgress(`寻优异常：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOptimizing(false);
    }
  };

  // Typed TPE Bayes + Walk-Forward WFE
  const handleRunTpe = () => {
    if (visibleBarsSlice.length < 40 || optimizing) return;
    setBottomOpen(true);
    setBottomTab('tester');
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const optSpec = STRATEGY_OPTIMIZER_SPECS[strat.id] || STRATEGY_OPTIMIZER_SPECS.maCross;
    const space = Object.entries(optSpec.grids).map(([name, options]) => ({
      name,
      type: 'choice' as const,
      options,
    }));
    const res = runTypedTpeOptimization({
      bars: visibleBarsSlice,
      spec: activeSpec as unknown as Record<string, unknown>,
      strategy: strat,
      space,
      baseParams: isFutures ? { bothWays: true } : { bothWays: false },
      objective: 'sharpe',
      engineOpts: { capital: accountCapital, rules: rulesFor(activeSpec) },
      nTrials: 18,
      startup: 6,
      seed: 7,
    });
    if (res.best?.params) {
      const nextNums: Record<string, number> = {};
      for (const [k, v] of Object.entries(res.best.params)) {
        if (typeof v === 'number' && Number.isFinite(v)) nextNums[k] = v;
      }
      setCustomStrategyParams((prev) => ({ ...prev, ...nextNums }));
      setShowStrategyLinks(true);
      setOptProgress(`TPE 贝叶斯完成 ${res.evaluated} 组评估（剪枝 ${res.pruned}）· 已套用最优参数`);
      showToast(`TPE 贝叶斯完成，最优参数已套用至主图`);
    }
  };

  const handleRunWalkForward = () => {
    if (visibleBarsSlice.length < 60) return;
    setBottomOpen(true);
    setBottomTab('tester');
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const optSpec = STRATEGY_OPTIMIZER_SPECS[strat.id] || STRATEGY_OPTIMIZER_SPECS.maCross;
    const compactGrid: Record<string, unknown[]> = {};
    const entries = Object.entries(optSpec.grids);
    for (let i = 0; i < entries.length; i++) {
      const [k, vals] = entries[i];
      compactGrid[k] = i < 2 ? vals.slice(0, 5) : vals.slice(0, 2);
    }
    const res = runWalkForwardAndSensitivitySurface({
      bars: visibleBarsSlice,
      spec: activeSpec as unknown as Record<string, unknown>,
      strategy: strat,
      baseParams: isFutures ? { bothWays: true } : { bothWays: false },
      grids: compactGrid,
      objective: 'sharpe',
      embargoBars: 'auto',
      engineOpts: { capital: accountCapital, rules: rulesFor(activeSpec) },
      periodsPerYear: 252,
    });
    setWfResult(res);
    showToast(
      res.usable && res.wfe !== null
        ? `Walk-Forward 完成 · WFE ${(res.wfe * 100).toFixed(0)}%`
        : 'Walk-Forward 计算完成',
    );
  };

  const handleRunLeakProbe = () => {
    if (visibleBarsSlice.length < 30) return;
    setBottomOpen(true);
    setBottomTab('tester');
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const params = { ...(strat.params || {}), ...customStrategyParams, ...(isFutures ? {} : { bothWays: false }) };
    const prefix = signalPrefixProbe(strat, visibleBarsSlice, params, { count: 20 });
    const cutIdx = Math.floor(visibleBarsSlice.length * 0.6);
    const cutDate = String(visibleBarsSlice[cutIdx].date).slice(0, 10);
    const mutated = rewriteBarsAfter(visibleBarsSlice, cutDate, { seed: 99 });
    const inv = futureInvarianceProbe({
      run: (inBars: BarRecord[]) => {
        const sigs = strat.signals(inBars, params);
        return new BacktestEngine(inBars, activeSpec, {
          capital: accountCapital,
          rules: rulesFor(activeSpec),
        }).run(sigs);
      },
      base: visibleBarsSlice,
      mutated,
      cutDate,
    });
    setLeakAudit({
      strategyId: strat.id,
      prefixOk: Boolean(prefix.ok),
      prefixNote: prefix.note,
      futureOk: Boolean(inv.ok),
      futureNote: inv.note,
    });
    showToast(prefix.ok && inv.ok ? '因果审计通过：零未来泄漏与历史恒定' : '因果审计检出偏差，请查看底栏');
  };

  const handleExportChartPng = useCallback(() => {
    const label = identityMasked
      ? `盲测复盘 T+${effectiveCursor} · 收益 ${(((currentEquity - accountCapital) / Math.max(1, accountCapital)) * 100).toFixed(2)}%`
      : `${symbolName} (${symbol} · ${period}) · 净值 ¥${Math.round(currentEquity).toLocaleString()}`;
    const url = chartEngineRef.current?.exportSnapshotDataUrl(label);
    if (!url) {
      showToast('截图导出失败：画布尚未就绪');
      return;
    }
    const a = document.createElement('a');
    a.href = url;
    a.download = `candle-replay-${identityMasked ? 'blind' : symbol}-${Date.now()}.png`;
    a.click();
    showToast('已导出复盘快照 PNG');
  }, [identityMasked, effectiveCursor, currentEquity, accountCapital, symbolName, symbol, period, showToast]);

  // Global Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (pendingTextAnchor) return setPendingTextAnchor(null);
        if (symbolModalOpen) return setSymbolModalOpen(false);
        if (indicatorsModalOpen) return setIndicatorsModalOpen(false);
        if (shortcutsModalOpen) return setShortcutsModalOpen(false);
        if (replayCutMode) return setReplayCutMode(false);
        if (activeTool !== 'cursor') return setActiveTool('cursor');
        if (zenMode) return setZenMode(false);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSymbolModalOpen((v) => !v);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableEl(e.target)) return;

      const k = e.key.toLowerCase();
      if (e.key === ' ' || e.key === 'ArrowRight') {
        e.preventDefault();
        stepForwardBars(e.shiftKey ? 5 : 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stepBackwardBars(e.shiftKey ? 5 : 1);
      } else if (k === 'n') {
        e.preventDefault();
        stepForwardBars(35, true);
      } else if (k === 'p') {
        e.preventDefault();
        setIsPlaying((p) => !p);
      } else if (k === 'b') {
        e.preventDefault();
        execOpenOrder('long');
      } else if (k === 's') {
        e.preventDefault();
        execOpenOrder('short');
      } else if (k === 'x') {
        e.preventDefault();
        execClosePosition(1);
      } else if (k === 'h') {
        e.preventDefault();
        execClosePosition(0.5);
      } else if (k === 'g') {
        e.preventDefault();
        execMoveStopToBreakeven();
      } else if (k === 'u') {
        e.preventDefault();
        execReversePosition();
      } else if (k === 'o') {
        e.preventDefault();
        setZenMode((z) => !z);
      } else if (k === 'z') {
        e.preventDefault();
        execUndo();
      } else if (e.key === '/') {
        e.preventDefault();
        setSymbolModalOpen(true);
      } else if (k === 'v') {
        setActiveTool('cursor');
      } else if (k === 'w') {
        setActiveTool('hline');
      } else if (k === 'e') {
        setActiveTool('segment');
      } else if (k === 'q') {
        setActiveTool('ray');
      } else if (k === 'c') {
        setActiveTool('channel');
      } else if (k === 'f') {
        setActiveTool('fib');
      } else if (k === 'd') {
        setActiveTool('ruler');
      } else if (k === 'r') {
        setCorridorEnabled((v) => !v);
      } else if (k === 'm') {
        setMagnetSnap((v) => !v);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (chartEngineRef.current?.deleteSelectedDrawing()) {
          e.preventDefault();
          showToast('已删除选中画线');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    pendingTextAnchor,
    symbolModalOpen,
    indicatorsModalOpen,
    shortcutsModalOpen,
    replayCutMode,
    activeTool,
    zenMode,
    stepForwardBars,
    stepBackwardBars,
    execOpenOrder,
    execClosePosition,
    execMoveStopToBreakeven,
    execReversePosition,
    execUndo,
    showToast,
  ]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dockDragRef.current) return;
      const dy = dockDragRef.current.startY - e.clientY;
      setBottomHeight(Math.max(140, Math.min(480, dockDragRef.current.startH + dy)));
    };
    const onUp = () => {
      dockDragRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  const displayTitle = identityMasked
    ? `${blindInfo?.symbolText} (${blindInfo?.dateText})`
    : blindSession
      ? `${blindSession.realName} · ${blindSession.realSymbol}`
      : `${symbolName} · ${symbol}`;

  const manualStats = activeEngine.getComprehensiveStatistics(currentBar?.close || 0, effectiveCursor);
  const manualEquitySeries = useMemo(() => {
    if (!visibleBarsSlice.length) return [];
    return activeEngine.buildFloatingEquitySeries(visibleBarsSlice) as Array<{ date: string; equity: number }>;
  }, [activeEngine, visibleBarsSlice, engineRev]);

  // Pro Institutional Tearsheet Bundle inside Replay bottom dock (active when `equity` tab open)
  const effectiveTearsheetSrc: 'manual' | 'strategy' =
    tearsheetSource === 'auto'
      ? activeEngine.tradesHistory.length > 0
        ? 'manual'
        : 'strategy'
      : tearsheetSource;

  const replayInstitutionalBundle = useMemo(() => {
    if (!bottomOpen || bottomTab !== 'equity' || visibleBarsSlice.length < 10) return null;
    const useManual = effectiveTearsheetSrc === 'manual';
    const eqCurve = useManual
      ? manualEquitySeries
      : (strategyBacktest?.runRes.equityCurve || manualEquitySeries);
    if (eqCurve.length < 5) return null;
    const tradeList: TradeRecordLike[] = useManual
      ? activeEngine.tradesHistory.map((t) => ({
          id: t.id,
          symbol,
          dir: t.direction === 'short' ? 'short' : 'long',
          entryIdx: t.entryIndex,
          exitIdx: t.exitIndex,
          entryDate: t.entryTime,
          exitDate: t.exitTime,
          entryPrice: t.entryPrice,
          exitPrice: t.exitPrice,
          lots: t.lots,
          netPnL: t.netPnL,
          fee: t.fee,
          exitReason: t.exitTag || t.exitReason,
        }))
      : (strategyBacktest?.runRes.trades || []).map((t, i) => ({
          id: i + 1,
          symbol,
          dir: t.dir === -1 ? 'short' : 'long',
          entryIdx: t.entryIdx,
          exitIdx: t.exitIdx,
          entryDate: t.entryDate,
          exitDate: t.exitDate,
          entryPrice: t.entryPrice,
          exitPrice: t.exitPrice,
          lots: t.lots,
          netPnL: t.netPnL,
          fee: t.fee,
          exitReason: t.reason,
        }));
    return buildInstitutionalAnalyticsBundle({
      equityCurve: eqCurve,
      trades: tradeList,
      bars: visibleBarsSlice,
      benchmarkCurve: visibleBarsSlice,
      capital: accountCapital,
      periodsPerYear: 252,
      topDrawdowns: 5,
      rollingWindows: [20, 60],
      mcPaths: 500,
      mcBlockSize: 10,
      mcSeed: 20261228,
    });
  }, [
    bottomOpen,
    bottomTab,
    visibleBarsSlice,
    effectiveTearsheetSrc,
    manualEquitySeries,
    strategyBacktest,
    activeEngine.tradesHistory,
    symbol,
    accountCapital,
    engineRev,
  ]);

  const testerSurface = useMemo(() => {
    if (wfResult?.surface?.usable) return wfResult.surface;
    if (!optResult || optResult.rows.length < 2) return null;
    return compute2DSensitivitySurface(
      optResult.rows.map((r) => ({
        params: r.params,
        score: r.metrics.sharpe,
        metrics: r.metrics as unknown as Record<string, unknown>,
      })),
    );
  }, [wfResult, optResult]);

  const hudBar =
    crosshair ||
    (currentBar
      ? {
          barIdx: effectiveCursor - 1,
          date: currentBar.date,
          open: currentBar.open,
          high: currentBar.high,
          low: currentBar.low,
          close: currentBar.close,
          volume: currentBar.volume || 0,
          chgPct: prevBar && prevBar.close > 0 ? ((currentBar.close - prevBar.close) / prevBar.close) * 100 : 0,
        }
      : null);

  const hudPct = formatSignedPct(hudBar?.chgPct);
  const netReturnPct = ((currentEquity - accountCapital) / Math.max(1, accountCapital)) * 100;
  const floatingPnL = pos && currentBar ? activeEngine.calcFloatingPnL(currentBar.close) : 0;

  const tPlus1Locked =
    !isFutures &&
    Boolean(
      pos &&
        currentBar &&
        (String(pos.entryTime).slice(0, 10) === String(currentBar.date).slice(0, 10) ||
          (pos.lastAddTime && String(pos.lastAddTime).slice(0, 10) === String(currentBar.date).slice(0, 10))),
    );

  const recent20Extremes = useMemo(() => {
    const win = visibleBarsSlice.slice(-20);
    if (!win.length) return { hi: 0, lo: 0 };
    let hi = -Infinity;
    let lo = Infinity;
    for (const b of win) {
      if (b.high > hi) hi = b.high;
      if (b.low < lo) lo = b.low;
    }
    return { hi, lo };
  }, [visibleBarsSlice]);

  const saveJournalNote = (tradeId: number) => {
    const key = `${symbol}_${tradeId}`;
    const next = {
      ...journalMap,
      [key]: { tradeId, symbol, tag: tagDraft, note: noteDraft.trim(), updatedAt: new Date().toISOString().slice(0, 16) },
    };
    setJournalMap(next);
    try {
      localStorage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    setEditingNoteKey(null);
    showToast('复盘笔记已保存');
  };

  const DRAWING_TOOLS: Array<{ kind: DrawingToolKind; title: string; keyHint: string }> = [
    { kind: 'cursor', title: '十字准星 / 选择拖拽画线', keyHint: 'V' },
    { kind: 'segment', title: '趋势线段', keyHint: 'E' },
    { kind: 'ray', title: '向右射线', keyHint: 'Q' },
    { kind: 'hline', title: '水平支撑/阻力线', keyHint: 'W' },
    { kind: 'channel', title: '平行趋势通道', keyHint: 'C' },
    { kind: 'fib', title: '斐波那契回撤', keyHint: 'F' },
    { kind: 'rect', title: '箱体 / 供需矩形区', keyHint: '' },
    { kind: 'ruler', title: '涨跌幅 & 周期测量尺', keyHint: 'D' },
    { kind: 'text', title: '图表文字标注', keyHint: '' },
  ];

  const handleSelectInstrument = (code: string, targetMarket: ReplayMarket) => {
    setMarket(targetMarket);
    setSymbol(targetMarket === 'futures' ? code.toUpperCase() : code);
  };

  const watchlistItems = useMemo(() => {
    const pinSet = new Set(pinnedCodes);
    const pool = allPresets.filter((item) => item.market === market || pinSet.has(item.code));
    return pool.sort((a, b) => Number(pinSet.has(b.code)) - Number(pinSet.has(a.code))).slice(0, 48);
  }, [allPresets, market, pinnedCodes]);

  const activeStratFields = STRATEGY_OPTIMIZER_SPECS[strategyId]?.fields || [];

  return (
    <div class="tv-shell">
      <input
        ref={csvFileInputRef}
        type="file"
        accept=".csv,text/csv"
        style={{ display: 'none' }}
        onChange={(e) => {
          handleCsvFile(e.currentTarget.files?.[0]);
          e.currentTarget.value = '';
        }}
      />

      {/* ==================== 40px OPTICAL TOPBAR ==================== */}
      {!zenMode && (
        <header class="tv-topbar">
          <a class="tv-brand-link" href="./index.html#/today" title="返回烛台簿">
            <span class="tv-brand-dot">
              <BrandMark size={15} />
            </span>
            <span>回放终端</span>
          </a>

          <span class="tv-sep" />

          <button
            type="button"
            class="tv-symbol-btn"
            title="搜索或输入代码 (快捷键 / 或 Ctrl+K)"
            onClick={() => setSymbolModalOpen(true)}
          >
            <Icon name="search" size={13} />
            <span class="tv-mono">{identityMasked ? 'BLIND' : symbol}</span>
            <span style={{ fontWeight: 500, fontSize: '12px', color: 'var(--tv-muted)' }}>
              {identityMasked ? '盲测中' : symbolName}
            </span>
            <span class="tv-kbd">/</span>
          </button>

          <div class="tv-market-seg" role="group" aria-label="市场规则物理隔离">
            <button
              type="button"
              class={`tv-seg-btn${isFutures ? ' is-active' : ''}`}
              onClick={() => {
                setMarket('futures');
                if (!isFuturesSymbol(symbol)) setSymbol('RB0');
              }}
            >
              期货 T+0
            </button>
            <button
              type="button"
              class={`tv-seg-btn${!isFutures ? ' is-active' : ''}`}
              onClick={() => {
                setMarket('ashare');
                if (isFuturesSymbol(symbol)) setSymbol('588000');
              }}
            >
              A股 T+1
            </button>
          </div>

          <span class="tv-sep" />

          <div class="tv-market-seg" role="group" aria-label="周期切换">
            {([
              ['daily', '日'],
              ['weekly', '周'],
              ['monthly', '月'],
              ['4h', '4H'],
              ['60m', '60m'],
            ] as const).map(([p, lbl]) => (
              <button
                key={p}
                type="button"
                class={`tv-seg-btn${period === p ? ' is-active' : ''}`}
                onClick={() => setPeriod(p)}
              >
                {lbl}
              </button>
            ))}
          </div>

          {!isFutures && (
            <select
              class="tv-rp-select"
              value={adjust}
              aria-label="复权方式"
              onChange={(e) => setAdjust(e.currentTarget.value as ReplayAdjust)}
            >
              <option value="qfq">前复权</option>
              <option value="hfq">后复权</option>
              <option value="none">不复权</option>
            </select>
          )}

          <span class="tv-sep" />

          <button type="button" class="tv-top-btn" onClick={() => setIndicatorsModalOpen(true)}>
            <Icon name="layers" size={14} />
            <span>指标</span>
          </button>

          <button
            type="button"
            class={`tv-top-btn${replayCutMode ? ' is-replay-cut' : ''}`}
            title="截点回放：点击图表上任意 K 线设为回放起点"
            onClick={() => {
              setIsPlaying(false);
              setReplayCutMode((v) => !v);
              if (!replayCutMode) {
                setReplayCursor(activeSeries.length);
                showToast('请在主图上点击任意一根 K 线设为回放起点');
              }
            }}
          >
            <Icon name="scissors" size={14} />
            <span>截点回放</span>
          </button>

          {blindSession ? (
            <button
              type="button"
              class="tv-top-btn is-blind"
              onClick={() => {
                setBlindSession(null);
                setBlindRevealedEarly(false);
                showToast('已退出盲测训练，恢复完整历史序列');
              }}
            >
              <Icon name="unlock" size={14} />
              <span>退出盲测</span>
            </button>
          ) : (
            <button
              type="button"
              class="tv-top-btn"
              title="盲测训练：随机抽取未知品种并脱敏日期与价格"
              onClick={() => void startBlindTraining()}
            >
              <Icon name="shuffle" size={14} />
              <span>盲测训练</span>
            </button>
          )}

          <button
            type="button"
            class={`tv-top-btn${corridorEnabled ? ' is-active' : ''}`}
            title="主图拖拽 2N 风控走廊 (快捷键 R)"
            onClick={() => {
              if (!corridorEnabled && !corridorPinned) recenterCorridor();
              setCorridorEnabled((v) => !v);
            }}
          >
            <Icon name="target" size={14} />
            <span>2N 走廊</span>
          </button>

          <button
            type="button"
            class="tv-top-btn"
            title="导入本地 CSV 历史行情"
            onClick={() => csvFileInputRef.current?.click()}
          >
            <Icon name="upload" size={14} />
            <span>导入 CSV</span>
          </button>

          <div class="tv-topbar-spacer" />

          <button
            type="button"
            class={`tv-top-btn${logScale ? ' is-active' : ''}`}
            onClick={() => setLogScale((v) => !v)}
            title="对数坐标轴开关"
          >
            LOG
          </button>
          <button type="button" class="tv-top-btn" onClick={handleExportChartPng} title="导出高清复盘快照 PNG" aria-label="导出截图">
            <Icon name="camera" size={14} />
          </button>
          <button
            type="button"
            class="tv-top-btn"
            onClick={() => void fetchCurrentSymbol(true)}
            title="拉取最新实时行情"
            aria-label="刷新实时行情"
          >
            <Icon name="refresh" size={14} />
            <span>{loadingBars ? '同步中' : '同步'}</span>
          </button>
          <button
            type="button"
            class="tv-top-btn"
            onClick={() => setUpDownMode((m) => (m === 'cn' ? 'intl' : 'cn'))}
            title="切换红涨绿跌 / 国际绿涨红跌（与主驾驶舱同步）"
          >
            {upDownMode === 'cn' ? '红涨' : '绿涨'}
          </button>
          <button
            type="button"
            class="tv-top-btn"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            title={theme === 'dark' ? '切换 Alabaster 浅色主题' : '切换 Obsidian 深色主题'}
            aria-label="切换明暗主题"
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={14} />
          </button>
          <button
            type="button"
            class="tv-top-btn"
            onClick={() => setZenMode(true)}
            title="沉浸全屏模式 (快捷键 O)"
            aria-label="沉浸全屏"
          >
            <Icon name="maximize" size={14} />
          </button>
          <button
            type="button"
            class="tv-top-btn"
            onClick={() => setShortcutsModalOpen(true)}
            title="快捷键说明"
            aria-label="快捷键说明"
          >
            <Icon name="keyboard" size={14} />
          </button>
        </header>
      )}

      {/* ==================== MAIN WORKSPACE BODY ==================== */}
      <div class="tv-body">
        {/* Left 44px Drawing Tool Rail */}
        <aside class="tv-left-rail" aria-label="画线工具栏">
          {DRAWING_TOOLS.map((t) => (
            <button
              key={t.kind}
              type="button"
              class={`tv-tool-btn${activeTool === t.kind ? ' is-active' : ''}`}
              title={`${t.title}${t.keyHint ? ` (${t.keyHint})` : ''}`}
              onClick={() => setActiveTool(t.kind)}
            >
              <ToolSvg kind={t.kind} />
            </button>
          ))}

          <div class="tv-rail-sep" />

          <button
            type="button"
            class={`tv-tool-btn${corridorEnabled ? ' is-active' : ''}`}
            title="2N 风控走廊 (R)"
            onClick={() => {
              if (!corridorEnabled && !corridorPinned) recenterCorridor();
              setCorridorEnabled((v) => !v);
            }}
          >
            <ToolSvg kind="corridor" />
          </button>

          <button
            type="button"
            class={`tv-tool-btn${magnetSnap ? ' is-active' : ''}`}
            title="OHLC 强磁吸 (M)"
            onClick={() => setMagnetSnap((v) => !v)}
          >
            <ToolSvg kind="magnet" />
          </button>

          <label class="tv-color-dot" title="画线颜色">
            <input type="color" value={drawColor} onInput={(e) => setDrawColor(e.currentTarget.value)} />
          </label>

          <div class="tv-rail-sep" />

          <button
            type="button"
            class="tv-tool-btn"
            title="重置纵轴自动缩放并回到最新 K 线"
            onClick={() => chartEngineRef.current?.zoomToLatest()}
          >
            <ToolSvg kind="reset" />
          </button>

          <button
            type="button"
            class="tv-tool-btn is-danger"
            title={selectedDrawingId ? '删除选中画线 (Delete)' : '清空当前品种全部画线'}
            onClick={() => {
              if (selectedDrawingId) {
                chartEngineRef.current?.deleteSelectedDrawing();
                showToast('已删除选中画线');
              } else if (drawings.length > 0) {
                chartEngineRef.current?.clearDrawings();
                showToast('已清空当前品种全部画线');
              }
            }}
          >
            <ToolSvg kind="trash" />
          </button>
        </aside>

        {/* Center Stage: Full-Bleed Chart + HUD + Transport Pill + Institutional Bottom Dock */}
        <main class="tv-center-col">
          <div
            class="tv-chart-wrap"
            onDragOver={(e) => {
              e.preventDefault();
              if (!csvDragOver) setCsvDragOver(true);
            }}
            onDragLeave={() => setCsvDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setCsvDragOver(false);
              const file = e.dataTransfer?.files?.[0];
              if (file) handleCsvFile(file);
            }}
          >
            <div class="tv-canvas-host" ref={chartHostRef} />

            {csvDragOver && <div class="tv-drop-mask">松开鼠标即可导入本地 CSV 历史行情</div>}

            {zenMode && (
              <button
                type="button"
                class="tv-btn tv-btn-sm tv-zen-exit"
                onClick={() => setZenMode(false)}
                title="退出沉浸全屏 (ESC / O)"
              >
                <Icon name="minimize" size={14} />
                <span>退出沉浸 (O)</span>
              </button>
            )}

            {/* Unified Top-Left HUD */}
            <div class="tv-top-left-hud tv-tnum">
              <div class="tv-chart-legend">
                <div class="tv-legend-row">
                  <span class="tv-legend-title">{displayTitle}</span>
                  <span class="tv-legend-pill">
                    {period === 'daily' ? '日线' : period === 'weekly' ? '周线' : period === 'monthly' ? '月线' : period}
                  </span>
                  {hudBar && (
                    <>
                      <span class="tv-muted tv-mono">{identityMasked ? `T+${hudBar.barIdx + 1}` : hudBar.date}</span>
                      <span>开 <b>{formatPrice(hudBar.open, symbol, assetKind, specTick)}</b></span>
                      <span>高 <b>{formatPrice(hudBar.high, symbol, assetKind, specTick)}</b></span>
                      <span>低 <b>{formatPrice(hudBar.low, symbol, assetKind, specTick)}</b></span>
                      <span>
                        收{' '}
                        <b class={hudPct.dir === 'up' ? 'tv-up' : hudPct.dir === 'down' ? 'tv-down' : ''}>
                          {formatPrice(hudBar.close, symbol, assetKind, specTick)}
                        </b>
                      </span>
                      <span class={hudPct.dir === 'up' ? 'tv-up' : hudPct.dir === 'down' ? 'tv-down' : 'tv-muted'}>
                        {hudPct.text}
                      </span>
                      <span class="tv-muted">量 {formatCompactNumber(hudBar.volume, 0)}</span>
                    </>
                  )}
                </div>
                <div class="tv-legend-row">
                  {showMA && (
                    <>
                      <span style={{ color: 'var(--text-primary)' }}>MA5</span>
                      <span style={{ color: 'var(--warn)' }}>MA10</span>
                      <span style={{ color: 'var(--accent)' }}>MA20</span>
                      {showMA60 && <span style={{ color: 'var(--series-3)' }}>MA60</span>}
                    </>
                  )}
                  <span class="tv-muted">2N = {formatPrice(currentAtr20 * 2, symbol, assetKind, specTick)}</span>
                  {!identityMasked && <span class="tv-muted">· {dataSourceLabel}</span>}
                  {replayCutMode && (
                    <span class="tv-legend-pill is-warn">截点模式：点击任意 K 线设为起点 (ESC 取消)</span>
                  )}
                </div>
              </div>

              {blindSession && (
                <div class="tv-blind-banner">
                  {identityMasked ? (
                    <>
                      <HardwareLed tone="warn" />
                      <span class="tv-warn">
                        盲测训练 · 第 {effectiveCursor}/{blindSession.bars.length} 根
                        {blindSession.priceNormalized ? ' · 价格基准 100 脱敏' : ''}
                      </span>
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        onClick={() => {
                          setIsPlaying(false);
                          setBlindRevealedEarly(true);
                          setReplayCursor(blindSession.bars.length);
                        }}
                      >
                        提前结算
                      </button>
                    </>
                  ) : (
                    <>
                      <HardwareLed tone="pass" />
                      <span>
                        盲测结算：<b>{blindSession.realName} ({blindSession.realSymbol})</b> [{blindSession.realStartDate} ~ {blindSession.realEndDate}]
                      </span>
                      <span>
                        收益 <b class={netReturnPct >= 0 ? 'tv-up' : 'tv-down'}>{netReturnPct >= 0 ? '+' : ''}{netReturnPct.toFixed(2)}%</b>
                        {' vs 标的 '}
                        <b>{blindSession.realBenchReturnPct >= 0 ? '+' : ''}{blindSession.realBenchReturnPct.toFixed(2)}%</b>
                        {' · 超额 '}
                        <b class={netReturnPct - blindSession.realBenchReturnPct >= 0 ? 'tv-up' : 'tv-down'}>
                          {netReturnPct - blindSession.realBenchReturnPct >= 0 ? '+' : ''}
                          {(netReturnPct - blindSession.realBenchReturnPct).toFixed(2)}%
                        </b>
                      </span>
                      <button type="button" class="tv-btn tv-btn-sm tv-btn-primary" onClick={() => void startBlindTraining()}>
                        下一组盲测
                      </button>
                    </>
                  )}
                </div>
              )}

              {/* Quick One-Click Trading Bar */}
              <div class="tv-quick-trade">
                <button
                  type="button"
                  class="tv-qt-btn tv-qt-buy"
                  disabled={Boolean(pos) || !currentBar}
                  title="快捷键 B：按当前收盘价买入做多"
                  onClick={() => execOpenOrder('long')}
                >
                  <span>{isFutures ? '买多 B' : '买入 B'}</span>
                  <span class="tv-qt-sub">{currentBar ? formatPrice(currentBar.close, symbol, assetKind, specTick) : '--'}</span>
                </button>

                <div class="tv-qt-lots" title="快捷委托手数（自动按 2N 建议手数同步）">
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={effectiveLots}
                    onInput={(e) => setCustomLots(Math.max(1, Math.floor(Number(e.currentTarget.value) || 1)))}
                  />
                  <span>{isFutures ? '手' : `${effectiveLots * 100}股`}</span>
                </div>

                {isFutures && (
                  <button
                    type="button"
                    class="tv-qt-btn tv-qt-sell"
                    disabled={Boolean(pos) || !currentBar}
                    title="快捷键 S：按当前收盘价卖出做空"
                    onClick={() => execOpenOrder('short')}
                  >
                    <span>卖空 S</span>
                    <span class="tv-qt-sub">{currentBar ? formatPrice(currentBar.close, symbol, assetKind, specTick) : '--'}</span>
                  </button>
                )}

                {!pos && pendingEntry && (
                  <button
                    type="button"
                    class="tv-qt-btn tv-qt-pending"
                    title="点击撤销当前预埋进场单"
                    onClick={() => {
                      setPendingEntry(null);
                      showToast('已撤销预埋进场挂单');
                    }}
                  >
                    <span>
                      {pendingEntry.orderType === 'stop' ? '突破' : '限价'}
                      {pendingEntry.direction === 'long' ? '多' : '空'} 撤
                    </span>
                    <span class="tv-qt-sub">@ {formatPrice(pendingEntry.triggerPrice, symbol, assetKind, specTick)}</span>
                  </button>
                )}

                {pos && (
                  <>
                    <button
                      type="button"
                      class="tv-qt-btn tv-qt-mini"
                      title="快捷键 G：移至保本位"
                      onClick={execMoveStopToBreakeven}
                    >
                      <span>保本 G</span>
                      <span class="tv-qt-sub">移SL</span>
                    </button>
                    <button
                      type="button"
                      class="tv-qt-btn tv-qt-mini"
                      disabled={tPlus1Locked}
                      title="快捷键 H：减仓 50%"
                      onClick={() => execClosePosition(0.5)}
                    >
                      <span>平半 H</span>
                      <span class="tv-qt-sub">50%</span>
                    </button>
                    {isFutures && (
                      <button
                        type="button"
                        class="tv-qt-btn tv-qt-mini"
                        title="快捷键 U：期货 T+0 一键反手"
                        onClick={execReversePosition}
                      >
                        <span>反手 U</span>
                        <span class="tv-qt-sub">T+0</span>
                      </button>
                    )}
                    <button
                      type="button"
                      class="tv-qt-btn tv-qt-flat"
                      disabled={tPlus1Locked}
                      title="快捷键 X：一键全平"
                      onClick={() => execClosePosition(1)}
                    >
                      <span>{tPlus1Locked ? 'T+1锁' : '平仓 X'}</span>
                      <span class={`tv-qt-sub ${floatingPnL >= 0 ? 'tv-up' : 'tv-down'}`}>
                        {floatingPnL >= 0 ? '+' : ''}¥{Math.round(floatingPnL)}
                      </span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {toastMsg && (
              <div class="tv-toast">
                <span>{toastMsg}</span>
                <button type="button" class="tv-muted" aria-label="关闭提示" onClick={() => setToastMsg('')}>
                  <Icon name="close" size={13} />
                </button>
              </div>
            )}

            {/* Floating Cinema Bar Replay Transport Pill */}
            <div class="tv-replay-dock tv-tnum" role="toolbar" aria-label="K线回放控制条">
              <button
                type="button"
                class={`tv-rp-btn${replayCutMode ? ' is-primary' : ''}`}
                title="点击图上任意 K 线切入回放起点"
                onClick={() => {
                  setIsPlaying(false);
                  setReplayCutMode((v) => !v);
                  if (!replayCutMode) {
                    setReplayCursor(activeSeries.length);
                    showToast('请在图上点击任意 K 线作为回放起点');
                  }
                }}
              >
                <Icon name="scissors" size={13} />
                <span>截点</span>
              </button>

              <button
                type="button"
                class="tv-rp-btn"
                title="回到区间 35% 处重新复盘"
                aria-label="重置至起点"
                onClick={() => {
                  setIsPlaying(false);
                  activeEngine.reset(accountCapital);
                  stepSnapshotsRef.current = [];
                  setPendingEntry(null);
                  setCorridorPinned(false);
                  setReplayCursor(Math.min(activeSeries.length, Math.max(30, Math.floor(activeSeries.length * 0.35))));
                  setEngineRev((r) => r + 1);
                  showToast('已重置至区间起点并清空模拟持仓');
                }}
              >
                <Icon name="skipStart" size={14} />
              </button>

              <button
                type="button"
                class="tv-rp-btn"
                disabled={effectiveCursor <= 5}
                title="原子回退 1 根 (Left)"
                aria-label="回退一根"
                onClick={() => stepBackwardBars(1)}
              >
                <Icon name="stepBack" size={14} />
              </button>

              <button
                type="button"
                class={`tv-rp-btn${isPlaying ? ' is-active' : ''}`}
                disabled={effectiveCursor >= activeSeries.length}
                title="播放 / 暂停 (P)"
                aria-label={isPlaying ? '暂停播放' : '开始播放'}
                onClick={() => setIsPlaying((p) => !p)}
              >
                <Icon name={isPlaying ? 'pause' : 'play'} size={14} />
              </button>

              <button
                type="button"
                class="tv-rp-btn is-primary"
                disabled={effectiveCursor >= activeSeries.length}
                title="单步前进 1 根 (Space / Right)"
                onClick={() => stepForwardBars(1)}
              >
                <span>+1</span>
                <Icon name="stepForward" size={13} />
              </button>

              <button
                type="button"
                class="tv-rp-btn"
                disabled={effectiveCursor >= activeSeries.length}
                title="快进 5 根 (Shift+Right)"
                onClick={() => stepForwardBars(5)}
              >
                +5
              </button>

              <button
                type="button"
                class="tv-rp-btn"
                disabled={effectiveCursor >= activeSeries.length}
                title="快捷键 N：快进至下一挂单或止损位事件"
                onClick={() => stepForwardBars(35, true)}
              >
                <Icon name="fastForward" size={13} />
                <span>事件</span>
              </button>

              {activeSeries.length > 20 && (
                <input
                  type="range"
                  class="tv-rp-slider"
                  min={10}
                  max={activeSeries.length}
                  value={effectiveCursor}
                  title="拖拽定位 K 线进度"
                  onInput={(e) => jumpToCursorSafe(Number(e.currentTarget.value))}
                />
              )}

              {!identityMasked && activeSeries.length > 20 && (
                <input
                  type="date"
                  class="tv-rp-date"
                  value={String(currentBar?.date || '').slice(0, 10)}
                  min={String(activeSeries[0]?.date || '').slice(0, 10)}
                  max={String(activeSeries[activeSeries.length - 1]?.date || '').slice(0, 10)}
                  title="按日期跳转至该交易日"
                  onChange={(e) => {
                    const targetDate = e.currentTarget.value;
                    if (!targetDate) return;
                    const idx = activeSeries.findIndex((b) => String(b.date).slice(0, 10) >= targetDate);
                    if (idx >= 0) {
                      jumpToCursorSafe(Math.max(15, idx + 1), `已跳转至 ${String(activeSeries[idx].date).slice(0, 10)}`);
                    }
                  }}
                />
              )}

              <select
                class="tv-rp-select"
                value={String(playSpeedMs)}
                aria-label="播放速度"
                onChange={(e) => setPlaySpeedMs(Number(e.currentTarget.value))}
              >
                <option value="850">0.5x</option>
                <option value="420">1x</option>
                <option value="200">2x</option>
                <option value="80">5x</option>
                <option value="35">10x</option>
              </select>

              <button
                type="button"
                class="tv-rp-btn"
                title="展开全部历史 K 线"
                onClick={() => {
                  setIsPlaying(false);
                  setReplayCursor(activeSeries.length);
                }}
              >
                全量
              </button>

              <span class="tv-rp-progress">
                {effectiveCursor}/{activeSeries.length}
              </span>
            </div>
          </div>

          {/* ==================== BOTTOM INSTITUTIONAL ANALYTICS DOCK ==================== */}
          {!zenMode && (
            <section class="tv-bottom-dock">
              {bottomOpen && (
                <div
                  class="tv-dock-resizer"
                  onPointerDown={(e) => {
                    dockDragRef.current = { startY: e.clientY, startH: bottomHeight };
                  }}
                />
              )}

              <div class="tv-dock-header">
                <div class="tv-dock-tabs">
                  {([
                    ['positions', `持仓 (${pos ? 1 : 0}${pendingEntry ? '+1挂' : ''})`],
                    ['trades', `成交 (${activeEngine.tradesHistory.length})`],
                    ['equity', '机构绩效报告'],
                    ['tester', '策略寻优与曲面'],
                    ['journal', '复盘笔记'],
                  ] as const).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      class={`tv-dock-tab${bottomTab === k && bottomOpen ? ' is-active' : ''}`}
                      onClick={() => {
                        if (bottomTab === k && bottomOpen) setBottomOpen(false);
                        else {
                          setBottomTab(k);
                          setBottomOpen(true);
                        }
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div class="tv-dock-kpis tv-tnum">
                  <span>
                    <span class="tv-muted">总权益 </span>
                    <b>¥{formatCompactNumber(currentEquity, 0)}</b>
                  </span>
                  <span>
                    <span class="tv-muted">收益率 </span>
                    <b class={netReturnPct >= 0 ? 'tv-up' : 'tv-down'}>
                      {netReturnPct >= 0 ? '▲ +' : '▼ '}{netReturnPct.toFixed(2)}%
                    </b>
                  </span>
                  <span>
                    <span class="tv-muted">最大回撤 </span>
                    <b class="tv-down">-{formatCompactNumber(manualStats.maxDrawdownPercent || 0, 2)}%</b>
                  </span>
                  <span>
                    <span class="tv-muted">浮盈 </span>
                    <b class={floatingPnL >= 0 ? 'tv-up' : 'tv-down'}>
                      {floatingPnL >= 0 ? '+' : ''}¥{formatCompactNumber(floatingPnL, 0)}
                    </b>
                  </span>
                  <button type="button" class="tv-btn tv-btn-sm" onClick={() => setBottomOpen((v) => !v)}>
                    <Icon name={bottomOpen ? 'chevronDown' : 'chevronRight'} size={13} />
                    <span>{bottomOpen ? '折叠' : '展开'}</span>
                  </button>
                </div>
              </div>

              {bottomOpen && (
                <div class="tv-dock-body tv-tnum" style={{ height: `${bottomHeight}px` }}>
                  {bottomTab === 'positions' && (
                    <div class="tv-table-wrap">
                      <table class="tv-table">
                        <thead>
                          <tr>
                            <th>标的</th>
                            <th>方向 / 状态</th>
                            <th>数量</th>
                            <th>开仓 / 触发价</th>
                            <th>最新价</th>
                            <th>浮动盈亏</th>
                            <th>保证金/市值</th>
                            <th>止损位 / 止盈单（图上可拖拽）</th>
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {pos && currentBar && (
                            <tr>
                              <td class="tv-mono"><b>{identityMasked ? 'BLIND' : pos.symbol}</b></td>
                              <td>
                                <span class={`tv-legend-pill ${pos.direction === 'long' ? 'is-up' : 'is-down'}`}>
                                  {pos.direction === 'long' ? '▲ 多头' : '▼ 空头'}
                                </span>
                              </td>
                              <td>{isFutures ? `${pos.lots} 手` : `${pos.lots * 100} 股 (${pos.lots}手)`}</td>
                              <td class="tv-mono">{formatPrice(pos.entryPrice, symbol, assetKind, specTick)}</td>
                              <td class="tv-mono">{formatPrice(currentBar.close, symbol, assetKind, specTick)}</td>
                              <td class={floatingPnL >= 0 ? 'tv-up' : 'tv-down'}>
                                <b>{floatingPnL >= 0 ? '+' : ''}¥{formatCompactNumber(floatingPnL, 2)}</b>
                              </td>
                              <td class="tv-mono">¥{formatCompactNumber(pos.margin, 0)}</td>
                              <td class="tv-mono">
                                {(pos.orders || []).length > 0
                                  ? pos.orders
                                      .map((o: { label?: string; price: number }) => `${o.label || '单'} ${formatPrice(o.price, symbol, assetKind, specTick)}`)
                                      .join(' / ')
                                  : '未挂条件单'}
                              </td>
                              <td>
                                <div class="tv-wrap">
                                  <button type="button" class="tv-btn tv-btn-sm" onClick={execMoveStopToBreakeven}>保本</button>
                                  <button type="button" class="tv-btn tv-btn-sm" onClick={execAddPosition}>加仓</button>
                                  <button type="button" class="tv-btn tv-btn-sm" disabled={tPlus1Locked} onClick={() => execClosePosition(0.5)}>平半</button>
                                  {isFutures && <button type="button" class="tv-btn tv-btn-sm" onClick={execReversePosition}>反手</button>}
                                  <button type="button" class="tv-btn tv-btn-sm tv-btn-primary" disabled={tPlus1Locked} onClick={() => execClosePosition(1)}>
                                    {tPlus1Locked ? 'T+1锁' : '全平'}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )}
                          {pendingEntry && currentBar && (
                            <tr>
                              <td class="tv-mono"><b>{identityMasked ? 'BLIND' : symbol}</b></td>
                              <td>
                                <span class="tv-legend-pill is-cyan">
                                  挂单 · {pendingEntry.orderType === 'stop' ? '突破' : '限价'}{pendingEntry.direction === 'long' ? '买多' : '卖空'}
                                </span>
                              </td>
                              <td>{isFutures ? `${pendingEntry.lots} 手` : `${pendingEntry.lots * 100} 股`}</td>
                              <td class="tv-mono">{formatPrice(pendingEntry.triggerPrice, symbol, assetKind, specTick)}</td>
                              <td class="tv-mono">{formatPrice(currentBar.close, symbol, assetKind, specTick)}</td>
                              <td class="tv-muted">等待触及</td>
                              <td class="tv-muted">未占用</td>
                              <td class="tv-mono">
                                {pendingEntry.stopPrice ? `SL ${formatPrice(pendingEntry.stopPrice, symbol, assetKind, specTick)}` : '--'}
                                {' / '}
                                {pendingEntry.targetPrice ? `TP ${formatPrice(pendingEntry.targetPrice, symbol, assetKind, specTick)}` : '--'}
                              </td>
                              <td>
                                <div class="tv-wrap">
                                  <button type="button" class="tv-btn tv-btn-sm" onClick={() => stepForwardBars(35, true)}>快进触发</button>
                                  <button type="button" class="tv-btn tv-btn-sm" onClick={() => setPendingEntry(null)}>撤单</button>
                                </div>
                              </td>
                            </tr>
                          )}
                          {!pos && !pendingEntry && (
                            <tr>
                              <td colSpan={9} class="tv-muted" style={{ textAlign: 'center', padding: '22px' }}>
                                当前空仓 · 按 <span class="tv-kbd">B</span> 买多{isFutures ? <> / <span class="tv-kbd">S</span> 卖空</> : null}，按 <span class="tv-kbd">Space</span> 逐根推进，<span class="tv-kbd">Left</span> 原子回退
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {bottomTab === 'trades' && (
                    <div>
                      <div class="tv-row" style={{ marginBottom: '6px' }}>
                        <span class="tv-muted" style={{ fontSize: '11.5px' }}>
                          点击任意成交行，主图自动定位并缩放至该笔开平仓区间
                        </span>
                        <div class="tv-wrap">
                          <button
                            type="button"
                            class="tv-btn tv-btn-sm"
                            disabled={activeEngine.tradesHistory.length === 0}
                            onClick={() => {
                              downloadText(`trades-${symbol}-${Date.now()}.csv`, tradesToCSV(activeEngine.tradesHistory, market));
                              showToast('已导出交割单 CSV');
                            }}
                          >
                            <Icon name="download" size={13} />
                            <span>导出交割单 CSV</span>
                          </button>
                          <button
                            type="button"
                            class="tv-btn tv-btn-sm"
                            disabled={visibleBarsSlice.length === 0}
                            onClick={() => {
                              downloadText(`bars-${symbol}-${period}.csv`, barsToCSV(visibleBarsSlice));
                              showToast('已导出 K 线 CSV');
                            }}
                          >
                            <span>导出 K 线 CSV</span>
                          </button>
                        </div>
                      </div>
                      <div class="tv-table-wrap">
                        <table class="tv-table">
                          <thead>
                            <tr>
                              <th>#</th>
                              <th>方向</th>
                              <th>开仓时间与价格</th>
                              <th>平仓时间与价格</th>
                              <th>数量</th>
                              <th>持仓周期</th>
                              <th>出场原因</th>
                              <th>手续费</th>
                              <th>净盈亏</th>
                            </tr>
                          </thead>
                          <tbody>
                            {activeEngine.tradesHistory.length > 0 ? (
                              [...activeEngine.tradesHistory].reverse().map((t) => (
                                <tr
                                  key={t.id}
                                  class="tv-clickable-row"
                                  title="点击在主图定位该笔交易"
                                  onClick={() => {
                                    chartEngineRef.current?.focusBarRange(t.entryIndex, t.exitIndex);
                                    showToast(`已定位至第 #${t.id} 笔成交区间`);
                                  }}
                                >
                                  <td>#{t.id}</td>
                                  <td class={t.direction === 'long' ? 'tv-up' : 'tv-down'}>
                                    {t.direction === 'long' ? '▲ 多' : '▼ 空'}
                                  </td>
                                  <td class="tv-mono">
                                    {identityMasked ? `T+${t.entryIndex + 1}` : t.entryTime} @ {formatPrice(t.entryPrice, symbol, assetKind, specTick)}
                                  </td>
                                  <td class="tv-mono">
                                    {identityMasked ? `T+${t.exitIndex + 1}` : t.exitTime} @ {formatPrice(t.exitPrice, symbol, assetKind, specTick)}
                                  </td>
                                  <td>{isFutures ? `${t.lots}手` : `${t.lots * 100}股`}</td>
                                  <td>{t.holdingBars} 根</td>
                                  <td>{t.exitTag || t.exitReason}</td>
                                  <td>¥{formatCompactNumber(t.fee, 2)}</td>
                                  <td class={t.netPnL >= 0 ? 'tv-up' : 'tv-down'}>
                                    <b>{t.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(t.netPnL, 2)}</b>
                                  </td>
                                </tr>
                              ))
                            ) : (
                              <tr>
                                <td colSpan={9} class="tv-muted" style={{ textAlign: 'center', padding: '22px' }}>
                                  暂无已平仓交易记录
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* ==================== PRO INSTITUTIONAL TEARSHEET IN REPLAY ==================== */}
                  {bottomTab === 'equity' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <div class="tv-row" style={{ flexWrap: 'wrap' }}>
                        <div class="tv-market-seg">
                          {([
                            ['underwater', '净值与水下回撤'],
                            ['calendar', '月度收益矩阵'],
                            ['maemfe', 'MAE/MFE 微结构'],
                            ['montecarlo', '蒙特卡洛锥'],
                          ] as const).map(([sub, lbl]) => (
                            <button
                              key={sub}
                              type="button"
                              class={`tv-seg-btn${tearsheetSubTab === sub ? ' is-active' : ''}`}
                              onClick={() => setTearsheetSubTab(sub)}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                        <div class="tv-market-seg">
                          {([
                            ['manual', `手动复盘 (${activeEngine.tradesHistory.length}笔)`],
                            ['strategy', `同轨策略 (${strategyBacktest?.metrics.trades ?? 0}笔)`],
                          ] as const).map(([src, lbl]) => (
                            <button
                              key={src}
                              type="button"
                              class={`tv-seg-btn${effectiveTearsheetSrc === src ? ' is-active' : ''}`}
                              onClick={() => setTearsheetSource(src)}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div class="tv-kpi-strip" style={{ marginBottom: 0 }}>
                        <div class="tv-kpi">
                          <div class="tv-kpi-label">总净值 / 收益率</div>
                          <div class="tv-kpi-val">
                            ¥{formatCompactNumber(
                              effectiveTearsheetSrc === 'manual'
                                ? manualStats.currentEquity
                                : (strategyBacktest?.metrics.finalEquity ?? accountCapital),
                              0,
                            )}
                          </div>
                          <div class={
                            (effectiveTearsheetSrc === 'manual' ? manualStats.returnRate : (strategyBacktest?.metrics.totalReturn ?? 0) * 100) >= 0
                              ? 'tv-up'
                              : 'tv-down'
                          }>
                            {(() => {
                              const r = effectiveTearsheetSrc === 'manual' ? manualStats.returnRate : (strategyBacktest?.metrics.totalReturn ?? 0) * 100;
                              return `${r >= 0 ? '▲ +' : '▼ '}${formatCompactNumber(r, 2)}%`;
                            })()}
                          </div>
                        </div>
                        <div class="tv-kpi">
                          <div class="tv-kpi-label">最大回撤 / ULCER</div>
                          <div class="tv-kpi-val tv-down">
                            -{((replayInstitutionalBundle?.underwater.summary.maxDrawdownPct ?? (manualStats.maxDrawdownPercent || 0) / 100) * 100).toFixed(2)}%
                          </div>
                          <div class="tv-muted">
                            Ulcer {((replayInstitutionalBundle?.underwater.summary.ulcerIndex ?? 0) * 100).toFixed(2)}%
                          </div>
                        </div>
                        <div class="tv-kpi">
                          <div class="tv-kpi-label">SQN / EDGE RATIO</div>
                          <div class="tv-kpi-val">
                            {replayInstitutionalBundle?.microstructure.summary.sqn?.toFixed(2) ?? '--'} /{' '}
                            {replayInstitutionalBundle?.microstructure.summary.edgeRatio?.toFixed(2) ?? '--'}
                          </div>
                          <div class="tv-muted">
                            期望 {replayInstitutionalBundle ? `${replayInstitutionalBundle.microstructure.summary.expectancyR >= 0 ? '+' : ''}${replayInstitutionalBundle.microstructure.summary.expectancyR.toFixed(2)}R` : '--'}
                          </div>
                        </div>
                        <div class="tv-kpi">
                          <div class="tv-kpi-label">KELLY / HALF-KELLY</div>
                          <div class="tv-kpi-val">
                            {replayInstitutionalBundle
                              ? `${(replayInstitutionalBundle.microstructure.summary.kellyFraction * 100).toFixed(1)}% / ${(replayInstitutionalBundle.microstructure.summary.halfKellyFraction * 100).toFixed(1)}%`
                              : '--'}
                          </div>
                          <div class="tv-muted">
                            PF {replayInstitutionalBundle?.microstructure.summary.profitFactor?.toFixed(2) ?? formatCompactNumber(manualStats.profitFactor || 0, 2)}
                          </div>
                        </div>
                      </div>

                      {replayInstitutionalBundle && tearsheetSubTab === 'underwater' && (
                        <EquityUnderwaterCanvas
                          equityCurve={
                            effectiveTearsheetSrc === 'manual'
                              ? manualEquitySeries
                              : (strategyBacktest?.runRes.equityCurve || manualEquitySeries)
                          }
                          underwater={replayInstitutionalBundle.underwater}
                          manualCurve={effectiveTearsheetSrc === 'strategy' ? manualEquitySeries : null}
                          benchmarkCurve={visibleBarsSlice}
                          capital={accountCapital}
                          theme={theme}
                          upDownMode={upDownMode}
                          maskDates={identityMasked}
                          compact
                        />
                      )}

                      {replayInstitutionalBundle && tearsheetSubTab === 'calendar' && (
                        <MonthlyReturnsHeatmap calendar={replayInstitutionalBundle.calendar} />
                      )}

                      {replayInstitutionalBundle && tearsheetSubTab === 'maemfe' && (
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '8px' }}>
                          <MaeMfeScatterCanvas
                            trades={replayInstitutionalBundle.microstructure.trades}
                            theme={theme}
                            upDownMode={upDownMode}
                            maskDates={identityMasked}
                            onSelectTrade={(tr) => {
                              if (tr.entryIdx !== null && tr.exitIdx !== null) {
                                chartEngineRef.current?.focusBarRange(tr.entryIdx, tr.exitIdx);
                              }
                            }}
                          />
                          <RMultipleHistogramSvg
                            buckets={replayInstitutionalBundle.microstructure.rHistogram}
                            expectancyR={replayInstitutionalBundle.microstructure.summary.expectancyR}
                          />
                        </div>
                      )}

                      {replayInstitutionalBundle && tearsheetSubTab === 'montecarlo' && (
                        <MonteCarloConeCanvas
                          mc={replayInstitutionalBundle.monteCarlo}
                          theme={theme}
                          upDownMode={upDownMode}
                          maskDates={identityMasked}
                        />
                      )}
                    </div>
                  )}

                  {bottomTab === 'tester' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <div class="tv-row" style={{ flexWrap: 'wrap' }}>
                        <div class="tv-wrap">
                          <select
                            class="tv-rp-select"
                            value={strategyId}
                            onChange={(e) => setStrategyId(e.currentTarget.value)}
                          >
                            {STRATEGIES.map((s) => (
                              <option key={s.id} value={s.id}>{s.name}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            class={`tv-btn tv-btn-sm${showStrategyLinks ? ' is-active' : ''}`}
                            onClick={() => setShowStrategyLinks((v) => !v)}
                          >
                            {showStrategyLinks ? '主图已叠加策略' : '叠加策略信号'}
                          </button>
                          <button
                            type="button"
                            class="tv-btn tv-btn-sm tv-btn-primary"
                            disabled={optimizing || visibleBarsSlice.length < 40}
                            onClick={() => void handleRunOptimizer()}
                          >
                            <Icon name="bolt" size={13} />
                            <span>{optimizing ? '寻优中...' : '多核寻优'}</span>
                          </button>
                          <button
                            type="button"
                            class="tv-btn tv-btn-sm"
                            disabled={optimizing || visibleBarsSlice.length < 40}
                            onClick={handleRunTpe}
                          >
                            <Icon name="target" size={13} />
                            <span>TPE 贝叶斯</span>
                          </button>
                          <button
                            type="button"
                            class="tv-btn tv-btn-sm"
                            disabled={visibleBarsSlice.length < 60}
                            onClick={handleRunWalkForward}
                          >
                            <Icon name="activity" size={13} />
                            <span>Walk-Forward</span>
                          </button>
                          <button
                            type="button"
                            class="tv-btn tv-btn-sm"
                            disabled={visibleBarsSlice.length < 30}
                            onClick={handleRunLeakProbe}
                          >
                            <Icon name="probe" size={13} />
                            <span>因果审计</span>
                          </button>
                        </div>
                        <div class="tv-wrap">
                          {optResult && (
                            <span class="tv-legend-pill">
                              {optResult.total} 组 · {optResult.workersUsed} 核 · {formatCompactNumber(optResult.elapsedMs, 1)}ms
                            </span>
                          )}
                          {wfResult?.usable && wfResult.wfe !== null && (
                            <span class={`tv-legend-pill ${wfResult.wfe >= 0.5 ? 'is-down' : 'is-warn'}`}>
                              WFE {(wfResult.wfe * 100).toFixed(0)}%
                            </span>
                          )}
                          {pboSummary && (
                            <span class={`tv-legend-pill ${pboSummary.pbo !== null && pboSummary.pbo > 0.5 ? 'is-up' : 'is-down'}`}>
                              CSCV PBO: {pboSummary.pbo !== null ? `${(pboSummary.pbo * 100).toFixed(1)}%` : 'N/A'}
                            </span>
                          )}
                          {leakAudit && (
                            <span class={`tv-legend-pill ${leakAudit.prefixOk && leakAudit.futureOk ? 'is-down' : 'is-up'}`}>
                              {leakAudit.prefixOk && leakAudit.futureOk ? '因果审计通过' : '检出未来偏差'}
                            </span>
                          )}
                        </div>
                      </div>

                      {activeStratFields.length > 0 && (
                        <div class="tv-param-bar" style={{ marginBottom: 0 }}>
                          <span class="tv-muted" style={{ fontSize: '11.5px', fontWeight: 600 }}>实时调参</span>
                          {activeStratFields.map((f) => (
                            <label key={f.key} class="tv-param-chip">
                              <span class="tv-muted">{f.label}</span>
                              <input
                                type="number"
                                step={String(f.step)}
                                min={String(f.min)}
                                max={String(f.max)}
                                value={customStrategyParams[f.key] ?? ''}
                                onInput={(e) => {
                                  const v = Number(e.currentTarget.value);
                                  if (Number.isFinite(v)) {
                                    setCustomStrategyParams((prev) => ({ ...prev, [f.key]: v }));
                                  }
                                }}
                              />
                            </label>
                          ))}
                        </div>
                      )}

                      {testerSurface && (
                        <SensitivitySurfaceHeatmap
                          surface={testerSurface}
                          onPickParams={(p) => {
                            const nextNums: Record<string, number> = {};
                            for (const [k, v] of Object.entries(p)) {
                              if (typeof v === 'number' && Number.isFinite(v)) nextNums[k] = v;
                            }
                            setCustomStrategyParams((prev) => ({ ...prev, ...nextNums }));
                            setShowStrategyLinks(true);
                            showToast(`已从 2D 参数曲面套用参数 ${JSON.stringify(nextNums)}`);
                          }}
                        />
                      )}

                      {optResult && optResult.rows.length > 0 ? (
                        <div class="tv-table-wrap">
                          <table class="tv-table">
                            <thead>
                              <tr>
                                <th>排名</th>
                                <th>参数组合</th>
                                <th>Sharpe</th>
                                <th>总收益</th>
                                <th>最大回撤</th>
                                <th>胜率</th>
                                <th>笔数</th>
                                <th>操作</th>
                              </tr>
                            </thead>
                            <tbody>
                              {optResult.rows.slice(0, 8).map((r) => (
                                <tr key={r.rank}>
                                  <td>#{r.rank}</td>
                                  <td class="tv-mono">{JSON.stringify(r.params)}</td>
                                  <td>{formatCompactNumber(r.metrics.sharpe, 3)}</td>
                                  <td class={r.metrics.totalReturn >= 0 ? 'tv-up' : 'tv-down'}>
                                    {(r.metrics.totalReturn * 100).toFixed(2)}%
                                  </td>
                                  <td class="tv-down">-{(r.metrics.maxDDPct * 100).toFixed(2)}%</td>
                                  <td>{(r.metrics.winRate * 100).toFixed(1)}%</td>
                                  <td>{r.metrics.trades}</td>
                                  <td>
                                    <button
                                      type="button"
                                      class="tv-btn tv-btn-sm tv-btn-primary"
                                      onClick={() => {
                                        const numericParams: Record<string, number> = {};
                                        for (const [pk, pv] of Object.entries(r.params)) {
                                          if (typeof pv === 'number' && Number.isFinite(pv)) numericParams[pk] = pv;
                                        }
                                        setCustomStrategyParams((prev) => ({ ...prev, ...numericParams }));
                                        setShowStrategyLinks(true);
                                        showToast(`已套用第 #${r.rank} 组参数`);
                                      }}
                                    >
                                      套用
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div class="tv-kpi-strip" style={{ marginBottom: 0 }}>
                          <div class="tv-kpi">
                            <div class="tv-kpi-label">规则总收益</div>
                            <div class={`tv-kpi-val ${(strategyBacktest?.metrics.totalReturn ?? 0) >= 0 ? 'tv-up' : 'tv-down'}`}>
                              {strategyBacktest ? `${(strategyBacktest.metrics.totalReturn * 100).toFixed(2)}%` : '--'}
                            </div>
                          </div>
                          <div class="tv-kpi">
                            <div class="tv-kpi-label">SHARPE / CALMAR</div>
                            <div class="tv-kpi-val">
                              {formatCompactNumber(strategyBacktest?.metrics.sharpe ?? 0, 2)} /{' '}
                              {formatCompactNumber(strategyBacktest?.metrics.calmar ?? 0, 2)}
                            </div>
                          </div>
                          <div class="tv-kpi">
                            <div class="tv-kpi-label">最大回撤</div>
                            <div class="tv-kpi-val tv-down">
                              -{formatCompactNumber((strategyBacktest?.metrics.maxDDPct ?? 0) * 100, 2)}%
                            </div>
                          </div>
                          <div class="tv-kpi">
                            <div class="tv-kpi-label">寻优状态</div>
                            <div class="tv-muted" style={{ fontSize: '12px' }}>
                              {optProgress || '支持 9 策略多核网格、TPE 贝叶斯与 Walk-Forward 2D 曲面'}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {bottomTab === 'journal' && (
                    <div>
                      <div class="tv-row" style={{ marginBottom: '6px' }}>
                        <span class="tv-muted" style={{ fontSize: '11.5px' }}>
                          点击任意记录定位主图 K 线；笔记按标的保存于本地浏览器
                        </span>
                        <button
                          type="button"
                          class="tv-btn tv-btn-sm tv-btn-primary"
                          onClick={() => {
                            const md = buildReplayReviewMarkdown({
                              symbol: identityMasked ? 'BLIND' : symbol,
                              symbolName: identityMasked ? '盲测标的' : symbolName,
                              market,
                              period,
                              startDate: String(visibleBarsSlice[0]?.date || '').slice(0, 10),
                              endDate: String(currentBar?.date || '').slice(0, 10),
                              initialCapital: accountCapital,
                              stats: manualStats,
                              strategyName: strategyBacktest?.strat.name,
                              strategyReturnPct: strategyBacktest ? strategyBacktest.metrics.totalReturn * 100 : null,
                              trades: activeEngine.tradesHistory,
                              journalMap,
                            });
                            downloadText(`replay-review-${symbol}-${Date.now()}.md`, md, 'text/markdown;charset=utf-8;');
                            showToast('已导出 Markdown 复盘报告');
                          }}
                        >
                          <Icon name="note" size={13} />
                          <span>导出复盘报告 (.md)</span>
                        </button>
                      </div>
                      {activeEngine.tradesHistory.length === 0 ? (
                        <div class="tv-card tv-muted" style={{ textAlign: 'center', padding: '20px' }}>
                          完成至少 1 笔模拟交易后，可在此逐笔打标并导出完整复盘报告。
                        </div>
                      ) : (
                        <div class="tv-table-wrap">
                          <table class="tv-table">
                            <thead>
                              <tr>
                                <th>交易</th>
                                <th>盈亏</th>
                                <th>标签</th>
                                <th>复盘笔记</th>
                                <th>编辑</th>
                              </tr>
                            </thead>
                            <tbody>
                              {[...activeEngine.tradesHistory].reverse().map((t) => {
                                const jKey = `${symbol}_${t.id}`;
                                const saved = journalMap[jKey];
                                const isEditing = editingNoteKey === jKey;
                                return (
                                  <tr
                                    key={jKey}
                                    class="tv-clickable-row"
                                    onClick={() => {
                                      if (!isEditing) chartEngineRef.current?.focusBarRange(t.entryIndex, t.exitIndex);
                                    }}
                                  >
                                    <td class="tv-mono">#{t.id} {t.direction === 'long' ? '多' : '空'}</td>
                                    <td class={t.netPnL >= 0 ? 'tv-up' : 'tv-down'}>
                                      {t.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(t.netPnL, 0)}
                                    </td>
                                    <td onClick={(e) => e.stopPropagation()}>
                                      {isEditing ? (
                                        <select class="tv-rp-select" value={tagDraft} onChange={(e) => setTagDraft(e.currentTarget.value)}>
                                          <option value="趋势突破">趋势突破</option>
                                          <option value="回踩买点">回踩买点</option>
                                          <option value="严格止损">严格止损</option>
                                          <option value="冲动追高">冲动追高</option>
                                          <option value="过早止盈">过早止盈</option>
                                        </select>
                                      ) : (
                                        <span class="tv-legend-pill">{saved?.tag || '未打标'}</span>
                                      )}
                                    </td>
                                    <td style={{ whiteSpace: 'normal', maxWidth: '380px' }} onClick={(e) => e.stopPropagation()}>
                                      {isEditing ? (
                                        <input
                                          class="tv-input"
                                          value={noteDraft}
                                          placeholder="记录进场逻辑与改进点..."
                                          onInput={(e) => setNoteDraft(e.currentTarget.value)}
                                        />
                                      ) : (
                                        saved?.note || <span class="tv-muted">点击右侧添加复盘心得</span>
                                      )}
                                    </td>
                                    <td onClick={(e) => e.stopPropagation()}>
                                      {isEditing ? (
                                        <button type="button" class="tv-btn tv-btn-sm tv-btn-primary" onClick={() => saveJournalNote(t.id)}>保存</button>
                                      ) : (
                                        <button
                                          type="button"
                                          class="tv-btn tv-btn-sm"
                                          onClick={() => {
                                            setEditingNoteKey(jKey);
                                            setTagDraft(saved?.tag || '趋势突破');
                                            setNoteDraft(saved?.note || '');
                                          }}
                                        >
                                          写笔记
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </main>

        {/* Mobile Overlay Backdrop for Right Drawer (<= 960px) */}
        {!zenMode && (
          <div
            class={`tv-mobile-drawer-backdrop${rightOpen ? ' is-open' : ''}`}
            onClick={() => setRightOpen(false)}
          />
        )}

        {/* ==================== RIGHT PANEL (Order Ticket / Watchlist / Settings) ==================== */}
        {!zenMode && rightOpen && (
          <aside class="tv-right-panel">
            <div class="tv-right-tabs">
              {([
                ['trade', '下单风控'],
                ['watchlist', '自选池'],
                ['strategy', '账户设置'],
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  class={`tv-right-tab${rightTab === k ? ' is-active' : ''}`}
                  onClick={() => setRightTab(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div class="tv-right-scroll tv-tnum">
              {rightTab === 'trade' && (
                <>
                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>{isFutures ? '期货双向保证金账户' : 'A股现货 T+1 账户'}</span>
                      <span class={`tv-legend-pill${isFutures ? ' is-warn' : ''}`}>
                        {isFutures ? `乘数 ${activeSpec.multiplier}` : '100股/手'}
                      </span>
                    </div>
                    <div class="tv-grid-2">
                      <div>
                        <div class="tv-label">动态权益</div>
                        <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--tv-text-strong)' }}>
                          ¥{formatCompactNumber(currentEquity, 0)}
                        </div>
                      </div>
                      <div>
                        <div class="tv-label">可用资金</div>
                        <div style={{ fontSize: '15px', fontWeight: 700 }}>
                          ¥{formatCompactNumber(activeEngine.cash, 0)}
                        </div>
                      </div>
                    </div>
                    {isFutures && futuresMargin && (
                      <div class="tv-row" style={{ marginTop: '6px', paddingTop: '6px', borderTop: '1px solid var(--tv-border)', fontSize: '11.5px' }}>
                        <span class="tv-muted">风险度 {(futuresMargin.riskRatio * 100).toFixed(1)}%</span>
                        <span class="tv-warn">
                          强平线 {futuresMargin.liqPrice ? formatPrice(futuresMargin.liqPrice, symbol, assetKind, specTick) : '--'}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* 2N Risk Corridor & Live Sizing */}
                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>2N 风控走廊与仓位反算</span>
                      <div class="tv-wrap">
                        {corridorPinned && (
                          <button
                            type="button"
                            class="tv-btn tv-btn-sm"
                            title="恢复随现价 2N 自动跟随"
                            onClick={() => recenterCorridor(undefined, true)}
                          >
                            <Icon name="refresh" size={12} />
                            <span>跟随2N</span>
                          </button>
                        )}
                        <button
                          type="button"
                          class={`tv-btn tv-btn-sm${corridorEnabled ? ' is-active' : ''}`}
                          onClick={() => {
                            if (!corridorEnabled && !corridorPinned) recenterCorridor();
                            setCorridorEnabled((v) => !v);
                          }}
                        >
                          {corridorEnabled ? '隐藏走廊' : '图上拖拽'}
                        </button>
                      </div>
                    </div>

                    {isFutures && (
                      <div class="tv-grid-2" style={{ marginBottom: '7px' }}>
                        <button
                          type="button"
                          class={`tv-btn tv-btn-sm${orderDir === 'long' ? ' tv-btn-buy' : ''}`}
                          onClick={() => {
                            setOrderDir('long');
                            recenterCorridor('long', true);
                          }}
                        >
                          做多方向 ▲
                        </button>
                        <button
                          type="button"
                          class={`tv-btn tv-btn-sm${orderDir === 'short' ? ' tv-btn-sell' : ''}`}
                          onClick={() => {
                            setOrderDir('short');
                            recenterCorridor('short', true);
                          }}
                        >
                          做空方向 ▼
                        </button>
                      </div>
                    )}

                    <div class="tv-grid-4" style={{ marginBottom: '8px' }}>
                      {[0.005, 0.01, 0.015, 0.02].map((r) => (
                        <button
                          key={r}
                          type="button"
                          class={`tv-btn tv-btn-sm${Math.abs(riskPct - r) < 1e-6 ? ' is-active' : ''}`}
                          onClick={() => {
                            setRiskPct(r);
                            setCustomLots(null);
                          }}
                        >
                          {(r * 100).toFixed(1)}%
                        </button>
                      ))}
                    </div>

                    <div class="tv-grid-2" style={{ marginBottom: '7px' }}>
                      <div>
                        <label class="tv-label">止损位 (SL)</label>
                        <input
                          class="tv-input tv-mono"
                          type="number"
                          step={String(specTick)}
                          value={formatNumInput(stopPrice, priceDecimals)}
                          onInput={(e) => {
                            setCorridorPinned(true);
                            setStopPrice(Number(e.currentTarget.value) || 0);
                            setCustomLots(null);
                          }}
                        />
                      </div>
                      <div>
                        <label class="tv-label">止盈位 (TP)</label>
                        <input
                          class="tv-input tv-mono"
                          type="number"
                          step={String(specTick)}
                          value={formatNumInput(targetPrice, priceDecimals)}
                          onInput={(e) => {
                            setCorridorPinned(true);
                            setTargetPrice(Number(e.currentTarget.value) || 0);
                          }}
                        />
                      </div>
                      <div>
                        <label class="tv-label">委托手数</label>
                        <input
                          class="tv-input tv-mono"
                          type="number"
                          min="1"
                          step="1"
                          value={effectiveLots}
                          onInput={(e) => setCustomLots(Math.max(1, Math.floor(Number(e.currentTarget.value) || 1)))}
                        />
                      </div>
                      <div>
                        <label class="tv-label">移动止损 (%)</label>
                        <input
                          class="tv-input tv-mono"
                          type="number"
                          min="0"
                          step="0.5"
                          value={trailPct}
                          title="0 表示不启用移动止损"
                          onInput={(e) => setTrailPct(Math.max(0, Number(e.currentTarget.value) || 0))}
                        />
                      </div>
                    </div>

                    <label class="tv-row" style={{ fontSize: '11.5px', cursor: 'pointer', marginBottom: '6px' }}>
                      <span>开仓自动挂止损位与止盈单</span>
                      <input
                        type="checkbox"
                        checked={autoAttachBracket}
                        onChange={(e) => setAutoAttachBracket(e.currentTarget.checked)}
                      />
                    </label>

                    {corridorSizing && (
                      <div style={{ fontSize: '11.5px', paddingTop: '6px', borderTop: '1px solid var(--tv-border)', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                        <div class="tv-row">
                          <span class="tv-muted">2N 建议仓位</span>
                          <b style={{ color: 'var(--tv-accent)' }}>{corridorSizing.unitLabel}</b>
                        </div>
                        <div class="tv-row">
                          <span class="tv-muted">单笔锁亏 / 盈亏比</span>
                          <span>¥{formatCompactNumber(corridorSizing.actualRiskCash, 0)} · <b>{corridorSizing.rrRatio.toFixed(2)}R</b></span>
                        </div>
                        <div class="tv-row">
                          <span class="tv-muted">{isFutures ? '保证金占用' : '所需资金'}</span>
                          <span>¥{formatCompactNumber(corridorSizing.marginRequired, 0)} ({corridorSizing.marginOccupancyPct.toFixed(1)}%)</span>
                        </div>
                        {corridorSizing.limitMessage && <div class="tv-warn">{corridorSizing.limitMessage}</div>}
                      </div>
                    )}
                  </div>

                  {/* Primary Execution Buttons */}
                  <div class="tv-card">
                    <div class="tv-grid-2" style={{ marginBottom: '6px' }}>
                      <button
                        type="button"
                        class="tv-btn tv-btn-buy"
                        disabled={Boolean(pos) || !currentBar}
                        onClick={() => execOpenOrder('long')}
                      >
                        ▲ {isFutures ? '买多开仓' : '买入建仓'} (B)
                      </button>
                      {isFutures ? (
                        <button
                          type="button"
                          class="tv-btn tv-btn-sell"
                          disabled={Boolean(pos) || !currentBar}
                          onClick={() => execOpenOrder('short')}
                        >
                          ▼ 卖空开仓 (S)
                        </button>
                      ) : (
                        <button
                          type="button"
                          class="tv-btn tv-btn-primary"
                          disabled={!pos || tPlus1Locked}
                          onClick={() => execClosePosition(1)}
                        >
                          {tPlus1Locked ? 'T+1 锁仓' : '卖出平仓 (X)'}
                        </button>
                      )}
                    </div>

                    <div class="tv-grid-2" style={{ marginBottom: '6px' }}>
                      <button type="button" class="tv-btn tv-btn-sm" disabled={!pos} onClick={execMoveStopToBreakeven}>
                        <Icon name="shieldCheck" size={13} />
                        <span>保本 (G)</span>
                      </button>
                      <button type="button" class="tv-btn tv-btn-sm" disabled={!pos} onClick={execAddPosition}>
                        + 金字塔加仓
                      </button>
                    </div>

                    <div class="tv-grid-2" style={{ marginBottom: '6px' }}>
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        disabled={!pos || tPlus1Locked}
                        onClick={() => execClosePosition(0.5)}
                      >
                        减仓 50% (H)
                      </button>
                      {isFutures ? (
                        <button type="button" class="tv-btn tv-btn-sm" disabled={!pos} onClick={execReversePosition}>
                          <Icon name="refresh" size={13} />
                          <span>反手 (U)</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          class="tv-btn tv-btn-sm"
                          disabled={activeEngine.actionHistory.length === 0}
                          onClick={execUndo}
                        >
                          <Icon name="undo" size={13} />
                          <span>撤销 ({activeEngine.actionHistory.length})</span>
                        </button>
                      )}
                    </div>

                    {isFutures && (
                      <button
                        type="button"
                        class="tv-btn tv-btn-primary"
                        style={{ width: '100%', marginBottom: '6px' }}
                        disabled={!pos}
                        onClick={() => execClosePosition(1)}
                      >
                        一键全平 (T+0 · X)
                      </button>
                    )}

                    <div class="tv-grid-2">
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        disabled={!pos}
                        onClick={() => {
                          const res = activeEngine.attachConditional({
                            stopPrice: stopPrice > 0 ? stopPrice : undefined,
                            targetPrice: targetPrice > 0 ? targetPrice : undefined,
                            trailPct: trailPct > 0 ? trailPct / 100 : undefined,
                          });
                          showToast(res.message);
                          setEngineRev((r) => r + 1);
                        }}
                      >
                        更新止损位
                      </button>
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        disabled={activeEngine.actionHistory.length === 0}
                        onClick={execUndo}
                      >
                        <Icon name="undo" size={13} />
                        <span>撤销 ({activeEngine.actionHistory.length})</span>
                      </button>
                    </div>
                  </div>

                  {/* Pre-armed Pending Entry Order Card */}
                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>预埋条件进场单</span>
                      {pendingEntry && (
                        <button type="button" class="tv-btn tv-btn-sm" onClick={() => setPendingEntry(null)}>
                          撤单
                        </button>
                      )}
                    </div>
                    <div class="tv-grid-2" style={{ marginBottom: '6px' }}>
                      <button
                        type="button"
                        class={`tv-btn tv-btn-sm${pendingOrderType === 'stop' ? ' is-active' : ''}`}
                        onClick={() => setPendingOrderType('stop')}
                      >
                        突破单 (Stop)
                      </button>
                      <button
                        type="button"
                        class={`tv-btn tv-btn-sm${pendingOrderType === 'limit' ? ' is-active' : ''}`}
                        onClick={() => setPendingOrderType('limit')}
                      >
                        限价单 (Limit)
                      </button>
                    </div>
                    <div class="tv-row" style={{ marginBottom: '6px' }}>
                      <input
                        class="tv-input tv-mono"
                        type="number"
                        step={String(specTick)}
                        value={formatNumInput(pendingTriggerInput || (currentBar ? roundTick(currentBar.close, specTick) : 0), priceDecimals)}
                        onInput={(e) => setPendingTriggerInput(Number(e.currentTarget.value) || 0)}
                      />
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm tv-btn-primary"
                        disabled={Boolean(pos) || !currentBar}
                        onClick={() =>
                          execArmPendingEntry(
                            isFutures ? orderDir : 'long',
                            pendingOrderType,
                            pendingTriggerInput || (currentBar ? currentBar.close : 0),
                          )
                        }
                      >
                        挂单
                      </button>
                    </div>
                    <div class="tv-wrap">
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        disabled={Boolean(pos) || !recent20Extremes.hi}
                        onClick={() => execArmPendingEntry('long', 'stop', recent20Extremes.hi + specTick)}
                      >
                        破20高买多
                      </button>
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        disabled={Boolean(pos) || !currentBar}
                        onClick={() => execArmPendingEntry('long', 'limit', Math.max(specTick, (currentBar?.close || 0) - currentAtr20))}
                      >
                        回调1N低吸
                      </button>
                      {isFutures && (
                        <button
                          type="button"
                          class="tv-btn tv-btn-sm"
                          disabled={Boolean(pos) || !recent20Extremes.lo}
                          onClick={() => execArmPendingEntry('short', 'stop', Math.max(specTick, recent20Extremes.lo - specTick))}
                        >
                          破20低追空
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}

              {rightTab === 'watchlist' && (
                <div>
                  <button
                    type="button"
                    class="tv-btn tv-btn-primary"
                    style={{ width: '100%', marginBottom: '8px' }}
                    onClick={() => setSymbolModalOpen(true)}
                  >
                    <Icon name="search" size={14} />
                    <span>搜索 / 收藏代码 (/)</span>
                  </button>
                  {watchlistItems.map((item) => {
                    const isPinned = pinnedCodes.includes(item.code);
                    return (
                      <div key={`${item.market}_${item.code}`} class={`tv-watch-row${symbol === item.code ? ' is-selected' : ''}`}>
                        <button
                          type="button"
                          class={`tv-pin-star${isPinned ? ' is-pinned' : ''}`}
                          title={isPinned ? '取消自选置顶' : '收藏置顶'}
                          onClick={() => togglePinSymbol(item.code)}
                        >
                          <Icon name={isPinned ? 'starFilled' : 'star'} size={13} />
                        </button>
                        <button
                          type="button"
                          class="tv-watch-main"
                          onClick={() => {
                            handleSelectInstrument(item.code, item.market);
                            if (typeof window !== 'undefined' && window.innerWidth <= 960) setRightOpen(false);
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 700, color: 'var(--tv-text-strong)' }}>{item.name}</div>
                            <div class="tv-muted" style={{ fontSize: '11px' }}>{item.tag}</div>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <div class="tv-mono" style={{ fontWeight: 700 }}>{item.code}</div>
                            <div class="tv-muted" style={{ fontSize: '10.5px' }}>{item.exchange}</div>
                          </div>
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {rightTab === 'strategy' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>初始资金与账户重置</span>
                    </div>
                    <label class="tv-label">初始资金 (元 · 自动持久化)</label>
                    <input
                      class="tv-input tv-mono"
                      type="number"
                      step="10000"
                      min="10000"
                      value={accountCapital}
                      onInput={(e) => setAccountCapital(Math.max(10000, Number(e.currentTarget.value) || 100000))}
                    />
                    <div class="tv-wrap" style={{ marginTop: '8px' }}>
                      {[100000, 200000, 500000, 1000000].map((cap) => (
                        <button
                          key={cap}
                          type="button"
                          class={`tv-btn tv-btn-sm${accountCapital === cap ? ' is-active' : ''}`}
                          onClick={() => setAccountCapital(cap)}
                        >
                          {cap / 10000}万
                        </button>
                      ))}
                    </div>
                  </div>

                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>盲测训练设置</span>
                    </div>
                    <div class="tv-grid-2" style={{ marginBottom: '8px' }}>
                      <button
                        type="button"
                        class={`tv-btn tv-btn-sm${blindPoolMode === 'pool' ? ' is-active' : ''}`}
                        onClick={() => setBlindPoolMode('pool')}
                      >
                        多品种题库
                      </button>
                      <button
                        type="button"
                        class={`tv-btn tv-btn-sm${blindPoolMode === 'current' ? ' is-active' : ''}`}
                        onClick={() => setBlindPoolMode('current')}
                      >
                        当前品种抽段
                      </button>
                    </div>
                    <label class="tv-row" style={{ fontSize: '12px', cursor: 'pointer', marginBottom: '8px' }}>
                      <span>价格归一化至基准 100.00</span>
                      <input
                        type="checkbox"
                        checked={blindNormalizePrice}
                        onChange={(e) => setBlindNormalizePrice(e.currentTarget.checked)}
                      />
                    </label>
                    <button
                      type="button"
                      class="tv-btn tv-btn-sm tv-btn-primary"
                      style={{ width: '100%' }}
                      onClick={() => void startBlindTraining()}
                    >
                      <Icon name="shuffle" size={13} />
                      <span>立即抽取盲测</span>
                    </button>
                  </div>

                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>当前合约规格</span>
                    </div>
                    <div style={{ fontSize: '12px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <div class="tv-row"><span class="tv-muted">市场口径</span><b>{isFutures ? '国内商品/股指期货' : 'A股 / 场内ETF'}</b></div>
                      <div class="tv-row"><span class="tv-muted">最小跳价 (Tick)</span><b class="tv-mono">{specTick}</b></div>
                      <div class="tv-row"><span class="tv-muted">合约乘数</span><b class="tv-mono">{activeSpec.multiplier || 100}</b></div>
                      <div class="tv-row"><span class="tv-muted">保证金率</span><b class="tv-mono">{isFutures ? `${((Number(activeSpec.marginRate) || 0.1) * 100).toFixed(0)}%` : '100% 全额'}</b></div>
                      <div class="tv-row"><span class="tv-muted">交易制度</span><b>{isFutures ? 'T+0 双向 · 逐日盯市' : 'T+1 仅做多 · 涨跌停校验'}</b></div>
                    </div>
                  </div>

                  <div class="tv-card">
                    <div class="tv-card-head"><span>数据与工作区导航</span></div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <button type="button" class="tv-btn tv-btn-sm" onClick={() => csvFileInputRef.current?.click()}>
                        <Icon name="upload" size={13} />
                        <span>导入本地 CSV 行情</span>
                      </button>
                      <button type="button" class="tv-btn tv-btn-sm" onClick={handleExportChartPng}>
                        <Icon name="camera" size={13} />
                        <span>导出复盘快照 PNG</span>
                      </button>
                      <a class="tv-btn tv-btn-sm" href="./index.html#/today">返回今日中枢</a>
                      <a class="tv-btn tv-btn-sm" href="./index.html#/radar">行业与排雷</a>
                      <a class="tv-btn tv-btn-sm" href="./index.html#/arena">策略赛场</a>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </aside>
        )}

        {/* Far-Right 40px Drawer Toggle Strip */}
        {!zenMode && (
          <aside class="tv-right-rail" aria-label="右侧栏切换">
            <button
              type="button"
              class={`tv-tool-btn${rightOpen && rightTab === 'trade' ? ' is-active' : ''}`}
              title="下单与 2N 风控面板"
              aria-label="下单与 2N 风控面板"
              onClick={() => {
                if (rightOpen && rightTab === 'trade') setRightOpen(false);
                else {
                  setRightTab('trade');
                  setRightOpen(true);
                }
              }}
            >
              <Icon name="bolt" size={16} />
            </button>
            <button
              type="button"
              class={`tv-tool-btn${rightOpen && rightTab === 'watchlist' ? ' is-active' : ''}`}
              title="品种自选池"
              aria-label="品种自选池"
              onClick={() => {
                if (rightOpen && rightTab === 'watchlist') setRightOpen(false);
                else {
                  setRightTab('watchlist');
                  setRightOpen(true);
                }
              }}
            >
              <Icon name="star" size={16} />
            </button>
            <button
              type="button"
              class={`tv-tool-btn${rightOpen && rightTab === 'strategy' ? ' is-active' : ''}`}
              title="账户资金、盲测与合约规格"
              aria-label="账户设置"
              onClick={() => {
                if (rightOpen && rightTab === 'strategy') setRightOpen(false);
                else {
                  setRightTab('strategy');
                  setRightOpen(true);
                }
              }}
            >
              <Icon name="settings" size={16} />
            </button>
          </aside>
        )}
      </div>

      {/* ==================== MODALS ==================== */}
      <SymbolSearchModal
        open={symbolModalOpen}
        market={market}
        presets={allPresets}
        pinnedCodes={pinnedCodes}
        onTogglePin={togglePinSymbol}
        onClose={() => setSymbolModalOpen(false)}
        onSelect={handleSelectInstrument}
      />
      <TextAnnotationModal
        open={Boolean(pendingTextAnchor)}
        onConfirm={(text) => {
          if (!pendingTextAnchor) return;
          chartEngineRef.current?.addDrawing({
            id: `dr_${Date.now()}`,
            kind: 'text',
            barIdx1: pendingTextAnchor.barIdx,
            price1: pendingTextAnchor.price,
            barIdx2: pendingTextAnchor.barIdx,
            price2: pendingTextAnchor.price,
            text,
            color: drawColor,
            lineWidth: 1.6,
          });
          setPendingTextAnchor(null);
        }}
        onClose={() => setPendingTextAnchor(null)}
      />
      <IndicatorsModal
        open={indicatorsModalOpen}
        flags={{ showMA, showMA60, showVP, showSupertrend, showPivots, showStrategyLinks, corridorEnabled }}
        onToggle={(key) => {
          if (key === 'showMA') setShowMA((v) => !v);
          else if (key === 'showMA60') setShowMA60((v) => !v);
          else if (key === 'showVP') setShowVP((v) => !v);
          else if (key === 'showSupertrend') setShowSupertrend((v) => !v);
          else if (key === 'showPivots') setShowPivots((v) => !v);
          else if (key === 'showStrategyLinks') setShowStrategyLinks((v) => !v);
          else if (key === 'corridorEnabled') {
            if (!corridorEnabled && !corridorPinned) recenterCorridor();
            setCorridorEnabled((v) => !v);
          }
        }}
        onClose={() => setIndicatorsModalOpen(false)}
      />
      <ShortcutsModal open={shortcutsModalOpen} onClose={() => setShortcutsModalOpen(false)} />
    </div>
  );
}
