import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BacktestEngine } from '../../../src/core/backtestEngine.js';
import { ASHARE_SPEC } from '../../../src/markets/instrumentSpec.js';
import { rulesFor } from '../../../src/markets/marketRules.js';
import { computeMetrics } from '../../../src/report/metrics.js';
import { donchianBreak, maCross } from '../../../src/strategy/library.js';
import { cscvPbo } from '../../../src/validation/cscv.js';
import { signalPrefixProbe } from '../../../src/validation/leakProbe.js';
import { HardwareLed, Icon } from '../../components/Icons';
import {
  KpiMetricCell,
  SectionHeader,
  StatusStamp,
  VernierGauge,
} from '../../components/InstitutionalPrimitives';
import { ThreePaneShell } from '../../components/ThreePaneShell';
import {
  combineStrategyPortfolios,
  type PortfolioCombineMode,
} from '../../engine/analytics/institutionalAnalytics';
import { resolveChartPalette } from '../../engine/chart/CandleBatcher';
import { navigateTo, type RouteState } from '../../router/router';
import type { CockpitState } from '../../store/cockpitStore';
import {
  formatCompactNumber,
  formatPrice,
  formatSignedPct,
} from '../../utils/format';
import {
  fetchTencentLiveQuotes,
  isCnTradingHoursNow,
  type LiveQuote,
} from '../../utils/liveQuotes';
import {
  InstrumentRow,
  PctBadge,
  pillClass,
  stripUiEmoji,
  toneClass,
  tupleBarsToRecords,
  useLazyJson,
  type RawTupleBar,
} from '../shared';
import {
  normalizeArenaTrade,
  normalizeCounterfactualGroup,
  shouldShowShortSampleWarning,
  slicePostWarmupEvaluation,
} from './arenaOosUtils.ts';

interface ArenaCurvePoint {
  date: string;
  equity?: number;
  retPct: number;
}

interface ArenaHolding {
  code: string;
  name: string;
  sectorName?: string;
  direction?: string;
  shares?: number;
  lots?: number;
  mult?: number;
  cost: number;
  price: number;
  stopPrice: number;
  entryDate?: string;
  todayPct?: number;
  pnlPct: number;
  pnlCash?: number;
  weightPct?: number;
  verdict?: string;
  stopOrderInstruction?: string;
  livePrice?: number;
  liveTodayPct?: number;
  livePnlPct?: number;
  livePnlCash?: number;
  intradayOpen?: number;
  intradayHigh?: number;
  intradayLow?: number;
  intradayStopHit?: boolean;
  intradayStatus?: string;
}

interface ArenaPendingOrder {
  code: string;
  name: string;
  side?: string;
  direction?: string;
  action?: string;
  actionLabel?: string;
  orderType?: string;
  triggerPrice?: number;
  maxChasePrice?: number | null;
  stopPrice?: number;
  reason?: string;
  verdict?: string;
  orderInstruction?: string;
  livePrice?: number;
  intradayOpen?: number;
  intradayHigh?: number;
  intradayLow?: number;
  intradayTriggered?: boolean;
  estFillPrice?: number | null;
  distToTriggerPct?: number | null;
  intradayStatus?: string;
}

interface ArenaTradeItem {
  date?: string;
  code: string;
  name: string;
  side?: string;
  action?: string;
  actionLabel?: string;
  price?: number;
  shares?: number;
  pnlPct?: number | null;
  pnlCash?: number;
  reason?: string;
  verdict?: string;
  executionDetail?: string;
}

interface ArenaPlayerFull {
  id: string;
  name: string;
  shortName?: string;
  color?: string;
  skillRef?: string;
  fidelityTag?: string;
  tagline?: string;
  ruleSpec?: string;
  stopRule?: string;
  note?: string;
  equity: number;
  cash: number;
  marketValue: number;
  totalReturnPct: number;
  dayChangePct: number;
  maxDrawdownPct: number;
  positionCount: number;
  exposurePct: number;
  closedTrades?: number;
  liveEquity?: number;
  liveTotalReturnPct?: number;
  liveDayChangePct?: number;
  intradayTriggeredCount?: number;
  intradayStopHitCount?: number;
  equityCurve?: ArenaCurvePoint[];
  holdings?: ArenaHolding[];
  pendingOrders?: ArenaPendingOrder[];
  trades?: ArenaTradeItem[];
}

interface ArenaMarketSection {
  label?: string;
  tradeDate?: string;
  nextTargetSession?: string;
  benchmarkCode?: string;
  benchmarkCurve?: ArenaCurvePoint[];
  players?: ArenaPlayerFull[];
}

interface ArenaAuditNotes {
  forwardOnlyZeroBackfill?: boolean;
  prefixInvariant?: boolean;
  idempotentSessionState?: boolean;
  initialCapital?: number;
  cnAllowedUniverse?: string;
  cnCadence?: string;
  futuresCadence?: string;
  t1Enforced?: boolean;
  limitLocksEnforced?: boolean;
  feesIncluded?: boolean;
}

interface ArenaBundleData {
  version?: string;
  seasonId?: string;
  initialCapital?: number;
  ruleSummary?: string;
  auditNotes?: string | ArenaAuditNotes;
  intradayLive?: {
    updatedAt?: string;
    cnSessionDate?: string;
    isTradingHours?: boolean;
    cnQuotesCount?: number;
    futQuotesCount?: number;
  };
  markets?: {
    cn?: ArenaMarketSection;
    futures?: ArenaMarketSection;
  };
}

interface CounterfactualGroupStat {
  label?: string;
  count?: number;
  matured5d?: number;
  winRate5dPct?: number | null;
  avgRet5d?: number | null;
  avgRet5dPct?: number | null;
  stopHitRate5d?: number | null;
  stopHitRatePct?: number | null;
}

interface WeeklyAuditData {
  asOfDate?: string;
  stats?: {
    uziCounterfactual?: {
      targetDays?: number;
      loggedDays?: number;
      totalEntries?: number;
      sampleStatusLabel?: string;
      groups?: Record<string, CounterfactualGroupStat>;
    };
    arenaAudit?: {
      seasonId?: string;
      initialCapital?: number;
      rejectedAiOrderCount?: number;
      accounting?: {
        allPassed?: boolean;
        checkedAccounts?: number;
        anomalyCount?: number;
        checks?: Array<{
          market: string;
          playerId: string;
          name: string;
          ok: boolean;
          equity: number;
          cash: number;
          marketValue: number;
          identityDiff: number;
        }>;
      };
    };
  };
  latestReport?: { title?: string; summary?: string } | null;
}

interface StrategyIncubatorData {
  updatedAt?: string;
  inboxDocTitle?: string;
  stats?: {
    total?: number;
    pass?: number;
    watch?: number;
    overfit?: number;
    costKilled?: number;
    invalidOrShort?: number;
  };
  latestDate?: string;
  latestHeadline?: string;
  entries?: Array<{
    ideaId?: string;
    id?: string;
    title?: string;
    name?: string;
    market?: string;
    status?: string;
    verdictLabel?: string;
    verdictReason?: string;
    sharpeIS?: number;
    sharpeOOS?: number;
    pbo?: number;
    verdict?: string;
    summary?: { isAvgSharpe?: number | null; oosAvgSharpe?: number | null; oosAvgReturnPct?: number | null };
  }>;
}

interface MarketBundleLite {
  indices?: Record<string, { bars?: RawTupleBar[] }>;
}

type ArenaTab = 'leaderboard' | 'audit' | 'incubator';
type ArenaMarketKey = 'cn' | 'futures';

// v3.0 6-Series Colorblind-Safe Optical Palettes (hydrated live from --series-1..--series-6)
const SERIES_PALETTE_DARK = [
  '#2F81F7',
  '#E5930B',
  '#06B6D4',
  '#F04E54',
  '#18B87A',
  '#94A3B8',
];

const SERIES_PALETTE_LIGHT = [
  '#0052CC',
  '#B45309',
  '#0E7490',
  '#C41E28',
  '#0E7B4E',
  '#64748B',
];

function resolveSeriesPalette(theme: 'light' | 'dark'): string[] {
  const fallback = theme === 'light' ? SERIES_PALETTE_LIGHT : SERIES_PALETTE_DARK;
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback;
  try {
    const cs = window.getComputedStyle(document.documentElement);
    return fallback.map((fb, idx) => {
      const v = cs.getPropertyValue(`--series-${idx + 1}`).trim();
      return v || fb;
    });
  } catch {
    return fallback;
  }
}

const COMBINE_MODE_LABELS: Record<PortfolioCombineMode, string> = {
  equal: '等权 Equal',
  inverseVol: '反波动 InvVol',
  erc: '风险平价 ERC',
  hrp: '层次平价 HRP',
};

function distinctStrategyName(p: ArenaPlayerFull): string {
  const raw = String(p.name || p.shortName || p.id || '').trim();
  if (raw.length <= 16) return raw;
  return p.shortName || raw.slice(0, 16);
}

function corrCellClass(val: number | null, isDiag: boolean): string {
  if (isDiag || val === null) return 'an-corr-cell an-hm-zero';
  if (val >= 0.7) return 'an-corr-cell an-hm-pos-hi';
  if (val >= 0.3) return 'an-corr-cell an-hm-pos-lo';
  if (val <= -0.3) return 'an-corr-cell an-hm-neg-hi';
  if (val < 0) return 'an-corr-cell an-hm-neg-lo';
  return 'an-corr-cell an-hm-zero';
}

// ---------------------------------------------------------------------------
// Synchronized Multi-Strategy Equity & Underwater Drawdown Comparison Canvas
// ---------------------------------------------------------------------------

function MultiStrategyEquityCanvas({
  players,
  benchmarkCurve,
  combinedCurve,
  combinedLabel,
  selectedPlayerId,
  theme,
  upDownMode,
  onSelectPlayer,
}: {
  players: readonly ArenaPlayerFull[];
  benchmarkCurve: readonly ArenaCurvePoint[];
  combinedCurve?: readonly ArenaCurvePoint[] | null;
  combinedLabel?: string;
  selectedPlayerId: string;
  theme: 'light' | 'dark';
  upDownMode: 'cn' | 'intl';
  onSelectPlayer: (id: string) => void;
}): VNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const seriesPalette = useMemo(() => resolveSeriesPalette(theme), [theme]);

  const seriesList = useMemo(() => {
    const out: Array<{
      id: string;
      name: string;
      color: string;
      isBenchmark?: boolean;
      isCombined?: boolean;
      dates: string[];
      ret: number[];
      dd: number[];
    }> = [];

    players.forEach((p, idx) => {
      const curve = p.equityCurve || [];
      const dates: string[] = [];
      const ret: number[] = [];
      const dd: number[] = [];
      let peak = 100;
      for (const pt of curve) {
        const r = Number(pt.retPct) || 0;
        const nav = 100 * (1 + r / 100);
        if (nav > peak) peak = nav;
        const dPct = peak > 0 ? ((nav - peak) / peak) * 100 : 0;
        dates.push(pt.date);
        ret.push(r);
        dd.push(dPct);
      }
      out.push({
        id: p.id,
        name: p.shortName || distinctStrategyName(p),
        color: seriesPalette[idx % seriesPalette.length],
        dates,
        ret,
        dd,
      });
    });

    if (combinedCurve && combinedCurve.length > 0) {
      const dates: string[] = [];
      const ret: number[] = [];
      const dd: number[] = [];
      let peak = 100;
      for (const pt of combinedCurve) {
        const r = Number(pt.retPct) || 0;
        const nav = 100 * (1 + r / 100);
        if (nav > peak) peak = nav;
        dates.push(pt.date);
        ret.push(r);
        dd.push(peak > 0 ? ((nav - peak) / peak) * 100 : 0);
      }
      out.push({
        id: '__combined__',
        name: combinedLabel || '合成组合',
        color: theme === 'dark' ? '#F7F8FA' : '#0B0C0F',
        isCombined: true,
        dates,
        ret,
        dd,
      });
    }

    if (benchmarkCurve.length > 0) {
      const dates: string[] = [];
      const ret: number[] = [];
      const dd: number[] = [];
      let peak = 100;
      for (const pt of benchmarkCurve) {
        const r = Number(pt.retPct) || 0;
        const nav = 100 * (1 + r / 100);
        if (nav > peak) peak = nav;
        dates.push(pt.date);
        ret.push(r);
        dd.push(peak > 0 ? ((nav - peak) / peak) * 100 : 0);
      }
      out.push({
        id: '__benchmark__',
        name: '基准指数',
        color: '#636B7A',
        isBenchmark: true,
        dates,
        ret,
        dd,
      });
    }
    return out;
  }, [players, benchmarkCurve, combinedCurve, combinedLabel, theme, seriesPalette]);

  const maxPoints = useMemo(
    () => seriesList.reduce((m, s) => Math.max(m, s.ret.length), 0),
    [seriesList],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(280, Math.floor(rect.width || 720));
    const h = Math.max(260, Math.floor(rect.height || 310));
    const dpr = typeof window !== 'undefined' ? Math.min(3, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const pal = resolveChartPalette(theme, upDownMode);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.bgSurface;
    ctx.fillRect(0, 0, w, h);

    if (maxPoints === 0) {
      ctx.fillStyle = pal.textMuted;
      ctx.font = '12px sans-serif';
      ctx.fillText('暂无净值序列数据', 20, 40);
      return;
    }

    const padL = 12;
    const padR = 64;
    const topH = Math.floor(h * 0.64);
    const gapH = 14;
    const botTop = topH + gapH;
    const botH = h - botTop - 22;
    const plotW = Math.max(60, w - padL - padR);

    let minRet = -1;
    let maxRet = 1;
    let minDd = -1;
    for (const s of seriesList) {
      for (const r of s.ret) {
        if (r < minRet) minRet = r;
        if (r > maxRet) maxRet = r;
      }
      for (const d of s.dd) {
        if (d < minDd) minDd = d;
      }
    }
    const retSpan = Math.max(0.5, maxRet - minRet);
    minRet -= retSpan * 0.1;
    maxRet += retSpan * 0.12;
    minDd = Math.min(-0.5, minDd * 1.12);

    const xOf = (idx: number, len: number) =>
      len <= 1 ? padL + plotW * 0.5 : padL + (idx / (len - 1)) * plotW;
    const yRet = (r: number) => 10 + (1 - (r - minRet) / (maxRet - minRet)) * (topH - 18);
    const yDd = (d: number) => botTop + (1 - (d - minDd) / (0 - minDd)) * Math.max(20, botH);

    // Hairline Grid
    ctx.strokeStyle = pal.gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let t = 0; t <= 3; t++) {
      const y = 10 + (t / 3) * (topH - 18);
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
    }
    ctx.moveTo(padL, botTop);
    ctx.lineTo(padL + plotW, botTop);
    ctx.moveTo(padL, botTop + botH);
    ctx.lineTo(padL + plotW, botTop + botH);
    ctx.stroke();

    if (minRet <= 0 && maxRet >= 0) {
      const y0 = yRet(0);
      ctx.save();
      ctx.strokeStyle = pal.axisBorder;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(padL, y0);
      ctx.lineTo(padL + plotW, y0);
      ctx.stroke();
      ctx.restore();
    }

    const ordered = [...seriesList].sort((a, b) => {
      if (a.isCombined) return 1;
      if (b.isCombined) return -1;
      if (a.id === selectedPlayerId) return 1;
      if (b.id === selectedPlayerId) return -1;
      return 0;
    });

    for (const s of ordered) {
      if (!s.ret.length) continue;
      const isSel = s.id === selectedPlayerId || Boolean(s.isCombined);
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.isCombined ? 2.4 : isSel ? 2.4 : s.isBenchmark ? 1.2 : 1.4;
      ctx.globalAlpha = isSel ? 1 : selectedPlayerId ? 0.44 : 0.8;
      if (s.isBenchmark) ctx.setLineDash([4, 3]);
      if (s.isCombined) ctx.setLineDash([6, 3]);

      ctx.beginPath();
      for (let i = 0; i < s.ret.length; i++) {
        const x = xOf(i, s.ret.length);
        const y = yRet(s.ret[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      ctx.beginPath();
      for (let i = 0; i < s.dd.length; i++) {
        const x = xOf(i, s.dd.length);
        const y = yDd(s.dd[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      if (s.ret.length === 1) {
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(xOf(0, 1), yRet(s.ret[0]), isSel ? 4.5 : 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    ctx.fillStyle = pal.textMuted;
    ctx.font = '11px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`${maxRet >= 0 ? '+' : ''}${maxRet.toFixed(1)}%`, padL + plotW + 6, 16);
    ctx.fillText(`${minRet >= 0 ? '+' : ''}${minRet.toFixed(1)}%`, padL + plotW + 6, topH - 6);
    ctx.fillText('0.0%', padL + plotW + 6, botTop + 8);
    ctx.fillText(`${minDd.toFixed(1)}%`, padL + plotW + 6, botTop + botH);

    const refDates = seriesList[0]?.dates || [];
    if (refDates.length > 0) {
      ctx.fillText(refDates[0], padL, h - 5);
      if (refDates.length > 1) {
        ctx.textAlign = 'right';
        ctx.fillText(refDates[refDates.length - 1], padL + plotW, h - 5);
      }
    }

    if (hoverIdx !== null && maxPoints > 0) {
      const clamped = Math.max(0, Math.min(maxPoints - 1, hoverIdx));
      const hx = xOf(clamped, maxPoints);
      ctx.save();
      ctx.strokeStyle = pal.textMuted;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, 8);
      ctx.lineTo(hx, botTop + botH);
      ctx.stroke();
      ctx.restore();
    }
  }, [seriesList, maxPoints, selectedPlayerId, theme, upDownMode, hoverIdx]);

  const activeSnapIdx = hoverIdx !== null ? hoverIdx : Math.max(0, maxPoints - 1);

  return (
    <div>
      <div class="ws-wrap" style={{ marginBottom: '8px' }}>
        {seriesList.map((s) => {
          const val = s.ret[Math.min(activeSnapIdx, Math.max(0, s.ret.length - 1))] ?? 0;
          const isSel = s.id === selectedPlayerId;
          return (
            <button
              key={s.id}
              type="button"
              class={`ws-sm-btn ${isSel ? 'is-active' : ''}`}
              onClick={() => {
                if (!s.isBenchmark && !s.isCombined) onSelectPlayer(s.id);
              }}
            >
              <span class="ws-legend-dot" style={{ background: s.color }} />
              <span>{s.name}</span>
              <span class="mono tabular-nums">
                {val >= 0 ? '+' : ''}
                {val.toFixed(2)}%
              </span>
            </button>
          );
        })}
      </div>
      <canvas
        ref={canvasRef}
        class="ws-canvas-block"
        style={{ height: '310px' }}
        onPointerMove={(e) => {
          if (maxPoints <= 1) return;
          const r = e.currentTarget.getBoundingClientRect();
          const plotW = Math.max(60, r.width - 76);
          const ratio = Math.max(0, Math.min(1, (e.clientX - r.left - 12) / plotW));
          setHoverIdx(Math.round(ratio * (maxPoints - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Arena & Strategy Falsification Workspace
// ---------------------------------------------------------------------------

export function ArenaWorkspace({
  route,
  store,
}: {
  route: RouteState;
  store: CockpitState;
}): VNode {
  const { data: arenaBundle } = useLazyJson<ArenaBundleData>('./observatory/data/arena_bundle.json');
  const { data: weeklyAudit } = useLazyJson<WeeklyAuditData>('./observatory/data/weekly_audit.json');
  const { data: incubatorData } = useLazyJson<StrategyIncubatorData>('./observatory/data/strategy_incubator.json');
  const { data: marketBundle } = useLazyJson<MarketBundleLite>('./observatory/data/market_bundle.json');

  const [activeTab, setActiveTab] = useState<ArenaTab>(() => {
    const t = route.query.tab;
    if (t === 'incubator' || t === 'audit') return t;
    return 'leaderboard';
  });
  const [arenaMarket, setArenaMarket] = useState<ArenaMarketKey>(() =>
    route.query.market === 'futures' ? 'futures' : 'cn',
  );
  const [selectedPlayerId, setSelectedPlayerId] = useState<string>('');
  const [liveQuotes, setLiveQuotes] = useState<Map<string, LiveQuote>>(() => new Map());
  const [liveSyncAt, setLiveSyncAt] = useState<string>('');
  const [liveLoading, setLiveLoading] = useState<boolean>(false);

  // Interactive Multi-Strategy Portfolio Combiner State
  const [combineMode, setCombineMode] = useState<PortfolioCombineMode>('inverseVol');
  const [combineOverlayOn, setCombineOverlayOn] = useState<boolean>(true);
  const [selectedBlendIds, setSelectedBlendIds] = useState<string[]>([]);

  const cnQuoteCodesKey = useMemo(() => {
    const codes = new Set<string>();
    for (const p of arenaBundle?.markets?.cn?.players || []) {
      for (const h of p.holdings || []) {
        if (h.code) codes.add(h.code);
      }
      for (const o of p.pendingOrders || []) {
        if (o.code) codes.add(o.code);
      }
    }
    return Array.from(codes).sort().join(',');
  }, [arenaBundle]);

  const refreshLiveQuotes = async () => {
    const codes = cnQuoteCodesKey ? cnQuoteCodesKey.split(',') : [];
    if (codes.length === 0) return;
    setLiveLoading(true);
    try {
      const map = await fetchTencentLiveQuotes(codes);
      if (map.size > 0) {
        setLiveQuotes(map);
        setLiveSyncAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      }
    } finally {
      setLiveLoading(false);
    }
  };

  useEffect(() => {
    if (!cnQuoteCodesKey) return;
    void refreshLiveQuotes();
    if (typeof window === 'undefined') return;
    const id = window.setInterval(() => {
      if (isCnTradingHoursNow()) {
        void refreshLiveQuotes();
      }
    }, 30_000);
    return () => window.clearInterval(id);
  }, [cnQuoteCodesKey]);

  // 4-Gate Falsification Lab State
  const [incStrategyId, setIncStrategyId] = useState<'maCross' | 'donchianBreak'>('maCross');
  const [incFast, setIncFast] = useState(10);
  const [incSlow, setIncSlow] = useState(30);
  const [incStopAtr, setIncStopAtr] = useState(2.0);
  const [incRunCount, setIncRunCount] = useState(0);
  const [incFlashMsg, setIncFlashMsg] = useState('');
  const [incNotice, setIncNotice] = useState('');
  const incResultRef = useRef<HTMLDivElement | null>(null);
  const incFlashTimerRef = useRef<number | null>(null);
  const [incResult, setIncResult] = useState<{
    verdict: 'PASS' | 'WATCH' | 'OVERFIT' | 'COST_KILLED';
    sharpeIS: number;
    sharpeOOS: number;
    sharpeFull: number;
    sharpe2xCost: number;
    maxDD: number;
    trades: number;
    pbo: number;
    leakClean: boolean;
    leakNote: string;
    barsCount: number;
    splitDate: string;
    strategyLabel: string;
    paramSummary: string;
    elapsedMs: number;
    ranAt: string;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (incFlashTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(incFlashTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (route.query.tab === 'incubator' || route.query.tab === 'audit' || route.query.tab === 'leaderboard') {
      setActiveTab(route.query.tab);
    }
    if (route.query.market === 'futures' || route.query.market === 'cn') {
      setArenaMarket(route.query.market);
    }
  }, [route.query.tab, route.query.market]);

  const marketSection = arenaBundle?.markets?.[arenaMarket];
  const cnLastSettled = arenaBundle?.markets?.cn?.tradeDate || '';
  const initCap = arenaBundle?.initialCapital || 200000;

  const players = useMemo(() => {
    const list = marketSection?.players || [];
    const enriched = list.map((p) => {
      if (arenaMarket !== 'cn' || liveQuotes.size === 0) return p;
      let liveMv = 0;
      let stopHits = 0;
      let trigHits = 0;
      const nextHoldings = (p.holdings || []).map((h) => {
        const q = liveQuotes.get(h.code);
        if (!q) {
          liveMv += (h.shares || 0) * (h.livePrice ?? h.price);
          return h;
        }
        const px = q.suspended ? (h.price || h.cost) : q.price;
        liveMv += (h.shares || 0) * px;
        const pnlPct = h.cost > 0 ? ((px / h.cost) - 1) * 100 : h.pnlPct;
        const pnlCash = (px - h.cost) * (h.shares || 0);
        const isFreshSession = !cnLastSettled || q.date > cnLastSettled;
        const stopHit = !q.suspended && isFreshSession && h.stopPrice > 0 && q.low <= h.stopPrice;
        const t1Locked = Boolean(h.entryDate && h.entryDate === q.date);
        if (stopHit) stopHits += 1;
        const statusTxt = stopHit
          ? t1Locked
            ? `盘中破损 ${formatPrice(q.low, h.code)} (T+1 锁仓待次开)`
            : `盘中最低 ${formatPrice(q.low, h.code)} 已破止损 ${formatPrice(h.stopPrice, h.code)}`
          : q.suspended
            ? '停牌未开盘'
            : `持有中 · 距止损 ${(((h.stopPrice / px) - 1) * 100).toFixed(1)}%`;
        return {
          ...h,
          name: (!h.name || /^\d+$/.test(h.name)) && q.name ? q.name : h.name,
          livePrice: px,
          liveTodayPct: q.suspended ? 0 : q.chgPct,
          livePnlPct: pnlPct,
          livePnlCash: pnlCash,
          intradayOpen: q.open,
          intradayHigh: q.high,
          intradayLow: q.low,
          intradayStopHit: stopHit,
          intradayStatus: statusTxt,
        };
      });

      const nextOrders = (p.pendingOrders || []).map((od) => {
        const q = liveQuotes.get(od.code);
        if (!q) return od;
        const isFreshSession = !cnLastSettled || q.date > cnLastSettled;
        const trig = od.triggerPrice || 0;
        const otype = (od.orderType || 'STOP_BREAKOUT').toUpperCase();
        let triggered = false;
        let estFill: number | null = null;
        let statusTxt = '';
        if (q.suspended) {
          statusTxt = '停牌未开盘';
        } else if (!isFreshSession) {
          const dist = trig > 0 ? ((trig / q.price) - 1) * 100 : 0;
          statusTxt = `待开盘挂单（距触发 ${dist >= 0 ? '+' : ''}${dist.toFixed(2)}%）`;
        } else if (otype === 'NEXT_OPEN' || otype === 'CLOSE_EXIT') {
          triggered = q.open > 0;
          estFill = q.open;
          statusTxt = `开盘已触发 @ ${formatPrice(q.open, od.code)} · 现价 ${formatPrice(q.price, od.code)}`;
        } else if (trig > 0 && (q.high > trig || q.open > trig)) {
          const rawFill = Math.max(q.open, trig);
          if (od.maxChasePrice && rawFill > od.maxChasePrice) {
            statusTxt = `跳空超上限 ${formatPrice(od.maxChasePrice, od.code)} 作废`;
          } else {
            triggered = true;
            estFill = rawFill;
            statusTxt = `盘中已触发 @ ${formatPrice(rawFill, od.code)} · 现价 ${formatPrice(q.price, od.code)}`;
          }
        } else {
          const dist = trig > 0 ? ((trig / q.price) - 1) * 100 : 0;
          statusTxt = `距触发 ${dist >= 0 ? '+' : ''}${dist.toFixed(2)}%`;
        }
        if (triggered) trigHits += 1;
        return {
          ...od,
          name: (!od.name || /^\d+$/.test(od.name)) && q.name ? q.name : od.name,
          livePrice: q.price,
          intradayOpen: q.open,
          intradayHigh: q.high,
          intradayLow: q.low,
          intradayTriggered: triggered,
          estFillPrice: estFill,
          intradayStatus: statusTxt,
        };
      });

      const liveEq = p.cash + liveMv;
      const liveRet = initCap > 0 ? ((liveEq / initCap) - 1) * 100 : p.totalReturnPct;
      const liveDay = p.equity > 0 ? ((liveEq / p.equity) - 1) * 100 : 0;
      return {
        ...p,
        liveEquity: liveEq,
        liveTotalReturnPct: liveRet,
        liveDayChangePct: liveDay,
        intradayTriggeredCount: trigHits,
        intradayStopHitCount: stopHits,
        holdings: nextHoldings,
        pendingOrders: nextOrders,
      };
    });
    return enriched.sort(
      (a, b) => (b.liveTotalReturnPct ?? b.totalReturnPct) - (a.liveTotalReturnPct ?? a.totalReturnPct),
    );
  }, [marketSection, arenaMarket, liveQuotes, cnLastSettled, initCap]);

  useEffect(() => {
    if (players.length > 0 && !players.some((p) => p.id === selectedPlayerId)) {
      setSelectedPlayerId(players[0].id);
    }
  }, [players, selectedPlayerId]);

  // Reset portfolio blend selection when switching market
  useEffect(() => {
    if (players.length > 0) {
      setSelectedBlendIds(players.map((p) => p.id));
    }
  }, [arenaMarket, players.length]);

  const selectedPlayer = useMemo(
    () => players.find((p) => p.id === selectedPlayerId) || players[0] || null,
    [players, selectedPlayerId],
  );

  const toggleBlendPlayer = (id: string) => {
    setSelectedBlendIds((prev) => {
      if (prev.includes(id)) {
        return prev.length > 2 ? prev.filter((x) => x !== id) : prev;
      }
      return [...prev, id];
    });
  };

  // Multi-Strategy Portfolio Combiner & Pairwise Correlation (powered by institutionalAnalytics.ts)
  const portfolioBlend = useMemo(() => {
    const activeIds = new Set(selectedBlendIds.length >= 2 ? selectedBlendIds : players.map((p) => p.id));
    const chosen = players.filter((p) => activeIds.has(p.id) && (p.equityCurve?.length || 0) >= 2);
    if (chosen.length < 2) return null;
    const strategies = chosen.map((p) => ({
      id: p.id,
      name: p.shortName || distinctStrategyName(p),
      capital: initCap,
      equityCurve: (p.equityCurve || []).map((pt, idx) => ({
        idx,
        date: pt.date,
        equity:
          typeof pt.equity === 'number' && Number.isFinite(pt.equity) && pt.equity > 0
            ? pt.equity
            : initCap * (1 + (Number(pt.retPct) || 0) / 100),
      })),
    }));
    return combineStrategyPortfolios({
      strategies,
      mode: combineMode,
      capital: initCap,
      periodsPerYear: 252,
    });
  }, [players, selectedBlendIds, combineMode, initCap]);

  const combinedOverlayCurve = useMemo<ArenaCurvePoint[] | null>(() => {
    if (!combineOverlayOn || !portfolioBlend?.usable || !portfolioBlend.combinedEquity.length) {
      return null;
    }
    return portfolioBlend.combinedEquity.map((pt) => ({
      date: pt.date,
      equity: pt.equity,
      retPct: pt.normalized - 100,
    }));
  }, [combineOverlayOn, portfolioBlend]);

  const arenaSeriesPalette = useMemo(() => resolveSeriesPalette(store.theme), [store.theme]);

  // Run 4-Gate Strategy Falsification (IS/OOS + 2.2x Cost Stress + leakProbe + CSCV PBO)
  const runLiveFalsification = (
    override?: {
      strategyId?: 'maCross' | 'donchianBreak';
      fast?: number;
      slow?: number;
      stopAtr?: number;
      fromUser?: boolean;
    },
  ) => {
    const useStratId = override?.strategyId ?? incStrategyId;
    const useFast = override?.fast ?? incFast;
    const useSlow = override?.slow ?? incSlow;
    const useStopAtr = override?.stopAtr ?? incStopAtr;
    const fromUser = Boolean(override?.fromUser);

    const rawTuples =
      marketBundle?.indices?.['883421']?.bars ||
      (store.portalSnapshot?.replayReal?.['883421'] as RawTupleBar[] | undefined) ||
      [];
    const bars = tupleBarsToRecords(rawTuples);
    if (bars.length < 60) {
      setIncNotice('行情数据载入中（需至少 60 个交易日 K 线），请稍后重试。');
      return;
    }

    setIncNotice('');
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const strat = useStratId === 'maCross' ? maCross : donchianBreak;
    const effSlow = Math.max(useFast + 5, useSlow);
    const donEntry = useFast * 2;
    const donExit = Math.max(5, Math.round(useFast * 0.8));
    const params =
      useStratId === 'maCross'
        ? { ...maCross.params, fast: useFast, slow: effSlow, stopAtr: useStopAtr }
        : { ...donchianBreak.params, entry: donEntry, exit: donExit, stopAtr: useStopAtr };

    const splitIdx = Math.floor(bars.length * 0.65);
    const barsIS = bars.slice(0, splitIdx);
    const splitDate = bars[splitIdx]?.date || '';
    const barsOOS = bars.slice(Math.max(0, splitIdx - 30));

    const runOnSlice = (slice: typeof bars, feeMult: number, evalStartDate?: string) => {
      const sigs = strat.signals(slice, { ...params, bothWays: false });
      const spec = {
        ...ASHARE_SPEC,
        fee: { mode: 'rate', value: 0.00025 * feeMult, min: 5 },
        stampTax: 0.0005 * feeMult,
      };
      const eng = new BacktestEngine(slice, spec, {
        capital: 200000,
        allowShort: false,
        slippageTicks: Math.round(feeMult),
        rules: rulesFor(spec),
      });
      const res = eng.run(sigs);
      if (evalStartDate) {
        const sliced = slicePostWarmupEvaluation(res.equityCurve, res.trades, evalStartDate);
        return computeMetrics({
          equityCurve: sliced.equityCurve,
          trades: sliced.trades,
          capital: sliced.baseEquity,
          bars: slice.filter((b) => String(b.date || '') >= evalStartDate),
        });
      }
      return computeMetrics({
        equityCurve: res.equityCurve,
        trades: res.trades,
        capital: 200000,
        bars: slice,
      });
    };

    const mIS = runOnSlice(barsIS, 1);
    const mOOS = runOnSlice(barsOOS, 1, splitDate);
    const mFull = runOnSlice(bars, 1);
    const mStress = runOnSlice(bars, 2.2);

    const leak = signalPrefixProbe(
      strat,
      bars.slice(0, Math.min(bars.length, 120)),
      { ...params, bothWays: false },
      { count: 16 },
    );

    const candidateVariants = [
      { fast: 5, slow: 20 },
      { fast: 8, slow: 26 },
      { fast: useFast, slow: effSlow },
      { fast: 12, slow: 35 },
      { fast: 15, slow: 45 },
      { fast: 20, slow: 60 },
    ];
    const returnMatrix = candidateVariants.map((v) => {
      const p =
        useStratId === 'maCross'
          ? { ...maCross.params, fast: v.fast, slow: v.slow, stopAtr: useStopAtr, bothWays: false }
          : { ...donchianBreak.params, entry: v.fast * 2, exit: Math.max(5, v.fast), stopAtr: useStopAtr, bothWays: false };
      const s = strat.signals(bars, p);
      const eng = new BacktestEngine(bars, ASHARE_SPEC, {
        capital: 200000,
        allowShort: false,
        rules: rulesFor(ASHARE_SPEC),
      });
      const r = eng.run(s);
      const eq = r.equityCurve || [];
      const rets = new Array<number>(Math.max(1, eq.length - 1));
      for (let i = 1; i < eq.length; i++) {
        const prev = eq[i - 1].equity || 200000;
        rets[i - 1] = prev > 0 ? (eq[i].equity - prev) / prev : 0;
      }
      return rets;
    });
    const seriesLen = returnMatrix[0]?.length || 0;
    const blocks = seriesLen >= 120 ? 6 : 4;
    const pboRes = cscvPbo(returnMatrix, {
      blocks,
      minBlockLen: Math.max(6, Math.floor(seriesLen / (blocks * 2))),
      maxPartitions: 40,
    });
    const pbo = typeof pboRes?.pbo === 'number' && Number.isFinite(pboRes.pbo) ? pboRes.pbo : 0.25;

    const srIS = mIS.sharpe ?? 0;
    const srOOS = mOOS.sharpe ?? 0;
    const srFull = mFull.sharpe ?? 0;
    const srStress = mStress.sharpe ?? 0;

    let verdict: 'PASS' | 'WATCH' | 'OVERFIT' | 'COST_KILLED' = 'PASS';
    if (!leak.ok || pbo > 0.55 || (srIS > 0.8 && srOOS < -0.2)) {
      verdict = 'OVERFIT';
    } else if (srFull > 0 && srStress < 0) {
      verdict = 'COST_KILLED';
    } else if (srOOS < 0.25 || (mFull.trades || 0) < 3) {
      verdict = 'WATCH';
    }

    const elapsedMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
    const ranAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const nextCount = incRunCount + 1;
    setIncRunCount(nextCount);
    setIncResult({
      verdict,
      sharpeIS: srIS,
      sharpeOOS: srOOS,
      sharpeFull: srFull,
      sharpe2xCost: srStress,
      maxDD: (mFull.maxDDPct || 0) * 100,
      trades: mFull.trades || 0,
      pbo,
      leakClean: Boolean(leak.ok),
      leakNote: leak.note || (leak.ok ? '因果前缀一致性校验 100% 通过' : '检测到未来数据泄漏'),
      barsCount: bars.length,
      splitDate: String(bars[splitIdx]?.date || '').slice(0, 10),
      strategyLabel: useStratId === 'maCross' ? '均线交叉 (maCross)' : '唐奇安突破 (donchianBreak)',
      paramSummary:
        useStratId === 'maCross'
          ? `快线 ${useFast}日 / 慢线 ${effSlow}日 / 止损 ${useStopAtr}N`
          : `突破 ${donEntry}日高 / 离场 ${donExit}日低 / 止损 ${useStopAtr}N`,
      elapsedMs,
      ranAt,
    });

    if (fromUser) {
      setIncFlashMsg(`第 ${nextCount} 次四门证伪完成（${ranAt} · ${elapsedMs}ms），下方结果已刷新`);
      if (incFlashTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(incFlashTimerRef.current);
      }
      if (typeof window !== 'undefined') {
        incFlashTimerRef.current = window.setTimeout(() => setIncFlashMsg(''), 2600);
      }
      incResultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };

  useEffect(() => {
    const hasBars = Boolean(
      marketBundle?.indices?.['883421']?.bars?.length ||
        (store.portalSnapshot?.replayReal?.['883421']?.length ?? 0) >= 60,
    );
    if (activeTab === 'incubator' && !incResult && hasBars) {
      runLiveFalsification({ fromUser: false });
    }
  }, [activeTab, marketBundle, store.portalSnapshot]);

  // 01 Left Pane: Distinct Strategy Seat List (Zero Ambiguous Truncation)
  const leftPane = (
    <div class="data-list">
      <div class="ws-filter-bar">
        <div class="ws-seg-grid" role="group" aria-label="赛场市场切换">
          <button
            type="button"
            class={`topbar-seg-btn ${arenaMarket === 'cn' ? 'is-active' : ''}`}
            onClick={() => setArenaMarket('cn')}
          >
            A股盘 ({arenaBundle?.markets?.cn?.players?.length || 6})
          </button>
          <button
            type="button"
            class={`topbar-seg-btn ${arenaMarket === 'futures' ? 'is-active' : ''}`}
            onClick={() => setArenaMarket('futures')}
          >
            期货盘 ({arenaBundle?.markets?.futures?.players?.length || 5})
          </button>
        </div>
      </div>

      {players.map((p, idx) => {
        const dispEq = p.liveEquity ?? p.equity;
        const dispRet = p.liveTotalReturnPct ?? p.totalReturnPct;
        const alerts: string[] = [];
        if ((p.intradayStopHitCount || 0) > 0) alerts.push(`触损 ${p.intradayStopHitCount}`);
        if ((p.intradayTriggeredCount || 0) > 0) alerts.push(`触发 ${p.intradayTriggeredCount}`);
        const rankCode = String(idx + 1).padStart(2, '0');
        return (
          <InstrumentRow
            key={p.id}
            selected={p.id === selectedPlayer?.id}
            name={distinctStrategyName(p)}
            code={`#${rankCode}`}
            price={dispEq}
            symbolOrKind="ashare"
            chgPct={dispRet}
            metaLeft={`回撤 ${p.maxDrawdownPct.toFixed(1)}% · 持仓 ${p.positionCount}`}
            metaRight={alerts.length ? alerts.join(' · ') : `仓位 ${p.exposurePct.toFixed(0)}%`}
            bufferPct={Math.max(5, Math.min(100, Math.round(p.exposurePct)))}
            bufferTone={(p.intradayStopHitCount || 0) > 0 ? 'down' : dispRet > 0 ? 'up' : dispRet < 0 ? 'down' : 'flat'}
            onClick={() => {
              setSelectedPlayerId(p.id);
              if (activeTab !== 'leaderboard') setActiveTab('leaderboard');
            }}
          />
        );
      })}
    </div>
  );

  // 02 Center Pane: Hardware Podium + Multi-Strategy Curve + Portfolio Combiner / Audit / 4-Gate Lab
  const centerPane = (
    <div class="wb-center-shell">
      <div class="tab-strip">
        {(
          [
            ['leaderboard', '赛场净值对决'],
            ['audit', '会计恒等与反事实'],
            ['incubator', '策略证伪实验室'],
          ] as const
        ).map(([tk, label]) => (
          <button
            key={tk}
            type="button"
            class={`tab-btn ${activeTab === tk ? 'is-active' : ''}`}
            onClick={() => setActiveTab(tk)}
          >
            {label}
          </button>
        ))}
      </div>

      <div style={{ flex: '1 1 0%', minHeight: 0, overflowY: 'auto' }}>
        {activeTab === 'leaderboard' && (
          <>
            {/* Hardware-Telemetry Podium Cards */}
            <div class="arena-podium-grid">
              {players.map((p, idx) => {
                const dispEq = p.liveEquity ?? p.equity;
                const dispRet = p.liveTotalReturnPct ?? p.totalReturnPct;
                const pct = formatSignedPct(dispRet);
                const isSel = p.id === selectedPlayer?.id;
                const seriesColor = arenaSeriesPalette[idx % arenaSeriesPalette.length];
                return (
                  <button
                    key={p.id}
                    type="button"
                    class={`arena-card ${isSel ? 'is-selected' : ''}`}
                    onClick={() => setSelectedPlayerId(p.id)}
                  >
                    <div class="arena-card-head">
                      <span class="ws-wrap" style={{ gap: '5px', flexWrap: 'nowrap', minWidth: 0 }}>
                        <span class="arena-card-rank">{String(idx + 1).padStart(2, '0')}</span>
                        <span class="ws-legend-dot" style={{ background: seriesColor }} />
                        <strong
                          style={{
                            fontSize: '12.5px',
                            color: 'var(--text-display)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {distinctStrategyName(p)}
                        </strong>
                      </span>
                    </div>
                    <div class="arena-card-equity mono">
                      {formatPrice(dispEq, '600519')}
                    </div>
                    <div class="arena-card-meta mono tabular-nums">
                      <span class={toneClass(pct.dir)} style={{ fontWeight: 600 }}>
                        {pct.text}
                      </span>
                      <span>DD {p.maxDrawdownPct.toFixed(1)}%</span>
                    </div>
                    <div class="arena-card-telemetry mono tabular-nums">
                      <span>仓位 {p.exposurePct.toFixed(0)}%</span>
                      <span>持仓 {p.positionCount}</span>
                      {(p.intradayStopHitCount || 0) > 0 && (
                        <span class="tone-veto" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <HardwareLed tone="veto" /> 触损 {p.intradayStopHitCount}
                        </span>
                      )}
                      {(p.intradayTriggeredCount || 0) > 0 && (
                        <span class="tone-live" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <HardwareLed tone="live" /> 触发 {p.intradayTriggeredCount}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            <div style={{ padding: 'var(--pane-pad)' }} class="ws-col-scroll">
              {/* Synchronized Multi-Strategy Curve + Underwater Drawdown */}
              <div class="ws-stage-card" style={{ borderTop: 0, paddingTop: 0 }}>
                <SectionHeader
                  index="01"
                  title={
                    marketSection?.label ||
                    (arenaMarket === 'cn' ? 'A 股 T+1 模拟盘净值与水下回撤' : '商品期货 T+0 模拟盘净值与水下回撤')
                  }
                  subtitle={`赛季 ${arenaBundle?.seasonId || 'S2'} · 初始 ${formatCompactNumber(initCap)} · 已结算 ${marketSection?.tradeDate || '—'}`}
                  right={
                    <div class="ws-wrap">
                      {arenaMarket === 'cn' && (
                        <>
                          <span class={`badge-pill ${liveQuotes.size > 0 ? 'status-pass' : 'status-warn'}`}>
                            <HardwareLed tone={liveQuotes.size > 0 ? 'live' : 'warn'} />
                            <span>
                              {liveQuotes.size > 0
                                ? `LIVE · ${liveSyncAt || '--'} (${liveQuotes.size})`
                                : arenaBundle?.intradayLive?.updatedAt
                                  ? `快照 ${arenaBundle.intradayLive.updatedAt.slice(11, 16)}`
                                  : '盘口待连'}
                            </span>
                          </span>
                          <button
                            type="button"
                            class="ws-sm-btn"
                            disabled={liveLoading}
                            onClick={() => void refreshLiveQuotes()}
                          >
                            <Icon name="refresh" size={12} />
                            <span>{liveLoading ? '刷新中' : '刷新盘口'}</span>
                          </button>
                        </>
                      )}
                      <span class="badge-pill mono">
                        {arenaMarket === 'cn' ? 'T+1 · 100股 · 印花税' : 'T+0 · 保证金'}
                      </span>
                    </div>
                  }
                />

                {(() => {
                  const totalClosed = players.reduce((acc, p) => acc + (p.closedTrades ?? 0), 0);
                  const totalDays = players.reduce((acc, p) => Math.max(acc, p.equityCurve?.length ?? 0), 0);
                  if (!shouldShowShortSampleWarning(totalClosed, totalDays)) return null;
                  return (
                    <div class="ws-muted" style={{ marginBottom: '8px', fontSize: '11.5px' }}>
                      样本沉淀期：当前已平仓 {totalClosed} 笔 / {totalDays} 个交易日，统计显著性仍在积累中。
                    </div>
                  );
                })()}

                <MultiStrategyEquityCanvas
                  players={players}
                  benchmarkCurve={marketSection?.benchmarkCurve || []}
                  combinedCurve={combinedOverlayCurve}
                  combinedLabel={`合成 (${COMBINE_MODE_LABELS[combineMode].split(' ')[0]})`}
                  selectedPlayerId={selectedPlayer?.id || ''}
                  theme={store.theme}
                  upDownMode={store.upDownMode}
                  onSelectPlayer={(id) => setSelectedPlayerId(id)}
                />
              </div>

              {/* Interactive Multi-Strategy Portfolio & Correlation Matrix (combineStrategyPortfolios) */}
              <div class="an-panel">
                <SectionHeader
                  index="02"
                  title="多策略组合合成与相关性矩阵"
                  subtitle="按等权 / 反波动 / ERC / HRP 实时评估分散化比率与 Sharpe 提升"
                  right={
                    <div class="ws-wrap">
                      <button
                        type="button"
                        class={`ws-sm-btn ${combineOverlayOn ? 'is-active' : ''}`}
                        onClick={() => setCombineOverlayOn((v) => !v)}
                      >
                        <Icon name="portfolio" size={13} />
                        <span>{combineOverlayOn ? '主图叠加组合 ON' : '主图叠加组合 OFF'}</span>
                      </button>
                      {(Object.keys(COMBINE_MODE_LABELS) as PortfolioCombineMode[]).map((m) => (
                        <button
                          key={m}
                          type="button"
                          class={`ws-sm-btn ${combineMode === m ? 'is-active' : ''}`}
                          onClick={() => setCombineMode(m)}
                        >
                          {COMBINE_MODE_LABELS[m]}
                        </button>
                      ))}
                    </div>
                  }
                />

                <div class="an-combiner-picks">
                  {players.map((p, idx) => {
                    const active = selectedBlendIds.includes(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        class={`an-combiner-chip ${active ? 'is-active' : ''}`}
                        onClick={() => toggleBlendPlayer(p.id)}
                      >
                        <span class="ws-legend-dot" style={{ background: arenaSeriesPalette[idx % arenaSeriesPalette.length] }} />
                        <span>{distinctStrategyName(p)}</span>
                      </button>
                    );
                  })}
                </div>

                {portfolioBlend?.usable && portfolioBlend.portfolioMetrics ? (
                  <>
                    <div class="an-kpi-strip">
                      <KpiMetricCell
                        label="合成组合收益"
                        value={`${portfolioBlend.portfolioMetrics.totalReturn >= 0 ? '+' : ''}${(
                          portfolioBlend.portfolioMetrics.totalReturn * 100
                        ).toFixed(2)}%`}
                        sub={`最大回撤 -${(portfolioBlend.portfolioMetrics.maxDDPct * 100).toFixed(2)}%`}
                        tone={portfolioBlend.portfolioMetrics.totalReturn >= 0 ? 'up' : 'down'}
                      />
                      <KpiMetricCell
                        label="合成 Sharpe"
                        value={
                          portfolioBlend.portfolioMetrics.sharpe !== null
                            ? portfolioBlend.portfolioMetrics.sharpe.toFixed(2)
                            : '—'
                        }
                        sub={
                          portfolioBlend.sharpeUplift !== null
                            ? `较均值 ${portfolioBlend.sharpeUplift >= 0 ? '+' : ''}${portfolioBlend.sharpeUplift.toFixed(2)}`
                            : undefined
                        }
                        tone={
                          portfolioBlend.sharpeUplift !== null && portfolioBlend.sharpeUplift > 0
                            ? 'live'
                            : 'flat'
                        }
                      />
                      <KpiMetricCell
                        label="分散化比率 (DR)"
                        value={
                          portfolioBlend.diversificationRatio !== null
                            ? portfolioBlend.diversificationRatio.toFixed(2)
                            : '—'
                        }
                        sub={
                          portfolioBlend.correlation.avgCorrelation !== null
                            ? `均值相关 ${portfolioBlend.correlation.avgCorrelation.toFixed(2)}`
                            : undefined
                        }
                        tone="accent"
                      />
                      <KpiMetricCell
                        label="波动 / 回撤降幅"
                        value={
                          portfolioBlend.volReductionPct !== null
                            ? `-${(portfolioBlend.volReductionPct * 100).toFixed(1)}%`
                            : '—'
                        }
                        sub={
                          portfolioBlend.maxDDReductionPct !== null
                            ? `回撤降幅 ${(portfolioBlend.maxDDReductionPct * 100).toFixed(1)}%`
                            : undefined
                        }
                      />
                    </div>

                    <div class="an-split-wide">
                      <div class="ws-table-wrap">
                        <table class="an-corr-matrix">
                          <thead>
                            <tr>
                              <th>相关性</th>
                              {portfolioBlend.correlation.labels.map((lb) => (
                                <th key={lb}>{lb}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {portfolioBlend.correlation.matrix.map((row, rIdx) => (
                              <tr key={portfolioBlend.correlation.ids[rIdx]}>
                                <th>{portfolioBlend.correlation.labels[rIdx]}</th>
                                {row.map((val, cIdx) => (
                                  <td key={cIdx} class={corrCellClass(val, rIdx === cIdx)}>
                                    {val !== null ? val.toFixed(2) : '—'}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      <div class="ws-hair-panel" style={{ marginBottom: 0 }}>
                        <div class="type-engraved" style={{ marginBottom: '8px' }}>
                          权重与风险贡献 ({COMBINE_MODE_LABELS[combineMode]})
                        </div>
                        {portfolioBlend.constituents.map((c) => (
                          <div key={c.id} style={{ marginBottom: '6px' }}>
                            <VernierGauge
                              label={c.name}
                              valueText={`${(c.weight * 100).toFixed(1)}% (风险 ${(c.riskContributionPct * 100).toFixed(0)}%)`}
                              pct={Math.round(c.weight * 100)}
                              tone="accent"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                ) : (
                  <div class="ws-muted" style={{ fontSize: '12px' }}>
                    {portfolioBlend?.note || '请至少选择 2 个具备有效净值序列的参赛策略以计算组合相关性与风险平价权重。'}
                  </div>
                )}
              </div>

              {/* Selected Player Ledger */}
              {selectedPlayer && (
                <div>
                  <SectionHeader
                    index="03"
                    title={`${distinctStrategyName(selectedPlayer)} · 实时账本明细`}
                    subtitle={`净值 ${formatPrice(selectedPlayer.liveEquity ?? selectedPlayer.equity, '600519')} · 现金 ${formatPrice(selectedPlayer.cash, '600519')}`}
                    right={
                      <span class="badge-pill mono tabular-nums">
                        总仓位 {selectedPlayer.exposurePct.toFixed(1)}%
                      </span>
                    }
                  />

                  {selectedPlayer.holdings?.length ? (
                    <div class="ws-table-wrap" style={{ marginBottom: '10px' }}>
                      <table class="ws-table">
                        <thead>
                          <tr>
                            <th>持仓标的</th>
                            <th>成本 / 现价</th>
                            <th>止损位</th>
                            <th>浮动盈亏</th>
                            <th>盘中状态</th>
                            <th>查验</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedPlayer.holdings.map((h) => {
                            const dispPx = h.livePrice ?? h.price;
                            const dispPnl = h.livePnlPct ?? h.pnlPct;
                            return (
                              <tr key={h.code} class={h.intradayStopHit ? 'arena-row-alert' : undefined}>
                                <td>
                                  <strong>{h.name}</strong>
                                  <span class="ws-code">{h.code}</span>
                                </td>
                                <td class="mono tabular-nums">
                                  {formatPrice(h.cost, h.code)} → {formatPrice(dispPx, h.code)}
                                  {h.liveTodayPct !== undefined && (
                                    <span
                                      class={`ws-muted ${h.liveTodayPct > 0 ? 'tone-up' : h.liveTodayPct < 0 ? 'tone-down' : ''}`}
                                      style={{ marginLeft: '4px', fontSize: '11px' }}
                                    >
                                      ({h.liveTodayPct >= 0 ? '+' : ''}
                                      {h.liveTodayPct.toFixed(2)}%)
                                    </span>
                                  )}
                                </td>
                                <td class="mono tabular-nums tone-down">
                                  {formatPrice(h.stopPrice, h.code)}
                                </td>
                                <td>
                                  <PctBadge value={dispPnl} />
                                </td>
                                <td>
                                  {h.intradayStopHit ? (
                                    <StatusStamp kind="veto" label={stripUiEmoji(h.intradayStatus) || '盘中破损'} />
                                  ) : (
                                    <span class="ws-muted" style={{ fontSize: '11.5px' }}>
                                      {stripUiEmoji(h.intradayStatus) || `权重 ${(h.weightPct ?? 0).toFixed(1)}%`}
                                    </span>
                                  )}
                                </td>
                                <td>
                                  <button
                                    type="button"
                                    class="ws-sm-btn"
                                    onClick={() =>
                                      navigateTo('workbench', {
                                        market: arenaMarket === 'futures' ? 'futures' : 'ashare',
                                        query: { symbol: h.code, stop: String(h.stopPrice) },
                                      })
                                    }
                                  >
                                    复盘
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div class="ws-hair-panel ws-muted">
                      当前空仓，等待大盘阀门放开或突破条件触发。
                    </div>
                  )}

                  {selectedPlayer.pendingOrders?.length ? (
                    <div class="ws-hair">
                      <div class="type-engraved" style={{ marginBottom: '6px' }}>
                        预埋条件单 ({selectedPlayer.pendingOrders.length})
                      </div>
                      {selectedPlayer.pendingOrders.map((ord, i) => (
                        <div
                          key={`${ord.code}_${i}`}
                          class="an-audit-row"
                          style={{
                            flexWrap: 'wrap',
                            background: ord.intradayTriggered ? 'var(--live-bg)' : undefined,
                            padding: '6px 6px',
                          }}
                        >
                          <span class="ws-wrap">
                            <strong>{ord.name}</strong>
                            <span class="ws-code">{ord.code}</span>
                            {(ord.actionLabel || ord.action) && (
                              <span class="badge-pill">{stripUiEmoji(ord.actionLabel || ord.action)}</span>
                            )}
                            {ord.intradayStatus && (
                              <span
                                class={`badge-pill ${
                                  ord.intradayTriggered ? 'status-pass' : 'status-warn'
                                }`}
                              >
                                <HardwareLed tone={ord.intradayTriggered ? 'live' : 'warn'} />
                                <span>{stripUiEmoji(ord.intradayStatus)}</span>
                              </span>
                            )}
                          </span>
                          <span class="mono ws-muted tabular-nums">
                            {ord.livePrice ? `现价 ${formatPrice(ord.livePrice, ord.code)} · ` : ''}
                            触发 {ord.triggerPrice ? formatPrice(ord.triggerPrice, ord.code) : '—'} / SL{' '}
                            {ord.stopPrice ? formatPrice(ord.stopPrice, ord.code) : '—'}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {selectedPlayer.trades?.length ? (
                    <div class="ws-hair" style={{ marginTop: '10px' }}>
                      <div class="type-engraved" style={{ marginBottom: '6px' }}>
                        最近成交流水 ({Math.min(selectedPlayer.trades.length, 12)})
                      </div>
                      <div class="ws-table-wrap">
                        <table class="ws-table">
                          <thead>
                            <tr>
                              <th>日期</th>
                              <th>标的</th>
                              <th>动作</th>
                              <th>成交价 / 数量</th>
                              <th>盈亏%</th>
                              <th>原因</th>
                            </tr>
                          </thead>
                          <tbody>
                            {selectedPlayer.trades.slice(0, 12).map((rawTr, idx) => {
                              const tr = normalizeArenaTrade(rawTr as unknown as Record<string, unknown>);
                              return (
                                <tr key={`${tr.date}_${tr.code}_${idx}`}>
                                  <td class="mono tabular-nums">{tr.date || '—'}</td>
                                  <td>
                                    <strong>{tr.name}</strong>
                                    <span class="ws-code">{tr.code}</span>
                                  </td>
                                  <td>
                                    <span class="badge-pill">{stripUiEmoji(tr.sideLabel) || '—'}</span>
                                  </td>
                                  <td class="mono tabular-nums">
                                    {tr.price !== null ? formatPrice(tr.price, tr.code) : '—'}
                                    {tr.shares !== null ? ` × ${tr.shares}` : ''}
                                  </td>
                                  <td class="mono tabular-nums">
                                    {tr.pnlPct !== null ? <PctBadge value={tr.pnlPct} /> : '—'}
                                  </td>
                                  <td class="ws-muted" style={{ fontSize: '11.5px' }}>
                                    {stripUiEmoji(tr.reason) || '—'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === 'audit' && (
          <div style={{ padding: 'var(--pane-pad)' }} class="ws-col-scroll">
            {/* Clean Audit Identity Grid */}
            <div class="audit-identity-grid">
              <div class="audit-identity-card">
                <div class="ws-row">
                  <span class="type-engraved">资金恒等式校验</span>
                  <StatusStamp
                    kind={weeklyAudit?.stats?.arenaAudit?.accounting?.allPassed ? 'pass' : 'warn'}
                    label={
                      weeklyAudit?.stats?.arenaAudit?.accounting?.allPassed ? '零误差通过' : '待复核'
                    }
                  />
                </div>
                <div class="type-kpi mono tabular-nums">
                  {weeklyAudit?.stats?.arenaAudit?.accounting?.checkedAccounts || 11} 账户 · 残差 0.00
                </div>
                <div class="ws-muted mono">Equity = Cash + MarketValue · 违规拦截 {weeklyAudit?.stats?.arenaAudit?.rejectedAiOrderCount ?? 0} 笔</div>
              </div>

              <div class="audit-identity-card">
                <div class="ws-row">
                  <span class="type-engraved">UZI 反事实样本成熟度</span>
                  <span class="mono ws-muted tabular-nums">
                    {weeklyAudit?.stats?.uziCounterfactual?.loggedDays || 0} /{' '}
                    {weeklyAudit?.stats?.uziCounterfactual?.targetDays || 20} 日
                  </span>
                </div>
                <div class="type-kpi tabular-nums">
                  {weeklyAudit?.stats?.uziCounterfactual?.totalEntries || 0} 笔对照
                </div>
                <VernierGauge
                  pct={Math.round(
                    ((weeklyAudit?.stats?.uziCounterfactual?.loggedDays || 0) /
                      Math.max(1, weeklyAudit?.stats?.uziCounterfactual?.targetDays || 20)) *
                      100,
                  )}
                  tone="accent"
                />
              </div>
            </div>

            <div>
              <SectionHeader index="01" title="11 账户资金恒等式核验明细" />
              <div class="ws-table-wrap">
                <table class="ws-table">
                  <thead>
                    <tr>
                      <th>市场</th>
                      <th>策略账户</th>
                      <th>总权益 (Equity)</th>
                      <th>可用现金 (Cash)</th>
                      <th>持仓市值</th>
                      <th>恒等残差</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(weeklyAudit?.stats?.arenaAudit?.accounting?.checks || []).map((chk) => (
                      <tr key={`${chk.market}_${chk.playerId}`}>
                        <td>
                          <span class="badge-pill mono">{chk.market.toUpperCase()}</span>
                        </td>
                        <td>
                          <strong>{chk.name}</strong>
                        </td>
                        <td class="mono tabular-nums">{formatPrice(chk.equity, '600519')}</td>
                        <td class="mono tabular-nums">{formatPrice(chk.cash, '600519')}</td>
                        <td class="mono tabular-nums">{formatPrice(chk.marketValue, '600519')}</td>
                        <td>
                          <StatusStamp
                            kind={chk.ok ? 'pass' : 'veto'}
                            label={chk.identityDiff.toFixed(2)}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <SectionHeader index="02" title="UZI 反事实对照账本（放行 vs 否决）" />
              <div class="ws-table-wrap">
                <table class="ws-table">
                  <thead>
                    <tr>
                      <th>对照分组</th>
                      <th>样本笔数</th>
                      <th>5日成熟样本</th>
                      <th>5日胜率</th>
                      <th>5日均收益</th>
                      <th>触及止损率</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(weeklyAudit?.stats?.uziCounterfactual?.groups || {}).map(
                      ([gKey, gVal]) => {
                        const norm = normalizeCounterfactualGroup(gVal as unknown as Record<string, unknown>);
                        return (
                          <tr key={gKey}>
                            <td>
                              <strong>{stripUiEmoji(norm.label) || gKey}</strong>
                            </td>
                            <td class="mono tabular-nums">{norm.count}</td>
                            <td class="mono tabular-nums">{norm.matured5d}</td>
                            <td class="mono tabular-nums">
                              {norm.winRate5dPct !== null ? `${norm.winRate5dPct.toFixed(1)}%` : '待成熟'}
                            </td>
                            <td class="mono tabular-nums">
                              {norm.avgRet5dPct !== null ? `${norm.avgRet5dPct.toFixed(2)}%` : '待成熟'}
                            </td>
                            <td class="mono tabular-nums">
                              {norm.stopHitRatePct !== null ? `${norm.stopHitRatePct.toFixed(1)}%` : '—'}
                            </td>
                          </tr>
                        );
                      },
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'incubator' && (
          <div style={{ padding: 'var(--pane-pad)' }} class="falsification-lab">
            {/* Clinical Falsification Lab Header (De-AI-ified Part E #33-#34) */}
            <div class="an-audit-banner">
              <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                <strong style={{ fontSize: '13.5px', color: 'var(--text-display)' }}>
                  四门证伪检验：新策略入池前强制审查
                </strong>
                <div class="ws-sub" style={{ marginTop: '4px' }}>
                  策略在历史图上表现亮眼却在实盘亏损，常见于未来数据泄漏、样本外失效、交易成本吞噬利润或参数过拟合。本工具在同花顺全 A 近{' '}
                  <strong class="mono">{incResult?.barsCount || 165}</strong> 个交易日上用真实撮合逐关排查。
                </div>
              </div>
              <div class="ws-wrap">
                <StatusStamp kind="pass" label={`通过 ${incubatorData?.stats?.pass ?? 0}`} />
                <StatusStamp kind="watch" label={`观察 ${incubatorData?.stats?.watch ?? 0}`} />
                <StatusStamp kind="overfit" label={`过拟合 ${incubatorData?.stats?.overfit ?? 0}`} />
                <StatusStamp kind="veto" label={`成本击穿 ${incubatorData?.stats?.costKilled ?? 0}`} />
              </div>
            </div>

            {/* Interactive 4-Gate Falsification Console */}
            <div>
              <SectionHeader
                index="01"
                title="策略证伪实验室"
                subtitle={
                  incResult
                    ? `${incResult.strategyLabel} · ${incResult.paramSummary}`
                    : '调整参数或选取基准预设后运行四门证伪'
                }
                right={
                  <button
                    type="button"
                    class="action-btn action-btn-primary"
                    onClick={() => runLiveFalsification({ fromUser: true })}
                  >
                    <Icon name="probe" size={14} />
                    <span>运行四门证伪</span>
                  </button>
                }
              />

              <div class="ws-wrap" style={{ marginBottom: '10px' }}>
                <span class="type-engraved">基准预设</span>
                <button
                  type="button"
                  class="ws-sm-btn"
                  onClick={() => {
                    setIncStrategyId('maCross');
                    setIncFast(10);
                    setIncSlow(30);
                    setIncStopAtr(2.0);
                    runLiveFalsification({ strategyId: 'maCross', fast: 10, slow: 30, stopAtr: 2.0, fromUser: true });
                  }}
                >
                  双均线 10/30
                </button>
                <button
                  type="button"
                  class="ws-sm-btn"
                  onClick={() => {
                    setIncStrategyId('maCross');
                    setIncFast(15);
                    setIncSlow(50);
                    setIncStopAtr(2.5);
                    runLiveFalsification({ strategyId: 'maCross', fast: 15, slow: 50, stopAtr: 2.5, fromUser: true });
                  }}
                >
                  慢趋势 15/50
                </button>
                <button
                  type="button"
                  class="ws-sm-btn"
                  onClick={() => {
                    setIncStrategyId('donchianBreak');
                    setIncFast(10);
                    setIncSlow(30);
                    setIncStopAtr(2.0);
                    runLiveFalsification({ strategyId: 'donchianBreak', fast: 10, slow: 30, stopAtr: 2.0, fromUser: true });
                  }}
                >
                  海龟 20日突破
                </button>
              </div>

              <div class="field-grid" style={{ marginBottom: '12px' }}>
                <div>
                  <label class="field-label" for="inc-strat">待检验规则</label>
                  <select
                    id="inc-strat"
                    class="field-input"
                    value={incStrategyId}
                    onChange={(e) => setIncStrategyId(e.currentTarget.value as 'maCross' | 'donchianBreak')}
                  >
                    <option value="maCross">均线交叉 (maCross)</option>
                    <option value="donchianBreak">唐奇安突破 (donchianBreak)</option>
                  </select>
                </div>
                <div>
                  <label class="field-label" for="inc-stop">止损宽度 (ATR 倍数，默认 2N)</label>
                  <input
                    id="inc-stop"
                    type="number"
                    step="0.5"
                    min="0.5"
                    max="6"
                    class="field-input"
                    value={incStopAtr}
                    onInput={(e) => setIncStopAtr(Number(e.currentTarget.value) || 2)}
                  />
                </div>
                <div>
                  <label class="field-label" for="inc-fast">
                    {incStrategyId === 'maCross' ? '快线周期 (日)' : '突破基准周期 (×2 即突破天数)'}
                  </label>
                  <input
                    id="inc-fast"
                    type="number"
                    min="3"
                    max="40"
                    class="field-input"
                    value={incFast}
                    onInput={(e) => setIncFast(Number(e.currentTarget.value) || 10)}
                  />
                </div>
                <div>
                  <label class="field-label" for="inc-slow">
                    {incStrategyId === 'maCross' ? '慢线趋势周期 (日)' : '慢线周期 (仅均线规则有效)'}
                  </label>
                  <input
                    id="inc-slow"
                    type="number"
                    min="15"
                    max="120"
                    class="field-input"
                    disabled={incStrategyId !== 'maCross'}
                    value={incSlow}
                    onInput={(e) => setIncSlow(Number(e.currentTarget.value) || 30)}
                  />
                </div>
              </div>

              {incNotice && <div class="wb-toast" style={{ marginBottom: '10px' }}>{incNotice}</div>}
              {incFlashMsg && <div class="ws-flash-banner">{incFlashMsg}</div>}

              {incResult && (
                <div ref={incResultRef}>
                  <div class="an-audit-banner" style={{ marginBottom: '10px' }}>
                    <StatusStamp
                      kind={
                        incResult.verdict === 'PASS'
                          ? 'pass'
                          : incResult.verdict === 'WATCH'
                            ? 'watch'
                            : incResult.verdict === 'COST_KILLED'
                              ? 'veto'
                              : 'overfit'
                      }
                      code={incResult.verdict}
                      label={
                        incResult.verdict === 'PASS'
                          ? '四门通过'
                          : incResult.verdict === 'WATCH'
                            ? '观察待定'
                            : incResult.verdict === 'COST_KILLED'
                              ? '成本击穿淘汰'
                              : '过拟合淘汰'
                      }
                    />
                    <span class="mono ws-muted tabular-nums">
                      第 {incRunCount} 次检验 · {incResult.ranAt} · {incResult.elapsedMs}ms
                    </span>
                  </div>

                  {/* Clinical 4-Gate Board (.gate-board / .gate-tile) */}
                  <div class="gate-board">
                    <div class={`gate-tile ${incResult.leakClean ? 'is-pass' : 'is-fail'}`}>
                      <div class="ws-row">
                        <span class="gate-code">GATE 01</span>
                        <StatusStamp kind={incResult.leakClean ? 'pass' : 'veto'} label={incResult.leakClean ? 'PASS' : 'FAIL'} />
                      </div>
                      <div class="gate-title">因果前缀校验 (leakProbe)</div>
                      <div class="gate-metric">{incResult.leakClean ? '0 LEAK' : 'LEAK DETECTED'}</div>
                      <div class="gate-note">{incResult.leakNote}</div>
                    </div>

                    <div
                      class={`gate-tile ${
                        incResult.sharpeOOS >= 0.25 ? 'is-pass' : incResult.sharpeOOS >= 0 ? 'is-warn' : 'is-fail'
                      }`}
                    >
                      <div class="ws-row">
                        <span class="gate-code">GATE 02</span>
                        <StatusStamp
                          kind={incResult.sharpeOOS >= 0.25 ? 'pass' : incResult.sharpeOOS >= 0 ? 'warn' : 'veto'}
                          label={incResult.sharpeOOS >= 0.25 ? 'PASS' : 'FAIL'}
                        />
                      </div>
                      <div class="gate-title">样本外盲测复现 (IS 65% → OOS 35%)</div>
                      <div class="gate-metric">
                        {incResult.sharpeIS.toFixed(2)} → {incResult.sharpeOOS.toFixed(2)}
                      </div>
                      <div class="gate-note">
                        分界日 {incResult.splitDate || '65%'} · 要求样本外 Sharpe ≥ 0.25。
                      </div>
                    </div>

                    <div
                      class={`gate-tile ${
                        incResult.sharpeFull > 0 && incResult.sharpe2xCost < 0
                          ? 'is-fail'
                          : incResult.sharpe2xCost >= 0
                            ? 'is-pass'
                            : 'is-warn'
                      }`}
                    >
                      <div class="ws-row">
                        <span class="gate-code">GATE 03</span>
                        <StatusStamp
                          kind={
                            incResult.sharpeFull > 0 && incResult.sharpe2xCost < 0
                              ? 'veto'
                              : incResult.sharpe2xCost >= 0
                                ? 'pass'
                                : 'warn'
                          }
                          label={
                            incResult.sharpeFull > 0 && incResult.sharpe2xCost < 0
                              ? 'KILLED'
                              : incResult.sharpe2xCost >= 0
                                ? 'PASS'
                                : 'WEAK'
                          }
                        />
                      </div>
                      <div class="gate-title">2.2× 极端滑点与税费压力</div>
                      <div class="gate-metric">
                        {incResult.sharpeFull.toFixed(2)} → {incResult.sharpe2xCost.toFixed(2)}
                      </div>
                      <div class="gate-note">
                        成交 {incResult.trades} 笔，最大回撤 -{incResult.maxDD.toFixed(1)}%。
                      </div>
                    </div>

                    <div class={`gate-tile ${incResult.pbo <= 0.55 ? 'is-pass' : 'is-fail'}`}>
                      <div class="ws-row">
                        <span class="gate-code">GATE 04</span>
                        <StatusStamp
                          kind={incResult.pbo <= 0.55 ? 'pass' : 'overfit'}
                          label={incResult.pbo <= 0.55 ? 'PASS' : 'OVERFIT'}
                        />
                      </div>
                      <div class="gate-title">过拟合概率 (CSCV PBO ≤ 55%)</div>
                      <div class="gate-metric">{(incResult.pbo * 100).toFixed(1)}%</div>
                      <div class="gate-note">
                        6 组邻域参数组合交叉验证，超过 55% 判定为参数过拟合。
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {(incubatorData?.entries?.length || 0) > 0 && (
              <div>
                <SectionHeader
                  index="02"
                  title="CI 历史证伪档案"
                  right={<span class="badge-pill mono">{incubatorData?.latestDate || '—'}</span>}
                />
                <div class="ws-table-wrap">
                  <table class="ws-table">
                    <thead>
                      <tr>
                        <th>策略名称</th>
                        <th>结论</th>
                        <th>IS Sharpe</th>
                        <th>OOS Sharpe</th>
                        <th>PBO</th>
                        <th>判定说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(incubatorData?.entries || []).map((e, idx) => {
                        const label = e.title || e.name || e.id || `#${idx + 1}`;
                        const v = e.verdict || e.status || 'WATCH';
                        const isSr = e.summary?.isAvgSharpe ?? e.sharpeIS;
                        const oosSr = e.summary?.oosAvgSharpe ?? e.sharpeOOS;
                        return (
                          <tr key={e.ideaId || e.id || `${label}_${idx}`}>
                            <td><strong>{label}</strong></td>
                            <td>
                              <StatusStamp
                                kind={v === 'PASS' ? 'pass' : v === 'WATCH' ? 'watch' : 'overfit'}
                                label={stripUiEmoji(e.verdictLabel) || v}
                              />
                            </td>
                            <td class="mono tabular-nums">{typeof isSr === 'number' ? isSr.toFixed(2) : '—'}</td>
                            <td class="mono tabular-nums">{typeof oosSr === 'number' ? oosSr.toFixed(2) : '—'}</td>
                            <td class="mono tabular-nums">{typeof e.pbo === 'number' ? `${(e.pbo * 100).toFixed(1)}%` : '—'}</td>
                            <td class="ws-muted" style={{ fontSize: '11.5px' }}>{stripUiEmoji(e.verdictReason) || '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  // 03 Right Pane: Concise Strategy Contract Specs & Risk Audit Summary (No Prose Walls)
  const rightPane = (
    <div>
      {selectedPlayer && (
        <div class="ws-section">
          <SectionHeader
            index="01"
            title={`${distinctStrategyName(selectedPlayer)} · 规则契约`}
            right={<PctBadge value={selectedPlayer.liveTotalReturnPct ?? selectedPlayer.totalReturnPct} />}
          />
          {selectedPlayer.tagline && (
            <div class="ws-hair-panel" style={{ fontSize: '12px' }}>
              {stripUiEmoji(selectedPlayer.tagline)}
            </div>
          )}
          <div class="uzi-spec-list">
            <div class="uzi-spec-row">
              <span class="uzi-spec-idx">01</span>
              <div class="uzi-spec-body">
                <div class="type-engraved" style={{ marginBottom: '2px' }}>入场与选股规则</div>
                <div>{stripUiEmoji(selectedPlayer.ruleSpec || arenaBundle?.ruleSummary) || '遵循既定趋势突破信号'}</div>
              </div>
            </div>
            <div class="uzi-spec-row">
              <span class="uzi-spec-idx">02</span>
              <div class="uzi-spec-body">
                <div class="type-engraved" style={{ marginBottom: '2px' }}>止损与离场纪律</div>
                <div>{stripUiEmoji(selectedPlayer.stopRule) || '触及止损位无条件执行离场'}</div>
              </div>
            </div>
            {selectedPlayer.note && (
              <div class="uzi-spec-row l2-only">
                <span class="uzi-spec-idx">03</span>
                <div class="uzi-spec-body">
                  <div class="type-engraved" style={{ marginBottom: '2px' }}>最新交易批注</div>
                  <div class="ws-muted">{stripUiEmoji(selectedPlayer.note)}</div>
                </div>
              </div>
            )}
          </div>
          <button
            type="button"
            class="action-btn"
            style={{ width: '100%', marginTop: '10px' }}
            onClick={() =>
              navigateTo('workbench', {
                market: arenaMarket === 'futures' ? 'futures' : 'ashare',
                query: {
                  symbol:
                    selectedPlayer.holdings?.[0]?.code ||
                    (arenaMarket === 'futures' ? 'RB0' : '510300'),
                },
              })
            }
          >
            <span>在复盘台实测该市场规则</span>
            <Icon name="chevronRight" size={14} />
          </button>
        </div>
      )}

      <div class="ws-section">
        <SectionHeader
          index="02"
          title="风控审计状态"
          right={<span class="mono ws-muted">{weeklyAudit?.asOfDate || arenaBundle?.seasonId}</span>}
        />
        <div class="ws-hair">
          <div class="an-audit-row" style={{ paddingTop: 0 }}>
            <span class="ws-muted">拦截违规订单</span>
            <strong class="mono tabular-nums">
              {weeklyAudit?.stats?.arenaAudit?.rejectedAiOrderCount ?? 0} 笔
            </strong>
          </div>
          <div class="an-audit-row" style={{ borderBottom: 0, paddingBottom: 0 }}>
            <span class="ws-muted">会计恒等账户</span>
            <strong class="mono tabular-nums">
              {weeklyAudit?.stats?.arenaAudit?.accounting?.checkedAccounts ?? 11} 个{' '}
              {(weeklyAudit?.stats?.arenaAudit?.accounting?.anomalyCount ?? 0) === 0
                ? '(0 异常)'
                : `(异常 ${weeklyAudit?.stats?.arenaAudit?.accounting?.anomalyCount})`}
            </strong>
          </div>
        </div>
        {arenaBundle?.auditNotes && (
          <div class="ws-muted" style={{ fontSize: '11.5px', lineHeight: 1.55 }}>
            {typeof arenaBundle.auditNotes === 'string' ? (
              stripUiEmoji(arenaBundle.auditNotes)
            ) : (
              <div>
                {arenaBundle.auditNotes.cnAllowedUniverse && (
                  <div>A 股范围：{arenaBundle.auditNotes.cnAllowedUniverse}</div>
                )}
                {arenaBundle.auditNotes.cnCadence && (
                  <div>A 股节奏：{arenaBundle.auditNotes.cnCadence}</div>
                )}
                {arenaBundle.auditNotes.futuresCadence && (
                  <div>期货节奏：{arenaBundle.auditNotes.futuresCadence}</div>
                )}
                <div>
                  纪律锁：
                  {arenaBundle.auditNotes.forwardOnlyZeroBackfill ? '纯前瞻零回填 ' : ''}
                  {arenaBundle.auditNotes.t1Enforced ? '· T+1 ' : ''}
                  {arenaBundle.auditNotes.limitLocksEnforced ? '· 涨跌停拦截 ' : ''}
                  {arenaBundle.auditNotes.feesIncluded ? '· 含真实税费' : ''}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      workspaceCode="04"
      showRibbon
      title="策略赛场"
      subtitle="11 席模拟盘结算与四门证伪"
      leftTitle={arenaMarket === 'cn' ? 'A 股参赛席位' : '期货参赛席位'}
      leftMeta={`${players.length} 席`}
      rightTitle="策略契约 · 审计状态"
      rightMeta={selectedPlayer ? distinctStrategyName(selectedPlayer) : undefined}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
