import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ThreePaneShell } from '../components/ThreePaneShell';
import {
  navigateTo,
  type MarketKind,
  type RouteState,
} from '../router/router';
import {
  cockpitActions,
  useCockpitStore,
  type CockpitState,
  type PortalArenaPlayer,
  type PortalFuturesSnapItem,
  type PortalIndexItem,
  type SectorIndexRow,
  type StockPoolIndexRow,
  type VideoEpisode,
} from '../store/cockpitStore';
import {
  formatCompactNumber,
  formatPrice,
  formatSignedPct,
  inferPriceDecimals,
  type AssetPrecisionKind,
} from '../utils/format';

// ---------------------------------------------------------------------------
// Lazy JSON chunk loader & domain metadata (styles live in web/styles/cockpit.css)
// ---------------------------------------------------------------------------

interface BarChunkPayload {
  kind?: 'sector' | 'stock';
  code?: string;
  detail?: {
    code?: string;
    name?: string;
    close?: number;
    chgPct?: number;
    cellNo?: number;
    cellLabel?: string;
    triggerPrice?: number;
    stopPrice?: number;
    stopPct?: number;
    spaceRR?: number;
    pLine?: { proj?: number; distPct?: number; exited?: boolean };
    box20?: [number, number];
    keyLevels?: Array<{ type: string; price: number; label: string }>;
    sysVerdict?: string;
    sys1?: { title?: string; chip?: string; text?: string };
    sys2?: { title?: string; chip?: string; posCap?: string; text?: string };
    sys3?: { title?: string; chip?: string; text?: string };
  };
  bars?: Array<[string, number, number, number, number, number?]>;
}

interface UziOverlayItem {
  code: string;
  name: string;
  vetoFlag?: 'green' | 'yellow' | 'red';
  vetoLabel?: string;
  eventWindow15d?: string;
  eliminateOrKeepReason?: string;
  visualCritic?: {
    chartGrade?: string;
    trapVisualCue?: string;
    verdictOneLine?: string;
  };
}

interface UziOverlayData {
  visualCriticByCode?: Record<string, UziOverlayItem['visualCritic']>;
  disciplineGuard?: { role?: string };
  runs?: Array<{ items?: UziOverlayItem[] }>;
}

interface ArenaBundlePlayerFull extends PortalArenaPlayer {
  equity?: number;
  stopRule?: string;
  holdings?: Array<{ code: string; name: string; stopPrice: number; pnlPct: number }>;
}

interface ArenaBundleData {
  markets?: {
    cn?: { players?: ArenaBundlePlayerFull[] };
    futures?: { players?: ArenaBundlePlayerFull[] };
  };
}

interface WeeklyAuditData {
  stats?: {
    uziCounterfactual?: { targetDays?: number; loggedDays?: number; totalEntries?: number };
    arenaAudit?: { accounting?: { checkedAccounts?: number } };
  };
  latestReport?: { summary?: string } | null;
}

interface EtfBarsData {
  etfBars?: Record<string, Array<[string, number, number, number, number, number?]>>;
}

const jsonCache = new Map<string, unknown>();
const jsonInFlight = new Map<string, Promise<unknown>>();

function useLazyJson<T>(url: string | null): { data: T | null } {
  const [data, setData] = useState<T | null>(() =>
    url && jsonCache.has(url) ? (jsonCache.get(url) as T) : null,
  );

  useEffect(() => {
    if (!url || typeof fetch !== 'function') {
      setData(null);
      return;
    }
    if (jsonCache.has(url)) {
      setData(jsonCache.get(url) as T);
      return;
    }
    let active = true;
    let p = jsonInFlight.get(url);
    if (!p) {
      p = fetch(url, { cache: 'no-cache' })
        .then((r) => (r.ok ? r.json() : null))
        .then((parsed) => {
          if (parsed) jsonCache.set(url, parsed);
          jsonInFlight.delete(url);
          return parsed;
        })
        .catch(() => {
          jsonInFlight.delete(url);
          return null;
        });
      jsonInFlight.set(url, p);
    }
    p.then((res) => {
      if (active) setData((res as T) ?? null);
    });
    return () => {
      active = false;
    };
  }, [url]);

  return { data };
}

interface EtfPreset {
  code: string;
  name: string;
  fallbackClose: number;
  fallbackChg: number;
  note: string;
}

const ASHARE_ETF_PRESETS: EtfPreset[] = [
  { code: '510300', name: '沪深300ETF', fallbackClose: 3.948, fallbackChg: 0, note: '沪市宽基 · 3位小数 · 免印花税' },
  { code: '588000', name: '科创50ETF', fallbackClose: 1.418, fallbackChg: 0.5, note: '科创板ETF · ±20% · 免印花税' },
  { code: '159915', name: '创业板ETF', fallbackClose: 2.326, fallbackChg: -0.6, note: '创业板ETF · ±20% · 免印花税' },
  { code: '588220', name: '科创100ETF', fallbackClose: 1.321, fallbackChg: 0.61, note: '科创成长ETF · ±20% · 免印花税' },
];

interface FuturesSpecPreset {
  sym: string;
  name: string;
  exchange: string;
  multiplier: number;
  marginRatePct: number;
  tick: number;
  presetClose?: number;
}

const FUTURES_SPEC_MAP: Record<string, FuturesSpecPreset> = {
  AU0: { sym: 'AU0', name: '沪金连续', exchange: 'SHFE', multiplier: 1000, marginRatePct: 10, tick: 0.02 },
  AG0: { sym: 'AG0', name: '沪银连续', exchange: 'SHFE', multiplier: 15, marginRatePct: 10, tick: 1 },
  CU0: { sym: 'CU0', name: '沪铜连续', exchange: 'SHFE', multiplier: 5, marginRatePct: 10, tick: 10 },
  SC0: { sym: 'SC0', name: '原油连续', exchange: 'INE', multiplier: 1000, marginRatePct: 10, tick: 0.1 },
  RB0: { sym: 'RB0', name: '螺纹连续', exchange: 'SHFE', multiplier: 10, marginRatePct: 10, tick: 1 },
  M0: { sym: 'M0', name: '豆粕连续', exchange: 'DCE', multiplier: 10, marginRatePct: 10, tick: 1 },
  HC0: { sym: 'HC0', name: '热卷连续', exchange: 'SHFE', multiplier: 10, marginRatePct: 10, tick: 1, presetClose: 3180 },
  I0: { sym: 'I0', name: '铁矿连续', exchange: 'DCE', multiplier: 100, marginRatePct: 10, tick: 0.5, presetClose: 768.5 },
  TA0: { sym: 'TA0', name: 'PTA连续', exchange: 'CZCE', multiplier: 5, marginRatePct: 10, tick: 2, presetClose: 4862 },
  SA0: { sym: 'SA0', name: '纯碱连续', exchange: 'CZCE', multiplier: 20, marginRatePct: 10, tick: 1, presetClose: 1456 },
  SI0: { sym: 'SI0', name: '工业硅连续', exchange: 'GFEX', multiplier: 5, marginRatePct: 10, tick: 5, presetClose: 11240 },
  LC0: { sym: 'LC0', name: '碳酸锂连续', exchange: 'GFEX', multiplier: 1, marginRatePct: 10, tick: 50, presetClose: 76450 },
};

const EXTENDED_FUTURES_LIST = ['HC0', 'I0', 'TA0', 'SA0', 'SI0', 'LC0'];

function isFuturesSymbol(raw = ''): boolean {
  const clean = raw.trim().toUpperCase();
  if (!clean || clean === 'COMM_FUT') return false;
  if (/^(?:SH|SZ|BJ)?\d{6}$/i.test(clean)) return false;
  return /^[A-Z]{1,3}\d{0,4}$/.test(clean);
}

function isEtfSymbol(raw = ''): boolean {
  return /^(?:sh|sz)?(?:51|56|58|159)\d{3,4}$/i.test(raw.trim());
}

function inferAShareKind(code: string): AssetPrecisionKind {
  if (isEtfSymbol(code)) return 'etf';
  if (/^(?:88|sh000|sz399|comm_fut)/i.test(code)) return 'index';
  return 'ashare';
}

function roundByPrecision(
  value: number,
  codeOrSymbol: string,
  kind?: AssetPrecisionKind,
  tick?: number,
): number {
  const dec = inferPriceDecimals(codeOrSymbol, kind, tick);
  const factor = 10 ** dec;
  const snapped = tick && tick > 0 ? Math.round(value / tick) * tick : value;
  return Math.round(snapped * factor) / factor;
}

function PctBadge({ pct }: { pct: number | null | undefined }): VNode {
  const f = formatSignedPct(pct);
  const cls = f.dir === 'up' ? 'tone-up' : f.dir === 'down' ? 'tone-down' : 'tone-flat';
  return <span class={`tabular-nums ${cls}`}>{f.text}</span>;
}

function pillClass(chip?: string): string {
  if (chip === 'chip-up' || chip === 'up') return 'badge-pill tone-up';
  if (chip === 'chip-down' || chip === 'down') return 'badge-pill tone-down';
  if (chip === 'chip-warn' || chip === 'warn') return 'badge-pill tone-warn';
  if (chip === 'chip-accent' || chip === 'accent') return 'badge-pill ws-chip-accent';
  return 'badge-pill';
}

function computeRangePct(
  close: number,
  lo?: number,
  hi?: number,
  prevClose?: number,
): number {
  if (typeof lo === 'number' && typeof hi === 'number' && hi > lo) {
    return Math.max(4, Math.min(100, Math.round(((close - lo) / (hi - lo)) * 100)));
  }
  if (typeof prevClose === 'number' && prevClose > 0) {
    return Math.max(8, Math.min(95, Math.round(50 + ((close - prevClose) / prevClose) * 1000)));
  }
  return 50;
}

function InstrumentRow({
  name,
  code,
  priceText,
  chgPct,
  selected,
  l1Meta,
  l2MetaLeft,
  l2MetaRight,
  bufferPct,
  bufferTone,
  onClick,
}: {
  name: string;
  code: string;
  priceText: string;
  chgPct?: number;
  selected?: boolean;
  l1Meta?: ComponentChildren;
  l2MetaLeft?: ComponentChildren;
  l2MetaRight?: ComponentChildren;
  bufferPct?: number;
  bufferTone?: string;
  onClick: () => void;
}): VNode {
  return (
    <button
      type="button"
      class={`data-row ws-row-btn ${selected ? 'is-selected' : ''}`}
      onClick={onClick}
    >
      <div class="data-row-main">
        <div style={{ minWidth: 0 }}>
          <span style={{ fontWeight: 600, fontSize: '12.5px' }}>{name}</span>
          <span class="ws-code">{code}</span>
        </div>
        <div class="tabular-nums" style={{ textAlign: 'right', flexShrink: 0 }}>
          <div style={{ fontWeight: 600, fontSize: '13px' }}>{priceText}</div>
          {typeof chgPct === 'number' && (
            <div style={{ fontSize: '11.5px' }}>
              <PctBadge pct={chgPct} />
            </div>
          )}
        </div>
      </div>
      {l1Meta && <div class="l1-only data-row-meta tabular-nums">{l1Meta}</div>}
      {(l2MetaLeft || typeof bufferPct === 'number') && (
        <div class="l2-only">
          {l2MetaLeft && (
            <div class="data-row-meta tabular-nums">
              <span>{l2MetaLeft}</span>
              {l2MetaRight && <span>{l2MetaRight}</span>}
            </div>
          )}
          {typeof bufferPct === 'number' && (
            <div class="stop-buffer-track">
              <div class={`stop-buffer-fill ${bufferTone || ''}`} style={{ width: `${bufferPct}%` }} />
            </div>
          )}
        </div>
      )}
    </button>
  );
}

function SysSystemCard({
  label,
  title,
  chip,
  text,
}: {
  label: string;
  title?: string;
  chip?: string;
  text?: string;
}): VNode {
  return (
    <div class="ws-hair">
      <div class="ws-row" style={{ marginBottom: '4px' }}>
        <strong style={{ fontSize: '12px' }}>{label}</strong>
        {title && <span class={pillClass(chip)}>{title}</span>}
      </div>
      <div class="ws-sub">{text}</div>
    </div>
  );
}

function MiniBarsSvg({
  bars,
  triggerPrice,
  stopPrice,
  pLineProj,
  code,
  kind,
}: {
  bars: Array<[string, number, number, number, number, number?]>;
  triggerPrice?: number;
  stopPrice?: number;
  pLineProj?: number;
  code: string;
  kind: AssetPrecisionKind;
}): VNode {
  const slice = bars.slice(-45);
  if (slice.length < 2) {
    return (
      <div class="ws-muted" style={{ padding: '18px 0', textAlign: 'center' }}>
        等待 K 线分片加载...
      </div>
    );
  }
  const w = 640;
  const h = 160;
  const padX = 10;
  const padY = 14;
  let minP = Infinity;
  let maxP = -Infinity;
  for (const b of slice) {
    if (b[3] < minP) minP = b[3];
    if (b[2] > maxP) maxP = b[2];
  }
  for (const ref of [triggerPrice, stopPrice, pLineProj]) {
    if (typeof ref === 'number' && Number.isFinite(ref) && ref > 0) {
      if (ref < minP) minP = ref;
      if (ref > maxP) maxP = ref;
    }
  }
  const span = Math.max(1e-6, maxP - minP);
  const toY = (p: number) => padY + (1 - (p - minP) / span) * (h - padY * 2);
  const stepX = (w - padX * 2) / slice.length;
  const linePts = slice
    .map((b, i) => `${(padX + (i + 0.5) * stepX).toFixed(1)},${toY(b[4]).toFixed(1)}`)
    .join(' ');

  const refLines: Array<{ val?: number; label: string; color: string; dash: string; below?: boolean }> = [
    { val: pLineProj, label: '高压线', color: 'var(--warn)', dash: '4 3' },
    { val: triggerPrice, label: '触发', color: 'var(--accent)', dash: '3 3' },
    { val: stopPrice, label: '止损', color: 'var(--down)', dash: '3 3', below: true },
  ];

  return (
    <div style={{ width: '100%', overflow: 'hidden' }}>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        style={{ width: '100%', height: '160px', display: 'block' }}
        role="img"
        aria-label={`${code} 近期日K走势预览`}
      >
        {refLines.map((rl) =>
          typeof rl.val === 'number' && rl.val > 0 ? (
            <g key={rl.label}>
              <line
                x1={padX}
                y1={toY(rl.val)}
                x2={w - padX}
                y2={toY(rl.val)}
                stroke={rl.color}
                strokeWidth="1"
                strokeDasharray={rl.dash}
              />
              <text
                x={rl.label === '高压线' ? w - padX - 2 : padX + 2}
                y={rl.below ? Math.min(h - 3, toY(rl.val) + 11) : Math.max(12, toY(rl.val) - 3)}
                fill={rl.color}
                fontSize="10"
                textAnchor={rl.label === '高压线' ? 'end' : 'start'}
              >
                {rl.label} {formatPrice(rl.val, code, kind)}
              </text>
            </g>
          ) : null,
        )}
        {slice.map((b, i) => {
          const x = padX + (i + 0.5) * stepX;
          const openY = toY(b[1]);
          const closeY = toY(b[4]);
          const col = b[4] >= b[1] ? 'var(--up)' : 'var(--down)';
          const bw = Math.max(2, stepX * 0.56);
          return (
            <g key={b[0]}>
              <line x1={x} y1={toY(b[2])} x2={x} y2={toY(b[3])} stroke={col} strokeWidth="1" />
              <rect
                x={x - bw / 2}
                y={Math.min(openY, closeY)}
                width={bw}
                height={Math.max(1.5, Math.abs(closeY - openY))}
                fill={col}
              />
            </g>
          );
        })}
        <polyline fill="none" stroke="var(--text-muted)" strokeOpacity="0.35" strokeWidth="1" points={linePts} />
      </svg>
      <div class="ws-row ws-muted tabular-nums" style={{ marginTop: '4px' }}>
        <span>{slice[0]?.[0]}</span>
        <span>
          区间 [{formatPrice(minP, code, kind)}, {formatPrice(maxP, code, kind)}] · {slice.length} 根
        </span>
        <span>{slice[slice.length - 1]?.[0]}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ① 今日中枢 (Today Workspace)
// ---------------------------------------------------------------------------

function TodayWorkspace({ route, store }: { route: RouteState; store: CockpitState }): VNode {
  const [sigFilter, setSigFilter] = useState<'B12' | 'ALL' | 'B1' | 'B2' | 'PRE_B' | 'S'>('B12');
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({});

  const snap = store.portalSnapshot;
  const idxData = store.sectorsIndex;
  const tradeDate = idxData?.tradeDate || snap?.tradeDate || '--';
  const broadGate = idxData?.broadGate;
  const indices = snap?.indices || [];
  const futuresSnap = snap?.futuresSnap || [];
  const replayReal = snap?.replayReal || {};
  const portal = snap?.portal;
  const gate = snap?.gate;
  const uzi = snap?.uzi;

  const prioritySectors = useMemo(() => {
    const order: Record<number, number> = { 6: 0, 9: 1, 5: 2, 8: 3 };
    return (idxData?.sectors || [])
      .filter((s) => s.cell === 6 || s.cell === 9 || s.cell === 5 || s.cell === 8)
      .slice()
      .sort((a, b) => (order[a.cell] ?? 9) - (order[b.cell] ?? 9) || b.score - a.score)
      .slice(0, 12);
  }, [idxData]);

  const filteredStocks = useMemo(() => {
    const pool = idxData?.stockPool || [];
    if (sigFilter === 'ALL') return pool;
    if (sigFilter === 'B12') return pool.filter((s) => s.sig === 'B1' || s.sig === 'B2');
    return pool.filter((s) => s.sig === sigFilter);
  }, [idxData, sigFilter]);

  const indexRangePct = (item: PortalIndexItem): number => {
    const bars = replayReal[item.code];
    if (bars && bars.length >= 2) {
      const recent = bars.slice(-20);
      let lo = Infinity;
      let hi = -Infinity;
      for (const b of recent) {
        if (b[3] < lo) lo = b[3];
        if (b[2] > hi) hi = b[2];
      }
      return computeRangePct(item.close, lo, hi, item.prevClose);
    }
    return computeRangePct(item.close, undefined, undefined, item.prevClose);
  };

  const gCounts = idxData?.summary?.gridCounts || {};
  const sigCounts = idxData?.summary?.signalCounts || {};
  const uziCounts = uzi?.counts;

  const leftPane = (
    <div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">核心指数</h3>
          <span class="ws-muted tabular-nums">{indices.length} 项</span>
        </div>
        {indices.map((item) => (
          <InstrumentRow
            key={item.code}
            name={item.name}
            code={item.code}
            priceText={formatPrice(item.close, item.code, 'index')}
            chgPct={item.chgPct}
            l1Meta={
              <>
                <span>{item.date}</span>
                <span>
                  {typeof item.prevClose === 'number'
                    ? `昨收 ${formatPrice(item.prevClose, item.code, 'index')}`
                    : ''}
                </span>
              </>
            }
            bufferPct={indexRangePct(item)}
            onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: item.code } })}
          />
        ))}
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">商品期货观察池</h3>
          <span class="ws-muted tabular-nums">{futuresSnap.length} 主连</span>
        </div>
        {futuresSnap.map((fut: PortalFuturesSnapItem) => {
          const pct = computeRangePct(fut.close, fut.lo20, fut.hi20);
          return (
            <InstrumentRow
              key={fut.sym}
              name={fut.name}
              code={fut.sym}
              priceText={formatPrice(fut.close, fut.sym, 'futures')}
              chgPct={fut.chg}
              l2MetaLeft={`20日 [${formatPrice(fut.lo20, fut.sym, 'futures')}, ${formatPrice(fut.hi20, fut.sym, 'futures')}]`}
              l2MetaRight={`${pct}%`}
              bufferPct={pct}
              bufferTone={pct <= 15 ? 'tone-down' : pct >= 85 ? 'tone-up' : ''}
              onClick={() => navigateTo('workbench', { market: 'futures', query: { symbol: fut.sym } })}
            />
          );
        })}
      </div>
    </div>
  );

  const centerPane = (
    <div class="pane-scroll" style={{ padding: 0 }}>
      <section class="bluf-strip">
        <div class="ws-row" style={{ flexWrap: 'wrap' }}>
          <div class="ws-wrap">
            <span class="badge-pill ws-chip-accent tabular-nums">交易日 {tradeDate}</span>
            {broadGate && (
              <span class="badge-pill tabular-nums">
                {broadGate.code} {broadGate.name} {formatPrice(broadGate.close, broadGate.code, 'index')} (
                <PctBadge pct={broadGate.chgPct} />)
              </span>
            )}
            {broadGate && (
              <span class="badge-pill tone-warn tabular-nums">
                高压线 {formatPrice(broadGate.pLineProj, broadGate.code, 'index')} · MA60{' '}
                {formatPrice(broadGate.ma60, broadGate.code, 'index')}
              </span>
            )}
          </div>
          <span class="badge-pill tone-warn" style={{ fontWeight: 600 }}>
            {broadGate?.posCap || portal?.regimeTag || '≤30% 快进快出'}
          </span>
        </div>

        <h2 style={{ margin: 0, fontSize: '15px', fontWeight: 600 }}>
          {portal?.headline || (store.loadingData ? '正在同步今日行情与三系统数据...' : '今日结论待同步')}
        </h2>
        <p class="ws-sub" style={{ margin: 0 }}>{portal?.summary || broadGate?.posture || ''}</p>
        {broadGate?.posture && (
          <div class="l2-only ws-muted" style={{ paddingTop: '6px', borderTop: '1px solid var(--border-hair)' }}>
            {broadGate.posture}
            {portal?.lastSyncNote ? ` · ${portal.lastSyncNote}` : ''}
          </div>
        )}

        <div class="bluf-kpi-grid tabular-nums" style={{ marginTop: '4px' }}>
          <div class="bluf-kpi">
            <div class="ws-kpi-label">全A 883421</div>
            <div class="ws-kpi-val">{broadGate ? formatPrice(broadGate.close, '883421', 'index') : '--'}</div>
            <div class="ws-muted">
              {broadGate ? <PctBadge pct={broadGate.chgPct} /> : '--'}
              <span class="l2-only"> · 距线 {broadGate ? `${formatCompactNumber(broadGate.distToPLinePct, 2)}%` : '--'}</span>
            </div>
          </div>
          <div class="bluf-kpi">
            <div class="ws-kpi-label">过高压线行业</div>
            <div class="ws-kpi-val">
              {idxData?.summary?.exitedPLineCount ?? '--'} / {idxData?.summary?.totalSectors ?? 90}
            </div>
            <div class="l1-only ws-muted">涨 {idxData?.summary?.upCount ?? 0} · 跌 {idxData?.summary?.downCount ?? 0}</div>
          </div>
          <div class="bluf-kpi">
            <div class="ws-kpi-label">#5 / #6 / #9 九宫格</div>
            <div class="ws-kpi-val">{gCounts['5'] ?? 0} / {gCounts['6'] ?? 0} / {gCounts['9'] ?? 0}</div>
            <div class="l2-only ws-muted">阀门 {broadGate?.posCap || '≤30% 快进快出'}</div>
          </div>
          <div class="bluf-kpi">
            <div class="ws-kpi-label">穿透信号 B1/B2/Pre-B/S</div>
            <div class="ws-kpi-val">
              {sigCounts.B1 ?? 0}/{sigCounts.B2 ?? 0}/{sigCounts.PRE_B ?? 0}/{sigCounts.S ?? 0}
            </div>
            <div class="l1-only ws-muted">总池 {idxData?.stockPool?.length ?? 0} 只</div>
          </div>
          <div class="bluf-kpi">
            <div class="ws-kpi-label">UZI 排雷统计</div>
            <div class="ws-kpi-val">
              <span class="tone-down">{uziCounts?.green ?? 0}绿</span> /{' '}
              <span class="tone-warn">{uziCounts?.yellow ?? 0}黄</span> /{' '}
              <span class="tone-up">{uziCounts?.red ?? 0}红</span>
            </div>
            <div class="l2-only ws-muted">
              首选 {uzi?.topPick || '--'} · 影子 {uzi?.shadowDays ?? 0}/{uzi?.shadowTarget ?? 20}日
            </div>
          </div>
        </div>
      </section>

      <div style={{ padding: 'var(--pane-pad)' }}>
        <section class="ws-section">
          <div class="ws-head">
            <h3 class="ws-h3">重点九宫格行业 (#6 预备 / #5 双临界 / #8 / #9)</h3>
            <span class="ws-muted tabular-nums">{prioritySectors.length} 个优先行业</span>
          </div>
          <div class="ws-table-wrap">
            <table class="ws-table">
              <thead>
                <tr>
                  <th>行业</th>
                  <th>九宫格</th>
                  <th>收盘</th>
                  <th>涨跌幅</th>
                  <th>高压线</th>
                  <th class="l2-only">空间 RR / 信号</th>
                  <th>下钻</th>
                </tr>
              </thead>
              <tbody class="tabular-nums">
                {prioritySectors.map((sec: SectorIndexRow) => (
                  <tr key={sec.code}>
                    <td>
                      <span style={{ fontWeight: 600 }}>{sec.name}</span>
                      <span class="ws-code">{sec.code}</span>
                    </td>
                    <td>
                      <span class={sec.cell === 6 || sec.cell === 9 ? 'badge-pill ws-chip-accent' : 'badge-pill'}>
                        #{sec.cell}
                      </span>
                    </td>
                    <td>{formatPrice(sec.close, sec.code, 'index')}</td>
                    <td><PctBadge pct={sec.chg} /></td>
                    <td><span class={sec.ex ? 'badge-pill tone-up' : 'badge-pill'}>{sec.ex ? '已过线' : '线下'}</span></td>
                    <td class="l2-only">{formatCompactNumber(sec.rr, 2)}:1 · {sec.cnt} 只</td>
                    <td>
                      <button type="button" class="ws-sm-btn" onClick={() => navigateTo('radar', { query: { sector: sec.code } })}>
                        #3 行业评估 →
                      </button>
                    </td>
                  </tr>
                ))}
                {prioritySectors.length === 0 && (
                  <tr><td colSpan={7} class="ws-muted">暂无重点行业数据</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section class="ws-section">
          <div class="ws-head">
            <h3 class="ws-h3">个股穿透信号池 (B1 / B2 / Pre-B / S)</h3>
            <div class="ws-wrap">
              {([
                ['B12', 'B1 + B2'],
                ['ALL', `全部 (${idxData?.stockPool?.length ?? 0})`],
                ['B1', 'B1'],
                ['B2', 'B2'],
                ['PRE_B', 'Pre-B'],
                ['S', 'S'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  class={`ws-sm-btn ${sigFilter === key ? 'is-active' : ''}`}
                  onClick={() => setSigFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div class="ws-table-wrap">
            <table class="ws-table">
              <thead>
                <tr>
                  <th>标的</th>
                  <th>信号</th>
                  <th>现价</th>
                  <th>涨跌幅</th>
                  <th class="l2-only">触发 / 止损 / RR</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody class="tabular-nums">
                {filteredStocks.map((stk: StockPoolIndexRow) => (
                  <tr key={stk.code}>
                    <td>
                      <span style={{ fontWeight: 600 }}>{stk.name}</span>
                      <span class="ws-code">{stk.code}</span>
                      <span class="l1-only ws-code">#{stk.cell}</span>
                    </td>
                    <td>
                      <span class={stk.sig === 'B1' || stk.sig === 'B2' ? 'badge-pill tone-up' : stk.sig === 'PRE_B' ? 'badge-pill tone-warn' : 'badge-pill tone-down'}>
                        {stk.sig}
                      </span>
                    </td>
                    <td>{formatPrice(stk.close, stk.code, inferAShareKind(stk.code))}</td>
                    <td><PctBadge pct={stk.chg} /></td>
                    <td class="l2-only">
                      触发 {formatPrice(stk.trig, stk.code, 'ashare')} · 损 {formatPrice(stk.stop, stk.code, 'ashare')} (-{formatCompactNumber(stk.spct, 1)}%) · RR {formatCompactNumber(stk.rr, 2)}
                    </td>
                    <td>
                      <div class="ws-wrap">
                        <button
                          type="button"
                          class="ws-sm-btn"
                          onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: stk.code, date: tradeDate } })}
                        >
                          ② 复盘验证 →
                        </button>
                        <button
                          type="button"
                          class="ws-sm-btn"
                          onClick={() => navigateTo('radar', { query: { symbol: stk.code, layer: 'uzi' } })}
                        >
                          排雷
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredStocks.length === 0 && (
                  <tr><td colSpan={6} class="ws-muted">当前筛选无匹配标的</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );

  const rightPane = (
    <div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">P0 / P1 焦点预警</h3>
          <span class="ws-muted tabular-nums">{portal?.focusAlerts?.length ?? 0} 条</span>
        </div>
        {(portal?.focusAlerts || []).map((a, idx) => (
          <div key={idx} class="ws-hair">
            <div style={{ marginBottom: '4px' }}><span class={pillClass(a.tone)}>{a.tag}</span></div>
            <div class="ws-sub">{a.text}</div>
          </div>
        ))}
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">今日执行清单</h3>
          <span class="ws-muted tabular-nums">{portal?.actionChecklist?.length ?? 0} 项</span>
        </div>
        {(portal?.actionChecklist || []).map((item) => {
          const checked = Boolean(checkedIds[item.id]);
          return (
            <label
              key={item.id}
              class="ws-hair"
              style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', cursor: 'pointer', opacity: checked ? 0.65 : 1 }}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => setCheckedIds((p) => ({ ...p, [item.id]: !p[item.id] }))}
                style={{ marginTop: '3px', width: '16px', height: '16px' }}
              />
              <span class="ws-sub" style={{ textDecoration: checked ? 'line-through' : 'none' }}>{item.text}</span>
            </label>
          );
        })}
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">2.0 三系统阀门共识</h3>
          <span class="ws-muted tabular-nums">{gate?.date || tradeDate}</span>
        </div>
        {gate?.consensus && <p class="ws-sub" style={{ margin: '0 0 8px' }}>{gate.consensus}</p>}
        {gate?.sys1 && <SysSystemCard label={`1.0 · ${gate.sys1.title}`} title="高压线" chip={gate.sys1.chip} text={gate.sys1.text} />}
        {gate?.sys2 && <SysSystemCard label={`2.0 · ${gate.sys2.cellLabel || '阀门'}`} title={gate.sys2.posCap || '总闸'} chip={gate.sys2.chip} text={gate.sys2.text} />}
        {gate?.sys3 && <SysSystemCard label={`3.0 · ${gate.sys3.title}`} title="Avalon" chip={gate.sys3.chip} text={gate.sys3.text} />}
      </div>

      {gate?.latestReview && (
        <div class="ws-section">
          <div class="ws-hair-panel">
            <div class="ws-row" style={{ marginBottom: '6px' }}>
              <div class="ws-wrap">
                <strong style={{ fontSize: '12.5px' }}>晚间复盘对齐</strong>
                <span class="badge-pill ws-chip-accent tabular-nums">{gate.latestReview.date} · {gate.latestReview.status || 'aligned'}</span>
              </div>
              {gate.latestReview.bvid && (
                <a
                  class="ext-link-btn"
                  href={`https://www.bilibili.com/video/${gate.latestReview.bvid}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="打开 B 站原视频"
                  aria-label="打开 B 站原视频"
                >
                  ↗
                </a>
              )}
            </div>
            <div style={{ fontWeight: 600, fontSize: '12.5px', marginBottom: '4px' }}>{gate.latestReview.title}</div>
            <div class="mono ws-muted" style={{ fontSize: '11px' }}>{gate.latestReview.bvid}</div>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      title="① 今日中枢"
      subtitle={`交易日 ${tradeDate} · 全A阀门 × 高压线 × 行业信号发车单`}
      topActions={
        <div class="ws-wrap">
          {portal?.regimeTag && <span class="badge-pill tone-warn">{portal.regimeTag}</span>}
          <button type="button" class="ws-sm-btn" onClick={() => void cockpitActions.refreshData()}>
            {store.loadingData ? '同步中...' : '刷新快照'}
          </button>
        </div>
      }
      leftTitle="重要指数与期货观察池"
      leftMeta={`${indices.length} 指数 · ${futuresSnap.length} 期货`}
      rightTitle="P0/P1 预警与 2.0 阀门"
      rightMeta={gate?.date || tradeDate}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}

// ---------------------------------------------------------------------------
// ② 复盘与回测 (Workbench Workspace - STRICT A-share / Futures Isolation)
// ---------------------------------------------------------------------------

function AShareOrderCalculator({
  symbol,
  defaultEntry,
  defaultStop,
  posCapText,
}: {
  symbol: string;
  defaultEntry: number;
  defaultStop: number;
  posCapText: string;
}): VNode {
  const isEtf = isEtfSymbol(symbol);
  const kind: AssetPrecisionKind = inferAShareKind(symbol);
  const [capital, setCapital] = useState<number>(200000);
  const [riskPct, setRiskPct] = useState<number>(1);
  const [entryPrice, setEntryPrice] = useState<number>(defaultEntry);
  const [stopPrice, setStopPrice] = useState<number>(defaultStop);
  const [ticketMsg, setTicketMsg] = useState<string>('');

  useEffect(() => {
    setEntryPrice(defaultEntry);
    setStopPrice(defaultStop);
    setTicketMsg('');
  }, [symbol, defaultEntry, defaultStop]);

  const riskBudget = Math.max(0, capital * (riskPct / 100));
  const riskPerShare = entryPrice - stopPrice;
  const validStop = entryPrice > 0 && stopPrice > 0 && riskPerShare > 0;
  const exactShares = validStop ? Math.floor((riskBudget / riskPerShare) / 100) * 100 : 0;
  const notional = exactShares * entryPrice;
  const weightPct = capital > 0 ? (notional / capital) * 100 : 0;
  const buyCommission = notional > 0 ? Math.max(5, notional * 0.00025) : 0;
  const transferFee = notional > 0 ? notional * 0.00001 : 0;
  const sellStampDuty = notional > 0 && !isEtf ? notional * 0.0005 : 0;
  const sellCommission = notional > 0 ? Math.max(5, notional * 0.00025) : 0;
  const roundTripCost = buyCommission + transferFee * 2 + sellStampDuty + sellCommission;

  return (
    <div>
      <div class="ws-hair-panel" style={{ borderColor: 'var(--up)' }}>
        <div style={{ fontWeight: 600, fontSize: '12px', color: 'var(--up)', marginBottom: '4px' }}>
          A股独立合规锁 · 禁止做空 · T+1 卖出锁
        </div>
        <div class="ws-muted">
          100 股整手 · {isEtf ? 'ETF 免印花税 (±20%/±10%)' : '股票卖出印花税 0.05% · 涨跌停拦截'} · 佣金万 2.5 (最低 ¥5)
        </div>
      </div>

      <div class="field-grid" style={{ marginBottom: '10px' }}>
        <div>
          <label class="field-label" for="as-capital">A股账户权益 (¥)</label>
          <input id="as-capital" class="field-input" type="number" step="10000" value={capital} onInput={(e) => setCapital(Number(e.currentTarget.value) || 0)} />
        </div>
        <div>
          <label class="field-label" for="as-risk">单笔风险预算 (%)</label>
          <input id="as-risk" class="field-input" type="number" step="0.25" min="0.1" max="5" value={riskPct} onInput={(e) => setRiskPct(Number(e.currentTarget.value) || 0)} />
        </div>
        <div>
          <label class="field-label" for="as-entry">买入价 ({isEtf ? '3位' : '2位'})</label>
          <input id="as-entry" class="field-input" type="number" step={isEtf ? '0.001' : '0.01'} value={entryPrice} onInput={(e) => setEntryPrice(Number(e.currentTarget.value) || 0)} />
        </div>
        <div>
          <label class="field-label" for="as-stop">止损价 (&lt;买价)</label>
          <input id="as-stop" class="field-input" type="number" step={isEtf ? '0.001' : '0.01'} value={stopPrice} onInput={(e) => setStopPrice(Number(e.currentTarget.value) || 0)} />
        </div>
      </div>

      {!validStop && <div class="ws-hair tone-up" style={{ fontSize: '12px' }}>止损价必须严格低于买入价（A股仅允许做多）。</div>}

      <div class="ws-hair tabular-nums" style={{ fontSize: '12.5px' }}>
        <div class="ws-row" style={{ marginBottom: '6px' }}>
          <span class="ws-muted">建议买入 (100股整手)</span>
          <strong style={{ fontSize: '15px', color: 'var(--accent)' }}>{exactShares.toLocaleString('en-US')} 股 ({exactShares / 100} 手)</strong>
        </div>
        <div class="ws-row" style={{ marginBottom: '4px' }}>
          <span class="ws-muted">风险预算 / 实际止损</span>
          <span>¥{formatCompactNumber(riskBudget, 0)} / ¥{formatCompactNumber(exactShares * Math.max(0, riskPerShare), 0)}</span>
        </div>
        <div class="ws-row" style={{ marginBottom: '4px' }}>
          <span class="ws-muted">占用市值 / 仓位比</span>
          <span>¥{formatCompactNumber(notional, 0)} ({formatCompactNumber(weightPct, 1)}%)</span>
        </div>
        <div class="ws-row" style={{ marginBottom: '4px' }}>
          <span class="ws-muted">每股止损距离</span>
          <span>{validStop ? `${formatPrice(riskPerShare, symbol, kind)} (-${formatCompactNumber((riskPerShare / entryPrice) * 100, 2)}%)` : '--'}</span>
        </div>
        <div class="ws-row">
          <span class="ws-muted">印花税 + 佣金过户双边</span>
          <span>{isEtf ? '免印花税' : `税 ¥${formatCompactNumber(sellStampDuty, 2)}`} · 总费 ¥{formatCompactNumber(roundTripCost, 2)}</span>
        </div>
      </div>

      {validStop && exactShares < 100 && (
        <div class="ws-hair badge-pill tone-warn" style={{ display: 'block', whiteSpace: 'normal', borderRadius: 'var(--radius-md)' }}>
          Avalon 不足 1 手保护：100 股最小止损 ¥{formatCompactNumber(riskPerShare * 100, 0)} 超出预算 ¥{formatCompactNumber(riskBudget, 0)}。
        </div>
      )}
      {weightPct > 30 && (
        <div class="ws-hair badge-pill tone-warn" style={{ display: 'block', whiteSpace: 'normal', borderRadius: 'var(--radius-md)' }}>
          大盘阀门提示 ({posCapText})：单笔占比 {formatCompactNumber(weightPct, 1)}% 偏高。
        </div>
      )}

      <button
        type="button"
        class="action-btn action-btn-primary"
        style={{ width: '100%' }}
        disabled={!validStop || exactShares < 100}
        onClick={() =>
          setTicketMsg(`已生成 A股 T+1 做多草案：${symbol} 买入 ${exactShares} 股 @ ${formatPrice(entryPrice, symbol, kind)}，次日起生效止损 @ ${formatPrice(stopPrice, symbol, kind)}。`)
        }
      >
        模拟买入开多 (仅做多 · T+1 锁定)
      </button>
      {ticketMsg && <div class="ws-hair-panel" style={{ marginTop: '8px', fontSize: '12px' }}>{ticketMsg}</div>}
    </div>
  );
}

function FuturesOrderCalculator({
  sym,
  defaultEntry,
  defaultStopLong,
  defaultStopShort,
  spec,
}: {
  sym: string;
  defaultEntry: number;
  defaultStopLong: number;
  defaultStopShort: number;
  spec: FuturesSpecPreset;
}): VNode {
  const [direction, setDirection] = useState<'long' | 'short'>('long');
  const [capital, setCapital] = useState<number>(200000);
  const [riskPct, setRiskPct] = useState<number>(1);
  const [multiplier, setMultiplier] = useState<number>(spec.multiplier);
  const [marginRatePct, setMarginRatePct] = useState<number>(spec.marginRatePct);
  const [entryPrice, setEntryPrice] = useState<number>(defaultEntry);
  const [stopPrice, setStopPrice] = useState<number>(defaultStopLong);
  const [ticketMsg, setTicketMsg] = useState<string>('');

  useEffect(() => {
    setMultiplier(spec.multiplier);
    setMarginRatePct(spec.marginRatePct);
    setEntryPrice(defaultEntry);
    setStopPrice(direction === 'long' ? defaultStopLong : defaultStopShort);
    setTicketMsg('');
  }, [sym, defaultEntry, defaultStopLong, defaultStopShort, spec.multiplier, spec.marginRatePct]);

  const onChangeDirection = (nextDir: 'long' | 'short') => {
    setDirection(nextDir);
    const dist = Math.abs(entryPrice - stopPrice) || entryPrice * 0.03;
    setStopPrice(roundByPrecision(nextDir === 'long' ? Math.max(0, entryPrice - dist) : entryPrice + dist, sym, 'futures', spec.tick));
    setTicketMsg('');
  };

  const riskBudget = Math.max(0, capital * (riskPct / 100));
  const stopDist = direction === 'long' ? entryPrice - stopPrice : stopPrice - entryPrice;
  const validStop = entryPrice > 0 && stopPrice > 0 && stopDist > 0 && multiplier > 0;
  const lossPerLot = validStop ? stopDist * multiplier : 0;
  const lots = lossPerLot > 0 ? Math.floor(riskBudget / lossPerLot) : 0;
  const notional = lots * entryPrice * multiplier;
  const marginOccupied = notional * (marginRatePct / 100);
  const marginPctOfCap = capital > 0 ? (marginOccupied / capital) * 100 : 0;
  const liqPrice = entryPrice > 0 ? entryPrice * (1 + (direction === 'long' ? -1 : 1) * (marginRatePct / 100)) : 0;

  return (
    <div>
      <div class="ws-hair-panel" style={{ borderColor: 'var(--accent)' }}>
        <div style={{ fontWeight: 600, fontSize: '12px', color: 'var(--accent)', marginBottom: '4px' }}>
          期货独立保证金锁 · T+0 多空双向
        </div>
        <div class="ws-muted">{spec.exchange} · 合约乘数 {multiplier} · 最小跳价 {spec.tick} · 逐日盯市强平核算</div>
      </div>

      <div class="field-grid" style={{ marginBottom: '10px' }}>
        <button
          type="button"
          class={`action-btn ${direction === 'long' ? 'tone-up' : ''}`}
          style={{ borderColor: direction === 'long' ? 'var(--up)' : undefined, fontWeight: direction === 'long' ? 600 : 500 }}
          onClick={() => onChangeDirection('long')}
        >
          ▲ 多开 (做多)
        </button>
        <button
          type="button"
          class={`action-btn ${direction === 'short' ? 'tone-down' : ''}`}
          style={{ borderColor: direction === 'short' ? 'var(--down)' : undefined, fontWeight: direction === 'short' ? 600 : 500 }}
          onClick={() => onChangeDirection('short')}
        >
          ▼ 空开 (做空)
        </button>
      </div>

      <div class="field-grid" style={{ marginBottom: '10px' }}>
        <div>
          <label class="field-label" for="fut-capital">期货权益 (¥)</label>
          <input id="fut-capital" class="field-input" type="number" step="10000" value={capital} onInput={(e) => setCapital(Number(e.currentTarget.value) || 0)} />
        </div>
        <div>
          <label class="field-label" for="fut-risk">单笔风险 (%)</label>
          <input id="fut-risk" class="field-input" type="number" step="0.25" value={riskPct} onInput={(e) => setRiskPct(Number(e.currentTarget.value) || 0)} />
        </div>
        <div>
          <label class="field-label" for="fut-mult">合约乘数</label>
          <input id="fut-mult" class="field-input" type="number" min="1" value={multiplier} onInput={(e) => setMultiplier(Number(e.currentTarget.value) || 1)} />
        </div>
        <div>
          <label class="field-label" for="fut-margin">保证金率 (%)</label>
          <input id="fut-margin" class="field-input" type="number" step="1" min="3" max="50" value={marginRatePct} onInput={(e) => setMarginRatePct(Number(e.currentTarget.value) || 10)} />
        </div>
        <div>
          <label class="field-label" for="fut-entry">开仓价</label>
          <input id="fut-entry" class="field-input" type="number" step={String(spec.tick)} value={entryPrice} onInput={(e) => setEntryPrice(Number(e.currentTarget.value) || 0)} />
        </div>
        <div>
          <label class="field-label" for="fut-stop">2N 止损 ({direction === 'long' ? '<开仓' : '>开仓'})</label>
          <input id="fut-stop" class="field-input" type="number" step={String(spec.tick)} value={stopPrice} onInput={(e) => setStopPrice(Number(e.currentTarget.value) || 0)} />
        </div>
      </div>

      {!validStop && (
        <div class="ws-hair tone-warn" style={{ fontSize: '12px' }}>
          {direction === 'long' ? '多开止损须低于开仓价。' : '空开止损须高于开仓价。'}
        </div>
      )}

      <div class="ws-hair tabular-nums" style={{ fontSize: '12.5px' }}>
        <div class="ws-row" style={{ marginBottom: '6px' }}>
          <span class="ws-muted">建议开仓手数</span>
          <strong style={{ fontSize: '15px', color: 'var(--accent)' }}>{lots} 手</strong>
        </div>
        <div class="ws-row" style={{ marginBottom: '4px' }}>
          <span class="ws-muted">风险预算 / 每手止损</span>
          <span>¥{formatCompactNumber(riskBudget, 0)} / ¥{formatCompactNumber(lossPerLot, 0)}</span>
        </div>
        <div class="ws-row" style={{ marginBottom: '4px' }}>
          <span class="ws-muted">名义价值 / 保证金占用 ({marginRatePct}%)</span>
          <span>¥{formatCompactNumber(marginOccupied, 0)} ({formatCompactNumber(marginPctOfCap, 1)}%)</span>
        </div>
        <div class="ws-row">
          <span class="ws-muted">逐日盯市强平阈值</span>
          <span class="tone-warn" style={{ fontWeight: 600 }}>{formatPrice(liqPrice, sym, 'futures', spec.tick)}</span>
        </div>
      </div>

      {validStop && lots === 0 && (
        <div class="ws-hair badge-pill tone-warn" style={{ display: 'block', whiteSpace: 'normal', borderRadius: 'var(--radius-md)' }}>
          单手止损 ¥{formatCompactNumber(lossPerLot, 0)} 超过预算 ¥{formatCompactNumber(riskBudget, 0)}，建议放弃。
        </div>
      )}

      <button
        type="button"
        class="action-btn action-btn-primary"
        style={{ width: '100%' }}
        disabled={!validStop || lots < 1}
        onClick={() =>
          setTicketMsg(`已生成期货 T+0 ${direction === 'long' ? '多开' : '空开'}草案：${sym} ${lots} 手 @ ${formatPrice(entryPrice, sym, 'futures', spec.tick)}，即时生效 2N 止损 @ ${formatPrice(stopPrice, sym, 'futures', spec.tick)}。`)
        }
      >
        {direction === 'long' ? '模拟多开委托 (T+0)' : '模拟空开委托 (T+0)'}
      </button>
      {ticketMsg && <div class="ws-hair-panel" style={{ marginTop: '8px', fontSize: '12px' }}>{ticketMsg}</div>}
    </div>
  );
}

function WorkbenchWorkspace({ route, store }: { route: RouteState; store: CockpitState }): VNode {
  const isFutures = route.market === 'futures';
  const rawSym = (route.query.symbol || '').trim();
  const activeSymbol = isFutures
    ? isFuturesSymbol(rawSym)
      ? rawSym.toUpperCase()
      : 'RB0'
    : rawSym && !isFuturesSymbol(rawSym)
      ? rawSym
      : '510300';

  const snap = store.portalSnapshot;
  const idxData = store.sectorsIndex;

  const hasChunk =
    !isFutures &&
    Boolean(
      idxData?.stockPool.some((s) => s.code === activeSymbol) ||
        idxData?.sectors.some((s) => s.code === activeSymbol),
    );
  const { data: chunkData } = useLazyJson<BarChunkPayload>(
    hasChunk ? `./observatory/data/bars_chunks/${activeSymbol}.json` : null,
  );
  const { data: etfData } = useLazyJson<EtfBarsData>(!isFutures ? './observatory/data/arena_etf_bars.json' : null);

  const [stepOffset, setStepOffset] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [blindMode, setBlindMode] = useState<boolean>(false);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);

  useEffect(() => {
    setStepOffset(0);
    setIsPlaying(false);
  }, [activeSymbol, route.market]);

  useEffect(() => {
    if (!isPlaying) return;
    const t = window.setInterval(() => setStepOffset((p) => (p > 0 ? p - 1 : 0)), 550);
    return () => window.clearInterval(t);
  }, [isPlaying]);

  const etfRows = useMemo(() => {
    const etfBars = etfData?.etfBars || {};
    return ASHARE_ETF_PRESETS.map((p) => {
      const bars = etfBars[p.code];
      if (bars && bars.length >= 2) {
        const last = bars[bars.length - 1];
        const prev = bars[bars.length - 2];
        const chg = prev[4] > 0 ? ((last[4] - prev[4]) / prev[4]) * 100 : p.fallbackChg;
        return { ...p, close: last[4], chg, bars };
      }
      return { ...p, close: p.fallbackClose, chg: p.fallbackChg, bars: undefined };
    });
  }, [etfData]);

  const activeAShareMeta = useMemo(() => {
    if (isFutures) return null;
    const etf = etfRows.find((e) => e.code === activeSymbol);
    if (etf) {
      return { code: etf.code, name: etf.name, kind: 'etf' as AssetPrecisionKind, close: etf.close, chg: etf.chg, trig: etf.close, stop: roundByPrecision(etf.close * 0.94, etf.code, 'etf'), bars: etf.bars };
    }
    const stk = idxData?.stockPool.find((s) => s.code === activeSymbol);
    if (stk) {
      return { code: stk.code, name: stk.name, kind: inferAShareKind(stk.code), close: stk.close, chg: stk.chg, trig: stk.trig, stop: stk.stop, bars: chunkData?.bars };
    }
    const sec = idxData?.sectors.find((s) => s.code === activeSymbol);
    if (sec) {
      return { code: sec.code, name: sec.name, kind: 'index' as AssetPrecisionKind, close: sec.close, chg: sec.chg, trig: sec.close, stop: roundByPrecision(sec.close * 0.93, sec.code, 'index'), bars: chunkData?.bars };
    }
    const idxItem = snap?.indices?.find((i) => i.code === activeSymbol);
    const replayBars = snap?.replayReal?.[activeSymbol];
    if (idxItem) {
      return {
        code: idxItem.code,
        name: idxItem.name,
        kind: 'index' as AssetPrecisionKind,
        close: idxItem.close,
        chg: idxItem.chgPct,
        trig: idxItem.close,
        stop: roundByPrecision(idxItem.close * 0.95, idxItem.code, 'index'),
        bars: replayBars?.map((b) => [b[0], b[1], b[2], b[3], b[4], 0] as [string, number, number, number, number, number?]),
      };
    }
    return {
      code: activeSymbol,
      name: chunkData?.detail?.name || activeSymbol,
      kind: inferAShareKind(activeSymbol),
      close: chunkData?.detail?.close ?? 3.948,
      chg: chunkData?.detail?.chgPct ?? 0,
      trig: chunkData?.detail?.triggerPrice ?? 3.948,
      stop: chunkData?.detail?.stopPrice ?? 3.65,
      bars: chunkData?.bars,
    };
  }, [isFutures, activeSymbol, etfRows, idxData, snap, chunkData]);

  const activeFuturesMeta = useMemo(() => {
    if (!isFutures) return null;
    const live = snap?.futuresSnap?.find((f) => f.sym === activeSymbol);
    const spec = FUTURES_SPEC_MAP[activeSymbol] || { sym: activeSymbol, name: live?.name || activeSymbol, exchange: 'SHFE', multiplier: 10, marginRatePct: 10, tick: 1 };
    const close = live?.close ?? spec.presetClose ?? 3000;
    const lo20 = live?.lo20 ?? close * 0.96;
    const hi20 = live?.hi20 ?? close * 1.04;
    const dist = Math.max(close * 0.025, (hi20 - lo20) * 0.25);
    return {
      sym: activeSymbol,
      name: live?.name || spec.name,
      close,
      chg: live?.chg ?? 0,
      lo20,
      hi20,
      spec,
      stopLong: roundByPrecision(close - dist, activeSymbol, 'futures', spec.tick),
      stopShort: roundByPrecision(close + dist, activeSymbol, 'futures', spec.tick),
    };
  }, [isFutures, activeSymbol, snap]);

  const rawBars = useMemo(() => {
    if (isFutures) {
      return snap?.replayReal?.['comm_fut']?.map((b) => [b[0], b[1], b[2], b[3], b[4], 0] as [string, number, number, number, number, number?]) || [];
    }
    return activeAShareMeta?.bars || [];
  }, [isFutures, snap, activeAShareMeta]);

  const visibleBars = useMemo(() => {
    if (!rawBars.length) return [];
    return rawBars.slice(0, Math.max(10, rawBars.length - stepOffset));
  }, [rawBars, stepOffset]);

  const leftPane = isFutures ? (
    <div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">期货主连实时快照</h3>
          <span class="ws-muted tabular-nums">{snap?.futuresSnap?.length ?? 0} 品种</span>
        </div>
        {(snap?.futuresSnap || []).map((fut) => {
          const pct = computeRangePct(fut.close, fut.lo20, fut.hi20);
          return (
            <InstrumentRow
              key={fut.sym}
              name={fut.name}
              code={fut.sym}
              priceText={formatPrice(fut.close, fut.sym, 'futures')}
              chgPct={fut.chg}
              selected={fut.sym === activeSymbol}
              l2MetaLeft={`20日 [${formatPrice(fut.lo20, fut.sym, 'futures')}, ${formatPrice(fut.hi20, fut.sym, 'futures')}]`}
              l2MetaRight={`${pct}%`}
              bufferPct={pct}
              onClick={() => navigateTo('workbench', { market: 'futures', query: { symbol: fut.sym, date: route.query.date } })}
            />
          );
        })}
      </div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">扩展商品合约</h3>
          <span class="ws-muted tabular-nums">{EXTENDED_FUTURES_LIST.length} 合约</span>
        </div>
        {EXTENDED_FUTURES_LIST.map((sym) => {
          const spec = FUTURES_SPEC_MAP[sym];
          return (
            <InstrumentRow
              key={sym}
              name={spec.name}
              code={sym}
              priceText={formatPrice(spec.presetClose, sym, 'futures', spec.tick)}
              selected={sym === activeSymbol}
              l1Meta={<><span>{spec.exchange} · 乘数 {spec.multiplier}</span><span>保证金 {spec.marginRatePct}%</span></>}
              onClick={() => navigateTo('workbench', { market: 'futures', query: { symbol: sym, date: route.query.date } })}
            />
          );
        })}
      </div>
    </div>
  ) : (
    <div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">场内 ETF (3位小数)</h3>
          <span class="ws-muted tabular-nums">{etfRows.length} 只</span>
        </div>
        {etfRows.map((etf) => (
          <InstrumentRow
            key={etf.code}
            name={etf.name}
            code={etf.code}
            priceText={formatPrice(etf.close, etf.code, 'etf')}
            chgPct={etf.chg}
            selected={etf.code === activeSymbol}
            l2MetaLeft={etf.note}
            onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: etf.code, date: route.query.date } })}
          />
        ))}
      </div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">信号池标的 (2位小数)</h3>
          <span class="ws-muted tabular-nums">{idxData?.stockPool?.length ?? 0} 只</span>
        </div>
        {(idxData?.stockPool || []).map((stk) => (
          <InstrumentRow
            key={stk.code}
            name={stk.name}
            code={stk.code}
            priceText={formatPrice(stk.close, stk.code, inferAShareKind(stk.code))}
            chgPct={stk.chg}
            selected={stk.code === activeSymbol}
            l2MetaLeft={`${stk.sig} · 损 ${formatPrice(stk.stop, stk.code, 'ashare')}`}
            l2MetaRight={`RR ${formatCompactNumber(stk.rr, 2)}`}
            onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: stk.code, date: route.query.date } })}
          />
        ))}
      </div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">大盘指数基准</h3>
          <span class="ws-muted tabular-nums">{snap?.indices?.length ?? 0} 指数</span>
        </div>
        {(snap?.indices || []).map((idxItem) => (
          <InstrumentRow
            key={idxItem.code}
            name={idxItem.name}
            code={idxItem.code}
            priceText={formatPrice(idxItem.close, idxItem.code, 'index')}
            chgPct={idxItem.chgPct}
            selected={idxItem.code === activeSymbol}
            onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: idxItem.code, date: route.query.date } })}
          />
        ))}
      </div>
    </div>
  );

  const centerPane = (
    <div class="pane-scroll ws-col-scroll">
      <div class="ws-row" style={{ flexWrap: 'wrap' }}>
        <div class="ws-wrap">
          <span class="market-badge" style={{ borderColor: isFutures ? 'var(--accent)' : 'var(--up)', color: isFutures ? 'var(--accent)' : 'var(--up)' }}>
            {isFutures ? '期货独立账户 · T+0 · 多空双向 · 逐日盯市' : 'A股独立账户 · T+1 · 仅做多 · 100股整手'}
          </span>
          <span class="badge-pill mono">
            {blindMode ? '盲复盘遮蔽中' : isFutures ? `${activeFuturesMeta?.name} (${activeFuturesMeta?.sym})` : `${activeAShareMeta?.name} (${activeAShareMeta?.code})`}
          </span>
          {route.query.date && <span class="badge-pill ws-chip-accent tabular-nums">来源日期 {route.query.date}</span>}
        </div>
        <div class="tabular-nums ws-wrap">
          {isFutures && activeFuturesMeta ? (
            <>
              <strong style={{ fontSize: '18px' }}>{formatPrice(activeFuturesMeta.close, activeFuturesMeta.sym, 'futures', activeFuturesMeta.spec.tick)}</strong>
              <PctBadge pct={activeFuturesMeta.chg} />
            </>
          ) : (
            activeAShareMeta && (
              <>
                <strong style={{ fontSize: '18px' }}>{formatPrice(activeAShareMeta.close, activeAShareMeta.code, activeAShareMeta.kind)}</strong>
                <PctBadge pct={activeAShareMeta.chg} />
              </>
            )
          )}
        </div>
      </div>

      <div class="stage-box ws-stage-card">
        <div class="ws-head">
          <div class="ws-wrap">
            <span class="badge-pill ws-chip-accent">Layer 0 底图 (Path Batching)</span>
            <span class="badge-pill">Layer 1 2N 止损走廊</span>
            <span class="badge-pill">Layer 2 十字准星 (&lt;0.1ms)</span>
          </div>
          <span class="ws-muted tabular-nums">Phase 2 120fps Canvas 舞台槽位</span>
        </div>

        {visibleBars.length >= 2 ? (
          <MiniBarsSvg
            bars={visibleBars}
            triggerPrice={isFutures ? activeFuturesMeta?.close : activeAShareMeta?.trig}
            stopPrice={isFutures ? activeFuturesMeta?.stopLong : activeAShareMeta?.stop}
            pLineProj={chunkData?.detail?.pLine?.proj}
            code={activeSymbol}
            kind={isFutures ? 'futures' : activeAShareMeta?.kind || 'ashare'}
          />
        ) : (
          <div class="ws-hair-panel tabular-nums" style={{ margin: '8px 0' }}>
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>
              {isFutures ? `${activeFuturesMeta?.name} (${activeFuturesMeta?.sym}) 合约参数预览` : `${activeAShareMeta?.name} (${activeAShareMeta?.code}) 标的预览`}
            </div>
            <div class="ws-sub">
              {isFutures && activeFuturesMeta
                ? `现价 ${formatPrice(activeFuturesMeta.close, activeFuturesMeta.sym, 'futures', activeFuturesMeta.spec.tick)} · 20日 [${formatPrice(activeFuturesMeta.lo20, activeFuturesMeta.sym, 'futures')}, ${formatPrice(activeFuturesMeta.hi20, activeFuturesMeta.sym, 'futures')}] · 乘数 ${activeFuturesMeta.spec.multiplier} · 保证金 ${activeFuturesMeta.spec.marginRatePct}%`
                : `现价 ${formatPrice(activeAShareMeta?.close, activeSymbol, activeAShareMeta?.kind)} · 触发 ${formatPrice(activeAShareMeta?.trig, activeSymbol, activeAShareMeta?.kind)} · 止损 ${formatPrice(activeAShareMeta?.stop, activeSymbol, activeAShareMeta?.kind)}`}
            </div>
          </div>
        )}

        <div class="ws-row" style={{ marginTop: '12px', paddingTop: '10px', borderTop: '1px solid var(--border-hair)', flexWrap: 'wrap' }}>
          <div class="ws-wrap">
            <button type="button" class="ws-sm-btn" onClick={() => setStepOffset((p) => (rawBars.length > 15 ? Math.min(rawBars.length - 15, p + 1) : p + 1))}>◀ 后退1根</button>
            <button type="button" class="ws-sm-btn" onClick={() => setStepOffset((p) => Math.max(0, p - 1))}>单步前进 ▶</button>
            <button type="button" class={`ws-sm-btn ${isPlaying ? 'is-active' : ''}`} onClick={() => setIsPlaying((p) => !p)}>{isPlaying ? '⏸ 暂停' : '▶ 播放'}</button>
            <button type="button" class={`ws-sm-btn ${blindMode ? 'is-active' : ''}`} onClick={() => setBlindMode((b) => !b)}>{blindMode ? '解除盲复盘' : '盲复盘'}</button>
          </div>
          <button type="button" class={`ws-sm-btn ${drawerOpen ? 'is-active' : ''}`} onClick={() => setDrawerOpen((d) => !d)}>
            {drawerOpen ? '收起回测抽屉' : '回测抽屉'}
          </button>
        </div>

        {drawerOpen && (
          <div class="ws-hair-panel tabular-nums" style={{ marginTop: '10px', marginBottom: 0 }}>
            <div class="ws-row" style={{ marginBottom: '6px' }}>
              <strong style={{ fontSize: '12.5px' }}>绩效与成交归因抽屉 (Phase 2 Worker 内核接入槽)</strong>
              <span class="badge-pill">leakProbe · CSCV · 零未来函数</span>
            </div>
            <div class="ws-sub">
              统一调用 <code class="mono">src/core/orders.js</code> + <code class="mono">src/core/backtestEngine.js</code>（次根开盘成交 · 严格区分 {isFutures ? '期货 T+0 逐日盯市' : 'A股 T+1 涨跌停与印花税'}）。
              {chunkData?.detail?.sysVerdict ? ` 当前诊断：${chunkData.detail.sysVerdict}` : ''}
            </div>
          </div>
        )}
      </div>

      {chunkData?.detail?.keyLevels && chunkData.detail.keyLevels.length > 0 && (
        <div class="ws-section">
          <div class="ws-head">
            <h3 class="ws-h3">关键物理位与止损参考</h3>
            <span class="ws-muted tabular-nums">{chunkData.detail.keyLevels.length} 个</span>
          </div>
          <div class="ws-wrap tabular-nums">
            {chunkData.detail.keyLevels.map((lv, idx) => (
              <span key={idx} class="badge-pill">{lv.label}: {formatPrice(lv.price, activeSymbol, activeAShareMeta?.kind)}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  const rightPane = isFutures ? (
    activeFuturesMeta ? (
      <FuturesOrderCalculator
        sym={activeFuturesMeta.sym}
        defaultEntry={activeFuturesMeta.close}
        defaultStopLong={activeFuturesMeta.stopLong}
        defaultStopShort={activeFuturesMeta.stopShort}
        spec={activeFuturesMeta.spec}
      />
    ) : (
      <div class="ws-muted">请选择期货合约</div>
    )
  ) : activeAShareMeta ? (
    <AShareOrderCalculator
      symbol={activeAShareMeta.code}
      defaultEntry={activeAShareMeta.trig || activeAShareMeta.close}
      defaultStop={activeAShareMeta.stop}
      posCapText={idxData?.broadGate?.posCap || '≤30% 快进快出'}
    />
  ) : (
    <div class="ws-muted">请选择 A股标的</div>
  );

  return (
    <ThreePaneShell
      route={route}
      title="② 复盘与回测"
      subtitle={isFutures ? '期货账户模式 · T+0 双向保证金 · 逐日盯市' : 'A股账户模式 · T+1 仅做多 · 100股整手'}
      topActions={
        <div class="market-lock-bar" role="group" aria-label="市场账户隔离切换" style={{ minWidth: 0, maxWidth: '100%', overflowX: 'auto', scrollbarWidth: 'none' }}>
          <button
            type="button"
            class={`market-lock-btn ${!isFutures ? 'is-active' : ''}`}
            onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: isFuturesSymbol(activeSymbol) ? '510300' : activeSymbol, date: route.query.date } })}
          >
            A股账户 (T+1 · 仅做多 · 100股整手 · 涨跌停 · 印花税)
          </button>
          <button
            type="button"
            class={`market-lock-btn ${isFutures ? 'is-active' : ''}`}
            onClick={() => navigateTo('workbench', { market: 'futures', query: { symbol: isFuturesSymbol(activeSymbol) ? activeSymbol : 'RB0', date: route.query.date } })}
          >
            期货账户 (T+0 · 保证金 · 多空双向 · 逐日盯市强平)
          </button>
        </div>
      }
      leftTitle={isFutures ? '期货主连池' : 'A股自选池'}
      leftMeta={isFutures ? '动态跳价精度' : 'ETF 3位 / 个股 2位'}
      rightTitle={isFutures ? '期货双向仓位与 2N 反算' : 'A股做多仓位与 2N 反算'}
      rightMeta={isFutures ? 'T+0 保证金' : 'T+1 仅做多'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}

// ---------------------------------------------------------------------------
// ③ 行业与排雷 (Radar Workspace)
// ---------------------------------------------------------------------------

type RadarFilter = 'ALL' | 'CELL5' | 'CELL6' | 'CELL9' | 'EXITED' | 'B1' | 'B2' | 'PRE_B';

function RadarWorkspace({ route, store }: { route: RouteState; store: CockpitState }): VNode {
  const [filter, setFilter] = useState<RadarFilter>('ALL');
  const [search, setSearch] = useState<string>('');

  const idxData = store.sectorsIndex;
  const snap = store.portalSnapshot;
  const tradeDate = idxData?.tradeDate || snap?.tradeDate || '--';
  const uziEnabled = route.query.layer === 'uzi';

  const querySymbol = route.query.symbol || '';
  const querySector = route.query.sector || '';
  const selectedType: 'stock' | 'sector' = querySymbol ? 'stock' : 'sector';
  const selectedCode = querySymbol || querySector || idxData?.sectors[0]?.code || idxData?.stockPool[0]?.code || '881148';

  const { data: chunkData } = useLazyJson<BarChunkPayload>(selectedCode ? `./observatory/data/bars_chunks/${selectedCode}.json` : null);
  const { data: uziOverlay } = useLazyJson<UziOverlayData>(uziEnabled ? './observatory/data/uzi_overlay.json' : null);

  const q = search.trim().toLowerCase();

  const filteredSectors = useMemo(() => {
    return (idxData?.sectors || []).filter((s) => {
      if (q && !s.name.toLowerCase().includes(q) && !s.code.toLowerCase().includes(q)) return false;
      if (filter === 'CELL5') return s.cell === 5;
      if (filter === 'CELL6') return s.cell === 6;
      if (filter === 'CELL9') return s.cell === 9;
      if (filter === 'EXITED') return s.ex === 1;
      if (filter === 'B1' || filter === 'B2' || filter === 'PRE_B') {
        return idxData?.stockPool.some((stk) => stk.sec === s.code && stk.sig === filter);
      }
      return true;
    });
  }, [idxData, filter, q]);

  const filteredStocks = useMemo(() => {
    const secExMap = new Map((idxData?.sectors || []).map((s) => [s.code, s.ex === 1]));
    return (idxData?.stockPool || []).filter((stk) => {
      if (q && !stk.name.toLowerCase().includes(q) && !stk.code.toLowerCase().includes(q)) return false;
      if (filter === 'CELL5') return stk.cell === 5;
      if (filter === 'CELL6') return stk.cell === 6;
      if (filter === 'CELL9') return stk.cell === 9;
      if (filter === 'EXITED') return Boolean(secExMap.get(stk.sec));
      if (filter === 'B1' || filter === 'B2' || filter === 'PRE_B') return stk.sig === filter;
      return true;
    });
  }, [idxData, filter, q]);

  const selectedStock = idxData?.stockPool.find((s) => s.code === selectedCode);
  const selectedSector = idxData?.sectors.find((s) => s.code === (selectedStock ? selectedStock.sec : selectedCode));

  const toggleUziLayer = () => {
    navigateTo('radar', {
      query: {
        sector: selectedType === 'sector' ? selectedCode : undefined,
        symbol: selectedType === 'stock' ? selectedCode : undefined,
        layer: uziEnabled ? undefined : 'uzi',
      },
    });
  };

  const uziItem = useMemo(() => {
    if (!uziEnabled || !uziOverlay) return null;
    const found = (uziOverlay.runs?.[0]?.items || []).find((it) => it.code === selectedCode);
    if (found) return found;
    const vc = uziOverlay.visualCriticByCode?.[selectedCode];
    return vc ? ({ code: selectedCode, name: selectedStock?.name || selectedCode, visualCritic: vc } as UziOverlayItem) : null;
  }, [uziEnabled, uziOverlay, selectedCode, selectedStock]);

  const leftPane = (
    <div>
      <div class="ws-section">
        <input class="field-input" type="search" placeholder="搜索 90 行业 / 38 信号股..." value={search} onInput={(e) => setSearch(e.currentTarget.value)} aria-label="搜索行业或个股" />
        <div class="ws-wrap" style={{ marginTop: '8px' }}>
          {([
            ['ALL', '全部'],
            ['CELL5', '#5双临界'],
            ['CELL6', '#6预备'],
            ['CELL9', '#9主升'],
            ['EXITED', '过高压线'],
            ['B1', 'B1'],
            ['B2', 'B2'],
            ['PRE_B', 'PRE_B'],
          ] as const).map(([key, label]) => (
            <button key={key} type="button" class={`ws-sm-btn ${filter === key ? 'is-active' : ''}`} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">信号股池</h3>
          <span class="ws-muted tabular-nums">{filteredStocks.length} 只</span>
        </div>
        {filteredStocks.map((stk) => (
          <InstrumentRow
            key={stk.code}
            name={stk.name}
            code={stk.code}
            priceText={formatPrice(stk.close, stk.code, inferAShareKind(stk.code))}
            chgPct={stk.chg}
            selected={selectedType === 'stock' && selectedCode === stk.code}
            l2MetaLeft={`${stk.sig} · #${stk.cell} · 止损 ${formatCompactNumber(stk.spct, 1)}%`}
            l2MetaRight={`RR ${formatCompactNumber(stk.rr, 2)}:1`}
            onClick={() => navigateTo('radar', { query: { symbol: stk.code, layer: uziEnabled ? 'uzi' : undefined } })}
          />
        ))}
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">90 二级行业</h3>
          <span class="ws-muted tabular-nums">{filteredSectors.length} 行业</span>
        </div>
        {filteredSectors.map((sec) => (
          <InstrumentRow
            key={sec.code}
            name={sec.name}
            code={sec.code}
            priceText={formatPrice(sec.close, sec.code, 'index')}
            chgPct={sec.chg}
            selected={selectedType === 'sector' && selectedCode === sec.code}
            l2MetaLeft={`#${sec.cell} · ${sec.ex ? '已过高压线' : '线下'} · ${sec.cnt} 信号`}
            l2MetaRight={`RR ${formatCompactNumber(sec.rr, 2)}:1`}
            onClick={() => navigateTo('radar', { query: { sector: sec.code, layer: uziEnabled ? 'uzi' : undefined } })}
          />
        ))}
      </div>
    </div>
  );

  const det = chunkData?.detail;
  const activeKind: AssetPrecisionKind = selectedType === 'stock' ? inferAShareKind(selectedCode) : 'index';
  const activeClose = det?.close ?? selectedStock?.close ?? selectedSector?.close;
  const activeChg = det?.chgPct ?? selectedStock?.chg ?? selectedSector?.chg;
  const activeName = det?.name || (selectedType === 'stock' ? selectedStock?.name : selectedSector?.name) || selectedCode;

  const centerPane = (
    <div class="pane-scroll ws-col-scroll">
      <div class="ws-row" style={{ flexWrap: 'wrap' }}>
        <div class="ws-wrap">
          <h2 style={{ margin: 0, fontSize: '17px', fontWeight: 600 }}>{activeName}</h2>
          <span class="badge-pill mono">{selectedCode}</span>
          {(det?.cellLabel || selectedStock?.cell || selectedSector?.cell) && (
            <span class="badge-pill ws-chip-accent">{det?.cellLabel || `#${selectedStock?.cell ?? selectedSector?.cell} 九宫格`}</span>
          )}
          {selectedStock && <span class="badge-pill tone-up">{selectedStock.sig}</span>}
        </div>
        <div class="ws-wrap tabular-nums">
          <strong style={{ fontSize: '18px' }}>{formatPrice(activeClose, selectedCode, activeKind)}</strong>
          <PctBadge pct={activeChg} />
          <button
            type="button"
            class="ws-sm-btn is-primary"
            onClick={() => navigateTo('workbench', { market: 'ashare', query: { symbol: selectedCode, date: tradeDate } })}
          >
            复盘验证 →
          </button>
        </div>
      </div>

      <div class="stage-box ws-stage-card">
        <div class="ws-head">
          <span class="ws-h3">三系统评估与形态结构舞台</span>
          <div class="ws-wrap tabular-nums">
            {det?.pLine && (
              <span class={det.pLine.exited ? 'badge-pill tone-up' : 'badge-pill tone-warn'}>
                对数高压线 {formatPrice(det.pLine.proj, selectedCode, activeKind)} ({det.pLine.exited ? '已摆脱' : '下方'} {formatCompactNumber(det.pLine.distPct, 2)}%)
              </span>
            )}
            {det?.box20 && (
              <span class="badge-pill">20日箱体 [{formatPrice(det.box20[0], selectedCode, activeKind)}, {formatPrice(det.box20[1], selectedCode, activeKind)}]</span>
            )}
          </div>
        </div>

        {chunkData?.bars && chunkData.bars.length > 1 ? (
          <MiniBarsSvg
            bars={chunkData.bars}
            triggerPrice={det?.triggerPrice ?? selectedStock?.trig}
            stopPrice={det?.stopPrice ?? selectedStock?.stop}
            pLineProj={det?.pLine?.proj}
            code={selectedCode}
            kind={activeKind}
          />
        ) : (
          <div class="ws-muted" style={{ padding: '24px 0', textAlign: 'center' }}>正在按需加载 {selectedCode} K 线分片...</div>
        )}

        {det?.sysVerdict && <div class="ws-hair-panel" style={{ marginTop: '10px', marginBottom: 0 }}><div class="ws-sub">{det.sysVerdict}</div></div>}
      </div>

      {selectedType === 'sector' && selectedSector && (
        <div class="ws-section">
          <div class="ws-head">
            <h3 class="ws-h3">行业内穿透信号股</h3>
            <span class="ws-muted tabular-nums">{idxData?.stockPool.filter((s) => s.sec === selectedSector.code).length ?? 0} 只</span>
          </div>
          <div class="ws-wrap">
            {(idxData?.stockPool || [])
              .filter((s) => s.sec === selectedSector.code)
              .map((s) => (
                <button key={s.code} type="button" class="ws-sm-btn tabular-nums" onClick={() => navigateTo('radar', { query: { symbol: s.code, layer: uziEnabled ? 'uzi' : undefined } })}>
                  {s.name} ({s.code}) · {s.sig}
                </button>
              ))}
          </div>
        </div>
      )}
    </div>
  );

  const rightPane = (
    <div>
      <div class="ws-section">
        <div class="ws-row" style={{ marginBottom: '8px' }}>
          <h3 class="ws-h3">UZI 买前排雷图层</h3>
          <button type="button" class={`ws-sm-btn ${uziEnabled ? 'is-primary' : ''}`} onClick={toggleUziLayer}>
            {uziEnabled ? 'UZI 图层：开' : 'UZI 图层：关'}
          </button>
        </div>

        {!uziEnabled ? (
          <div class="ws-hair-panel">
            <div style={{ fontWeight: 600, fontSize: '12px', marginBottom: '4px' }}>100% 纯趋势视图模式</div>
            <div class="ws-sub">UZI 买前排雷外挂已关闭，保持纯粹 1.0/2.0/3.0 趋势结构与物理止损视角。点击上方开关随时叠加。</div>
          </div>
        ) : (
          <div>
            <div class="ws-hair-panel tabular-nums">
              <div class="ws-row" style={{ marginBottom: '4px' }}>
                <strong style={{ fontSize: '12px' }}>全池 UZI 排雷快照</strong>
                <span class="badge-pill">{snap?.uzi?.latestRunDate || tradeDate}</span>
              </div>
              <div class="ws-wrap" style={{ marginBottom: '6px' }}>
                <span class="badge-pill tone-down">绿灯 {snap?.uzi?.counts?.green ?? 0}</span>
                <span class="badge-pill tone-warn">黄灯 {snap?.uzi?.counts?.yellow ?? 0}</span>
                <span class="badge-pill tone-up">红灯 {snap?.uzi?.counts?.red ?? 0}</span>
              </div>
              <div class="ws-sub">首选：<strong>{snap?.uzi?.topPick || '--'}</strong></div>
              <div class="l2-only ws-muted" style={{ marginTop: '4px' }}>{snap?.uzi?.headline}</div>
            </div>

            {uziItem ? (
              <div class="ws-hair">
                <div class="ws-row" style={{ marginBottom: '6px' }}>
                  <strong>{uziItem.name} 排雷结论</strong>
                  {uziItem.vetoLabel && (
                    <span class={uziItem.vetoFlag === 'green' ? 'badge-pill tone-down' : uziItem.vetoFlag === 'red' ? 'badge-pill tone-up' : 'badge-pill tone-warn'}>
                      {uziItem.vetoLabel}
                    </span>
                  )}
                </div>
                {uziItem.visualCritic && (
                  <div class="ws-sub" style={{ marginBottom: '6px' }}>
                    <strong>VisualCritic {uziItem.visualCritic.chartGrade} 级：</strong>{uziItem.visualCritic.verdictOneLine}
                    {uziItem.visualCritic.trapVisualCue && <div class="ws-muted" style={{ marginTop: '2px' }}>毒图扫描：{uziItem.visualCritic.trapVisualCue}</div>}
                  </div>
                )}
                {uziItem.eventWindow15d && <div class="ws-muted" style={{ marginBottom: '4px' }}>15日事件窗：{uziItem.eventWindow15d}</div>}
                {uziItem.eliminateOrKeepReason && <div class="ws-sub">{uziItem.eliminateOrKeepReason}</div>}
              </div>
            ) : (
              <div class="ws-hair">
                <div class="ws-muted" style={{ marginBottom: '6px' }}>当前（{selectedCode}）暂无单股切片；点击绿灯优选直查 VisualCritic：</div>
                <div class="ws-wrap">
                  {(uziOverlay?.runs?.[0]?.items || []).filter((it) => it.vetoFlag === 'green').slice(0, 5).map((it) => (
                    <button key={it.code} type="button" class="ws-sm-btn" onClick={() => navigateTo('radar', { query: { symbol: it.code, layer: 'uzi' } })}>
                      {it.name} ({it.code})
                    </button>
                  ))}
                </div>
              </div>
            )}
            {uziOverlay?.disciplineGuard && <div class="l2-only ws-muted" style={{ fontSize: '11px' }}>{uziOverlay.disciplineGuard.role}：严禁用于买后扛单或放宽止损。</div>}
          </div>
        )}
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">1.0 / 2.0 / 3.0 三系统判词</h3>
          <span class="ws-muted tabular-nums">{selectedCode}</span>
        </div>
        {det?.sys1 && <SysSystemCard label="1.0 体系" title={det.sys1.title} chip={det.sys1.chip} text={det.sys1.text} />}
        {det?.sys2 && <SysSystemCard label="2.0 轮回化势诀" title={det.sys2.title} chip={det.sys2.chip} text={det.sys2.text} />}
        {det?.sys3 && <SysSystemCard label="3.0 Avalon" title={det.sys3.title} chip={det.sys3.chip} text={det.sys3.text} />}
        {!det && <div class="ws-hair ws-sub">正在同步 {selectedCode} 三系统详细判词...</div>}
      </div>
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      title="③ 行业与排雷"
      subtitle={`90 二级行业 × 38 穿透信号股 · ${uziEnabled ? 'UZI 排雷图层已开启' : '100% 纯趋势视图'}`}
      topActions={
        <button type="button" class={`ws-sm-btn ${uziEnabled ? 'is-primary' : ''}`} onClick={toggleUziLayer}>
          {uziEnabled ? '关闭 UZI 排雷图层' : '开启 UZI 排雷图层'}
        </button>
      }
      leftTitle="90 行业与信号股"
      leftMeta={`${filteredSectors.length} 行业 · ${filteredStocks.length} 股`}
      rightTitle="三系统判词与排雷"
      rightMeta={uziEnabled ? 'UZI ON' : '纯趋势'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}

// ---------------------------------------------------------------------------
// ④ 赛场与孵化 (Arena Workspace)
// ---------------------------------------------------------------------------

function ArenaPerfTable({
  title,
  exposureCol,
  players,
  mkt,
  onPick,
}: {
  title: string;
  exposureCol: string;
  players: PortalArenaPlayer[];
  mkt: 'cn' | 'futures';
  onPick: (key: string) => void;
}): VNode {
  return (
    <section class="ws-section">
      <div class="ws-head">
        <h3 class="ws-h3">{title}</h3>
        <span class="ws-muted">独立账户核算</span>
      </div>
      <div class="ws-table-wrap">
        <table class="ws-table">
          <thead>
            <tr>
              <th>排名 / 策略</th>
              <th>累计收益</th>
              <th>当日变动</th>
              <th>最大回撤</th>
              <th>持仓</th>
              <th>{exposureCol}</th>
            </tr>
          </thead>
          <tbody class="tabular-nums">
            {players.map((p) => (
              <tr key={p.id}>
                <td>
                  <button type="button" class="ws-sm-btn" onClick={() => onPick(`${mkt}:${p.id}`)}>
                    #{p.rank} {p.name}
                  </button>
                </td>
                <td><PctBadge pct={p.totalReturnPct} /></td>
                <td><PctBadge pct={p.dayChangePct} /></td>
                <td><PctBadge pct={p.maxDrawdownPct} /></td>
                <td>{p.positionCount}</td>
                <td>{formatCompactNumber(p.exposurePct, 2)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ArenaWorkspace({ route, store }: { route: RouteState; store: CockpitState }): VNode {
  const activeTab = (
    route.query.tab === 'audit' || route.query.tab === 'incubator' ? route.query.tab : 'arena'
  ) as 'arena' | 'audit' | 'incubator';

  const snap = store.portalSnapshot;
  const arena = snap?.arena;
  const cnPlayers = useMemo(() => (arena?.cn || []).slice().sort((a, b) => a.rank - b.rank), [arena]);
  const futPlayers = useMemo(() => (arena?.futures || []).slice().sort((a, b) => a.rank - b.rank), [arena]);

  const [selectedKey, setSelectedKey] = useState<string>('cn:ema_band_m5');
  const { data: arenaBundle } = useLazyJson<ArenaBundleData>('./observatory/data/arena_bundle.json');
  const { data: auditBundle } = useLazyJson<WeeklyAuditData>(activeTab === 'audit' ? './observatory/data/weekly_audit.json' : null);

  const selectedMarket: MarketKind = selectedKey.startsWith('futures:') ? 'futures' : 'ashare';
  const selectedId = selectedKey.split(':')[1] || cnPlayers[0]?.id || 'ema_band_m5';

  const selectedPlayer = useMemo(() => {
    const fullList = selectedMarket === 'futures' ? arenaBundle?.markets?.futures?.players : arenaBundle?.markets?.cn?.players;
    const full = fullList?.find((p) => p.id === selectedId);
    if (full) return full;
    const baseList = selectedMarket === 'futures' ? futPlayers : cnPlayers;
    return baseList.find((p) => p.id === selectedId) as ArenaBundlePlayerFull | undefined;
  }, [arenaBundle, selectedMarket, selectedId, cnPlayers, futPlayers]);

  const renderPlayerGroup = (players: PortalArenaPlayer[], mkt: 'cn' | 'futures', label: string) => (
    <div class="ws-section">
      <div class="ws-head">
        <h3 class="ws-h3">{label}</h3>
        <span class="ws-muted tabular-nums">{players.length} 路</span>
      </div>
      {players.map((p) => {
        const key = `${mkt}:${p.id}`;
        return (
          <InstrumentRow
            key={key}
            name={`#${p.rank} ${p.shortName}`}
            code={`${p.positionCount}仓`}
            priceText={formatSignedPct(p.totalReturnPct).text}
            chgPct={p.dayChangePct}
            selected={selectedKey === key}
            l1Meta={<><span>回撤 {formatSignedPct(p.maxDrawdownPct).text}</span><span>日变动</span></>}
            l2MetaLeft="仓位/保证金"
            l2MetaRight={`${formatCompactNumber(p.exposurePct, 1)}%`}
            bufferPct={Math.min(100, Math.max(0, p.exposurePct))}
            onClick={() => setSelectedKey(key)}
          />
        );
      })}
    </div>
  );

  const leftPane = (
    <div>
      {renderPlayerGroup(cnPlayers, 'cn', 'A股虚拟盘 (T+1 仅做多)')}
      {renderPlayerGroup(futPlayers, 'futures', '期货虚拟盘 (T+0 保证金)')}
    </div>
  );

  const centerPane = (
    <div class="ws-flex-col">
      <div class="tab-strip" role="tablist">
        {([
          ['arena', '赛场排行'],
          ['audit', '周度审计'],
          ['incubator', '孵化车间'],
        ] as const).map(([tab, label]) => (
          <button key={tab} type="button" class={`tab-btn ${activeTab === tab ? 'is-active' : ''}`} onClick={() => navigateTo('arena', { query: { tab } })}>
            {label}
          </button>
        ))}
      </div>

      <div class="pane-scroll" style={{ padding: 0 }}>
        <section class="bluf-strip">
          <div class="ws-wrap tabular-nums">
            <span class="badge-pill ws-chip-accent">赛季 {arena?.seasonId || 'S2'}</span>
            <span class="badge-pill">初始本金 ¥{formatCompactNumber(arena?.initialCapital ?? 200000, 0)}</span>
            <span class="badge-pill">结算日 {arena?.tradeDate || snap?.tradeDate || '--'}</span>
          </div>
          <p class="ws-sub" style={{ margin: 0 }}>{arena?.aiDecisionSummary || '等待赛季实盘决策同步...'}</p>
        </section>

        <div style={{ padding: 'var(--pane-pad)' }}>
          {activeTab === 'arena' && (
            <>
              <ArenaPerfTable title="A股赛场多策略对比 (6 路 · T+1 主板/双创ETF)" exposureCol="仓位%" players={cnPlayers} mkt="cn" onPick={setSelectedKey} />
              <ArenaPerfTable title="期货赛场多策略对比 (5 路 · T+0 双向保证金)" exposureCol="保证金%" players={futPlayers} mkt="futures" onPick={setSelectedKey} />
              {selectedPlayer && (
                <section class="ws-section">
                  <div class="stage-box ws-stage-card">
                    <div class="ws-row" style={{ marginBottom: '8px', flexWrap: 'wrap' }}>
                      <div class="ws-wrap">
                        <h3 class="ws-h3">{selectedPlayer.name} ({selectedMarket === 'futures' ? '期货场' : 'A股场'})</h3>
                        {selectedPlayer.stopRule && <span class="badge-pill">{selectedPlayer.stopRule}</span>}
                      </div>
                      <span class="badge-pill ws-chip-accent tabular-nums">净值 ¥{formatCompactNumber(selectedPlayer.equity ?? 200000, 2)}</span>
                    </div>
                    <p class="ws-sub" style={{ margin: '0 0 10px' }}>{selectedPlayer.note}</p>
                    {selectedPlayer.holdings && selectedPlayer.holdings.length > 0 && (
                      <div class="ws-wrap" style={{ marginBottom: '8px' }}>
                        {selectedPlayer.holdings.map((h) => (
                          <button
                            key={h.code}
                            type="button"
                            class="ws-sm-btn tabular-nums"
                            onClick={() => navigateTo('workbench', { market: selectedMarket, query: { symbol: h.code } })}
                          >
                            {h.name} ({h.code}) · <PctBadge pct={h.pnlPct} /> · 损 {formatPrice(h.stopPrice, h.code, selectedMarket === 'futures' ? 'futures' : inferAShareKind(h.code))}
                          </button>
                        ))}
                      </div>
                    )}
                    <div class="ws-muted">Phase 2/3 CSCV 组合对称交叉验证 &amp; 30% 样本外过拟合检视舞台已预留对接。</div>
                  </div>
                </section>
              )}
            </>
          )}

          {activeTab === 'audit' && (
            <section class="ws-section">
              <div class="stage-box ws-stage-card">
                <h3 class="ws-h3" style={{ marginBottom: '8px' }}>周度账务恒等核验与 UZI 反事实 5/10/20 日胜率账本</h3>
                <p class="ws-sub">
                  账务核验：{snap?.weeklyAudit?.accountingOk ? '全部通过' : '待核验'} · 异常数：{snap?.weeklyAudit?.anomalyCount ?? 0} · 检查账户：{auditBundle?.stats?.arenaAudit?.accounting?.checkedAccounts ?? 11}
                </p>
                <div class="ws-hair-panel tabular-nums">
                  <div>UZI 样本状态：{snap?.weeklyAudit?.uziSampleLabel || '样本沉淀期'}</div>
                  <div class="ws-muted" style={{ marginTop: '4px' }}>
                    累计跟踪天数：{auditBundle?.stats?.uziCounterfactual?.loggedDays ?? 2} / {auditBundle?.stats?.uziCounterfactual?.targetDays ?? 20} 天 · 入库样本：{auditBundle?.stats?.uziCounterfactual?.totalEntries ?? 39} 条
                  </div>
                </div>
                {auditBundle?.latestReport?.summary && <div class="ws-sub">{auditBundle.latestReport.summary}</div>}
              </div>
            </section>
          )}

          {activeTab === 'incubator' && (
            <section class="ws-section">
              <div class="stage-box ws-stage-card">
                <h3 class="ws-h3" style={{ marginBottom: '8px' }}>策略打假与样本外孵化车间</h3>
                <p class="ws-sub">{snap?.incubator?.latestHeadline}</p>
                <div class="bluf-kpi-grid tabular-nums" style={{ marginTop: '12px' }}>
                  <div class="bluf-kpi"><div class="ws-kpi-label">总投递规则</div><div class="ws-kpi-val">{snap?.incubator?.total ?? 0}</div></div>
                  <div class="bluf-kpi"><div class="ws-kpi-label">通过样本外</div><div class="ws-kpi-val tone-down">{snap?.incubator?.passCount ?? 0}</div></div>
                  <div class="bluf-kpi"><div class="ws-kpi-label">滑点/CSCV 淘汰</div><div class="ws-kpi-val tone-up">{snap?.incubator?.killedCount ?? 0}</div></div>
                </div>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );

  const rightPane = (
    <div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">周度账务与反事实审计</h3>
          <span class={snap?.weeklyAudit?.accountingOk ? 'badge-pill tone-down' : 'badge-pill tone-warn'}>
            {snap?.weeklyAudit?.accountingOk ? '账务零误差' : '待核'}
          </span>
        </div>
        <div class="ws-hair tabular-nums">
          <div class="ws-row" style={{ marginBottom: '4px' }}><span class="ws-muted">审计日期</span><span>{snap?.weeklyAudit?.asOfDate || '--'}</span></div>
          <div class="ws-row" style={{ marginBottom: '4px' }}><span class="ws-muted">账务异常数</span><span>{snap?.weeklyAudit?.anomalyCount ?? 0}</span></div>
          <div class="ws-row" style={{ marginBottom: '4px' }}><span class="ws-muted">UZI 样本状态</span><span>{snap?.weeklyAudit?.uziSampleLabel || '--'}</span></div>
          <div class="ws-row"><span class="ws-muted">规则提案数</span><span>{snap?.weeklyAudit?.proposalCount ?? 0}</span></div>
        </div>
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">策略打假孵化车间</h3>
          <span class="ws-muted tabular-nums">{snap?.incubator?.passCount ?? 0} / {snap?.incubator?.total ?? 0}</span>
        </div>
        <div class="ws-hair-panel">
          <div class="ws-sub" style={{ marginBottom: '6px' }}>{snap?.incubator?.latestHeadline || '--'}</div>
          <div class="ws-wrap tabular-nums">
            <span class="badge-pill">总计 {snap?.incubator?.total ?? 0}</span>
            <span class="badge-pill tone-down">通过 {snap?.incubator?.passCount ?? 0}</span>
            <span class="badge-pill tone-up">淘汰 {snap?.incubator?.killedCount ?? 0}</span>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      title="④ 赛场与孵化"
      subtitle={`赛季 ${arena?.seasonId || 'S2'} · A股 6 路与期货 5 路虚拟盘分场对抗 × 周度审计 × 策略打假`}
      leftTitle="参赛选手与仓位"
      leftMeta={`${cnPlayers.length} A股 · ${futPlayers.length} 期货`}
      rightTitle="周度审计与孵化"
      rightMeta={snap?.weeklyAudit?.asOfDate || '--'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}

// ---------------------------------------------------------------------------
// ⑤ 规则与精读 (Library Workspace)
// ---------------------------------------------------------------------------

interface RuleFormulaSpec {
  id: string;
  name: string;
  market: string;
  entry: string;
  sizing: string;
  stopAndTrail: string;
  exit: string;
}

const RULEBOOK_ITEMS: RuleFormulaSpec[] = [
  { id: 'sys1', name: '耿鬼 1.0 · 从零构建', market: 'A股主板', entry: '对数左包络高压线突破 + 5m/30m 真放量，大箱体空间 ≥30%', sizing: '首笔风险 1%–2%(约10%仓)，单票/板块 ≤40%，跨5板块', stopAndTrail: '无浮盈守 7%–13% 硬损盘中秒砍；利润垫后推仓', exit: '触硬损或破支撑离场，重过前高 S→B 买回' },
  { id: 'sys2', name: '耿鬼 2.0 · 轮回化势诀', market: 'A股 / 行业轮动', entry: '先判全A(883421)四档总闸，再按 3×3 九宫格收盘突破', sizing: '总闸 0%/10%/10%–30%/100%；#1/#2/#3/#4/#7 归0，做 #6/#5', stopAndTrail: '高压线下禁重仓；破指数 1%–2%、个股 3% 硬容差秒走', exit: '收盘破位或二次扛单强制归零冷静' },
  { id: 'sys3', name: '耿鬼 3.0 · Avalon 双向', market: 'A股 / 期货双向', entry: '废除斜线与指标，纯看近 20 日水平箱体 [L_box, H_box] 突破', sizing: '手数 = ⌊(动态权益×1%–2%) ÷ 止损距⌋，单票 ≤10%', stopAndTrail: '箱宽 >15% 取 50% 半幅初损；≥6日次级平台单向移损', exit: '破箱底/移损线全平；垂直急拉按 1/3 分段锁利' },
  { id: 'm3', name: '海龟唐奇安 (M3)', market: '商品期货多空', entry: 'S1 破前 20 日极值(上笔赢跳过)；S2 破前 55 日极值', sizing: '1 单位 = 净值×1% ÷ (ATR20×乘数)；单品种 ≤4、总账户 ≤12', stopAndTrail: '初始 ±2N 硬损；每顺势 0.5N 加 1 单位并收紧止损 ≤2N', exit: 'S1 反向 10 日 / S2 反向 20 日通道或月回撤 ≥6% 停手' },
  { id: 'm4', name: 'Minervini VCP (M4)', market: 'A股 / ETF 多头', entry: '第二阶段 8 条件 + VCP 缩量收窄，破支点且追价 ≤+5%', sizing: '股数 = 账户×风险(≤1%) ÷ (买价×止损%)；T+1 隔夜减半', stopAndTrail: '初始 -7%~-8%；浮亏半档先减半，+1R 移保本', exit: '破 50 日线不回或触硬损；熊市空仓' },
  { id: 'm5', name: 'EMA 趋势带 M5 (样本外通过)', market: '期货 1H/4H / A股', entry: 'EMA20>EMA89 且站上 slow×1.01 开多；反向跌破 slow×0.99 开空', sizing: '期货单品种 2%–5% 或按 ATR14 反比风险平价', stopAndTrail: '3×ATR 初损；前 40 根极值 ∓ 6×ATR 吊灯跟踪', exit: '收盘落回 [0.99×slow, 1.01×slow] 中性带必平' },
  { id: 'm1m2', name: '战略层 M1 月线 & M2 TSMOM', market: '大类资产总敞口', entry: 'M1 月末站上 10月SMA/200日线持有；M2 看12个月动量定多空', sizing: 'M2 按年化波动率倒数定权，控组合波动', stopAndTrail: 'M1 破位切回现金/国债防大回撤', exit: '月度再平衡，为短周期策略定总敞口上限' },
];

type AlgoKind = 'box20' | 'leftEnv' | 'fractal' | 'zigzag' | 'ols';

const ALGO_LIST: Array<{ id: AlgoKind; name: string; desc: string }> = [
  { id: 'box20', name: '20日纯水平箱体 (3.0 Avalon)', desc: '无斜线：取前 20 根高低构筑水平触发与止损区间。' },
  { id: 'leftEnv', name: '对数左包络高压线 (1.0/2.0)', desc: '从区间最高点向右连接，压住最低点左侧全部K线极值。' },
  { id: 'fractal', name: '分形枢轴点 (Fractal Pivots)', desc: '识别左右 N 根邻域局部波峰波谷作为关键位锚点。' },
  { id: 'zigzag', name: '百分比 ZigZag 转折过滤', desc: '按幅度阈值过滤噪音，提取显著波段转折线。' },
  { id: 'ols', name: '最小二乘趋势回归 (OLS)', desc: '线性回归拟合窗口收盘价均值方向（警惕非包络穿透）。' },
];

interface JournalEntry {
  id: string;
  date: string;
  symbol: string;
  note: string;
}

const JOURNAL_KEY = 'cl_v2_journal';

function loadJournal(): JournalEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(JOURNAL_KEY) || '[]');
    return Array.isArray(parsed) ? (parsed as JournalEntry[]) : [];
  } catch {
    return [];
  }
}

function AlgoInteractiveSvg({
  bars,
  algo,
  thresholdPct,
}: {
  bars: Array<[string, number, number, number, number]>;
  algo: AlgoKind;
  thresholdPct: number;
}): VNode {
  const slice = bars.slice(-60);
  if (slice.length < 10) return <div class="ws-muted">等待 883421 真实行情序列加载...</div>;

  const w = 620;
  const h = 190;
  const padX = 12;
  const padY = 16;
  let minP = Infinity;
  let maxP = -Infinity;
  for (const b of slice) {
    if (b[3] < minP) minP = b[3];
    if (b[2] > maxP) maxP = b[2];
  }
  const span = Math.max(1e-6, maxP - minP);
  const stepX = (w - padX * 2) / (slice.length - 1);
  const toX = (i: number) => padX + i * stepX;
  const toY = (p: number) => padY + (1 - (p - minP) / span) * (h - padY * 2);
  const closePts = slice.map((b, i) => `${toX(i).toFixed(1)},${toY(b[4]).toFixed(1)}`).join(' ');

  let overlayEl: VNode | null = null;
  let summaryText = '';

  if (algo === 'box20') {
    const box = slice.slice(-20);
    const hi = Math.max(...box.map((b) => b[2]));
    const lo = Math.min(...box.map((b) => b[3]));
    summaryText = `近 20 日水平箱体 [${formatPrice(lo, '883421', 'index')}, ${formatPrice(hi, '883421', 'index')}]，宽度 ${formatCompactNumber(((hi - lo) / lo) * 100, 2)}%`;
    overlayEl = <rect x={toX(slice.length - 20)} y={toY(hi)} width={toX(slice.length - 1) - toX(slice.length - 20)} height={Math.max(2, toY(lo) - toY(hi))} fill="var(--accent)" fillOpacity="0.08" stroke="var(--accent)" strokeDasharray="4 3" />;
  } else if (algo === 'leftEnv') {
    let hiIdx = 0;
    for (let i = 1; i < slice.length - 5; i++) if (slice[i][2] > slice[hiIdx][2]) hiIdx = i;
    let bestSlope = -Infinity;
    let anchorIdx = slice.length - 1;
    const logH0 = Math.log(slice[hiIdx][2]);
    for (let j = hiIdx + 3; j < slice.length; j++) {
      const s = (Math.log(slice[j][2]) - logH0) / (j - hiIdx);
      if (s > bestSlope) {
        bestSlope = s;
        anchorIdx = j;
      }
    }
    const projLast = Math.exp(logH0 + bestSlope * (slice.length - 1 - hiIdx));
    summaryText = `左包络锚点 ${slice[hiIdx][0]} → ${slice[anchorIdx][0]} · 投影 ${formatPrice(projLast, '883421', 'index')}`;
    overlayEl = <line x1={toX(hiIdx)} y1={toY(slice[hiIdx][2])} x2={toX(slice.length - 1)} y2={toY(projLast)} stroke="var(--warn)" strokeWidth="1.8" />;
  } else if (algo === 'fractal') {
    const win = Math.max(2, Math.min(5, Math.round(thresholdPct)));
    const highs: number[] = [];
    const lows: number[] = [];
    for (let i = win; i < slice.length - win; i++) {
      let isH = true;
      let isL = true;
      for (let k = i - win; k <= i + win; k++) {
        if (slice[k][2] > slice[i][2]) isH = false;
        if (slice[k][3] < slice[i][3]) isL = false;
      }
      if (isH) highs.push(i);
      if (isL) lows.push(i);
    }
    summaryText = `邻域 ±${win} 根识别出 ${highs.length} 个分形高点、${lows.length} 个分形低点`;
    overlayEl = (
      <g>
        {highs.map((idx) => <circle key={`h${idx}`} cx={toX(idx)} cy={toY(slice[idx][2])} r="3.5" fill="var(--up)" />)}
        {lows.map((idx) => <circle key={`l${idx}`} cx={toX(idx)} cy={toY(slice[idx][3])} r="3.5" fill="var(--down)" />)}
      </g>
    );
  } else if (algo === 'zigzag') {
    const th = Math.max(0.02, thresholdPct / 100);
    const pivots: Array<{ idx: number; price: number }> = [{ idx: 0, price: slice[0][4] }];
    let dir = 0;
    let extIdx = 0;
    let extP = slice[0][4];
    for (let i = 1; i < slice.length; i++) {
      const p = slice[i][4];
      if (dir >= 0) {
        if (p > extP) { extP = p; extIdx = i; }
        else if ((extP - p) / extP >= th) { pivots.push({ idx: extIdx, price: extP }); dir = -1; extP = p; extIdx = i; }
      }
      if (dir <= 0) {
        if (p < extP) { extP = p; extIdx = i; }
        else if ((p - extP) / extP >= th) { pivots.push({ idx: extIdx, price: extP }); dir = 1; extP = p; extIdx = i; }
      }
    }
    pivots.push({ idx: slice.length - 1, price: slice[slice.length - 1][4] });
    summaryText = `阈值 ${formatCompactNumber(th * 100, 1)}% ZigZag 提取 ${pivots.length} 个转折点`;
    overlayEl = <polyline fill="none" stroke="var(--accent)" strokeWidth="1.8" points={pivots.map((pt) => `${toX(pt.idx).toFixed(1)},${toY(pt.price).toFixed(1)}`).join(' ')} />;
  } else {
    const n = slice.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      sx += i; sy += slice[i][4]; sxx += i * i; sxy += i * slice[i][4];
    }
    const slope = (n * sxy - sx * sy) / Math.max(1e-6, n * sxx - sx * sx);
    const intercept = (sy - slope * sx) / n;
    const y1 = intercept + slope * (n - 1);
    summaryText = `OLS 拟合斜率 ${formatCompactNumber(slope, 2)} 点/日 · 末值 ${formatPrice(y1, '883421', 'index')}`;
    overlayEl = <line x1={toX(0)} y1={toY(intercept)} x2={toX(n - 1)} y2={toY(y1)} stroke="var(--accent)" strokeWidth="1.8" strokeDasharray="5 3" />;
  }

  return (
    <div>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: '190px', display: 'block' }}>
        <polyline fill="none" stroke="var(--text-secondary)" strokeWidth="1.4" points={closePts} />
        {overlayEl}
      </svg>
      <div class="ws-muted tabular-nums" style={{ marginTop: '6px' }}>{summaryText}（基于 883421 真实 {slice.length} 日序列）</div>
    </div>
  );
}

function LibraryWorkspace({ route, store }: { route: RouteState; store: CockpitState }): VNode {
  const activeTab = (
    route.query.tab === 'rules' || route.query.tab === 'algorithms' || route.query.tab === 'journal'
      ? route.query.tab
      : 'videos'
  ) as 'videos' | 'rules' | 'algorithms' | 'journal';

  const [series, setSeries] = useState<string>('all');
  const [search, setSearch] = useState<string>('');
  const [selectedEpId, setSelectedEpId] = useState<string>(route.query.ep || '');
  const [selectedRuleId, setSelectedRuleId] = useState<string>('sys3');
  const [selectedAlgo, setSelectedAlgo] = useState<AlgoKind>('box20');
  const [algoParam, setAlgoParam] = useState<number>(4);

  const [journalEntries, setJournalEntries] = useState<JournalEntry[]>(() => loadJournal());
  const [journalSymbol, setJournalSymbol] = useState<string>('603191');
  const [journalNote, setJournalNote] = useState<string>('');

  const videosData = store.videosDigest;
  const episodes: VideoEpisode[] = useMemo(() => {
    if (videosData?.episodes?.length) return videosData.episodes;
    return (store.portalSnapshot?.videoDigests?.latestDaily || []) as VideoEpisode[];
  }, [videosData, store.portalSnapshot]);

  const q = search.trim().toLowerCase();

  const filteredEpisodes = useMemo(() => {
    return episodes.filter((ep) => {
      if (series !== 'all' && ep.series !== series) return false;
      if (!q) return true;
      return (
        ep.title.toLowerCase().includes(q) ||
        ep.summary.toLowerCase().includes(q) ||
        ep.bvid.toLowerCase().includes(q) ||
        (ep.takeaways || []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [episodes, series, q]);

  const selectedEpisode = useMemo(
    () => filteredEpisodes.find((e) => e.id === selectedEpId) || filteredEpisodes[0] || episodes[0] || null,
    [filteredEpisodes, episodes, selectedEpId],
  );

  const filteredRules = useMemo(
    () => RULEBOOK_ITEMS.filter((r) => !q || r.name.toLowerCase().includes(q) || r.entry.toLowerCase().includes(q) || r.sizing.toLowerCase().includes(q)),
    [q],
  );

  const selectedRule = filteredRules.find((r) => r.id === selectedRuleId) || filteredRules[0] || RULEBOOK_ITEMS[0];

  const saveJournalEntry = () => {
    const clean = journalNote.trim();
    if (!clean) return;
    const entry: JournalEntry = {
      id: `${Date.now()}`,
      date: store.portalSnapshot?.tradeDate || new Date().toISOString().slice(0, 10),
      symbol: journalSymbol.trim().toUpperCase() || '883421',
      note: clean,
    };
    const next = [entry, ...journalEntries];
    setJournalEntries(next);
    setJournalNote('');
    try {
      window.localStorage.setItem(JOURNAL_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  };

  const leftPane = (
    <div>
      <div class="ws-section">
        <input
          class="field-input"
          type="search"
          placeholder={activeTab === 'videos' ? '搜索 37 期精读 / BVID...' : activeTab === 'rules' ? '搜索策略规则...' : '搜索算法或日志...'}
          value={search}
          onInput={(e) => setSearch(e.currentTarget.value)}
          aria-label="规则与精读检索"
        />
        {activeTab === 'videos' && (
          <div class="ws-wrap" style={{ marginTop: '8px' }}>
            {(['all', 'daily', 'sys1', 'sys2', 'sys3', 'train'] as const).map((key) => (
              <button key={key} type="button" class={`ws-sm-btn ${series === key ? 'is-active' : ''}`} onClick={() => setSeries(key)}>
                {key === 'all' ? '全部' : key}
              </button>
            ))}
          </div>
        )}
      </div>

      {activeTab === 'videos' &&
        filteredEpisodes.map((ep) => (
          <button key={ep.id} type="button" class={`data-row ws-row-btn ${selectedEpisode?.id === ep.id ? 'is-selected' : ''}`} onClick={() => setSelectedEpId(ep.id)}>
            <div style={{ fontWeight: 600, fontSize: '12.5px', lineHeight: 1.35 }}>{ep.title}</div>
            <div class="data-row-meta tabular-nums"><span>{ep.seriesLabel}</span><span>{ep.date} · {ep.duration}</span></div>
          </button>
        ))}

      {activeTab === 'rules' &&
        filteredRules.map((r) => (
          <button key={r.id} type="button" class={`data-row ws-row-btn ${selectedRule.id === r.id ? 'is-selected' : ''}`} onClick={() => setSelectedRuleId(r.id)}>
            <div style={{ fontWeight: 600, fontSize: '12.5px' }}>{r.name}</div>
            <div class="data-row-meta"><span>{r.market}</span></div>
          </button>
        ))}

      {activeTab === 'algorithms' &&
        ALGO_LIST.map((a) => (
          <button key={a.id} type="button" class={`data-row ws-row-btn ${selectedAlgo === a.id ? 'is-selected' : ''}`} onClick={() => setSelectedAlgo(a.id)}>
            <div style={{ fontWeight: 600, fontSize: '12.5px' }}>{a.name}</div>
            <div class="data-row-meta"><span>{a.desc}</span></div>
          </button>
        ))}

      {activeTab === 'journal' && (
        <div>
          {journalEntries.map((j) => (
            <div key={j.id} class="ws-hair">
              <div class="ws-row ws-muted tabular-nums" style={{ fontSize: '11px', marginBottom: '4px' }}><span>{j.date}</span><span class="mono">{j.symbol}</span></div>
              <div class="ws-sub">{j.note}</div>
            </div>
          ))}
          {journalEntries.length === 0 && <div class="ws-muted" style={{ padding: '12px' }}>暂无本地交易日志，可在右侧编辑区记录复盘笔记。</div>}
        </div>
      )}
    </div>
  );

  const centerPane = (
    <div class="ws-flex-col">
      <div class="tab-strip" role="tablist">
        {([
          ['videos', '视频精读'],
          ['rules', '规则书'],
          ['algorithms', '算法画布'],
          ['journal', '交易日志'],
        ] as const).map(([tab, label]) => (
          <button key={tab} type="button" class={`tab-btn ${activeTab === tab ? 'is-active' : ''}`} onClick={() => navigateTo('library', { query: { tab } })}>
            {label}
          </button>
        ))}
      </div>

      <div class="pane-scroll">
        <div class="reading-prose">
          {activeTab === 'videos' &&
            (selectedEpisode ? (
              <article>
                <div class="ws-wrap" style={{ marginBottom: '8px' }}>
                  <span class="badge-pill ws-chip-accent">{selectedEpisode.seriesLabel}</span>
                  <span class="badge-pill tabular-nums">{selectedEpisode.date}</span>
                  <span class="badge-pill tabular-nums">{selectedEpisode.duration}</span>
                  <span class="badge-pill mono">{selectedEpisode.bvid}</span>
                </div>
                <h2 style={{ margin: '0 0 10px', fontSize: '18px', fontWeight: 600 }}>{selectedEpisode.title}</h2>
                <p style={{ color: 'var(--text-secondary)' }}>{selectedEpisode.summary}</p>
                {selectedEpisode.takeaways && selectedEpisode.takeaways.length > 0 && (
                  <div class="ws-section">
                    <h3 class="ws-h3" style={{ marginBottom: '8px' }}>核心提炼要点</h3>
                    <ul style={{ paddingLeft: '18px' }}>
                      {selectedEpisode.takeaways.map((t, i) => <li key={i} style={{ marginBottom: '6px' }}>{t}</li>)}
                    </ul>
                  </div>
                )}
                {selectedEpisode.pitfalls && selectedEpisode.pitfalls.length > 0 && (
                  <div class="ws-section">
                    <h3 class="ws-h3 tone-warn" style={{ marginBottom: '8px' }}>实战避坑警示</h3>
                    <ul style={{ paddingLeft: '18px' }}>
                      {selectedEpisode.pitfalls.map((p, i) => <li key={i} style={{ marginBottom: '6px' }}>{p}</li>)}
                    </ul>
                  </div>
                )}
              </article>
            ) : (
              <div class="ws-muted">正在加载视频精读库...</div>
            ))}

          {activeTab === 'rules' && (
            <article>
              <h2 style={{ margin: '0 0 10px', fontSize: '18px', fontWeight: 600 }}>{selectedRule.name}</h2>
              <div class="badge-pill ws-chip-accent" style={{ marginBottom: '12px' }}>{selectedRule.market}</div>
              {([
                ['入场信号与过滤', selectedRule.entry],
                ['仓位公式与约束', selectedRule.sizing],
                ['初始止损与跟踪', selectedRule.stopAndTrail],
                ['离场纪律', selectedRule.exit],
              ] as const).map(([k, v]) => (
                <div key={k} class="ws-hair">
                  <div class="ws-h3" style={{ marginBottom: '4px' }}>{k}</div>
                  <div>{v}</div>
                </div>
              ))}
              <div class="ws-section">
                <h3 class="ws-h3" style={{ marginBottom: '8px' }}>全体系策略速览对比表</h3>
                <div class="ws-table-wrap">
                  <table class="ws-table">
                    <thead><tr><th>策略</th><th>市场</th><th>仓位与止损</th></tr></thead>
                    <tbody>
                      {RULEBOOK_ITEMS.map((r) => (
                        <tr key={r.id}><td style={{ fontWeight: 600 }}>{r.name}</td><td>{r.market}</td><td>{r.sizing}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </article>
          )}

          {activeTab === 'algorithms' && (
            <article>
              <h2 style={{ margin: '0 0 8px', fontSize: '18px', fontWeight: 600 }}>趋势线自动划线算法实验画布</h2>
              <p class="ws-sub">{ALGO_LIST.find((a) => a.id === selectedAlgo)?.desc}</p>
              <div class="stage-box ws-stage-card">
                <div class="ws-head">
                  <strong style={{ fontSize: '13px' }}>{ALGO_LIST.find((a) => a.id === selectedAlgo)?.name}</strong>
                  <label style={{ fontSize: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    参数:
                    <input type="range" min="2" max="8" step="1" value={algoParam} onInput={(e) => setAlgoParam(Number(e.currentTarget.value))} />
                    <span class="mono tabular-nums">{algoParam}</span>
                  </label>
                </div>
                <AlgoInteractiveSvg bars={store.portalSnapshot?.replayReal?.['883421'] || []} algo={selectedAlgo} thresholdPct={algoParam} />
              </div>
            </article>
          )}

          {activeTab === 'journal' && (
            <article>
              <h2 style={{ margin: '0 0 10px', fontSize: '18px', fontWeight: 600 }}>本地交易复盘日志 (localStorage)</h2>
              <div style={{ marginBottom: '10px' }}>
                <label class="field-label" for="jn-sym">关联标的代码</label>
                <input id="jn-sym" class="field-input mono" value={journalSymbol} onInput={(e) => setJournalSymbol(e.currentTarget.value)} />
              </div>
              <div style={{ marginBottom: '12px' }}>
                <label class="field-label" for="jn-note">复盘记录（入场依据 / 止损纪律）</label>
                <textarea id="jn-note" class="field-input" rows={4} value={journalNote} placeholder="记录触发价格、2N 止损位与执行复核..." onInput={(e) => setJournalNote(e.currentTarget.value)} />
              </div>
              <button type="button" class="action-btn action-btn-primary" onClick={saveJournalEntry}>保存到本地复盘日志</button>
            </article>
          )}
        </div>
      </div>
    </div>
  );

  const rightPane = (
    <div>
      {activeTab === 'videos' && selectedEpisode && (
        <div class="ws-section">
          <div class="ws-hair-panel">
            <div class="ws-row" style={{ marginBottom: '6px' }}>
              <strong style={{ fontSize: '12.5px' }}>B站原视频外链</strong>
              <a class="ext-link-btn" href={`https://www.bilibili.com/video/${selectedEpisode.bvid}`} target="_blank" rel="noopener noreferrer">
                B站原视频 ↗
              </a>
            </div>
            <div class="mono ws-muted" style={{ fontSize: '11.5px' }}>{selectedEpisode.bvid} · {selectedEpisode.date}</div>
          </div>
        </div>
      )}

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">关联标的快速复盘</h3>
          <span class="ws-muted">跳至 ② 复盘与回测</span>
        </div>
        <div class="ws-wrap">
          {[
            { code: '883421', label: '全A 883421', market: 'ashare' as MarketKind },
            { code: '510300', label: '沪深300ETF 510300', market: 'ashare' as MarketKind },
            { code: '588000', label: '科创50ETF 588000', market: 'ashare' as MarketKind },
            { code: '603191', label: '望变电气 603191', market: 'ashare' as MarketKind },
            { code: 'RB0', label: '螺纹钢 RB0', market: 'futures' as MarketKind },
            { code: 'AU0', label: '沪金 AU0', market: 'futures' as MarketKind },
          ].map((item) => (
            <button key={item.code} type="button" class="ws-sm-btn" onClick={() => navigateTo('workbench', { market: item.market, query: { symbol: item.code } })}>
              {item.label} →
            </button>
          ))}
        </div>
      </div>

      {videosData?.seriesOverview && (
        <div class="ws-section">
          <div class="ws-head">
            <h3 class="ws-h3">5 大精读系列概览</h3>
            <span class="ws-muted tabular-nums">{videosData.totalCount} 期</span>
          </div>
          {videosData.seriesOverview.map((ov) => (
            <div key={ov.key} class="ws-hair">
              <div class="ws-row" style={{ marginBottom: '4px' }}>
                <strong style={{ fontSize: '12px' }}>{ov.label}</strong>
                <span class="badge-pill tabular-nums">{ov.count} 期</span>
              </div>
              <div class="ws-muted">{ov.desc}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      title="⑤ 规则与精读"
      subtitle="37 期全模态视频精读 × 六大 Skill 规则书 × 趋势线算法实验 × 本地交易日志"
      leftTitle={activeTab === 'videos' ? '视频精读索引' : activeTab === 'rules' ? '策略规则目录' : activeTab === 'algorithms' ? '划线算法索引' : '复盘日志记录'}
      leftMeta={activeTab === 'videos' ? `${filteredEpisodes.length} 期` : undefined}
      rightTitle="外链与关联标的"
      rightMeta={activeTab === 'videos' && selectedEpisode ? selectedEpisode.bvid : '参数直达'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}

// ---------------------------------------------------------------------------
// Public Workspace Router View
// ---------------------------------------------------------------------------

export function WorkspaceRouterView({ route }: { route: RouteState }): VNode {
  const store = useCockpitStore();

  useEffect(() => {
    void cockpitActions.bootstrapCockpitData();
  }, []);

  useEffect(() => {
    if (route.workspace === 'library') {
      void cockpitActions.ensureVideosDigest();
    }
  }, [route.workspace]);

  if (route.workspace === 'workbench') return <WorkbenchWorkspace route={route} store={store} />;
  if (route.workspace === 'radar') return <RadarWorkspace route={route} store={store} />;
  if (route.workspace === 'arena') return <ArenaWorkspace route={route} store={store} />;
  if (route.workspace === 'library') return <LibraryWorkspace route={route} store={store} />;
  return <TodayWorkspace route={route} store={store} />;
}
