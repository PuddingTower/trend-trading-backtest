import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BacktestEngine } from '../../../src/core/backtestEngine.js';
import { ASHARE_SPEC } from '../../../src/markets/instrumentSpec.js';
import { rulesFor } from '../../../src/markets/marketRules.js';
import { computeMetrics } from '../../../src/report/metrics.js';
import { donchianBreak, maCross } from '../../../src/strategy/library.js';
import { cscvPbo } from '../../../src/validation/cscv.js';
import { signalPrefixProbe } from '../../../src/validation/leakProbe.js';
import { ThreePaneShell } from '../../components/ThreePaneShell';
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
  normalizeArenaTrade,
  normalizeCounterfactualGroup,
  shouldShowShortSampleWarning,
  slicePostWarmupEvaluation,
} from './arenaOosUtils.ts';
import {
  InstrumentRow,
  PctBadge,
  pillClass,
  toneClass,
  tupleBarsToRecords,
  useLazyJson,
  type RawTupleBar,
} from '../shared';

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

const PLAYER_FALLBACK_COLORS = [
  '#635BFF',
  '#C81E28',
  '#167A40',
  '#D97706',
  '#0891B2',
  '#9333EA',
];

// ---------------------------------------------------------------------------
// Synchronized Multi-Strategy Equity & Underwater Drawdown Comparison Canvas
// ---------------------------------------------------------------------------

function MultiStrategyEquityCanvas({
  players,
  benchmarkCurve,
  selectedPlayerId,
  theme,
  upDownMode,
  onSelectPlayer,
}: {
  players: readonly ArenaPlayerFull[];
  benchmarkCurve: readonly ArenaCurvePoint[];
  selectedPlayerId: string;
  theme: 'light' | 'dark';
  upDownMode: 'cn' | 'intl';
  onSelectPlayer: (id: string) => void;
}): VNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const seriesList = useMemo(() => {
    const out: Array<{
      id: string;
      name: string;
      color: string;
      isBenchmark?: boolean;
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
        name: p.shortName || p.name,
        color: p.color || PLAYER_FALLBACK_COLORS[idx % PLAYER_FALLBACK_COLORS.length],
        dates,
        ret,
        dd,
      });
    });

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
        color: '#8C8C96',
        isBenchmark: true,
        dates,
        ret,
        dd,
      });
    }
    return out;
  }, [players, benchmarkCurve]);

  const maxPoints = useMemo(
    () => seriesList.reduce((m, s) => Math.max(m, s.ret.length), 0),
    [seriesList],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(280, Math.floor(rect.width || 720));
    const h = Math.max(240, Math.floor(rect.height || 290));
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
    const padR = 62;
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

    // Grid & zero lines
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

    // 0% return baseline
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

    // Draw each strategy curve (non-selected first, selected last on top)
    const ordered = [...seriesList].sort((a, b) =>
      a.id === selectedPlayerId ? 1 : b.id === selectedPlayerId ? -1 : 0,
    );

    for (const s of ordered) {
      if (!s.ret.length) continue;
      const isSel = s.id === selectedPlayerId;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = isSel ? 2.6 : s.isBenchmark ? 1.3 : 1.5;
      ctx.globalAlpha = isSel ? 1 : selectedPlayerId ? 0.45 : 0.8;
      if (s.isBenchmark) ctx.setLineDash([4, 3]);

      // Top panel: Return %
      ctx.beginPath();
      for (let i = 0; i < s.ret.length; i++) {
        const x = xOf(i, s.ret.length);
        const y = yRet(s.ret[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Bottom panel: Underwater Drawdown %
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

    // Right axis labels
    ctx.fillStyle = pal.textMuted;
    ctx.font = '11px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`${maxRet >= 0 ? '+' : ''}${maxRet.toFixed(1)}%`, padL + plotW + 6, 16);
    ctx.fillText(`${minRet >= 0 ? '+' : ''}${minRet.toFixed(1)}%`, padL + plotW + 6, topH - 6);
    ctx.fillText('0.0%', padL + plotW + 6, botTop + 8);
    ctx.fillText(`${minDd.toFixed(1)}%`, padL + plotW + 6, botTop + botH);

    // Date labels
    const refDates = seriesList[0]?.dates || [];
    if (refDates.length > 0) {
      ctx.fillText(refDates[0], padL, h - 5);
      if (refDates.length > 1) {
        ctx.textAlign = 'right';
        ctx.fillText(refDates[refDates.length - 1], padL + plotW, h - 5);
      }
    }

    // Hover crosshair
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
                if (!s.isBenchmark) onSelectPlayer(s.id);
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
        onPointerMove={(e) => {
          if (maxPoints <= 1) return;
          const r = e.currentTarget.getBoundingClientRect();
          const plotW = Math.max(60, r.width - 74);
          const ratio = Math.max(0, Math.min(1, (e.clientX - r.left - 12) / plotW));
          setHoverIdx(Math.round(ratio * (maxPoints - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Arena & Strategy Incubator Workspace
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

  // Live Incubator Falsification Workshop State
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
    verdictTone: 'down' | 'warn' | 'up';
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
            ? `⚠ 盘中破损 ${formatPrice(q.low, h.code)} (T+1锁仓待次开)`
            : `🚨 盘中最低 ${formatPrice(q.low, h.code)} 已破止损 ${formatPrice(h.stopPrice, h.code)}`
          : q.suspended
            ? '⏸ 停牌未开盘'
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
          statusTxt = '⏸ 停牌未开盘';
        } else if (!isFreshSession) {
          const dist = trig > 0 ? ((trig / q.price) - 1) * 100 : 0;
          statusTxt = `待开盘挂单（距触发差 ${dist >= 0 ? '+' : ''}${dist.toFixed(2)}%）`;
        } else if (otype === 'NEXT_OPEN' || otype === 'CLOSE_EXIT') {
          triggered = q.open > 0;
          estFill = q.open;
          statusTxt = `⚡ 开盘已触发 @ ${formatPrice(q.open, od.code)} → 现价 ${formatPrice(q.price, od.code)}`;
        } else if (trig > 0 && (q.high > trig || q.open > trig)) {
          const rawFill = Math.max(q.open, trig);
          if (od.maxChasePrice && rawFill > od.maxChasePrice) {
            statusTxt = `⚠ 跳空超上限 ${formatPrice(od.maxChasePrice, od.code)} 作废`;
          } else {
            triggered = true;
            estFill = rawFill;
            statusTxt = `⚡ 盘中已触发 @ ${formatPrice(rawFill, od.code)} → 现价 ${formatPrice(q.price, od.code)}`;
          }
        } else {
          const dist = trig > 0 ? ((trig / q.price) - 1) * 100 : 0;
          statusTxt = `距触发差 ${dist >= 0 ? '+' : ''}${dist.toFixed(2)}%`;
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

  const selectedPlayer = useMemo(
    () => players.find((p) => p.id === selectedPlayerId) || players[0] || null,
    [players, selectedPlayerId],
  );

  // Run 4-Gate Strategy Falsification (IS/OOS + 2x Cost Stress + leakProbe + CSCV PBO)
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
      setIncNotice('行情数据正在加载中（需要至少 60 个交易日 K 线），请 1 秒后再点检验。');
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

    // 1) Causal Prefix Leak Probe
    const leak = signalPrefixProbe(strat, bars.slice(0, Math.min(bars.length, 120)), { ...params, bothWays: false }, { count: 16 });

    // 2) 6-Variant CSCV Overfitting PBO Matrix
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
    let verdictTone: 'down' | 'warn' | 'up' = 'down';
    if (!leak.ok || pbo > 0.55 || (srIS > 0.8 && srOOS < -0.2)) {
      verdict = 'OVERFIT';
      verdictTone = 'up';
    } else if (srFull > 0 && srStress < 0) {
      verdict = 'COST_KILLED';
      verdictTone = 'up';
    } else if (srOOS < 0.25 || (mFull.trades || 0) < 3) {
      verdict = 'WATCH';
      verdictTone = 'warn';
    }

    const elapsedMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
    const ranAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const nextCount = incRunCount + 1;
    setIncRunCount(nextCount);
    setIncResult({
      verdict,
      verdictTone,
      sharpeIS: srIS,
      sharpeOOS: srOOS,
      sharpeFull: srFull,
      sharpe2xCost: srStress,
      maxDD: (mFull.maxDDPct || 0) * 100,
      trades: mFull.trades || 0,
      pbo,
      leakClean: Boolean(leak.ok),
      leakNote: leak.note || (leak.ok ? '因果前缀一致性校验 100% 通过' : '检测到未来函数泄漏'),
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
      setIncFlashMsg(`✓ 已完成第 ${nextCount} 次四重体检（${ranAt} · 用时 ${elapsedMs}ms），下方结果已刷新`);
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

  // ① Left Pane: A-Share (6) & Futures (5) Players Leaderboard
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

      {players.map((p) => {
        const dispEq = p.liveEquity ?? p.equity;
        const dispRet = p.liveTotalReturnPct ?? p.totalReturnPct;
        const alerts = [];
        if ((p.intradayStopHitCount || 0) > 0) alerts.push(`🚨损${p.intradayStopHitCount}`);
        if ((p.intradayTriggeredCount || 0) > 0) alerts.push(`⚡触${p.intradayTriggeredCount}`);
        return (
          <InstrumentRow
            key={p.id}
            selected={p.id === selectedPlayer?.id}
            name={p.name}
            code={p.skillRef || p.id}
            price={dispEq}
            symbolOrKind="ashare"
            chgPct={dispRet}
            metaLeft={`回撤 ${p.maxDrawdownPct.toFixed(2)}% · 持仓 ${p.positionCount}`}
            metaRight={alerts.length ? alerts.join(' ') : `仓位 ${p.exposurePct.toFixed(0)}%`}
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

  // ② Center Pane: Multi-Strategy Curve Canvas / Weekly Audit / Strategy Falsification Workshop
  const centerPane = (
    <div class="wb-center-shell">
      <div class="tab-strip">
        {(
          [
            ['leaderboard', '赛场净值对决'],
            ['audit', '周度审计与反事实'],
            ['incubator', '策略打假与孵化车间'],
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

      <div style={{ flex: '1 1 0%', minHeight: 0, overflowY: 'auto', padding: 'var(--pane-pad)' }} class="ws-col-scroll">
        {activeTab === 'leaderboard' && (
          <>
            <div class="ws-stage-card">
              <div class="ws-head">
                <div>
                  <h3 class="ws-h3">
                    {marketSection?.label || (arenaMarket === 'cn' ? 'A股 T+1 实盘规则赛场' : '商品期货 T+0 保证金赛场')} ·
                    同步净值与水下回撤对比
                  </h3>
                  <div class="ws-muted">
                    赛季 {arenaBundle?.seasonId || 'S2'} · 初始资金{' '}
                    {formatCompactNumber(arenaBundle?.initialCapital || 200000)} · 已结算{' '}
                    {marketSection?.tradeDate || '—'} → 下时段 {marketSection?.nextTargetSession || '—'}
                  </div>
                </div>
                <div class="ws-wrap">
                  {arenaMarket === 'cn' && (
                    <>
                      <span class={`badge-pill ${liveQuotes.size > 0 ? 'status-pass' : 'status-warn'}`}>
                        {liveQuotes.size > 0
                          ? `⚡ 实时盘口已直连 · ${liveSyncAt || '--'} (${liveQuotes.size}标的)`
                          : arenaBundle?.intradayLive?.updatedAt
                            ? `快照 ${arenaBundle.intradayLive.updatedAt.slice(11, 16)}`
                            : '盘口待连'}
                      </span>
                      <button
                        type="button"
                        class="ws-sm-btn"
                        disabled={liveLoading}
                        onClick={() => void refreshLiveQuotes()}
                      >
                        {liveLoading ? '刷新中...' : '刷新盘口'}
                      </button>
                    </>
                  )}
                  <span class="badge-pill">
                    {arenaMarket === 'cn' ? 'T+1 · 100股整手 · 印花税' : 'T+0 · 保证金逐日盯市'}
                  </span>
                  {(() => {
                    const totalClosed = players.reduce((acc, p) => acc + (p.closedTrades ?? 0), 0);
                    const totalDays = players.reduce((acc, p) => Math.max(acc, p.equityCurve?.length ?? 0), 0);
                    if (!shouldShowShortSampleWarning(totalClosed, totalDays)) return null;
                    return (
                      <span class="badge-pill tone-warn">
                        样本沉淀期：已平仓 {totalClosed} 笔 / {totalDays} 交易日，暂不具统计显著性
                      </span>
                    );
                  })()}
                </div>
              </div>

              <MultiStrategyEquityCanvas
                players={players}
                benchmarkCurve={marketSection?.benchmarkCurve || []}
                selectedPlayerId={selectedPlayer?.id || ''}
                theme={store.theme}
                upDownMode={store.upDownMode}
                onSelectPlayer={(id) => setSelectedPlayerId(id)}
              />
            </div>

            {/* Selected Player Holdings & Pending Orders */}
            {selectedPlayer && (
              <div>
                <div class="ws-head">
                  <h3 class="ws-h3">
                    【{selectedPlayer.name}】实时账本明细（
                    {selectedPlayer.liveEquity !== undefined ? '实时净值 ' : '净值 '}
                    {formatPrice(selectedPlayer.liveEquity ?? selectedPlayer.equity, '600519')}
                    {selectedPlayer.liveDayChangePct !== undefined && (
                      <span class="mono" style={{ fontSize: '12px', marginLeft: '6px' }}>
                        (今日 {selectedPlayer.liveDayChangePct >= 0 ? '+' : ''}
                        {selectedPlayer.liveDayChangePct.toFixed(2)}%)
                      </span>
                    )}
                    {' · '}现金 {formatPrice(selectedPlayer.cash, '600519')}）
                  </h3>
                  <span class="badge-pill tabular-nums">
                    总仓位 {selectedPlayer.exposurePct.toFixed(1)}%
                  </span>
                </div>

                {selectedPlayer.holdings?.length ? (
                  <div class="ws-table-wrap" style={{ marginBottom: '10px' }}>
                    <table class="ws-table">
                      <thead>
                        <tr>
                          <th>持仓标的</th>
                          <th>成本 / 现价</th>
                          <th>物理止损位</th>
                          <th>浮动盈亏</th>
                          <th>盘中状态 / 预警</th>
                          <th>查验</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedPlayer.holdings.map((h) => {
                          const dispPx = h.livePrice ?? h.price;
                          const dispPnl = h.livePnlPct ?? h.pnlPct;
                          return (
                            <tr
                              key={h.code}
                              style={h.intradayStopHit ? { background: 'var(--veto-bg)' } : undefined}
                            >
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
                                  <span class="badge-pill status-veto" style={{ fontWeight: 700 }}>
                                    {h.intradayStatus || '🚨 盘中已破止损'}
                                  </span>
                                ) : (
                                  <span class="ws-muted" style={{ fontSize: '11.5px' }}>
                                    {h.intradayStatus || `权重 ${(h.weightPct ?? 0).toFixed(1)}%`}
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
                                  复盘 →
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
                    该选手当前空仓待命（严格受大盘总阀门或突破触发条件保护，绝不强行开仓）。
                  </div>
                )}

                {selectedPlayer.pendingOrders?.length ? (
                  <div class="ws-hair">
                    <div class="ws-kpi-label" style={{ marginBottom: '6px' }}>
                      预埋条件触发单 ({selectedPlayer.pendingOrders.length})
                    </div>
                    {selectedPlayer.pendingOrders.map((ord, i) => (
                      <div
                        key={`${ord.code}_${i}`}
                        class="ws-row"
                        style={{
                          padding: '5px 6px',
                          borderRadius: '4px',
                          flexWrap: 'wrap',
                          gap: '6px',
                          background: ord.intradayTriggered ? 'var(--live-bg)' : undefined,
                        }}
                      >
                        <span>
                          <strong>{ord.name}</strong>
                          <span class="ws-code">{ord.code}</span>
                          {(ord.actionLabel || ord.action) && (
                            <span class="badge-pill" style={{ marginLeft: '6px' }}>
                              {ord.actionLabel || ord.action}
                            </span>
                          )}
                          {ord.intradayStatus && (
                            <span
                              class={`badge-pill ${
                                ord.intradayTriggered
                                  ? 'status-pass'
                                  : ord.intradayStatus.includes('⚠')
                                    ? 'status-veto'
                                    : ord.intradayStatus.includes('⏸')
                                      ? 'tone-flat'
                                      : 'status-warn'
                              }`}
                              style={{ marginLeft: '6px', fontSize: '11px' }}
                            >
                              {ord.intradayStatus}
                            </span>
                          )}
                        </span>
                        <span class="mono ws-muted tabular-nums">
                          {ord.livePrice ? `现价 ${formatPrice(ord.livePrice, ord.code)} · ` : ''}
                          触发 {ord.triggerPrice ? formatPrice(ord.triggerPrice, ord.code) : '—'} / 止损{' '}
                          {ord.stopPrice ? formatPrice(ord.stopPrice, ord.code) : '—'}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}

                {selectedPlayer.trades?.length ? (
                  <div class="ws-hair" style={{ marginTop: '10px' }}>
                    <div class="ws-kpi-label" style={{ marginBottom: '6px' }}>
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
                                  <span class="badge-pill">{tr.sideLabel || '—'}</span>
                                </td>
                                <td class="mono tabular-nums">
                                  {tr.price !== null ? formatPrice(tr.price, tr.code) : '—'}
                                  {tr.shares !== null ? ` × ${tr.shares}` : ''}
                                </td>
                                <td class="mono tabular-nums">
                                  {tr.pnlPct !== null ? <PctBadge value={tr.pnlPct} /> : '—'}
                                </td>
                                <td class="ws-muted" style={{ fontSize: '11.5px' }}>{tr.reason || '—'}</td>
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
          </>
        )}

        {activeTab === 'audit' && (
          <>
            <div>
              <div class="ws-head">
                <h3 class="ws-h3">11 账户资金恒等式审计（Equity = Cash + MarketValue）</h3>
                <span
                  class={pillClass(
                    weeklyAudit?.stats?.arenaAudit?.accounting?.allPassed ? 'down' : 'warn',
                  )}
                >
                  {weeklyAudit?.stats?.arenaAudit?.accounting?.allPassed
                    ? `✓ ${weeklyAudit?.stats?.arenaAudit?.accounting?.checkedAccounts || 11} 账户恒等式零误差`
                    : '待复核'}
                </span>
              </div>
              <div class="ws-table-wrap">
                <table class="ws-table">
                  <thead>
                    <tr>
                      <th>市场</th>
                      <th>参赛策略账户</th>
                      <th>总权益 (Equity)</th>
                      <th>可用现金 (Cash)</th>
                      <th>持仓市值 / 占用</th>
                      <th>恒等残差</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(weeklyAudit?.stats?.arenaAudit?.accounting?.checks || []).map((chk) => (
                      <tr key={`${chk.market}_${chk.playerId}`}>
                        <td>
                          <span class="badge-pill">{chk.market.toUpperCase()}</span>
                        </td>
                        <td>
                          <strong>{chk.name}</strong>
                        </td>
                        <td class="mono tabular-nums">{formatPrice(chk.equity, '600519')}</td>
                        <td class="mono tabular-nums">{formatPrice(chk.cash, '600519')}</td>
                        <td class="mono tabular-nums">{formatPrice(chk.marketValue, '600519')}</td>
                        <td>
                          <span class={pillClass(chk.ok ? 'down' : 'up')}>
                            {chk.identityDiff.toFixed(2)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <div class="ws-head">
                <h3 class="ws-h3">UZI 买前排雷反事实对照账本（绿灯放行 vs 红灯一票否决）</h3>
                <span class="badge-pill tabular-nums">
                  已记录 {weeklyAudit?.stats?.uziCounterfactual?.loggedDays || 0} /{' '}
                  {weeklyAudit?.stats?.uziCounterfactual?.targetDays || 20} 交易日
                </span>
              </div>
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
                              <strong>{norm.label || gKey}</strong>
                            </td>
                            <td class="tabular-nums">{norm.count}</td>
                            <td class="tabular-nums">{norm.matured5d}</td>
                            <td class="tabular-nums">
                              {norm.winRate5dPct !== null ? `${norm.winRate5dPct.toFixed(1)}%` : '待成熟'}
                            </td>
                            <td class="tabular-nums">
                              {norm.avgRet5dPct !== null ? `${norm.avgRet5dPct.toFixed(2)}%` : '待成熟'}
                            </td>
                            <td class="tabular-nums">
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
          </>
        )}

        {activeTab === 'incubator' && (
          <>
            <div class="ws-hair-panel">
              <div class="ws-row" style={{ marginBottom: '6px', flexWrap: 'wrap' }}>
                <strong style={{ fontSize: '13.5px' }}>
                  这是干嘛的？—— 新策略上实盘前的“4 道打假体检门”
                </strong>
                <div class="ws-wrap">
                  <span class="badge-pill tone-down">已入库 {incubatorData?.stats?.pass ?? 0}</span>
                  <span class="badge-pill tone-warn">观察 {incubatorData?.stats?.watch ?? 0}</span>
                  <span class="badge-pill tone-up">过拟合淘汰 {incubatorData?.stats?.overfit ?? 0}</span>
                  <span class="badge-pill tone-up">成本击穿 {incubatorData?.stats?.costKilled ?? 0}</span>
                </div>
              </div>
              <div class="ws-sub">
                很多策略在历史图上看起来很美，但一实盘就亏——往往是因为「偷看了未来K线」、「只对过去有效」、「交易费太高」或「纯属凑参数撞大运」。
                这里直接用真实历史撮合引擎，把你的策略放到 <strong>同花顺全A (883421) 近 {incResult?.barsCount || 165} 个交易日</strong> 里连过 4 关，替你提前排雷。
              </div>
            </div>

            {/* Interactive Live 4-Gate Falsification Runner */}
            {(incubatorData?.entries?.length || 0) > 0 && (
              <div class="ws-stage-card" style={{ marginBottom: '12px' }}>
                <div class="ws-head">
                  <h3 class="ws-h3">CI 历史孵化记录 ({incubatorData?.entries?.length})</h3>
                  <span class="badge-pill">{incubatorData?.latestDate || '—'}</span>
                </div>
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
                              <span class={pillClass(v === 'PASS' ? 'down' : v === 'WATCH' ? 'warn' : 'up')}>
                                {e.verdictLabel || v}
                              </span>
                            </td>
                            <td class="mono tabular-nums">{typeof isSr === 'number' ? isSr.toFixed(2) : '—'}</td>
                            <td class="mono tabular-nums">{typeof oosSr === 'number' ? oosSr.toFixed(2) : '—'}</td>
                            <td class="mono tabular-nums">{typeof e.pbo === 'number' ? `${(e.pbo * 100).toFixed(1)}%` : '—'}</td>
                            <td class="ws-muted" style={{ fontSize: '11.5px' }}>{e.verdictReason || '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div class="ws-stage-card">
              <div class="ws-head">
                <div>
                  <h3 class="ws-h3">在线策略体检台（修改参数或点右侧按钮重新体检）</h3>
                  <div class="ws-muted">
                    {incResult
                      ? `当前规则：${incResult.strategyLabel} · ${incResult.paramSummary}`
                      : '选择下方策略规则与参数后点击检验'}
                  </div>
                </div>
                <button
                  type="button"
                  class="action-btn action-btn-primary"
                  onClick={() => runLiveFalsification({ fromUser: true })}
                >
                  立即执行四重证伪检验
                </button>
              </div>

              <div class="ws-wrap" style={{ marginBottom: '10px' }}>
                <span class="ws-muted">快速试用：</span>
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
                  <label class="field-label" for="inc-strat">待检验交易规则</label>
                  <select
                    id="inc-strat"
                    class="field-input"
                    value={incStrategyId}
                    onChange={(e) => setIncStrategyId(e.currentTarget.value as 'maCross' | 'donchianBreak')}
                  >
                    <option value="maCross">均线金叉死叉 (maCross)</option>
                    <option value="donchianBreak">唐奇安突破 (donchianBreak)</option>
                  </select>
                </div>
                <div>
                  <label class="field-label" for="inc-stop">波动止损宽度 (ATR 倍数，默认 2N)</label>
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
                    {incStrategyId === 'maCross' ? '快线周期 (天)' : '突破基准周期 (×2 即突破天数)'}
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
                    {incStrategyId === 'maCross' ? '慢线趋势过滤周期 (天)' : '慢线过滤 (仅均线策略使用)'}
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
                  <div class="ws-hair" style={{ marginBottom: '10px' }}>
                    <div class="ws-row" style={{ flexWrap: 'wrap', marginBottom: '4px' }}>
                      <span class={`badge-pill ${toneClass(incResult.verdictTone)}`} style={{ fontSize: '12.5px' }}>
                        体检结论：
                        {incResult.verdict === 'PASS'
                          ? 'PASS · 四关全过（逻辑可靠）'
                          : incResult.verdict === 'WATCH'
                            ? 'WATCH · 观察待定（信号或盲测收益偏弱）'
                            : incResult.verdict === 'COST_KILLED'
                              ? 'COST_KILLED · 淘汰（被手续费滑点吃光）'
                              : 'OVERFIT · 淘汰（疑似过拟合 / 碰运气）'}
                      </span>
                      <span class="mono ws-muted tabular-nums">
                        第 {incRunCount} 次检验 · {incResult.ranAt} · {incResult.elapsedMs}ms
                      </span>
                    </div>
                    <div class="ws-sub">
                      {incResult.verdict === 'PASS'
                        ? '该组规则既没偷看未来，也在未见过的后半段行情和 2.2 倍高成本下保持正期望，可进入模拟盘跟踪。'
                        : incResult.verdict === 'WATCH'
                          ? `共触发 ${incResult.trades} 笔交易，未见作弊或高过拟合，但盲测段收益夏普 (${incResult.sharpeOOS.toFixed(2)}) 低于 0.25 及格线，建议继续观察或优化过滤条件。`
                          : incResult.verdict === 'COST_KILLED'
                            ? '按正常费率勉强赚钱，但把手续费与滑点放大 2.2 倍后立刻转亏，实盘交易摩擦会吃掉利润。'
                            : `未通过稳健性审查（过拟合概率 PBO ${(incResult.pbo * 100).toFixed(0)}% > 55% 或样本外转负），说明这组参数高度依赖特定历史区间，不建议实盘。`}
                    </div>
                  </div>

                  <div class="ws-gate-grid">
                    <div class="ws-gate-card">
                      <div class="ws-row">
                        <strong style={{ fontSize: '12.5px' }}>① 防作弊安检（未来函数）</strong>
                        <span class={pillClass(incResult.leakClean ? 'down' : 'up')}>
                          {incResult.leakClean ? '✓ 通过' : '✗ 淘汰'}
                        </span>
                      </div>
                      <div class="ws-muted">
                        检查策略有没有偷偷用到“明天才知道”的价格。实测：{incResult.leakNote}
                      </div>
                    </div>

                    <div class="ws-gate-card">
                      <div class="ws-row">
                        <strong style={{ fontSize: '12.5px' }}>② 盲测复现（前后段行情对比）</strong>
                        <span class={pillClass(incResult.sharpeOOS >= 0.25 ? 'down' : incResult.sharpeOOS >= 0 ? 'warn' : 'up')}>
                          {incResult.sharpeOOS >= 0.25 ? '✓ 通过 (≥0.25)' : '✗ 未达标'}
                        </span>
                      </div>
                      <div class="mono tabular-nums" style={{ fontSize: '12px' }}>
                        前65%训练 Sharpe {incResult.sharpeIS.toFixed(2)} → 后35%盲测 {incResult.sharpeOOS.toFixed(2)}
                      </div>
                      <div class="ws-muted">
                        以 {incResult.splitDate || '65%处'} 为界，检验“过去学到的规律”到后面新行情还灵不灵。
                      </div>
                    </div>

                    <div class="ws-gate-card">
                      <div class="ws-row">
                        <strong style={{ fontSize: '12.5px' }}>③ 恶劣滑点抗压（2.2×成本）</strong>
                        <span class={pillClass(incResult.sharpe2xCost >= 0 || incResult.sharpeFull <= 0 ? 'warn' : 'up')}>
                          {incResult.sharpeFull > 0 && incResult.sharpe2xCost < 0 ? '✗ 被成本击穿' : incResult.sharpe2xCost >= 0 ? '✓ 扛住压力' : '— 基准未盈利'}
                        </span>
                      </div>
                      <div class="mono tabular-nums" style={{ fontSize: '12px' }}>
                        全段 Sharpe {incResult.sharpeFull.toFixed(2)} → 2.2×成本 {incResult.sharpe2xCost.toFixed(2)}
                      </div>
                      <div class="ws-muted">
                        把佣金、印花税与滑点放大 2.2 倍，排查高频无效刷单策略。共成交 {incResult.trades} 笔，最大回撤 -{incResult.maxDD.toFixed(1)}%。
                      </div>
                    </div>

                    <div class="ws-gate-card">
                      <div class="ws-row">
                        <strong style={{ fontSize: '12.5px' }}>④ 防撞大运检测（CSCV PBO）</strong>
                        <span class={pillClass(incResult.pbo <= 0.55 ? 'down' : 'up')}>
                          {incResult.pbo <= 0.55 ? '✓ 通过 (≤55%)' : '✗ 过拟合 (>55%)'}
                        </span>
                      </div>
                      <div class="mono tabular-nums" style={{ fontSize: '12px' }}>
                        过拟合概率 PBO = {(incResult.pbo * 100).toFixed(1)}%
                      </div>
                      <div class="ws-muted">
                        把周边 6 组相近参数交叉对比，看“最佳参数”掉到中下游的概率，超过 55% 说明多半是碰运气。
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );

  // ③ Right Pane: Selected Strategy Rule Spec & Stop Discipline + Audit Summary
  const rightPane = (
    <div>
      {selectedPlayer && (
        <div class="ws-section">
          <div class="ws-head">
            <h3 class="ws-h3">{selectedPlayer.name} · 规则契约</h3>
            <PctBadge value={selectedPlayer.totalReturnPct} />
          </div>
          {selectedPlayer.tagline && (
            <div class="ws-hair-panel" style={{ fontSize: '12.5px' }}>
              {selectedPlayer.tagline}
            </div>
          )}
          <div class="ws-hair">
            <div class="ws-kpi-label" style={{ marginBottom: '4px' }}>开仓与选股规则 (ruleSpec)</div>
            <div class="ws-sub">{selectedPlayer.ruleSpec || arenaBundle?.ruleSummary || '遵循既定趋势突破信号'}</div>
          </div>
          <div class="ws-hair">
            <div class="ws-kpi-label" style={{ marginBottom: '4px' }}>硬止损与离场铁律 (stopRule)</div>
            <div class="ws-sub">{selectedPlayer.stopRule || '触发物理止损位无条件次日市价/触价离场'}</div>
          </div>
          {selectedPlayer.note && (
            <div class="ws-hair l2-only">
              <div class="ws-kpi-label" style={{ marginBottom: '4px' }}>最新交易日志批注</div>
              <div class="ws-muted">{selectedPlayer.note}</div>
            </div>
          )}
          <button
            type="button"
            class="action-btn"
            style={{ width: '100%' }}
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
            在 ② 复盘台实测该市场规则 →
          </button>
        </div>
      )}

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">赛场风控审计摘要</h3>
          <span class="mono ws-muted">{weeklyAudit?.asOfDate || arenaBundle?.seasonId}</span>
        </div>
        <div class="ws-hair">
          <div class="ws-row" style={{ marginBottom: '4px' }}>
            <span class="ws-muted">拦截违规 AI 订单数</span>
            <strong class="mono tabular-nums">
              {weeklyAudit?.stats?.arenaAudit?.rejectedAiOrderCount ?? 0} 笔
            </strong>
          </div>
          <div class="ws-row">
            <span class="ws-muted">会计恒等核验账户</span>
            <strong class="mono tabular-nums">
              {weeklyAudit?.stats?.arenaAudit?.accounting?.checkedAccounts ?? 11} 个{' '}
              {(weeklyAudit?.stats?.arenaAudit?.accounting?.anomalyCount ?? 0) === 0
                ? '(零异常)'
                : `(异常 ${weeklyAudit?.stats?.arenaAudit?.accounting?.anomalyCount} 项)`}
            </strong>
          </div>
        </div>
        {arenaBundle?.auditNotes && (
          <div class="ws-muted" style={{ fontSize: '12px', lineHeight: 1.55 }}>
            {typeof arenaBundle.auditNotes === 'string' ? (
              arenaBundle.auditNotes
            ) : (
              <div>
                {arenaBundle.auditNotes.cnAllowedUniverse && (
                  <div>· A股范围：{arenaBundle.auditNotes.cnAllowedUniverse}</div>
                )}
                {arenaBundle.auditNotes.cnCadence && (
                  <div>· A股节奏：{arenaBundle.auditNotes.cnCadence}</div>
                )}
                {arenaBundle.auditNotes.futuresCadence && (
                  <div>· 期货节奏：{arenaBundle.auditNotes.futuresCadence}</div>
                )}
                <div>
                  · 纪律锁：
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
      title="④ 赛场与孵化"
      subtitle="11 席虚拟盘实盘规则对决 × 周度恒等式与反事实审计 × 四重门禁策略打假车间"
      leftTitle={arenaMarket === 'cn' ? 'A股参赛策略席位' : '期货参赛策略席位'}
      leftMeta={`${players.length} 席`}
      rightTitle="策略契约 · 审计状态"
      rightMeta={selectedPlayer?.shortName || selectedPlayer?.name}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
