/**
 * Candle Replay Pro — Dedicated TradingView-Class Backtest & Manual Replay Terminal
 *
 * Independent standalone page (`/replay.html`), separated from the multi-pane cockpit.
 * 100% shares the core engines:
 *   - ChartEngine (3-layer 120fps Canvas + TradingView Bar Replay cut-point + full drawing tools + live position lines)
 *   - TradingEngine (strict A-share T+1/100-share/limit/stamp-tax vs Futures T+0/margin/mark-to-market isolation)
 *   - BacktestEngine + BacktestWorkerPool + CSCV PBO + leakProbe + Blind Replay Training
 */

import type { VNode } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { TradingEngine } from '../../src/app/tradingEngine.js';
import { BacktestEngine } from '../../src/core/backtestEngine.js';
import { roundTick, rulesFor } from '../../src/markets/marketRules.js';
import { blindBadge, canReveal, pickBlindSegment } from '../../src/replay/blind.js';
import { computeMetrics } from '../../src/report/metrics.js';
import { atr as computeAtrSeries } from '../../src/strategy/indicators.js';
import { getStrategy, STRATEGIES } from '../../src/strategy/library.js';
import { cscvPbo } from '../../src/validation/cscv.js';
import { futureInvarianceProbe, rewriteBarsAfter, signalPrefixProbe } from '../../src/validation/leakProbe.js';
import type { BarRecord } from '../engine/bridge/columnarBars.ts';
import type { ThreeSystemOverlay } from '../engine/chart/CandleBatcher.ts';
import { ChartEngine, type CrosshairSnapshot } from '../engine/chart/ChartEngine.ts';
import {
  computeRiskCorridorSizing,
  type ActivePositionOverlay,
  type CausalTradeLink,
  type ChartDrawingItem,
  type DrawingToolKind,
  type RiskCorridorState,
} from '../engine/chart/RiskCorridor.ts';
import { getSharedWorkerPool, type OptimizeGridResponse } from '../engine/workers/workerPool.ts';
import { formatCompactNumber, formatPrice, formatSignedPct } from '../utils/format.ts';
import {
  ASHARE_REPLAY_PRESETS,
  computeCausalOverlays,
  EquityCurveSvg,
  FUTURES_REPLAY_PRESETS,
  inferReplayAssetKind,
  isFuturesSymbol,
  loadReplayBars,
  loadSectorsStockCatalog,
  resolveReplaySpec,
  type ReplayAdjust,
  type ReplayJournalNote,
  type ReplayMarket,
  type ReplayPeriod,
  type ReplayPresetItem,
} from './replayHelpers.tsx';
import { IndicatorsModal, ShortcutsModal, SymbolSearchModal, ToolSvg } from './ReplayModals.tsx';

type RightTabKind = 'trade' | 'watchlist' | 'strategy';
type BottomTabKind = 'positions' | 'trades' | 'equity' | 'tester' | 'journal';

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
  prefixNote: string;
  futureOk: boolean;
  futureNote: string;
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

export function ReplayTerminalApp(): VNode {
  const init = useMemo(() => readInitialParams(), []);

  // Theme & Appearance (TradingView Dark default)
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [upDownMode, setUpDownMode] = useState<'cn' | 'intl'>('cn');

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

  // Chart Engine & Drawing Tools State
  const [activeTool, setActiveTool] = useState<DrawingToolKind>('cursor');
  const [drawColor, setDrawColor] = useState<string>('#2962FF');
  const [logScale, setLogScale] = useState<boolean>(true);
  const [magnetSnap, setMagnetSnap] = useState<boolean>(true);
  const [showMA, setShowMA] = useState<boolean>(true);
  const [showMA60, setShowMA60] = useState<boolean>(true);
  const [showVP, setShowVP] = useState<boolean>(false);
  const [showSupertrend, setShowSupertrend] = useState<boolean>(false);
  const [showPivots, setShowPivots] = useState<boolean>(false);
  const [showStrategyLinks, setShowStrategyLinks] = useState<boolean>(false);
  const [corridorEnabled, setCorridorEnabled] = useState<boolean>(false);
  const [drawings, setDrawings] = useState<ChartDrawingItem[]>([]);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [crosshair, setCrosshair] = useState<CrosshairSnapshot | null>(null);

  // TradingView Bar Replay State
  const [replayCursor, setReplayCursor] = useState<number>(0);
  const [replayCutMode, setReplayCutMode] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playSpeedMs, setPlaySpeedMs] = useState<number>(420);
  const [blindSession, setBlindSession] = useState<BlindSessionState | null>(null);

  // Isolated Trading Engines (A-Share vs Futures)
  const ashareEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'ashare' }));
  const futuresEngineRef = useRef<TradingEngine>(new TradingEngine({ id: 'futures' }));
  const [engineRev, setEngineRev] = useState<number>(0);
  const [toastMsg, setToastMsg] = useState<string>('');

  // Order & Risk Corridor Controls
  const [accountCapital, setAccountCapital] = useState<number>(200000);
  const [riskPct, setRiskPct] = useState<number>(0.01);
  const [orderDir, setOrderDir] = useState<'long' | 'short'>('long');
  const [entryPrice, setEntryPrice] = useState<number>(0);
  const [stopPrice, setStopPrice] = useState<number>(0);
  const [targetPrice, setTargetPrice] = useState<number>(0);
  const [customLots, setCustomLots] = useState<number | null>(null);
  const [autoAttachBracket, setAutoAttachBracket] = useState<boolean>(true);
  const [trailPct, setTrailPct] = useState<number>(0);

  // Strategy Tester & Optimizer & Journal
  const [strategyId, setStrategyId] = useState<string>('maCross');
  const [optimizing, setOptimizing] = useState<boolean>(false);
  const [optProgress, setOptProgress] = useState<string>('');
  const [optResult, setOptResult] = useState<OptimizeGridResponse | null>(null);
  const [pboSummary, setPboSummary] = useState<{ pbo: number | null; note?: string } | null>(null);
  const [leakAudit, setLeakAudit] = useState<LeakAuditSummary | null>(null);
  const [journalMap, setJournalMap] = useState<Record<string, ReplayJournalNote>>(() => loadJournalNotes());
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState<string>('');
  const [tagDraft, setTagDraft] = useState<string>('趋势突破');

  // Layout Panels & Modals
  const [rightOpen, setRightOpen] = useState<boolean>(true);
  const [rightTab, setRightTab] = useState<RightTabKind>('trade');
  const [bottomOpen, setBottomOpen] = useState<boolean>(true);
  const [bottomTab, setBottomTab] = useState<BottomTabKind>('positions');
  const [bottomHeight, setBottomHeight] = useState<number>(220);
  const [symbolModalOpen, setSymbolModalOpen] = useState<boolean>(false);
  const [indicatorsModalOpen, setIndicatorsModalOpen] = useState<boolean>(false);
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState<boolean>(false);

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartEngineRef = useRef<ChartEngine | null>(null);
  const dockDragRef = useRef<{ startY: number; startH: number } | null>(null);

  const isFutures = market === 'futures';
  const activeEngine = isFutures ? futuresEngineRef.current : ashareEngineRef.current;
  const assetKind = inferReplayAssetKind(symbol, market);
  const tradeSpecInfo = useMemo(() => resolveReplaySpec(symbol, market), [symbol, market]);
  const specTick = Number(tradeSpecInfo.spec.tick) || (assetKind === 'etf' ? 0.001 : isFutures ? 1 : 0.01);

  const allPresets = useMemo(
    () => [...FUTURES_REPLAY_PRESETS, ...ASHARE_REPLAY_PRESETS, ...extraStocks],
    [extraStocks],
  );

  // Sync HTML theme/polarity attributes
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-updown', upDownMode);
  }, [theme, upDownMode]);

  // Sync URL query params so user can bookmark/share any instrument replay link
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.set('market', market);
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('period', period);
    window.history.replaceState(null, '', url.toString());
  }, [market, symbol, period]);

  // Load extra stock catalog from sectors_index.json once
  useEffect(() => {
    void loadSectorsStockCatalog().then((items) => {
      if (items.length) setExtraStocks(items);
    });
  }, []);

  // Reconfigure isolated TradingEngine when spec/capital changes
  useEffect(() => {
    activeEngine.useSpec(tradeSpecInfo.spec);
    activeEngine.reset(accountCapital);
    setOptResult(null);
    setPboSummary(null);
    setLeakAudit(null);
    setEngineRev((r) => r + 1);
  }, [activeEngine, tradeSpecInfo.spec, accountCapital]);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(''), 4200);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  // Fetch K-line series
  const fetchCurrentSymbol = useCallback(
    async (forceLive = false) => {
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
        setBars(res.bars);
        setSymbolName(res.name);
        setDataSourceLabel(res.caveat ? `${res.sourceLabel} · ${res.caveat}` : res.sourceLabel);
        setThreeSysOverlay(res.threeSystem);
        if (forceLive) {
          showToast(res.bars.length ? `已同步 ${res.name} (${res.bars.length} 根 · ${res.sourceLabel})` : '行情同步失败，请检查网络');
        }
      } finally {
        setLoadingBars(false);
      }
    },
    [symbol, market, period, adjust, specTick, showToast],
  );

  useEffect(() => {
    setBlindSession(null);
    setIsPlaying(false);
    setReplayCutMode(false);
    if (!isFutures) setOrderDir('long');
    void fetchCurrentSymbol(false);
  }, [fetchCurrentSymbol, isFutures]);

  const activeSeries = blindSession ? blindSession.bars : bars;

  // Initialize cursor: start at ~55% when entering manual replay or blind start
  useEffect(() => {
    if (!activeSeries.length) {
      setReplayCursor(0);
      return;
    }
    if (blindSession) {
      setReplayCursor(Math.min(activeSeries.length, Math.max(30, blindSession.revealIdx || 35)));
      return;
    }
    // Start at full bars on initial load; user can press ✂ 截取起点 or ⏮ 回到中段 to practice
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

  // Reset corridor defaults when symbol/direction/series changes or user re-centers corridor
  const recenterCorridor = useCallback(
    (dirOverride?: 'long' | 'short') => {
      if (!currentBar) return;
      const px = roundTick(currentBar.close, specTick);
      const twoN = Math.max(specTick * 2, currentAtr20 * 2);
      const dir = isFutures ? (dirOverride ?? orderDir) : 'long';
      setEntryPrice(px);
      setStopPrice(dir === 'long' ? roundTick(Math.max(specTick, px - twoN), specTick) : roundTick(px + twoN, specTick));
      setTargetPrice(
        dir === 'long' ? roundTick(px + twoN * 2, specTick) : roundTick(Math.max(specTick, px - twoN * 2), specTick),
      );
      setCustomLots(null);
    },
    [currentBar, specTick, currentAtr20, isFutures, orderDir],
  );

  useEffect(() => {
    recenterCorridor();
  }, [symbol, market, activeSeries.length]);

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
      multiplier: isFutures ? Number(tradeSpecInfo.spec.multiplier) || 10 : 100,
      tick: specTick,
      marginRate: isFutures ? Number(tradeSpecInfo.spec.marginRate) || 0.1 : 1.0,
      limitPct: !isFutures ? Number(tradeSpecInfo.spec.limitPct) || 0.1 : null,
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

  const effectiveLots = Math.max(1, customLots ?? corridorSizing?.suggestedLots ?? 1);

  // Active Position On-Chart Overlay (TradingView live entry / SL / TP / Liquidation lines)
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

  // Same-track Strategy Backtest (strictly on visibleBarsSlice)
  const strategyBacktest = useMemo(() => {
    if (visibleBarsSlice.length < 15) return null;
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const params = { ...(strat.params || {}), ...(isFutures ? {} : { bothWays: false }) };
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
      onCorridorChange: (next) => {
        setEntryPrice(roundTick(next.entryPrice, specTick));
        setStopPrice(roundTick(next.stopPrice, specTick));
        setTargetPrice(roundTick(next.targetPrice, specTick));
      },
      onCrosshairChange: (snap) => setCrosshair(snap),
      onDrawingsChange: (nextDrawings) => setDrawings(nextDrawings),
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

  // Push series into ChartEngine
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
      setReplayCursor(targetCursor);
      setEngineRev((r) => r + 1);
      const cutDate = activeSeries[targetCursor - 1]?.date || `#${targetCursor}`;
      showToast(`✂ 已从 ${cutDate} 开始回放（账户已重置，按 Space 逐根推进）`);
    },
    [activeSeries, activeEngine, accountCapital, showToast],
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
      symbol,
      corridor: corridorState,
      activePosition: activePositionOverlay,
      causalTrades,
      drawings,
      onReplayCutPick: handleCutPointPicked,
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
    theme,
    upDownMode,
    logScale,
    magnetSnap,
    activeTool,
    drawColor,
    replayCutMode,
    symbol,
    corridorState,
    activePositionOverlay,
    causalTrades,
    drawings,
    handleCutPointPicked,
    showMA,
    showMA60,
    vpOverlay,
    stOverlay,
    pivotsOverlay,
    threeSysOverlay,
    blindSession,
  ]);

  // Step forward N bars with full shared TradingEngine + orders.js lifecycle
  const stepForwardBars = useCallback(
    (steps = 1) => {
      let cur = effectiveCursor;
      const notes: string[] = [];
      for (let s = 0; s < steps; s++) {
        if (cur >= activeSeries.length) {
          setIsPlaying(false);
          break;
        }
        const nextCursor = cur + 1;
        const nextIdx = nextCursor - 1;
        const nextBar = activeSeries[nextIdx];
        const prev = nextIdx > 0 ? activeSeries[nextIdx - 1] : null;

        activeEngine.setBarContext(nextBar, prev, prev?.close ?? null);
        const liq = activeEngine.liquidateAtOpen(nextBar, nextIdx);
        if (liq?.message) notes.push(liq.message);

        const resolvedPending = activeEngine.resolvePendingExit(nextBar, nextIdx);
        if (resolvedPending) {
          notes.push(
            `开盘成交挂起平仓：${resolvedPending.lots} 手 @ ${formatPrice(resolvedPending.exitPrice, symbol, assetKind, specTick)}`,
          );
        }

        const cond = activeEngine.evaluateConditional(nextBar, nextIdx);
        if (cond.closed?.length) {
          const c0 = cond.closed[0];
          notes.push(
            `触发${c0.exitTag || c0.exitReason}：平仓 @ ${formatPrice(c0.exitPrice, symbol, assetKind, specTick)} (${c0.netPnL >= 0 ? '+' : ''}¥${Math.round(c0.netPnL)})`,
          );
        }
        if (cond.deferred?.message) notes.push(cond.deferred.message);

        const marginEvt = activeEngine.queueMarginExtreme(nextBar, nextIdx);
        if (marginEvt?.message) notes.push(marginEvt.message);

        cur = nextCursor;
      }

      if (notes.length > 0) showToast(notes.join(' ｜ '));
      setReplayCursor(cur);
      setEngineRev((r) => r + 1);
    },
    [effectiveCursor, activeSeries, activeEngine, symbol, assetKind, specTick, showToast],
  );

  // Autoplay loop
  useEffect(() => {
    if (!isPlaying) return;
    if (effectiveCursor >= activeSeries.length) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => stepForwardBars(1), playSpeedMs);
    return () => window.clearTimeout(timer);
  }, [isPlaying, effectiveCursor, activeSeries.length, playSpeedMs, stepForwardBars]);

  // Trading Execution Helpers
  const execOpenOrder = useCallback(
    (dir: 'long' | 'short') => {
      if (!currentBar) return;
      if (dir === 'short' && !isFutures) {
        showToast('A股现货模式禁止裸卖空，请切换至「期货 T+0」账户做空');
        return;
      }
      try {
        const fillPx = roundTick(currentBar.close, specTick);
        const res =
          dir === 'long'
            ? activeEngine.openLong(symbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1)
            : activeEngine.openShort(symbol, fillPx, effectiveLots, currentBar.date, effectiveCursor - 1);

        if (autoAttachBracket) {
          const twoN = Math.max(specTick * 2, currentAtr20 * 2);
          const sl =
            corridorEnabled && ((dir === 'long' && stopPrice < fillPx) || (dir === 'short' && stopPrice > fillPx))
              ? stopPrice
              : dir === 'long'
                ? roundTick(Math.max(specTick, fillPx - twoN), specTick)
                : roundTick(fillPx + twoN, specTick);
          const tp =
            corridorEnabled && ((dir === 'long' && targetPrice > fillPx) || (dir === 'short' && targetPrice < fillPx))
              ? targetPrice
              : dir === 'long'
                ? roundTick(fillPx + twoN * 2, specTick)
                : roundTick(Math.max(specTick, fillPx - twoN * 2), specTick);
          activeEngine.attachConditional({
            stopPrice: sl,
            targetPrice: tp,
            trailPct: trailPct > 0 ? trailPct / 100 : undefined,
          });
        }
        showToast(res.message);
        setEngineRev((r) => r + 1);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [
      currentBar,
      isFutures,
      specTick,
      activeEngine,
      symbol,
      effectiveLots,
      effectiveCursor,
      autoAttachBracket,
      currentAtr20,
      corridorEnabled,
      stopPrice,
      targetPrice,
      trailPct,
      showToast,
    ],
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

  const execUndo = useCallback(() => {
    const ok = activeEngine.undo();
    showToast(ok ? '已撤销上一步委托' : '无可撤销的操作记录');
    setEngineRev((r) => r + 1);
  }, [activeEngine, showToast]);

  // Start Blind Replay Training
  const startBlindTraining = useCallback(() => {
    if (bars.length < 50) {
      showToast('当前历史 K 线不足 50 根，无法抽取盲复盘题');
      return;
    }
    const rangeLen = Math.min(120, Math.max(50, Math.floor(bars.length * 0.6)));
    const picked = pickBlindSegment(
      [{ name: `${symbolName} (${symbol})`, symbol: { symbol }, bars }],
      { rangeLen, seed: Date.now() },
    ) as BlindSessionState | null;
    if (!picked) return;
    activeEngine.reset(accountCapital);
    setBlindSession(picked);
    setIsPlaying(false);
    setReplayCutMode(false);
    setEngineRev((r) => r + 1);
    showToast('🎲 已进入盲复盘训练：后续行情物理截断，品种与日期已遮罩，推进至终点自动揭晓');
  }, [bars, symbolName, symbol, activeEngine, accountCapital, showToast]);

  // Multi-Core Worker Optimizer + CSCV PBO
  const handleRunOptimizer = async () => {
    if (visibleBarsSlice.length < 40 || optimizing) return;
    setOptimizing(true);
    setBottomOpen(true);
    setBottomTab('tester');
    setOptProgress('分发列式 Float64Array 至多核 Web Worker...');
    try {
      const pool = getSharedWorkerPool();
      const grids: Record<string, unknown[]> =
        strategyId === 'donchianBreak'
          ? { entry: [10, 15, 20, 30, 40, 55], exit: [5, 10, 15, 20], stopAtr: [1.5, 2, 2.5] }
          : { fast: [5, 8, 10, 12, 15, 20], slow: [25, 30, 40, 50, 60, 80], stopAtr: [0, 2, 2.5], trailAtr: [2, 3] };
      const res = await pool.optimizeGrid({
        bars: visibleBarsSlice,
        spec: tradeSpecInfo.spec,
        strategyId: strategyId === 'donchianBreak' ? 'donchianBreak' : 'maCross',
        baseParams: isFutures ? { bothWays: true } : { bothWays: false },
        grids,
        objective: 'sharpe',
        useMarketRules: true,
        captureReturnsForCscv: true,
        onProgress: (done, total) => setOptProgress(`多核网格寻优 ${done} / ${total}`),
      });
      setOptResult(res);
      const topRets = res.rows.slice(0, 24).filter((r) => r.dailyReturns && r.dailyReturns.length >= 32);
      if (topRets.length >= 4) {
        const len = topRets[0].dailyReturns!.length;
        const blocks = len >= 160 ? 8 : 4;
        const pbo = cscvPbo(
          topRets.map((r) => Array.from(r.dailyReturns!)),
          { blocks, minBlockLen: Math.max(6, Math.floor(len / (blocks * 2))), maxPartitions: 70 },
        );
        setPboSummary({
          pbo: pbo.pbo,
          note: pbo.reason || `CSCV ${pbo.blocks} 分块 × ${pbo.partitions} 组合`,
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

  const handleRunLeakProbe = () => {
    if (visibleBarsSlice.length < 30) return;
    setBottomOpen(true);
    setBottomTab('tester');
    const strat = getStrategy(strategyId) || STRATEGIES[0];
    const params = { ...(strat.params || {}), ...(isFutures ? {} : { bothWays: false }) };
    const prefix = signalPrefixProbe(strat, visibleBarsSlice, params, { count: 20 });
    const cutIdx = Math.floor(visibleBarsSlice.length * 0.6);
    const cutDate = String(visibleBarsSlice[cutIdx].date).slice(0, 10);
    const mutated = rewriteBarsAfter(visibleBarsSlice, cutDate, { seed: 99 });
    const inv = futureInvarianceProbe({
      run: (inBars: BarRecord[]) => {
        const sigs = strat.signals(inBars, params);
        return new BacktestEngine(inBars, tradeSpecInfo.spec, {
          capital: accountCapital,
          rules: rulesFor(tradeSpecInfo.spec),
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
    showToast(prefix.ok && inv.ok ? '✓ 因果审计通过：零未来泄漏 & 历史净值恒定' : '⚠ 因果审计检出异常，请查看底栏报告');
  };

  // Global TradingView Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (symbolModalOpen) return setSymbolModalOpen(false);
        if (indicatorsModalOpen) return setIndicatorsModalOpen(false);
        if (shortcutsModalOpen) return setShortcutsModalOpen(false);
        if (replayCutMode) return setReplayCutMode(false);
        if (activeTool !== 'cursor') return setActiveTool('cursor');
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
        setIsPlaying(false);
        setReplayCursor((c) => Math.max(5, c - (e.shiftKey ? 5 : 1)));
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
    symbolModalOpen,
    indicatorsModalOpen,
    shortcutsModalOpen,
    replayCutMode,
    activeTool,
    stepForwardBars,
    execOpenOrder,
    execClosePosition,
    execUndo,
    showToast,
  ]);

  // Bottom dock drag resize
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dockDragRef.current) return;
      const dy = dockDragRef.current.startY - e.clientY;
      setBottomHeight(Math.max(130, Math.min(460, dockDragRef.current.startH + dy)));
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

  // Derived HUD, Stats & Equity Curve
  const blindInfo = blindSession ? blindBadge(blindSession, effectiveCursor) : null;
  const identityMasked = Boolean(blindSession && !canReveal(blindSession, effectiveCursor));
  const displayTitle = identityMasked
    ? `${blindInfo?.symbolText} (${blindInfo?.dateText})`
    : `${symbolName} · ${symbol}`;

  const manualStats = activeEngine.getComprehensiveStatistics(currentBar?.close || 0, effectiveCursor);
  const manualEquitySeries = useMemo(() => {
    if (!visibleBarsSlice.length) return [];
    const raw = activeEngine.buildFloatingEquitySeries(visibleBarsSlice) as Array<{ date: string; equity: number }>;
    return raw;
  }, [activeEngine, visibleBarsSlice, engineRev]);

  const hudBar = crosshair || (currentBar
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
      // ignore storage quota
    }
    setEditingNoteKey(null);
    showToast('复盘笔记已保存至本地浏览器');
  };

  const DRAWING_TOOLS: Array<{ kind: DrawingToolKind; title: string; keyHint: string }> = [
    { kind: 'cursor', title: '十字准星 / 选择拖拽画线', keyHint: 'V' },
    { kind: 'segment', title: '趋势线段', keyHint: 'E' },
    { kind: 'ray', title: '向右射线', keyHint: 'Q' },
    { kind: 'hline', title: '水平支撑/阻力线', keyHint: 'W' },
    { kind: 'channel', title: '平行趋势通道', keyHint: 'C' },
    { kind: 'fib', title: '斐波那契回撤 (0.382/0.5/0.618)', keyHint: 'F' },
    { kind: 'rect', title: '箱体 / 供需矩形区', keyHint: '' },
    { kind: 'ruler', title: '涨跌幅 & K线周期测量尺', keyHint: 'D' },
    { kind: 'text', title: '图表文字标注', keyHint: '' },
  ];

  const handleSelectInstrument = (code: string, targetMarket: ReplayMarket) => {
    setMarket(targetMarket);
    setSymbol(targetMarket === 'futures' ? code.toUpperCase() : code);
  };

  return (
    <div class="tv-shell">
      {/* ==================== TOP HEADER BAR (TradingView Style) ==================== */}
      <header class="tv-topbar">
        <a class="tv-brand-link" href="./index.html#/today" title="返回烛台簿总驾驶舱">
          <span class="tv-brand-dot">烛</span>
          <span>回放终端</span>
        </a>

        <span class="tv-sep" />

        {/* Symbol Search Trigger */}
        <button
          type="button"
          class="tv-symbol-btn"
          title="点击搜索或输入任意股票/ETF/期货代码 (快捷键 / 或 Ctrl+K)"
          onClick={() => setSymbolModalOpen(true)}
        >
          <span class="tv-mono">{identityMasked ? 'BLIND' : symbol}</span>
          <span style={{ fontWeight: 500, fontSize: '12px', color: 'var(--tv-muted)' }}>
            {identityMasked ? '盲测中' : symbolName}
          </span>
          <span class="tv-kbd">/</span>
        </button>

        {/* Market Isolation Switch */}
        <div class="tv-market-seg" role="group" aria-label="市场规则物理隔离">
          <button
            type="button"
            class={`tv-seg-btn ${isFutures ? 'is-active' : ''}`}
            onClick={() => {
              setMarket('futures');
              if (!isFuturesSymbol(symbol)) setSymbol('RB0');
            }}
          >
            期货 T+0
          </button>
          <button
            type="button"
            class={`tv-seg-btn ${!isFutures ? 'is-active' : ''}`}
            onClick={() => {
              setMarket('ashare');
              if (isFuturesSymbol(symbol)) setSymbol('588000');
            }}
          >
            A股 T+1
          </button>
        </div>

        <span class="tv-sep" />

        {/* Timeframe Selector */}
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
            class={`tv-top-btn ${period === p ? 'is-active' : ''}`}
            onClick={() => setPeriod(p)}
          >
            {lbl}
          </button>
        ))}

        {!isFutures && (
          <>
            <span class="tv-sep" />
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
          </>
        )}

        <span class="tv-sep" />

        {/* Indicators Modal Trigger */}
        <button type="button" class="tv-top-btn" onClick={() => setIndicatorsModalOpen(true)}>
          <span>fx 指标</span>
        </button>

        {/* TradingView Bar Replay Cut-Point Mode */}
        <button
          type="button"
          class={`tv-top-btn ${replayCutMode ? 'is-replay-cut' : ''}`}
          title="TradingView 式 K 线回放截点：点击后在图上任意 K 线处单击即可从该处开始逐根回放"
          onClick={() => {
            setIsPlaying(false);
            setReplayCutMode((v) => !v);
            if (!replayCutMode) {
              setReplayCursor(activeSeries.length);
              showToast('✂ 请在图表上点击任意一根 K 线，设为回放起点');
            }
          }}
        >
          <span>✂ K线回放</span>
        </button>

        {/* Blind Training */}
        {blindSession ? (
          <button
            type="button"
            class="tv-top-btn is-blind"
            onClick={() => {
              setBlindSession(null);
              showToast('已退出盲复盘，恢复完整历史序列');
            }}
          >
            ⏏ 退出盲测
          </button>
        ) : (
          <button
            type="button"
            class="tv-top-btn"
            title="盲复盘特训：隐藏品种与日期，物理截断未来行情"
            onClick={startBlindTraining}
          >
            🎲 盲测训练
          </button>
        )}

        {/* 2N Corridor Toggle */}
        <button
          type="button"
          class={`tv-top-btn ${corridorEnabled ? 'is-active' : ''}`}
          title="开启主图可拖拽 2N 止损走廊与手数反算 (快捷键 R)"
          onClick={() => {
            if (!corridorEnabled) recenterCorridor();
            setCorridorEnabled((v) => !v);
          }}
        >
          ⚖ 2N风控走廊
        </button>

        <div class="tv-topbar-spacer" />

        {/* Scale / Sync / Theme / Shortcuts */}
        <button
          type="button"
          class={`tv-top-btn ${logScale ? 'is-active' : ''}`}
          onClick={() => setLogScale((v) => !v)}
          title="对数坐标轴：等百分比涨跌对应等像素高度"
        >
          LOG
        </button>
        <button
          type="button"
          class="tv-top-btn"
          onClick={() => void fetchCurrentSymbol(true)}
          title="强制拉取最新实时行情"
        >
          {loadingBars ? '同步中...' : '↻ 同步'}
        </button>
        <button
          type="button"
          class="tv-top-btn"
          onClick={() => setUpDownMode((m) => (m === 'cn' ? 'intl' : 'cn'))}
          title="切换红涨绿跌 / 国际绿涨红跌"
        >
          {upDownMode === 'cn' ? '红涨绿跌' : '绿涨红跌'}
        </button>
        <button
          type="button"
          class="tv-top-btn"
          onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          title="切换深色专业盘面 / 浅色日间盘面"
        >
          {theme === 'dark' ? '☾ 暗色' : '☀ 浅色'}
        </button>
        <button
          type="button"
          class="tv-top-btn"
          onClick={() => setShortcutsModalOpen(true)}
          title="快捷键说明"
        >
          ⌨
        </button>
      </header>

      {/* ==================== MAIN WORKSPACE BODY ==================== */}
      <div class="tv-body">
        {/* Left TradingView Drawing Tool Rail */}
        <aside class="tv-left-rail" aria-label="画线工具栏">
          {DRAWING_TOOLS.map((t) => (
            <button
              key={t.kind}
              type="button"
              class={`tv-tool-btn ${activeTool === t.kind ? 'is-active' : ''}`}
              title={`${t.title}${t.keyHint ? ` (${t.keyHint})` : ''}`}
              onClick={() => setActiveTool(t.kind)}
            >
              <ToolSvg kind={t.kind} />
            </button>
          ))}

          <div class="tv-rail-sep" />

          <button
            type="button"
            class={`tv-tool-btn ${corridorEnabled ? 'is-active' : ''}`}
            title="交互式 2N 止损盈亏走廊 (R)"
            onClick={() => {
              if (!corridorEnabled) recenterCorridor();
              setCorridorEnabled((v) => !v);
            }}
          >
            <ToolSvg kind="corridor" />
          </button>

          <button
            type="button"
            class={`tv-tool-btn ${magnetSnap ? 'is-active' : ''}`}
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
            title={selectedDrawingId ? '删除选中画线 (Delete)' : '清空全部画线'}
            onClick={() => {
              if (selectedDrawingId) {
                chartEngineRef.current?.deleteSelectedDrawing();
                showToast('已删除选中画线');
              } else if (drawings.length > 0) {
                chartEngineRef.current?.clearDrawings();
                showToast('已清空全部画线');
              }
            }}
          >
            <ToolSvg kind="trash" />
          </button>
        </aside>

        {/* Center Stage: Full-Bleed Chart + Floating Controls + Bottom Dock */}
        <main class="tv-center-col">
          <div class="tv-chart-wrap">
            {/* 3-Layer 120fps Canvas Host */}
            <div class="tv-canvas-host" ref={chartHostRef} />

            {/* Floating Top-Left OHLC & Status Legend */}
            <div class="tv-chart-legend tv-tnum">
              <div class="tv-legend-row">
                <span class="tv-legend-title">{displayTitle}</span>
                <span class="tv-legend-pill">{period === 'daily' ? '日线' : period === 'weekly' ? '周线' : period === 'monthly' ? '月线' : period}</span>
                {hudBar && (
                  <>
                    <span class="tv-muted">{identityMasked ? `第 ${hudBar.barIdx + 1} 根` : hudBar.date}</span>
                    <span>开 <b>{formatPrice(hudBar.open, symbol, assetKind, specTick)}</b></span>
                    <span>高 <b>{formatPrice(hudBar.high, symbol, assetKind, specTick)}</b></span>
                    <span>低 <b>{formatPrice(hudBar.low, symbol, assetKind, specTick)}</b></span>
                    <span>收 <b class={hudPct.dir === 'up' ? 'tv-up' : hudPct.dir === 'down' ? 'tv-down' : ''}>{formatPrice(hudBar.close, symbol, assetKind, specTick)}</b></span>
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
                    <span style={{ color: '#635BFF' }}>MA5</span>
                    <span style={{ color: '#F59E0B' }}>MA10</span>
                    <span style={{ color: '#22D3EE' }}>MA20</span>
                    {showMA60 && <span style={{ color: '#C084FC' }}>MA60</span>}
                  </>
                )}
                <span class="tv-muted">2N = {formatPrice(currentAtr20 * 2, symbol, assetKind, specTick)}</span>
                {!identityMasked && <span class="tv-muted">· {dataSourceLabel}</span>}
                {blindInfo?.answer && <span class="tv-legend-pill is-up">🎉 盲测揭晓：{blindInfo.answer}</span>}
                {replayCutMode && <span class="tv-legend-pill is-warn">✂ 截点选择模式：点击任意 K 线设定回放起点 (ESC 取消)</span>}
              </div>
            </div>

            {/* TradingView-Style One-Click Floating Buy / Sell Buttons */}
            <div class="tv-quick-trade tv-tnum">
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

              <div class="tv-qt-lots" title="快捷委托手数（留空自动按2N风控建议手数）">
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

              {pos && (
                <button
                  type="button"
                  class="tv-qt-btn tv-qt-flat"
                  title="快捷键 X：一键平仓"
                  onClick={() => execClosePosition(1)}
                >
                  <span>平仓 X</span>
                  <span class={`tv-qt-sub ${floatingPnL >= 0 ? 'tv-up' : 'tv-down'}`}>
                    {floatingPnL >= 0 ? '+' : ''}¥{Math.round(floatingPnL)}
                  </span>
                </button>
              )}
            </div>

            {/* Floating Toast Notification */}
            {toastMsg && (
              <div class="tv-toast">
                <span>{toastMsg}</span>
                <button type="button" class="tv-muted" onClick={() => setToastMsg('')}>✕</button>
              </div>
            )}

            {/* Floating TradingView Bar Replay Transport Pill */}
            <div class="tv-replay-dock tv-tnum" role="toolbar" aria-label="K线回放控制条">
              <button
                type="button"
                class={`tv-rp-btn ${replayCutMode ? 'is-primary' : ''}`}
                title="点击图上任意 K 线切入回放起点"
                onClick={() => {
                  setIsPlaying(false);
                  setReplayCutMode((v) => !v);
                  if (!replayCutMode) {
                    setReplayCursor(activeSeries.length);
                    showToast('✂ 请在图上点击任意 K 线作为回放起点');
                  }
                }}
              >
                ✂ 选起点
              </button>

              <button
                type="button"
                class="tv-rp-btn"
                title="回到区间 35% 处重新开始复盘"
                onClick={() => {
                  setIsPlaying(false);
                  activeEngine.reset(accountCapital);
                  setReplayCursor(Math.min(activeSeries.length, Math.max(30, Math.floor(activeSeries.length * 0.35))));
                  setEngineRev((r) => r + 1);
                  showToast('已重置至区间起点并清空模拟持仓');
                }}
              >
                ⏮ 重置
              </button>

              <button
                type="button"
                class="tv-rp-btn"
                disabled={effectiveCursor <= 5}
                title="回退 1 根 (←)"
                onClick={() => {
                  setIsPlaying(false);
                  setReplayCursor(Math.max(5, effectiveCursor - 1));
                }}
              >
                ◀
              </button>

              <button
                type="button"
                class={`tv-rp-btn ${isPlaying ? 'is-active' : ''}`}
                disabled={effectiveCursor >= activeSeries.length}
                title="播放 / 暂停 (P)"
                onClick={() => setIsPlaying((p) => !p)}
              >
                {isPlaying ? '⏸ 暂停' : '▶ 播放'}
              </button>

              <button
                type="button"
                class="tv-rp-btn is-primary"
                disabled={effectiveCursor >= activeSeries.length}
                title="单步前进 1 根 K 线 (Space / →)"
                onClick={() => stepForwardBars(1)}
              >
                +1 根 ⏭
              </button>

              <button
                type="button"
                class="tv-rp-btn"
                disabled={effectiveCursor >= activeSeries.length}
                title="快进 5 根 (Shift+→)"
                onClick={() => stepForwardBars(5)}
              >
                +5
              </button>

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

          {/* ==================== BOTTOM DOCK (Paper Trading & Strategy Tester) ==================== */}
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
                  ['positions', `模拟持仓 (${pos ? 1 : 0})`],
                  ['trades', `成交记录 (${activeEngine.tradesHistory.length})`],
                  ['equity', '绩效与净值曲线'],
                  ['tester', '策略回测 & 多核寻优'],
                  ['journal', '复盘笔记'],
                ] as const).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    class={`tv-dock-tab ${bottomTab === k && bottomOpen ? 'is-active' : ''}`}
                    onClick={() => {
                      if (bottomTab === k && bottomOpen) {
                        setBottomOpen(false);
                      } else {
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
                    {netReturnPct >= 0 ? '▲+' : '▼'}{netReturnPct.toFixed(2)}%
                  </b>
                </span>
                <span>
                  <span class="tv-muted">浮盈 </span>
                  <b class={floatingPnL >= 0 ? 'tv-up' : 'tv-down'}>
                    {floatingPnL >= 0 ? '+' : ''}¥{formatCompactNumber(floatingPnL, 0)}
                  </b>
                </span>
                <button
                  type="button"
                  class="tv-btn tv-btn-sm"
                  onClick={() => setBottomOpen((v) => !v)}
                >
                  {bottomOpen ? '▾ 折叠' : '▴ 展开'}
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
                          <th>方向</th>
                          <th>持仓量</th>
                          <th>开仓均价</th>
                          <th>最新价</th>
                          <th>浮动盈亏</th>
                          <th>保证金/市值</th>
                          <th>止损 / 止盈挂单</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pos && currentBar ? (
                          <tr>
                            <td class="tv-mono"><b>{identityMasked ? 'BLIND' : pos.symbol}</b></td>
                            <td>
                              <span class={`tv-legend-pill ${pos.direction === 'long' ? 'is-up' : 'is-down'}`}>
                                {pos.direction === 'long' ? '▲ 多头' : '▼ 空头'}
                              </span>
                            </td>
                            <td>{isFutures ? `${pos.lots} 手` : `${pos.lots * 100} 股 (${pos.lots}手)`}</td>
                            <td>{formatPrice(pos.entryPrice, symbol, assetKind, specTick)}</td>
                            <td>{formatPrice(currentBar.close, symbol, assetKind, specTick)}</td>
                            <td class={floatingPnL >= 0 ? 'tv-up' : 'tv-down'}>
                              <b>{floatingPnL >= 0 ? '+' : ''}¥{formatCompactNumber(floatingPnL, 2)}</b>
                            </td>
                            <td>¥{formatCompactNumber(pos.margin, 0)}</td>
                            <td class="tv-mono">
                              {(pos.orders || []).length > 0
                                ? pos.orders.map((o: { label?: string; price: number }) => `${o.label || '单'} ${formatPrice(o.price, symbol, assetKind, specTick)}`).join(' / ')
                                : '未挂条件单'}
                            </td>
                            <td>
                              <div class="tv-wrap">
                                <button type="button" class="tv-btn tv-btn-sm" onClick={execAddPosition}>加仓</button>
                                <button type="button" class="tv-btn tv-btn-sm" disabled={tPlus1Locked} onClick={() => execClosePosition(0.5)}>平半</button>
                                <button type="button" class="tv-btn tv-btn-sm tv-btn-primary" disabled={tPlus1Locked} onClick={() => execClosePosition(1)}>
                                  {tPlus1Locked ? 'T+1锁' : '全平'}
                                </button>
                              </div>
                            </td>
                          </tr>
                        ) : (
                          <tr>
                            <td colSpan={9} class="tv-muted" style={{ textAlign: 'center', padding: '22px' }}>
                              当前空仓 · 按 <span class="tv-kbd">B</span> 买多{isFutures ? <> / <span class="tv-kbd">S</span> 卖空</> : null}，按 <span class="tv-kbd">Space</span> 逐根推进 K 线
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                )}

                {bottomTab === 'trades' && (
                  <div class="tv-table-wrap">
                    <table class="tv-table">
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>方向</th>
                          <th>开仓时间 &amp; 价</th>
                          <th>平仓时间 &amp; 价</th>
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
                            <tr key={t.id}>
                              <td>#{t.id}</td>
                              <td class={t.direction === 'long' ? 'tv-up' : 'tv-down'}>
                                {t.direction === 'long' ? '▲ 多' : '▼ 空'}
                              </td>
                              <td class="tv-mono">
                                {identityMasked ? `Bar #${t.entryIndex + 1}` : t.entryTime} @ {formatPrice(t.entryPrice, symbol, assetKind, specTick)}
                              </td>
                              <td class="tv-mono">
                                {identityMasked ? `Bar #${t.exitIndex + 1}` : t.exitTime} @ {formatPrice(t.exitPrice, symbol, assetKind, specTick)}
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
                )}

                {bottomTab === 'equity' && (
                  <div>
                    <div class="tv-kpi-strip">
                      <div class="tv-kpi">
                        <div class="tv-kpi-label">总净值 / 收益率</div>
                        <div class="tv-kpi-val">¥{formatCompactNumber(manualStats.currentEquity, 0)}</div>
                        <div class={manualStats.returnRate >= 0 ? 'tv-up' : 'tv-down'}>
                          {manualStats.returnRate >= 0 ? '▲+' : '▼'}{formatCompactNumber(manualStats.returnRate, 2)}%
                        </div>
                      </div>
                      <div class="tv-kpi">
                        <div class="tv-kpi-label">胜率 / 交易笔数</div>
                        <div class="tv-kpi-val">{formatCompactNumber(manualStats.winRate, 1)}%</div>
                        <div class="tv-muted">{manualStats.winCount} 胜 / {manualStats.lossCount} 负 ({manualStats.totalTrades}笔)</div>
                      </div>
                      <div class="tv-kpi">
                        <div class="tv-kpi-label">平均盈亏比 (Payoff)</div>
                        <div class="tv-kpi-val">{formatCompactNumber(manualStats.avgProfitRatio, 2)}</div>
                        <div class="tv-muted">单笔均赚 ¥{formatCompactNumber(manualStats.avgWin, 0)}</div>
                      </div>
                      <div class="tv-kpi">
                        <div class="tv-kpi-label">最大回撤</div>
                        <div class="tv-kpi-val tv-down">-{formatCompactNumber(manualStats.maxDrawdown, 2)}%</div>
                        <div class="tv-muted">手续费累计 ¥{formatCompactNumber(manualStats.totalFees, 1)}</div>
                      </div>
                      <div class="tv-kpi">
                        <div class="tv-kpi-label">同轨策略对照</div>
                        <div class="tv-kpi-val">
                          {strategyBacktest ? `${(strategyBacktest.metrics.totalReturn * 100).toFixed(2)}%` : '--'}
                        </div>
                        <div class="tv-muted">{strategyBacktest?.strat.name || '--'} ({strategyBacktest?.metrics.trades ?? 0}笔)</div>
                      </div>
                    </div>
                    <EquityCurveSvg points={manualEquitySeries} initialCapital={accountCapital} />
                  </div>
                )}

                {bottomTab === 'tester' && (
                  <div>
                    <div class="tv-row" style={{ marginBottom: '8px', flexWrap: 'wrap' }}>
                      <div class="tv-wrap">
                        <select
                          class="tv-rp-select"
                          value={strategyId}
                          onChange={(e) => setStrategyId(e.currentTarget.value)}
                        >
                          {STRATEGIES.map((s) => (
                            <option key={s.id} value={s.id}>{s.name} ({s.id})</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          class={`tv-btn tv-btn-sm ${showStrategyLinks ? 'is-active' : ''}`}
                          onClick={() => setShowStrategyLinks((v) => !v)}
                        >
                          {showStrategyLinks ? '✓ 主图已叠加策略信号' : '在主图叠加策略买卖点'}
                        </button>
                        <button
                          type="button"
                          class="tv-btn tv-btn-sm tv-btn-primary"
                          disabled={optimizing || visibleBarsSlice.length < 40}
                          onClick={() => void handleRunOptimizer()}
                        >
                          {optimizing ? '寻优中...' : '⚡ 多核网格寻优 + CSCV'}
                        </button>
                        <button
                          type="button"
                          class="tv-btn tv-btn-sm"
                          disabled={visibleBarsSlice.length < 30}
                          onClick={handleRunLeakProbe}
                        >
                          🔍 未来函数因果探针
                        </button>
                      </div>
                      <div class="tv-wrap">
                        {optResult && (
                          <span class="tv-legend-pill">
                            {optResult.total} 组 · {optResult.workersUsed} 核 · {formatCompactNumber(optResult.elapsedMs, 1)}ms
                          </span>
                        )}
                        {pboSummary && (
                          <span class={`tv-legend-pill ${pboSummary.pbo !== null && pboSummary.pbo > 0.5 ? 'is-up' : 'is-down'}`}>
                            CSCV 过拟合概率 PBO: {pboSummary.pbo !== null ? `${(pboSummary.pbo * 100).toFixed(1)}%` : 'N/A'}
                          </span>
                        )}
                        {leakAudit && (
                          <span class={`tv-legend-pill ${leakAudit.prefixOk && leakAudit.futureOk ? 'is-down' : 'is-up'}`}>
                            {leakAudit.prefixOk && leakAudit.futureOk ? '✓ 因果审计全绿' : '⚠ 发现未来偏差'}
                          </span>
                        )}
                      </div>
                    </div>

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
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <div class="tv-kpi-strip">
                        <div class="tv-kpi">
                          <div class="tv-kpi-label">规则总收益</div>
                          <div class={`tv-kpi-val ${(strategyBacktest?.metrics.totalReturn ?? 0) >= 0 ? 'tv-up' : 'tv-down'}`}>
                            {strategyBacktest ? `${(strategyBacktest.metrics.totalReturn * 100).toFixed(2)}%` : '--'}
                          </div>
                        </div>
                        <div class="tv-kpi">
                          <div class="tv-kpi-label">Sharpe / Calmar</div>
                          <div class="tv-kpi-val">
                            {formatCompactNumber(strategyBacktest?.metrics.sharpe ?? 0, 2)} / {formatCompactNumber(strategyBacktest?.metrics.calmar ?? 0, 2)}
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
                          <div class="tv-muted" style={{ fontSize: '12px' }}>{optProgress || '点击上方按钮启动多核参数寻优'}</div>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {bottomTab === 'journal' && (
                  <div>
                    {activeEngine.tradesHistory.length === 0 ? (
                      <div class="tv-card tv-muted" style={{ textAlign: 'center', padding: '20px' }}>
                        完成至少 1 笔模拟交易后，可在此逐笔打标（突破/回踩/追高/扛单）并沉淀复盘笔记。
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
                                <tr key={jKey}>
                                  <td class="tv-mono">#{t.id} {t.direction === 'long' ? '多' : '空'}</td>
                                  <td class={t.netPnL >= 0 ? 'tv-up' : 'tv-down'}>
                                    {t.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(t.netPnL, 0)}
                                  </td>
                                  <td>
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
                                  <td style={{ whiteSpace: 'normal', maxWidth: '380px' }}>
                                    {isEditing ? (
                                      <input
                                        class="tv-input"
                                        value={noteDraft}
                                        placeholder="记录进场逻辑、情绪状态与改进点..."
                                        onInput={(e) => setNoteDraft(e.currentTarget.value)}
                                      />
                                    ) : (
                                      saved?.note || <span class="tv-muted">点击右侧添加复盘心得</span>
                                    )}
                                  </td>
                                  <td>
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
        </main>

        {/* ==================== RIGHT PANEL (Order Ticket / Watchlist / Strategy) ==================== */}
        {rightOpen && (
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
                  class={`tv-right-tab ${rightTab === k ? 'is-active' : ''}`}
                  onClick={() => setRightTab(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div class="tv-right-scroll tv-tnum">
              {rightTab === 'trade' && (
                <>
                  {/* Market Compliance Lock Card */}
                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>{isFutures ? '期货双向保证金账户' : 'A股现货 T+1 账户'}</span>
                      <span class={`tv-legend-pill ${isFutures ? 'is-warn' : ''}`}>
                        {isFutures ? `乘数 ${tradeSpecInfo.spec.multiplier}` : '100股/手'}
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

                  {/* Direction + Risk % + 2N Sizing */}
                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>2N 仓位反算与括号单</span>
                      <button
                        type="button"
                        class={`tv-btn tv-btn-sm ${corridorEnabled ? 'is-active' : ''}`}
                        onClick={() => {
                          if (!corridorEnabled) recenterCorridor();
                          setCorridorEnabled((v) => !v);
                        }}
                      >
                        {corridorEnabled ? '隐藏图上走廊' : '图上拖拽走廊'}
                      </button>
                    </div>

                    {isFutures && (
                      <div class="tv-grid-2" style={{ marginBottom: '7px' }}>
                        <button
                          type="button"
                          class={`tv-btn tv-btn-sm ${orderDir === 'long' ? 'tv-btn-buy' : ''}`}
                          onClick={() => {
                            setOrderDir('long');
                            recenterCorridor('long');
                          }}
                        >
                          做多方向 ▲
                        </button>
                        <button
                          type="button"
                          class={`tv-btn tv-btn-sm ${orderDir === 'short' ? 'tv-btn-sell' : ''}`}
                          onClick={() => {
                            setOrderDir('short');
                            recenterCorridor('short');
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
                          class={`tv-btn tv-btn-sm ${Math.abs(riskPct - r) < 1e-6 ? 'is-active' : ''}`}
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
                        <label class="tv-label">止损价 (SL)</label>
                        <input
                          class="tv-input tv-mono"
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
                        <label class="tv-label">止盈价 (TP)</label>
                        <input
                          class="tv-input tv-mono"
                          type="number"
                          step={String(specTick)}
                          value={targetPrice}
                          onInput={(e) => setTargetPrice(Number(e.currentTarget.value) || 0)}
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
                      <span>开仓自动挂止损 / 止盈括号单</span>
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
                          <span class="tv-muted">锁定单笔亏损 / 盈亏比</span>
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
                          {tPlus1Locked ? '🔒 T+1 锁仓' : '卖出平仓 (X)'}
                        </button>
                      )}
                    </div>

                    <div class="tv-grid-2" style={{ marginBottom: '6px' }}>
                      <button type="button" class="tv-btn tv-btn-sm" disabled={!pos} onClick={execAddPosition}>
                        + 金字塔加仓
                      </button>
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        disabled={!pos || tPlus1Locked}
                        onClick={() => execClosePosition(0.5)}
                      >
                        减仓 50%
                      </button>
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
                        更新止损止盈
                      </button>
                      <button
                        type="button"
                        class="tv-btn tv-btn-sm"
                        disabled={activeEngine.actionHistory.length === 0}
                        onClick={execUndo}
                      >
                        ↶ 撤销 ({activeEngine.actionHistory.length})
                      </button>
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
                    🔍 搜索任意代码 (/)
                  </button>
                  {(isFutures ? FUTURES_REPLAY_PRESETS : [...ASHARE_REPLAY_PRESETS, ...extraStocks.slice(0, 24)]).map((item) => (
                    <button
                      key={item.code}
                      type="button"
                      class={`tv-watch-row ${symbol === item.code ? 'is-selected' : ''}`}
                      onClick={() => handleSelectInstrument(item.code, item.market)}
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
                  ))}
                </div>
              )}

              {rightTab === 'strategy' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>初始资金与账户重置</span>
                    </div>
                    <label class="tv-label">初始资金 (元)</label>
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
                          class={`tv-btn tv-btn-sm ${accountCapital === cap ? 'is-active' : ''}`}
                          onClick={() => setAccountCapital(cap)}
                        >
                          {cap / 10000}万
                        </button>
                      ))}
                    </div>
                  </div>

                  <div class="tv-card">
                    <div class="tv-card-head">
                      <span>当前合约规格（自动解析）</span>
                    </div>
                    <div style={{ fontSize: '12px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <div class="tv-row"><span class="tv-muted">市场口径</span><b>{isFutures ? '国内商品/股指期货' : 'A股 / 场内ETF'}</b></div>
                      <div class="tv-row"><span class="tv-muted">最小变动价位 (Tick)</span><b class="tv-mono">{specTick}</b></div>
                      <div class="tv-row"><span class="tv-muted">合约乘数</span><b class="tv-mono">{tradeSpecInfo.spec.multiplier || 100}</b></div>
                      <div class="tv-row"><span class="tv-muted">保证金率</span><b class="tv-mono">{isFutures ? `${((Number(tradeSpecInfo.spec.marginRate) || 0.1) * 100).toFixed(0)}%` : '100% 全额'}</b></div>
                      <div class="tv-row"><span class="tv-muted">交易制度</span><b>{isFutures ? 'T+0 双向 · 逐日盯市强平' : 'T+1 仅做多 · 涨跌停板校验'}</b></div>
                    </div>
                  </div>

                  <div class="tv-card">
                    <div class="tv-card-head"><span>工作区导航</span></div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <a class="tv-btn tv-btn-sm" href="./index.html#/today">返回今日中枢 (驾驶舱)</a>
                      <a class="tv-btn tv-btn-sm" href="./index.html#/radar">进入行业与排雷雷达</a>
                      <a class="tv-btn tv-btn-sm" href="./index.html#/arena">进入 AI 赛场与策略孵化</a>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </aside>
        )}

        {/* Far-Right TradingView Collapse Strip */}
        <aside class="tv-right-rail" aria-label="右侧栏切换">
          <button
            type="button"
            class={`tv-tool-btn ${rightOpen && rightTab === 'trade' ? 'is-active' : ''}`}
            title="下单与 2N 风控面板"
            onClick={() => {
              if (rightOpen && rightTab === 'trade') setRightOpen(false);
              else {
                setRightTab('trade');
                setRightOpen(true);
              }
            }}
          >
            ⚡
          </button>
          <button
            type="button"
            class={`tv-tool-btn ${rightOpen && rightTab === 'watchlist' ? 'is-active' : ''}`}
            title="品种自选池"
            onClick={() => {
              if (rightOpen && rightTab === 'watchlist') setRightOpen(false);
              else {
                setRightTab('watchlist');
                setRightOpen(true);
              }
            }}
          >
            ★
          </button>
          <button
            type="button"
            class={`tv-tool-btn ${rightOpen && rightTab === 'strategy' ? 'is-active' : ''}`}
            title="账户资金与合约规格"
            onClick={() => {
              if (rightOpen && rightTab === 'strategy') setRightOpen(false);
              else {
                setRightTab('strategy');
                setRightOpen(true);
              }
            }}
          >
            ⚙
          </button>
        </aside>
      </div>

      {/* ==================== MODALS ==================== */}
      <SymbolSearchModal
        open={symbolModalOpen}
        market={market}
        presets={allPresets}
        onClose={() => setSymbolModalOpen(false)}
        onSelect={handleSelectInstrument}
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
            if (!corridorEnabled) recenterCorridor();
            setCorridorEnabled((v) => !v);
          }
        }}
        onClose={() => setIndicatorsModalOpen(false)}
      />
      <ShortcutsModal open={shortcutsModalOpen} onClose={() => setShortcutsModalOpen(false)} />
    </div>
  );
}
