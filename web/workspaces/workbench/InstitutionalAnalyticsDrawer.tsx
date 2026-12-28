/**
 * 8-Tab Institutional Quantitative Analytics Drawer for Workbench
 * (web/workspaces/workbench/InstitutionalAnalyticsDrawer.tsx)
 *
 * Tabs 01-08:
 *   01 净值回撤   — Equity + Benchmark + Underwater Drawdown + Top-5 Episodes
 *   02 月度热力   — Year x Jan-Dec Calendar Returns Matrix + Q1-Q4 + YTD + Alpha
 *   03 MAE/MFE   — MAE vs MFE Scatter + R-Multiple Histogram + SQN/Kelly/Edge + Trade Ledger
 *   04 蒙特卡洛   — 500-Path Seeded Block-Bootstrap Equity Fan Cone + Risk of Ruin
 *   05 滚动归因   — Causal Rolling 20/60-Bar Sharpe/Sortino/Vol + Long/Short + Regime Attribution
 *   06 WFE与曲面 — Walk-Forward IS/OOS Efficiency + 2D Sensitivity Surface + TPE Bayes + Worker Grid
 *   07 多策略组合 — Equal/InverseVol/ERC/HRP Combiner + Correlation Matrix + Diversification Ratio
 *   08 因果审计   — signalPrefixProbe + futureInvarianceProbe + CSCV PBO/DSR/MinTRL + 9 Black-Swan Stress
 */

import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BacktestEngine } from '../../../src/core/backtestEngine.js';
import { rulesFor } from '../../../src/markets/marketRules.js';
import { getStrategy, STRATEGIES } from '../../../src/strategy/library.js';
import { Icon, type IconName } from '../../components/Icons.tsx';
import { KpiMetricCell, SectionHeader, StatusStamp } from '../../components/InstitutionalPrimitives.tsx';
import {
  buildInstitutionalAnalyticsBundle,
  combineStrategyPortfolios,
  compute2DSensitivitySurface,
  runWalkForwardAndSensitivitySurface,
  type PortfolioCombineMode,
  type TpeOptimizationSummary,
  type TradeRecordLike,
  type WalkForwardAndSurfaceResult,
} from '../../engine/analytics/institutionalAnalytics.ts';
import type { BarRecord } from '../../engine/bridge/columnarBars.ts';
import type { OptimizeGridResponse } from '../../engine/workers/workerPool.ts';
import { formatCompactNumber, formatPrice, type AssetPrecisionKind } from '../../utils/format.ts';
import {
  EquityUnderwaterCanvas,
  MaeMfeScatterCanvas,
  MonteCarloConeCanvas,
  MonthlyReturnsHeatmap,
  PortfolioEquityCanvas,
  RMultipleHistogramSvg,
  RollingMetricsCanvas,
  SensitivitySurfaceHeatmap,
  TerminalHistogramSvg,
} from './AnalyticsCharts.tsx';
import { RiskStressDrawerTab } from './RiskStressDrawerTab.tsx';
import { buildStrategyGrid } from './trialJournalStore.ts';

export type AnalyticsDrawerTab =
  | 'overview'
  | 'calendar'
  | 'microstructure'
  | 'montecarlo'
  | 'rolling'
  | 'wfe'
  | 'portfolio'
  | 'audit';

export interface LeakAuditSummary {
  strategyId: string;
  prefixOk: boolean;
  prefixChecked: number;
  prefixNote: string;
  futureOk: boolean;
  futureNote: string;
}

export interface PboSummaryState {
  pbo: number | null;
  partitions?: number;
  note?: string;
  effectiveTrials?: number;
  rawTrials?: number;
  dsr?: number | null;
  minTrl?: number | null;
}

export interface TpeRunState {
  summary: TpeOptimizationSummary;
  plateau: { recommended: unknown; byBestScore: unknown; note: string | null };
  pareto: { front: unknown[]; knee: unknown };
  elapsedMs: number;
}

interface DrawerTabMeta {
  id: AnalyticsDrawerTab;
  idx: string;
  label: string;
  icon: IconName;
}

const DRAWER_TABS: readonly DrawerTabMeta[] = [
  { id: 'overview', idx: '01', label: '净值', icon: 'activity' },
  { id: 'calendar', idx: '02', label: '月度', icon: 'grid' },
  { id: 'microstructure', idx: '03', label: 'MAE/MFE', icon: 'scatter' },
  { id: 'montecarlo', idx: '04', label: '蒙特卡洛', icon: 'cone' },
  { id: 'rolling', idx: '05', label: '滚动归因', icon: 'sliders' },
  { id: 'wfe', idx: '06', label: 'WFE曲面', icon: 'bolt' },
  { id: 'portfolio', idx: '07', label: '多策略', icon: 'portfolio' },
  { id: 'audit', idx: '08', label: '因果审计', icon: 'probe' },
];

const DEFAULT_PORTFOLIO_IDS = ['maCross', 'donchianBreak', 'macdTrend', 'dualThrust'];

function fmtPctVal(v: number | null | undefined, digits = 2): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
  const pct = v * 100;
  return `${pct > 0.0005 ? '▲ +' : pct < -0.0005 ? '▼ ' : ''}${pct.toFixed(digits)}%`;
}

function corrCellBg(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'var(--bg-well)';
  if (v >= 0.7) return 'var(--hm-pos-hi)';
  if (v >= 0.35) return 'var(--hm-pos-lo)';
  if (v <= -0.35) return 'var(--hm-neg-hi)';
  if (v <= -0.1) return 'var(--hm-neg-lo)';
  return 'var(--hm-zero)';
}

export interface InstitutionalAnalyticsDrawerProps {
  activeTab: AnalyticsDrawerTab;
  onSelectTab: (tab: AnalyticsDrawerTab) => void;
  expanded: boolean;
  onToggleExpanded: () => void;
  onClose: () => void;
  theme: 'dark' | 'light';
  upDownMode: 'cn' | 'intl';
  isFutures: boolean;
  symbol: string;
  assetKind: AssetPrecisionKind;
  specTick: number;
  spec: Record<string, unknown>;
  accountCapital: number;
  visibleBars: readonly BarRecord[];
  strategyId: string;
  strategyBacktest: {
    strat: { id: string; name: string; params?: Record<string, unknown>; signals: (b: unknown[], p?: Record<string, unknown>) => unknown[] };
    params: Record<string, unknown>;
    runRes: {
      equityCurve: Array<{ date: string; equity: number }>;
      trades: Array<{
        dir: number;
        entryIdx: number;
        exitIdx: number;
        entryDate: string;
        exitDate: string;
        entryPrice: number;
        exitPrice: number;
        lots: number;
        fee: number;
        netPnL: number;
        reason?: string;
      }>;
      liquidations?: unknown[];
      rejectedOrders?: unknown[];
    };
    metrics: {
      finalEquity: number;
      totalReturn: number;
      sharpe: number;
      sortino?: number;
      calmar: number;
      maxDDPct?: number;
      maxDrawdown?: number;
      trades: number;
      totalFees?: number;
      [key: string]: unknown;
    };
  } | null;
  manualStats: Record<string, number>;
  manualTrades: Array<{
    id: number;
    direction: string;
    entryIndex: number;
    exitIndex: number;
    entryTime: string;
    exitTime: string;
    entryPrice: number;
    exitPrice: number;
    lots: number;
    fee: number;
    netPnL: number;
    exitTag?: string;
    exitReason?: string;
  }>;
  manualEquityCurve: Array<{ date: string; equity: number }>;
  identityMasked: boolean;
  optimizing: boolean;
  optProgress: string;
  optResult: OptimizeGridResponse | null;
  tpeState: TpeRunState | null;
  pboSummary: PboSummaryState | null;
  leakAudit: LeakAuditSummary | null;
  onRunWorkerOptimizer: () => void;
  onRunTpeOptimizer: () => void;
  onRunLeakProbe: () => void;
  onFocusBarRange?: (startIdx: number, endIdx: number) => void;
}

export function InstitutionalAnalyticsDrawer(props: InstitutionalAnalyticsDrawerProps): VNode {
  const {
    activeTab,
    onSelectTab,
    expanded,
    onToggleExpanded,
    onClose,
    theme,
    upDownMode,
    isFutures,
    symbol,
    assetKind,
    specTick,
    spec,
    accountCapital,
    visibleBars,
    strategyId,
    strategyBacktest,
    manualStats,
    manualTrades,
    manualEquityCurve,
    identityMasked,
    optimizing,
    optProgress,
    optResult,
    tpeState,
    pboSummary,
    leakAudit,
    onRunWorkerOptimizer,
    onRunTpeOptimizer,
    onRunLeakProbe,
    onFocusBarRange,
  } = props;

  // Resizable drawer height (pointer capture)
  const [drawerHeight, setDrawerHeight] = useState<number>(292);
  const [dragging, setDragging] = useState<boolean>(false);
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);

  // Tab-local interactive controls
  const [microSource, setMicroSource] = useState<'strategy' | 'manual'>('strategy');
  const [rollingWindow, setRollingWindow] = useState<20 | 60>(20);
  const [rollingMetric, setRollingMetric] = useState<'sharpe' | 'sortino' | 'annualizedVol'>('sharpe');
  const [portfolioIds, setPortfolioIds] = useState<string[]>(DEFAULT_PORTFOLIO_IDS);
  const [portfolioMode, setPortfolioMode] = useState<PortfolioCombineMode>('inverseVol');
  const [wfResult, setWfResult] = useState<WalkForwardAndSurfaceResult | null>(null);
  const [wfRunning, setWfRunning] = useState<boolean>(false);
  const [selectedSurfaceNote, setSelectedSurfaceNote] = useState<string>('');

  useEffect(() => {
    setWfResult(null);
    setSelectedSurfaceNote('');
  }, [symbol, isFutures, strategyId]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragRef.current) return;
      const dy = dragRef.current.startY - e.clientY;
      setDrawerHeight(Math.max(170, Math.min(600, dragRef.current.startH + dy)));
    };
    const onUp = () => {
      dragRef.current = null;
      setDragging(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  // Normalize trades for Institutional Analytics engine
  const normalizedStrategyTrades: TradeRecordLike[] = useMemo(
    () =>
      (strategyBacktest?.runRes.trades || []).map((t, i) => ({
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
      })),
    [strategyBacktest, symbol],
  );

  const normalizedManualTrades: TradeRecordLike[] = useMemo(
    () =>
      manualTrades.map((t) => ({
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
      })),
    [manualTrades, symbol],
  );

  const activeTradesForMicro =
    microSource === 'manual' && normalizedManualTrades.length > 0
      ? normalizedManualTrades
      : normalizedStrategyTrades;

  const baseEquityCurve = useMemo(() => {
    if (strategyBacktest?.runRes.equityCurve?.length) {
      return strategyBacktest.runRes.equityCurve;
    }
    return manualEquityCurve;
  }, [strategyBacktest, manualEquityCurve]);

  // Unified Institutional Analytics Bundle (modules 1-5) — computed cleanly for tabs 01-05
  const bundle = useMemo(() => {
    if (baseEquityCurve.length < 5) return null;
    return buildInstitutionalAnalyticsBundle({
      equityCurve: baseEquityCurve,
      trades: activeTradesForMicro,
      bars: visibleBars,
      benchmarkCurve: visibleBars,
      capital: accountCapital,
      periodsPerYear: 252,
      topDrawdowns: 5,
      rollingWindows: [20, 60],
      mcPaths: 500,
      mcBlockSize: 10,
      mcSeed: 20261228,
    });
  }, [baseEquityCurve, activeTradesForMicro, visibleBars, accountCapital]);

  // 2D Sensitivity Surface derived automatically from Worker Grid or Walk-Forward
  const gridSurface = useMemo(() => {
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

  // Multi-Strategy Portfolio Combiner (only runs when Tab 07 is active!)
  const portfolioResult = useMemo(() => {
    if (activeTab !== 'portfolio' || visibleBars.length < 30 || portfolioIds.length < 2) return null;
    const strategiesOut: Array<{ id: string; name: string; equityCurve: Array<{ date: string; equity: number }>; capital: number }> = [];
    for (const id of portfolioIds) {
      const strat = getStrategy(id);
      if (!strat) continue;
      const params = { ...(strat.params || {}), ...(isFutures ? {} : { bothWays: false }) };
      try {
        const sigs = strat.signals(visibleBars, params);
        const eng = new BacktestEngine(visibleBars, spec, {
          capital: accountCapital,
          rules: rulesFor(spec),
        });
        const run = eng.run(sigs);
        if (run.equityCurve.length >= 10) {
          strategiesOut.push({
            id: strat.id,
            name: strat.name,
            equityCurve: run.equityCurve,
            capital: accountCapital,
          });
        }
      } catch {
        // skip strategy that cannot run on short sample
      }
    }
    if (strategiesOut.length < 2) return null;
    return combineStrategyPortfolios({
      strategies: strategiesOut,
      mode: portfolioMode,
      capital: accountCapital,
      periodsPerYear: 252,
    });
  }, [activeTab, visibleBars, portfolioIds, portfolioMode, isFutures, spec, accountCapital]);

  // Walk-Forward + 2D Sensitivity Surface execution handler
  const handleRunWalkForward = () => {
    if (visibleBars.length < 60 || wfRunning) return;
    setWfRunning(true);
    try {
      const strat = getStrategy(strategyId) || STRATEGIES[0];
      const rawGrid = buildStrategyGrid(strategyId);
      // Trim grid dimensions gently for responsive interactive WFE
      const compactGrid: Record<string, unknown[]> = {};
      const entries = Object.entries(rawGrid);
      for (let i = 0; i < entries.length; i++) {
        const [k, vals] = entries[i];
        compactGrid[k] = i < 2 ? vals.slice(0, 5) : vals.slice(0, 2);
      }
      const res = runWalkForwardAndSensitivitySurface({
        bars: visibleBars,
        spec,
        strategy: strat,
        baseParams: isFutures ? { bothWays: true } : { bothWays: false },
        grids: compactGrid,
        objective: 'sharpe',
        embargoBars: 'auto',
        engineOpts: { capital: accountCapital, rules: rulesFor(spec) },
        periodsPerYear: 252,
      });
      setWfResult(res);
    } finally {
      setWfRunning(false);
    }
  };

  const togglePortfolioStrategy = (id: string) => {
    setPortfolioIds((prev) => {
      if (prev.includes(id)) {
        return prev.length > 2 ? prev.filter((x) => x !== id) : prev;
      }
      return prev.length < 6 ? [...prev, id] : prev;
    });
  };

  const stratMetrics = strategyBacktest?.metrics;
  const uwSum = bundle?.underwater.summary;
  const microSum = bundle?.microstructure.summary;
  const mcRes = bundle?.monteCarlo;
  const rollRes = bundle?.rollingRegime;

  return (
    <div
      class={`wb-drawer${expanded ? ' wb-drawer-expanded' : ''}`}
      style={{ height: expanded ? '62%' : `${drawerHeight}px`, maxHeight: expanded ? '68%' : '58%' }}
    >
      <div
        class={`an-drawer-resizer${dragging ? ' is-dragging' : ''}`}
        title="拖拽调整机构分析抽屉高度"
        onPointerDown={(e) => {
          dragRef.current = { startY: e.clientY, startH: drawerHeight };
          setDragging(true);
        }}
      />

      <div class="ws-row" style={{ background: 'var(--bg-canvas)', borderBottom: '1px solid var(--border-hair)', paddingRight: '8px' }}>
        <div class="an-tab-bar" role="tablist" aria-label="机构级量化分析视图" style={{ borderBottom: 0, flex: 1 }}>
          {DRAWER_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeTab === t.id}
              class={`an-tab-btn${activeTab === t.id ? ' is-active' : ''}`}
              onClick={() => onSelectTab(t.id)}
            >
              <span class="mono" style={{ fontSize: '10px', color: activeTab === t.id ? 'var(--accent)' : 'var(--text-muted)' }}>
                {t.idx}
              </span>
              <Icon name={t.icon} size={13} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>

        <div class="ws-wrap" style={{ flexShrink: 0, gap: '4px' }}>
          <button
            type="button"
            class="topbar-icon-btn"
            title={expanded ? '恢复标准高度' : '展开分析视窗'}
            aria-label={expanded ? '恢复标准高度' : '展开分析视窗'}
            onClick={onToggleExpanded}
          >
            <Icon name={expanded ? 'minimize' : 'maximize'} size={14} />
          </button>
          <button
            type="button"
            class="topbar-icon-btn"
            title="收起分析抽屉"
            aria-label="收起分析抽屉"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      <div class="wb-drawer-body tabular-nums">
        {/* ==================== TAB 01: 净值回撤 (Equity + Underwater + Top-5 DD) ==================== */}
        {activeTab === 'overview' && (
          <div class="an-panel">
            <div class="an-kpi-strip">
              <KpiMetricCell
                label="同轨策略净值"
                value={`¥${formatCompactNumber(stratMetrics?.finalEquity ?? accountCapital, 0)}`}
                sub={`${fmtPctVal(stratMetrics?.totalReturn, 2)} · ${stratMetrics?.trades ?? 0} 笔`}
                tone={(stratMetrics?.totalReturn ?? 0) >= 0 ? 'up' : 'down'}
              />
              <KpiMetricCell
                label="SHARPE / CALMAR"
                value={`${formatCompactNumber(stratMetrics?.sharpe ?? 0, 2)} / ${formatCompactNumber(stratMetrics?.calmar ?? 0, 2)}`}
                sub={`CAGR ${fmtPctVal(bundle?.calendar.summary.cagr, 1)}`}
              />
              <KpiMetricCell
                label="最大回撤 / ULCER"
                value={`-${((uwSum?.maxDrawdownPct ?? stratMetrics?.maxDDPct ?? stratMetrics?.maxDrawdown ?? 0) * 100).toFixed(2)}%`}
                sub={`Ulcer ${((uwSum?.ulcerIndex ?? 0) * 100).toFixed(2)}% · Pain ${((uwSum?.painIndex ?? 0) * 100).toFixed(2)}%`}
                tone="veto"
              />
              <KpiMetricCell
                label="手动复盘净值"
                value={`¥${formatCompactNumber(manualStats.currentEquity ?? accountCapital, 0)}`}
                sub={`${(manualStats.returnRate ?? 0) >= 0 ? '+' : ''}${(manualStats.returnRate ?? 0).toFixed(2)}% · 胜率 ${(manualStats.winRate ?? 0).toFixed(0)}%`}
                tone={(manualStats.returnRate ?? 0) >= 0 ? 'up' : 'down'}
              />
              <KpiMetricCell
                label="执行摩擦审计"
                value={`¥${formatCompactNumber(stratMetrics?.totalFees ?? 0, 0)}`}
                sub={
                  isFutures
                    ? `强平 ${strategyBacktest?.runRes.liquidations?.length ?? 0} 次`
                    : `板锁拒单 ${strategyBacktest?.runRes.rejectedOrders?.length ?? 0} 次`
                }
              />
            </div>

            {bundle && (
              <EquityUnderwaterCanvas
                equityCurve={baseEquityCurve}
                underwater={bundle.underwater}
                manualCurve={manualEquityCurve}
                benchmarkCurve={visibleBars}
                capital={accountCapital}
                theme={theme}
                upDownMode={upDownMode}
                maskDates={identityMasked}
              />
            )}

            <SectionHeader
              index="DD"
              title="Top-5 最大回撤区间"
              subtitle={
                uwSum
                  ? `水下占比 ${(uwSum.timeUnderWaterRatio * 100).toFixed(1)}% · 最长连续水下 ${uwSum.longestUnderwaterBars} 根`
                  : undefined
              }
            />
            <div class="ws-table-wrap">
              <table class="ws-table">
                <thead>
                  <tr>
                    <th>排名</th>
                    <th>峰值日</th>
                    <th>谷底日</th>
                    <th>修复日</th>
                    <th>回撤深度</th>
                    <th>持续根数</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {(bundle?.underwater.topEpisodes || []).length === 0 ? (
                    <tr><td colSpan={7} class="ws-muted">暂无显著水下回撤区间</td></tr>
                  ) : (
                    (bundle?.underwater.topEpisodes || []).map((ep) => (
                      <tr
                        key={ep.rank}
                        style={{ cursor: onFocusBarRange ? 'pointer' : 'default' }}
                        onClick={() => onFocusBarRange?.(ep.peakIdx, ep.recoveryIdx ?? ep.troughIdx)}
                      >
                        <td class="mono">#{ep.rank}</td>
                        <td class="mono">{identityMasked ? `T+${ep.peakIdx + 1}` : ep.peakDate}</td>
                        <td class="mono">{identityMasked ? `T+${ep.troughIdx + 1}` : ep.troughDate}</td>
                        <td class="mono">
                          {ep.recovered
                            ? identityMasked
                              ? `T+${(ep.recoveryIdx ?? ep.troughIdx) + 1}`
                              : ep.recoveryDate
                            : '未修复'}
                        </td>
                        <td class="tone-veto mono">-{(ep.depthPct * 100).toFixed(2)}%</td>
                        <td class="mono">{ep.durationBars} 根</td>
                        <td>
                          <StatusStamp
                            kind={ep.recovered ? 'pass' : 'warn'}
                            label={ep.recovered ? '已修复' : '水下中'}
                          />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ==================== TAB 02: 月度热力 (Calendar Returns Matrix) ==================== */}
        {activeTab === 'calendar' && (
          <div class="an-panel">
            <SectionHeader
              index="02"
              title="月度与年度日历收益矩阵"
              subtitle="按自然年 × 月份分解策略复利收益、季度汇总与相对标的基准超额 Alpha"
            />
            {bundle ? (
              <MonthlyReturnsHeatmap calendar={bundle.calendar} />
            ) : (
              <div class="ws-muted">净值样本不足，无法生成月度收益矩阵。</div>
            )}
          </div>
        )}

        {/* ==================== TAB 03: MAE/MFE (Scatter + R-Hist + Ledger) ==================== */}
        {activeTab === 'microstructure' && (
          <div class="an-panel">
            <SectionHeader
              index="03"
              title="交易微结构 (MAE / MFE & R 倍数分布)"
              right={
                <div class="topbar-seg">
                  <button
                    type="button"
                    class={`topbar-seg-btn${microSource === 'strategy' ? ' is-active' : ''}`}
                    onClick={() => setMicroSource('strategy')}
                  >
                    策略成交 ({normalizedStrategyTrades.length})
                  </button>
                  <button
                    type="button"
                    class={`topbar-seg-btn${microSource === 'manual' ? ' is-active' : ''}`}
                    onClick={() => setMicroSource('manual')}
                  >
                    手动成交 ({normalizedManualTrades.length})
                  </button>
                </div>
              }
            />

            {microSum && (
              <div class="an-kpi-strip">
                <KpiMetricCell
                  label="EDGE RATIO"
                  value={microSum.edgeRatio !== null ? microSum.edgeRatio.toFixed(2) : '--'}
                  sub={`均MFE ${(microSum.avgMfePct * 100).toFixed(1)}% / MAE ${(microSum.avgMaePct * 100).toFixed(1)}%`}
                  tone={microSum.edgeRatio !== null && microSum.edgeRatio >= 1.2 ? 'live' : 'flat'}
                />
                <KpiMetricCell
                  label="SQN / 期望 R"
                  value={`${microSum.sqn !== null ? microSum.sqn.toFixed(2) : '--'} / ${microSum.expectancyR >= 0 ? '+' : ''}${microSum.expectancyR.toFixed(2)}R`}
                  sub={`均盈亏 ¥${formatCompactNumber(microSum.expectancy, 0)}`}
                  tone={microSum.expectancyR >= 0 ? 'up' : 'down'}
                />
                <KpiMetricCell
                  label="KELLY / HALF-KELLY"
                  value={`${(microSum.kellyFraction * 100).toFixed(1)}% / ${(microSum.halfKellyFraction * 100).toFixed(1)}%`}
                  sub={`PF ${microSum.profitFactor !== null ? microSum.profitFactor.toFixed(2) : '--'} · Payoff ${microSum.payoffRatio !== null ? microSum.payoffRatio.toFixed(2) : '--'}`}
                />
                <KpiMetricCell
                  label="胜率 / 连胜连亏"
                  value={`${(microSum.winRate * 100).toFixed(1)}% (${microSum.wins}胜${microSum.losses}负)`}
                  sub={`最大连胜 ${microSum.maxConsecutiveWins} / 连亏 ${microSum.maxConsecutiveLosses}`}
                />
              </div>
            )}

            <div class="an-split-wide">
              <div class="an-scatter-wrap">
                <MaeMfeScatterCanvas
                  trades={bundle?.microstructure.trades || []}
                  theme={theme}
                  upDownMode={upDownMode}
                  maskDates={identityMasked}
                  onSelectTrade={(tr) => {
                    if (tr.entryIdx !== null && tr.exitIdx !== null) {
                      onFocusBarRange?.(tr.entryIdx, tr.exitIdx);
                    }
                  }}
                />
              </div>
              <div class="an-hist-wrap">
                <RMultipleHistogramSvg
                  buckets={bundle?.microstructure.rHistogram || []}
                  expectancyR={microSum?.expectancyR ?? 0}
                />
              </div>
            </div>

            <div class="ws-table-wrap">
              <table class="ws-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>方向</th>
                    <th>进场</th>
                    <th>离场</th>
                    <th>MAE%</th>
                    <th>MFE%</th>
                    <th>R 倍数</th>
                    <th>净盈亏</th>
                  </tr>
                </thead>
                <tbody>
                  {(bundle?.microstructure.trades || []).length === 0 ? (
                    <tr><td colSpan={8} class="ws-muted">暂无已平仓成交明细</td></tr>
                  ) : (
                    [...(bundle?.microstructure.trades || [])].reverse().slice(0, 20).map((t) => (
                      <tr
                        key={String(t.id)}
                        style={{ cursor: onFocusBarRange ? 'pointer' : 'default' }}
                        onClick={() => {
                          if (t.entryIdx !== null && t.exitIdx !== null) {
                            onFocusBarRange?.(t.entryIdx, t.exitIdx);
                          }
                        }}
                      >
                        <td class="mono">#{t.id}</td>
                        <td class={t.dir === 'long' ? 'tone-up' : 'tone-down'}>{t.dir === 'long' ? '▲ 多' : '▼ 空'}</td>
                        <td class="mono">
                          {identityMasked ? `T+${(t.entryIdx ?? 0) + 1}` : t.entryDate} @{' '}
                          {formatPrice(t.entryPrice, symbol, assetKind, specTick)}
                        </td>
                        <td class="mono">
                          {identityMasked ? `T+${(t.exitIdx ?? 0) + 1}` : t.exitDate} @{' '}
                          {formatPrice(t.exitPrice, symbol, assetKind, specTick)}
                        </td>
                        <td class="mono tone-down">-{(t.maePct * 100).toFixed(2)}%</td>
                        <td class="mono tone-up">+{(t.mfePct * 100).toFixed(2)}%</td>
                        <td class={`mono ${t.rMultiple >= 0 ? 'tone-up' : 'tone-down'}`}>
                          {t.rMultiple >= 0 ? '+' : ''}{t.rMultiple.toFixed(2)}R
                        </td>
                        <td class={`mono ${t.netPnL >= 0 ? 'tone-up' : 'tone-down'}`}>
                          {t.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(t.netPnL, 0)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ==================== TAB 04: 蒙特卡洛 (500-Path Block-Bootstrap Cone) ==================== */}
        {activeTab === 'montecarlo' && (
          <div class="an-panel">
            <SectionHeader
              index="04"
              title="500 路径分块自助法蒙特卡洛置信锥"
              subtitle="固定随机种子循环分块重抽样，保留波动聚集与自相关结构，评估尾部破产风险"
            />
            {mcRes && mcRes.usable ? (
              <>
                <div class="an-cone-layout">
                  <MonteCarloConeCanvas
                    mc={mcRes}
                    theme={theme}
                    upDownMode={upDownMode}
                    maskDates={identityMasked}
                  />
                  <div class="an-cone-stats">
                    <KpiMetricCell
                      label="盈利概率 P(R>0)"
                      value={`${(mcRes.probOfProfit * 100).toFixed(1)}%`}
                      sub={`种子 #${mcRes.seed} · ${mcRes.paths} 路径`}
                      tone={mcRes.probOfProfit >= 0.6 ? 'live' : 'warn'}
                    />
                    <KpiMetricCell
                      label="破产风险 (DD≥25%)"
                      value={`${(mcRes.riskOfRuin * 100).toFixed(1)}%`}
                      sub={`P95 最大回撤 -${(mcRes.p95MaxDrawdown * 100).toFixed(1)}%`}
                      tone={mcRes.riskOfRuin <= 0.1 ? 'live' : 'veto'}
                    />
                    <KpiMetricCell
                      label="P50 中位期末收益"
                      value={fmtPctVal(mcRes.terminalReturn.p50, 2)}
                      sub={`实测 ${fmtPctVal(mcRes.terminalReturn.actual, 2)}`}
                      tone={mcRes.terminalReturn.p50 >= 0 ? 'up' : 'down'}
                    />
                    <KpiMetricCell
                      label="P5 / P95 收益区间"
                      value={`${(mcRes.terminalReturn.p5 * 100).toFixed(1)}% ~ ${(mcRes.terminalReturn.p95 * 100).toFixed(1)}%`}
                      sub={`P50 回撤 -${(mcRes.p50MaxDrawdown * 100).toFixed(1)}%`}
                    />
                  </div>
                </div>
                <TerminalHistogramSvg bins={mcRes.terminalHistogram} />
              </>
            ) : (
              <div class="ws-muted">{mcRes?.note || '净值序列不足，暂无法运行 500 路径蒙特卡洛模拟。'}</div>
            )}
          </div>
        )}

        {/* ==================== TAB 05: 滚动归因 (Rolling Sharpe + Long/Short + Regime) ==================== */}
        {activeTab === 'rolling' && (
          <div class="an-panel">
            <SectionHeader
              index="05"
              title="因果滚动绩效与市场状态归因"
              right={
                <div class="ws-wrap">
                  <div class="topbar-seg">
                    {([20, 60] as const).map((w) => (
                      <button
                        key={w}
                        type="button"
                        class={`topbar-seg-btn${rollingWindow === w ? ' is-active' : ''}`}
                        onClick={() => setRollingWindow(w)}
                      >
                        {w} 根
                      </button>
                    ))}
                  </div>
                  <div class="topbar-seg">
                    {([
                      ['sharpe', 'Sharpe'],
                      ['sortino', 'Sortino'],
                      ['annualizedVol', '年化波动'],
                    ] as const).map(([m, lbl]) => (
                      <button
                        key={m}
                        type="button"
                        class={`topbar-seg-btn${rollingMetric === m ? ' is-active' : ''}`}
                        onClick={() => setRollingMetric(m)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>
              }
            />

            {rollRes && rollRes.usable ? (
              <>
                <RollingMetricsCanvas
                  points={rollRes.rolling[rollingWindow] || []}
                  metric={rollingMetric}
                  windowLen={rollingWindow}
                  theme={theme}
                  upDownMode={upDownMode}
                  maskDates={identityMasked}
                />

                <div class="an-regime-grid">
                  {rollRes.regimes.map((rg) => (
                    <div key={rg.regime} class="an-regime-card">
                      <div class="ws-row">
                        <span class="ws-h3">{rg.label}</span>
                        <span class="badge-pill mono">{(rg.barShare * 100).toFixed(0)}% ({rg.bars}根)</span>
                      </div>
                      <div class={`type-kpi ${rg.totalReturn >= 0 ? 'tone-up' : 'tone-down'}`}>
                        {fmtPctVal(rg.totalReturn, 2)}
                      </div>
                      <div class="ws-muted mono">
                        Sharpe {rg.sharpe.toFixed(2)} · 波动 {(rg.annualizedVol * 100).toFixed(1)}%
                      </div>
                      <div class="ws-muted mono">
                        成交 {rg.trades} 笔 · 胜率 {(rg.tradeWinRate * 100).toFixed(0)}% · 盈亏 ¥{formatCompactNumber(rg.tradePnL, 0)}
                      </div>
                    </div>
                  ))}
                </div>

                <div class="ws-table-wrap">
                  <table class="ws-table">
                    <thead>
                      <tr>
                        <th>方向拆解</th>
                        <th>成交笔数</th>
                        <th>胜率</th>
                        <th>盈亏因子</th>
                        <th>均持仓</th>
                        <th>净盈亏</th>
                      </tr>
                    </thead>
                    <tbody>
                      {([
                        ['做多 (Long)', rollRes.longShort.long],
                        ['做空 (Short)', rollRes.longShort.short],
                      ] as const).map(([name, st]) => (
                        <tr key={name}>
                          <td>{name}</td>
                          <td class="mono">{st.trades}</td>
                          <td class="mono">{(st.winRate * 100).toFixed(1)}%</td>
                          <td class="mono">{st.profitFactor !== null ? st.profitFactor.toFixed(2) : '--'}</td>
                          <td class="mono">{st.avgHoldingBars.toFixed(1)} 根</td>
                          <td class={`mono ${st.netPnL >= 0 ? 'tone-up' : 'tone-down'}`}>
                            {st.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(st.netPnL, 0)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div class="ws-muted">{rollRes?.note || '样本长度不足，暂无法计算滚动指标与市场状态归因。'}</div>
            )}
          </div>
        )}

        {/* ==================== TAB 06: WFE与曲面 (Walk-Forward + 2D Surface + TPE + Grid) ==================== */}
        {activeTab === 'wfe' && (
          <div class="an-panel">
            <SectionHeader
              index="06"
              title="Walk-Forward 样本外效率、2D 参数曲面与寻优控制台"
              right={
                <div class="ws-wrap">
                  <button
                    type="button"
                    class="ws-sm-btn is-primary"
                    disabled={optimizing || visibleBars.length < 40}
                    onClick={onRunWorkerOptimizer}
                  >
                    <Icon name="bolt" size={13} />
                    <span>{optimizing ? '网格寻优中...' : '多核网格寻优'}</span>
                  </button>
                  <button
                    type="button"
                    class="ws-sm-btn"
                    disabled={optimizing || visibleBars.length < 40}
                    onClick={onRunTpeOptimizer}
                  >
                    <Icon name="target" size={13} />
                    <span>TPE 贝叶斯</span>
                  </button>
                  <button
                    type="button"
                    class="ws-sm-btn"
                    disabled={wfRunning || visibleBars.length < 60}
                    onClick={handleRunWalkForward}
                  >
                    <Icon name="activity" size={13} />
                    <span>{wfRunning ? 'WFE 计算中...' : '运行 Walk-Forward'}</span>
                  </button>
                </div>
              }
            />

            <div class="an-audit-banner">
              <div class="ws-wrap">
                <span class="badge-pill ws-chip-accent">
                  {optResult
                    ? `Worker 网格 ${optResult.total} 组 · ${optResult.workersUsed} 核 · ${formatCompactNumber(optResult.elapsedMs, 1)} ms`
                    : optProgress || '就绪：支持多核 Worker 网格、TPE 贝叶斯与 Walk-Forward WFE 扫描'}
                </span>
                {tpeState && (
                  <span class="badge-pill">
                    TPE 评估 {tpeState.summary.evaluated} 组 · 剪枝 {tpeState.summary.pruned} 组 · 节省 {(tpeState.summary.savings * 100).toFixed(0)}% ({tpeState.elapsedMs.toFixed(0)}ms)
                  </span>
                )}
                {wfResult?.usable && (
                  <StatusStamp
                    kind={
                      wfResult.wfe !== null && wfResult.wfe >= 0.5
                        ? 'pass'
                        : wfResult.wfe !== null && wfResult.wfe >= 0.2
                          ? 'warn'
                          : 'overfit'
                    }
                    code="WFE"
                    label={wfResult.wfe !== null ? `${(wfResult.wfe * 100).toFixed(0)}%` : 'N/A'}
                  />
                )}
                {gridSurface?.usable && (
                  <StatusStamp
                    kind={
                      gridSurface.stabilityVerdict === 'plateau'
                        ? 'pass'
                        : gridSurface.stabilityVerdict === 'flat'
                          ? 'watch'
                          : 'overfit'
                    }
                    label={
                      gridSurface.stabilityVerdict === 'plateau'
                        ? '参数高原 (稳健)'
                        : gridSurface.stabilityVerdict === 'cliff'
                          ? '参数孤峰 (过拟合风险)'
                          : '曲面平坦'
                    }
                  />
                )}
              </div>
              {selectedSurfaceNote && <span class="ws-muted mono">{selectedSurfaceNote}</span>}
            </div>

            {gridSurface && (
              <SensitivitySurfaceHeatmap
                surface={gridSurface}
                onPickParams={(p) => setSelectedSurfaceNote(`选中曲面格参数: ${JSON.stringify(p)}`)}
              />
            )}

            {wfResult?.walkForward?.usable && wfResult.walkForward.windows.length > 0 && (
              <div class="an-canvas-card">
                <div class="an-header">
                  <span class="ws-h3">Walk-Forward 滚动样本外检验 ({wfResult.walkForward.windows.length} 窗口)</span>
                  <span class="ws-muted mono">
                    OOS 胜窗率 {(wfResult.positiveOosRatio * 100).toFixed(0)}% · 参数稳定度 {wfResult.paramStabilityScore.toFixed(0)}
                  </span>
                </div>
                <div class="an-wf-bars">
                  {wfResult.walkForward.windows.map((win) => {
                    const oosPct = (win.oosReturn ?? 0) * 100;
                    const barW = Math.min(100, Math.max(4, Math.abs(oosPct) * 4));
                    return (
                      <div key={win.index} class="an-wf-bar-row mono">
                        <span class="ws-muted">W{win.index + 1} ({win.oosDateFrom.slice(5)})</span>
                        <div class="an-wf-bar-track">
                          <div
                            class="an-wf-bar-fill"
                            style={{
                              width: `${barW}%`,
                              background: oosPct >= 0 ? 'var(--up)' : 'var(--down)',
                            }}
                          />
                        </div>
                        <span class={oosPct >= 0 ? 'tone-up' : 'tone-down'} style={{ textAlign: 'right' }}>
                          {oosPct >= 0 ? '+' : ''}{oosPct.toFixed(1)}%
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {tpeState && tpeState.summary.ranked.length > 0 && (
              <div class="an-panel">
                <div class="ws-row">
                  <span class="ws-h3">TPE 贝叶斯寻优结果（含高原推荐与帕累托前沿）</span>
                  {tpeState.plateau.note && <span class="ws-muted">{tpeState.plateau.note}</span>}
                </div>
                <div class="ws-table-wrap">
                  <table class="ws-table">
                    <thead>
                      <tr>
                        <th>排名</th>
                        <th>参数组合</th>
                        <th>目标得分</th>
                        <th>成交笔数</th>
                        <th>剪枝状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tpeState.summary.ranked.slice(0, 6).map((tr, i) => (
                        <tr key={`tpe_${tr.trial}`}>
                          <td class="mono">#{i + 1}</td>
                          <td class="mono">{JSON.stringify(tr.params)}</td>
                          <td class="mono">{Number.isFinite(tr.score) ? tr.score.toFixed(3) : '--'}</td>
                          <td class="mono">{tr.trades}</td>
                          <td>
                            <StatusStamp kind={tr.pruned ? 'idle' : 'pass'} label={tr.pruned ? '已剪枝' : '完整评估'} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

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
                        <td class="mono">#{r.rank}</td>
                        <td class="mono">{JSON.stringify(r.params)}</td>
                        <td class="mono">{formatCompactNumber(r.metrics.sharpe, 3)}</td>
                        <td class={`mono ${r.metrics.totalReturn >= 0 ? 'tone-up' : 'tone-down'}`}>
                          {fmtPctVal(r.metrics.totalReturn, 2)}
                        </td>
                        <td class="mono tone-down">-{(r.metrics.maxDDPct * 100).toFixed(2)}%</td>
                        <td class="mono">{r.metrics.trades}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* ==================== TAB 07: 多策略组合 (Combiner + Correlation Matrix) ==================== */}
        {activeTab === 'portfolio' && (
          <div class="an-panel">
            <SectionHeader
              index="07"
              title="多策略组合器与相关性热力矩阵"
              right={
                <div class="topbar-seg">
                  {([
                    ['equal', '等权'],
                    ['inverseVol', '反波动'],
                    ['erc', '风险平价 ERC'],
                    ['hrp', '层次风险 HRP'],
                  ] as const).map(([mode, lbl]) => (
                    <button
                      key={mode}
                      type="button"
                      class={`topbar-seg-btn${portfolioMode === mode ? ' is-active' : ''}`}
                      onClick={() => setPortfolioMode(mode)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              }
            />

            <div class="an-combiner-picks">
              {STRATEGIES.map((s) => {
                const picked = portfolioIds.includes(s.id);
                return (
                  <button
                    key={s.id}
                    type="button"
                    class={`an-combiner-chip${picked ? ' is-active' : ''}`}
                    onClick={() => togglePortfolioStrategy(s.id)}
                  >
                    <span>{s.name}</span>
                  </button>
                );
              })}
            </div>

            {portfolioResult && portfolioResult.usable && portfolioResult.portfolioMetrics ? (
              <>
                <div class="an-kpi-strip">
                  <KpiMetricCell
                    label="组合 SHARPE"
                    value={portfolioResult.portfolioMetrics.sharpe?.toFixed(2) ?? '--'}
                    sub={`提升 ${portfolioResult.sharpeUplift !== null ? `${portfolioResult.sharpeUplift >= 0 ? '+' : ''}${portfolioResult.sharpeUplift.toFixed(2)}` : '--'}`}
                    tone="accent"
                  />
                  <KpiMetricCell
                    label="分散化比率 (DR)"
                    value={portfolioResult.diversificationRatio?.toFixed(2) ?? '--'}
                    sub={`平均相关性 ${portfolioResult.correlation.avgCorrelation?.toFixed(2) ?? '--'}`}
                    tone={(portfolioResult.diversificationRatio ?? 1) >= 1.15 ? 'live' : 'flat'}
                  />
                  <KpiMetricCell
                    label="组合总收益"
                    value={fmtPctVal(portfolioResult.portfolioMetrics.totalReturn, 2)}
                    sub={`波动降幅 ${portfolioResult.volReductionPct !== null ? `${(portfolioResult.volReductionPct * 100).toFixed(1)}%` : '--'}`}
                    tone={portfolioResult.portfolioMetrics.totalReturn >= 0 ? 'up' : 'down'}
                  />
                  <KpiMetricCell
                    label="组合最大回撤"
                    value={`-${(portfolioResult.portfolioMetrics.maxDDPct * 100).toFixed(2)}%`}
                    sub={`回撤降幅 ${portfolioResult.maxDDReductionPct !== null ? `${(portfolioResult.maxDDReductionPct * 100).toFixed(1)}%` : '--'}`}
                    tone="veto"
                  />
                </div>

                <div class="an-split-wide">
                  <PortfolioEquityCanvas
                    result={portfolioResult}
                    theme={theme}
                    upDownMode={upDownMode}
                    maskDates={identityMasked}
                  />

                  <div class="an-canvas-card" style={{ overflowX: 'auto' }}>
                    <div class="ws-h3" style={{ marginBottom: '4px' }}>收益相关性矩阵</div>
                    <table class="an-corr-matrix">
                      <thead>
                        <tr>
                          <th />
                          {portfolioResult.correlation.labels.map((lbl) => (
                            <th key={lbl}>{lbl.slice(0, 4)}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {portfolioResult.correlation.matrix.map((row, ri) => (
                          <tr key={portfolioResult.correlation.ids[ri]}>
                            <th>{portfolioResult.correlation.labels[ri].slice(0, 5)}</th>
                            {row.map((val, ci) => (
                              <td
                                key={`${ri}_${ci}`}
                                class="an-corr-cell"
                                style={{ background: ri === ci ? 'var(--bg-panel)' : corrCellBg(val) }}
                              >
                                {val === null ? '--' : val.toFixed(2)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div class="ws-table-wrap">
                  <table class="ws-table">
                    <thead>
                      <tr>
                        <th>策略名称</th>
                        <th>配置权重</th>
                        <th>风险贡献</th>
                        <th>年化波动</th>
                        <th>Sharpe</th>
                        <th>区间收益</th>
                        <th>最大回撤</th>
                      </tr>
                    </thead>
                    <tbody>
                      {portfolioResult.constituents.map((c) => (
                        <tr key={c.id}>
                          <td>{c.name}</td>
                          <td class="mono">{(c.weight * 100).toFixed(1)}%</td>
                          <td class="mono">{(c.riskContributionPct * 100).toFixed(1)}%</td>
                          <td class="mono">{(c.annualizedVol * 100).toFixed(1)}%</td>
                          <td class="mono">{c.sharpe !== null ? c.sharpe.toFixed(2) : '--'}</td>
                          <td class={`mono ${c.totalReturn >= 0 ? 'tone-up' : 'tone-down'}`}>{fmtPctVal(c.totalReturn, 2)}</td>
                          <td class="mono tone-down">-{(c.maxDDPct * 100).toFixed(2)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div class="ws-muted">勾选 2–6 个内置策略（当前样本需至少 30 根 K 线）以生成多策略合成与相关性矩阵。</div>
            )}
          </div>
        )}

        {/* ==================== TAB 08: 因果审计 (leakProbe + CSCV/DSR + 9 Black-Swan Stress) ==================== */}
        {activeTab === 'audit' && (
          <div class="an-panel">
            <SectionHeader
              index="08"
              title="因果审计 (leakProbe)、过拟合检验与 9 大黑天鹅压力"
              right={
                <button
                  type="button"
                  class="ws-sm-btn is-primary"
                  disabled={visibleBars.length < 30}
                  onClick={onRunLeakProbe}
                >
                  <Icon name="probe" size={13} />
                  <span>运行因果审计</span>
                </button>
              }
            />

            <div class="an-audit-banner">
              <div class="ws-wrap">
                {leakAudit ? (
                  <>
                    <StatusStamp
                      kind={leakAudit.prefixOk ? 'pass' : 'veto'}
                      code="PREFIX"
                      label={leakAudit.prefixOk ? `前缀因果一致 (${leakAudit.prefixChecked}次)` : '发现信号前视泄漏'}
                    />
                    <StatusStamp
                      kind={leakAudit.futureOk ? 'pass' : 'veto'}
                      code="FUTURE"
                      label={leakAudit.futureOk ? '未来不变性通过' : '发现引擎未来污染'}
                    />
                  </>
                ) : (
                  <span class="ws-muted">点击「运行因果审计」，检验策略信号与撮合引擎是否存在未来数据泄漏。</span>
                )}
              </div>
              {pboSummary && (
                <div class="ws-wrap">
                  <span class="badge-pill mono">
                    CSCV PBO {pboSummary.pbo !== null ? `${(pboSummary.pbo * 100).toFixed(1)}%` : 'N/A'}
                  </span>
                  {pboSummary.dsr !== null && pboSummary.dsr !== undefined && (
                    <span class="badge-pill mono">DSR {(pboSummary.dsr * 100).toFixed(1)}%</span>
                  )}
                  {pboSummary.minTrl !== null && pboSummary.minTrl !== undefined && (
                    <span class="badge-pill mono">MinTRL {pboSummary.minTrl} 根</span>
                  )}
                  {typeof pboSummary.effectiveTrials === 'number' && (
                    <span class="badge-pill mono">N_eff {pboSummary.effectiveTrials}</span>
                  )}
                </div>
              )}
            </div>

            {leakAudit && (
              <div class="an-split">
                <div class="an-audit-row">
                  <span class="ws-muted">前缀一致性断言</span>
                  <span class="mono">{leakAudit.prefixNote}</span>
                </div>
                <div class="an-audit-row">
                  <span class="ws-muted">未来不变性断言</span>
                  <span class="mono">{leakAudit.futureNote}</span>
                </div>
              </div>
            )}

            <RiskStressDrawerTab
              equityCurve={(strategyBacktest?.runRes.equityCurve || []).map((p) => ({
                date: String(p.date || ''),
                equity: Number(p.equity ?? accountCapital),
              }))}
              bars={visibleBars as unknown as Array<Record<string, unknown>>}
              spec={spec}
              strategy={(strategyBacktest?.strat || getStrategy(strategyId) || STRATEGIES[0]) as unknown as Record<string, unknown>}
              params={{ ...(getStrategy(strategyId)?.params || {}), ...(isFutures ? {} : { bothWays: false }) }}
              market={isFutures ? 'futures' : 'ashare'}
            />
          </div>
        )}
      </div>
    </div>
  );
}
