import type { VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { HardwareLed, Icon } from '../../components/Icons';
import {
  SectionHeader,
  StatusStamp,
  VernierGauge,
} from '../../components/InstitutionalPrimitives';
import { ThreePaneShell } from '../../components/ThreePaneShell';
import { navigateTo, type RouteState } from '../../router/router';
import type {
  CockpitState,
  PortalFuturesSnapItem,
  PortalIndexItem,
} from '../../store/cockpitStore';
import { formatPrice, formatSignedPct } from '../../utils/format';
import {
  indexLatestUziItems,
  uziStatusClass,
  uziVerdictText,
  type UziOverlayData,
} from '../radar/uziUtils';
import {
  buildThreeSystemOverlay,
  computeRangePct,
  InstrumentRow,
  InteractiveKlineStage,
  PctBadge,
  pillClass,
  stripUiEmoji,
  SysSystemCard,
  toneClass,
  tupleBarsToRecords,
  useLazyJson,
  type RawTupleBar,
} from '../shared';

interface MarketBundleIndexDetail {
  id: string;
  code: string;
  shortName: string;
  fullName: string;
  unit?: string;
  pLine?: { d1?: string; h1?: number; d2?: string; h2?: number; label?: string };
  macroLine?: { d1?: string; h1?: number; d2?: string; h2?: number; label?: string };
  keyLevels?: Array<{ price: number; label: string; type?: string }>;
  bars?: RawTupleBar[];
}

interface MarketBundleData {
  updatedAt?: string;
  indices?: Record<string, MarketBundleIndexDetail>;
}

interface ReviewsBundleData {
  updatedAt?: string;
  milestoneDates?: Array<{ date: string; label: string }>;
  lastSyncLogs?: string[];
  subagentOpinions?: Record<
    string,
    Record<
      string,
      {
        consensus?: string;
        sys1?: { title?: string; chip?: string; text?: string };
        sys2?: { title?: string; chip?: string; text?: string };
        sys3?: { title?: string; chip?: string; text?: string };
      }
    >
  >;
  eveningReviews?: Array<{
    date: string;
    title: string;
    bvid?: string;
    status?: string;
    summary?: string;
  }>;
}

const CHECKLIST_STORAGE_KEY = 'cl_v2_today_action_checks';

function loadCheckedActions(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(CHECKLIST_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function mapIndexIdToMarketKey(item: PortalIndexItem): string {
  const id = (item.id || item.code || '').trim();
  if (id === '883421' || id === '883957') return id;
  if (id.startsWith('000001') || id === 'sh000001') return 'sh000001';
  if (id.startsWith('399635') || id === 'sz399635') return 'sz399635';
  if (id.startsWith('000681') || id === 'sh000681') return 'sh000681';
  if (id.startsWith('000300') || id === 'sh000300') return 'sh000300';
  if (id.startsWith('000852') || id === 'sh000852') return 'sh000852';
  if (id.startsWith('000979') || id === 'sh000979') return 'sh000979';
  return id;
}

function computeRecentBox20(records: ReadonlyArray<{ high: number; low: number }>): [number, number] | undefined {
  if (records.length < 20) return undefined;
  const tail = records.slice(-20);
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of tail) {
    if (r.low < lo) lo = r.low;
    if (r.high > hi) hi = r.high;
  }
  return Number.isFinite(lo) && Number.isFinite(hi) && hi > lo ? [lo, hi] : undefined;
}

/** Parses maximum allowed position percentage (0..100) from valve cap string like "0%–10%" or "≤30%". */
function parseValveCapPct(posCap: string | undefined): number {
  const raw = String(posCap || '');
  const nums = [...raw.matchAll(/(\d{1,3})\s*%/g)].map((m) => Number(m[1]));
  if (nums.length === 0) return 30;
  return Math.max(0, Math.min(100, Math.max(...nums)));
}

export function TodayWorkspace({
  route,
  store,
}: {
  route: RouteState;
  store: CockpitState;
}): VNode {
  const snap = store.portalSnapshot;
  const secIdx = store.sectorsIndex;
  const { data: marketBundle } = useLazyJson<MarketBundleData>('./observatory/data/market_bundle.json');
  const { data: reviewsBundle } = useLazyJson<ReviewsBundleData>('./observatory/data/reviews_bundle.json');
  const { data: uziData } = useLazyJson<UziOverlayData>('./observatory/data/uzi_overlay.json');

  const uziIndexed = useMemo(() => indexLatestUziItems(uziData), [uziData]);
  const uziByCode = uziIndexed.byCode;

  const [previewKey, setPreviewKey] = useState<string>('883421');
  const [milestoneDate, setMilestoneDate] = useState<string>('');
  const [checkedActions, setCheckedActions] = useState<Record<string, boolean>>(loadCheckedActions);

  useEffect(() => {
    const qSym = route.query.symbol;
    if (qSym) setPreviewKey(qSym);
  }, [route.query.symbol]);

  const toggleActionCheck = (key: string) => {
    setCheckedActions((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(CHECKLIST_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  };

  const indicesList = snap?.indices || [];
  const futuresList = snap?.futuresSnap || [];
  const broadGate = secIdx?.broadGate;

  // Chart data & Three-System overlay for selected core index or commodity futures index
  const activeChartPayload = useMemo(() => {
    const mbDetail = marketBundle?.indices?.[previewKey];
    if (mbDetail && Array.isArray(mbDetail.bars) && mbDetail.bars.length > 0) {
      const records = tupleBarsToRecords(mbDetail.bars);
      const projOverride = previewKey === '883421' ? broadGate?.pLineProj : undefined;
      const baseOverlay = buildThreeSystemOverlay(records, {
        pLine: mbDetail.pLine
          ? {
              ...mbDetail.pLine,
              proj: projOverride,
              exited:
                previewKey === '883421'
                  ? broadGate
                    ? !broadGate.underPressure
                    : undefined
                  : (mbDetail.pLine as { exited?: boolean }).exited,
            }
          : undefined,
        macroLine: mbDetail.macroLine,
        box20: computeRecentBox20(records),
        keyLevels: mbDetail.keyLevels,
      });
      if (
        baseOverlay?.pLine &&
        baseOverlay.pLine.exited === undefined &&
        typeof baseOverlay.pLine.proj === 'number' &&
        records.length > 0
      ) {
        baseOverlay.pLine.exited = records[records.length - 1].close > baseOverlay.pLine.proj;
      }
      return {
        symbol: mbDetail.code || previewKey,
        title: `${mbDetail.shortName || mbDetail.fullName} (${mbDetail.code || previewKey})`,
        market: previewKey === 'comm_fut' ? ('futures' as const) : ('ashare' as const),
        bars: records,
        overlay: baseOverlay,
      };
    }

    if (previewKey === 'comm_fut' && snap?.replayReal?.comm_fut?.length) {
      const records = tupleBarsToRecords(snap.replayReal.comm_fut as RawTupleBar[]);
      const commMeta = marketBundle?.indices?.comm_fut;
      const overlay = buildThreeSystemOverlay(records, {
        pLine: commMeta?.pLine,
        box20: computeRecentBox20(records),
        keyLevels: commMeta?.keyLevels,
      });
      return {
        symbol: 'comm_fut',
        title: '文华商品期货联动序列 (comm_fut)',
        market: 'futures' as const,
        bars: records,
        overlay,
      };
    }

    const fallbackTuples = (snap?.replayReal?.['883421'] || []) as RawTupleBar[];
    const records = tupleBarsToRecords(fallbackTuples);
    const overlay = buildThreeSystemOverlay(records, {
      pLine: broadGate?.pLineProj
        ? { proj: broadGate.pLineProj, exited: !broadGate.underPressure, label: '对数高压线' }
        : undefined,
      box20: computeRecentBox20(records),
    });
    return {
      symbol: '883421',
      title: '同花顺全A(沪深) (883421)',
      market: 'ashare' as const,
      bars: records,
      overlay,
    };
  }, [marketBundle, previewKey, snap, broadGate]);

  const prioritySectors = useMemo(() => {
    const list = secIdx?.sectors || [];
    return list
      .filter((s) => s.cell === 5 || s.cell === 6 || s.cell === 8 || s.cell === 9)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10);
  }, [secIdx]);

  const topSignals = useMemo(() => {
    const pool = secIdx?.stockPool || [];
    return pool.filter((s) => s.sig === 'B1' || s.sig === 'B2' || s.sig === 'PRE_B').slice(0, 8);
  }, [secIdx]);

  const activeGateOpinion = useMemo(() => {
    if (milestoneDate && reviewsBundle?.subagentOpinions?.[milestoneDate]?.['883421']) {
      return reviewsBundle.subagentOpinions[milestoneDate]['883421'];
    }
    return snap?.gate || null;
  }, [milestoneDate, reviewsBundle, snap]);

  const checklistItems = snap?.portal?.actionChecklist || [];
  const completedCount = checklistItems.filter((item, idx) => {
    const k = typeof item === 'string' ? `act_${idx}` : item.id || `act_${idx}`;
    return Boolean(checkedActions[k]);
  }).length;

  // Derived switchboard telemetry
  const valveCapText = broadGate?.posCap || snap?.gate?.sys2?.posCap || '≤30%';
  const valveCapPct = parseValveCapPct(valveCapText);
  const litSegs = Math.max(0, Math.min(10, Math.round(valveCapPct / 10)));

  const gridCounts = secIdx?.summary?.gridCounts || {};
  const totalSectors = secIdx?.summary?.totalSectors || secIdx?.sectors?.length || 90;
  const gridPriorityCnt =
    (gridCounts['5'] || 0) + (gridCounts['6'] || 0) + (gridCounts['8'] || 0) + (gridCounts['9'] || 0);
  const gridMidCnt = (gridCounts['2'] || 0) + (gridCounts['3'] || 0) + (gridCounts['7'] || 0);
  const gridWeakCnt = Math.max(0, totalSectors - gridPriorityCnt - gridMidCnt);

  const uziGreen = uziIndexed.counts.total > 0 ? uziIndexed.counts.green : (snap?.uzi?.counts?.green ?? 0);
  const uziYellow = uziIndexed.counts.total > 0 ? uziIndexed.counts.yellow : (snap?.uzi?.counts?.yellow ?? 0);
  const uziRed = uziIndexed.counts.total > 0 ? uziIndexed.counts.red : (snap?.uzi?.counts?.red ?? 0);
  const uziTotal = Math.max(1, uziGreen + uziYellow + uziRed);

  // Vernier calibration position for 883421 relative to pLineProj
  const broadClose = broadGate?.close ?? 0;
  const broadPLine = broadGate?.pLineProj ?? 0;
  const distPct = broadGate?.distToPLinePct ?? 0;
  const vernierPct = Math.max(6, Math.min(96, Math.round(68 + distPct * 5.2)));
  const vernierTone = broadGate?.underPressure ? (distPct >= -2 ? 'warn' : 'down') : 'up';

  // 01 Left Pane: 13 Core Indices + Commodity Futures (full unobstructed names + 20d range gauges)
  const leftPane = (
    <div class="data-list">
      <div class="pane-header">
        <span class="pane-header-title">A 股七大核心指数</span>
        <span class="pane-header-meta tabular-nums">{indicesList.length}</span>
      </div>
      {indicesList.map((idxItem: PortalIndexItem) => {
        const mKey = mapIndexIdToMarketKey(idxItem);
        const hasChart = Boolean(marketBundle?.indices?.[mKey]?.bars?.length || mKey === '883421');
        const dist = idxItem.pLineDistPct;
        const bufPct =
          typeof dist === 'number'
            ? Math.max(8, Math.min(96, Math.round(58 + dist * 6)))
            : 50;
        const bufTone: 'up' | 'down' | 'warn' | 'flat' =
          idxItem.underPressure === false
            ? 'up'
            : typeof dist === 'number' && Math.abs(dist) <= 1.5
              ? 'warn'
              : 'down';
        const plMeta =
          typeof dist === 'number'
            ? idxItem.underPressure
              ? `高压线 ${dist.toFixed(2)}%`
              : `站上高压线 +${Math.abs(dist).toFixed(2)}%`
            : stripUiEmoji(idxItem.statusLabel) || '宽基观测';

        return (
          <InstrumentRow
            key={idxItem.code}
            selected={previewKey === mKey}
            name={idxItem.name}
            code={idxItem.code}
            price={idxItem.close}
            symbolOrKind="index"
            chgPct={idxItem.chgPct}
            metaLeft={plMeta}
            bufferPct={bufPct}
            bufferTone={bufTone}
            onClick={() => {
              if (hasChart) {
                setPreviewKey(mKey);
              } else {
                navigateTo('workbench', { market: 'ashare', query: { symbol: idxItem.code } });
              }
            }}
          />
        );
      })}

      <div class="pane-header" style={{ borderTop: '1px solid var(--border-hair)' }}>
        <span class="pane-header-title">商品期货主力观察池</span>
        <button
          type="button"
          class={`ws-sm-btn ${previewKey === 'comm_fut' ? 'is-active' : ''}`}
          onClick={() => setPreviewKey('comm_fut')}
        >
          联动主图
        </button>
      </div>
      {futuresList.map((fut: PortalFuturesSnapItem) => {
        const rangePct = computeRangePct(
          fut.close,
          fut.lo20 ?? fut.close * 0.96,
          fut.hi20 ?? fut.close * 1.04,
        );
        const tone: 'up' | 'down' | 'warn' =
          rangePct >= 85 ? 'up' : rangePct <= 20 ? 'down' : 'warn';
        return (
          <InstrumentRow
            key={fut.sym}
            name={fut.name}
            code={fut.sym}
            price={fut.close}
            symbolOrKind={fut.sym}
            chgPct={fut.chg}
            metaLeft={`20日 ${rangePct}% 分位`}
            metaRight={
              fut.lo20 !== undefined && fut.hi20 !== undefined
                ? `20日区间 ${formatPrice(fut.lo20, fut.sym)} — ${formatPrice(fut.hi20, fut.sym)}`
                : undefined
            }
            bufferPct={rangePct}
            bufferTone={tone}
            onClick={() =>
              navigateTo('workbench', {
                market: 'futures',
                query: { symbol: fut.sym, date: fut.date },
              })
            }
          />
        );
      })}
    </div>
  );

  // 02 Center Pane: Stale Strip + Hardware-Precision Valve Switchboard + 120fps Chart + Priority Tables
  const centerPane = (
    <div class="wb-center-shell" style={{ overflowY: 'auto' }}>
      {store.freshness.status === 'STALE' && (
        <div class="stale-alert-strip" role="alert">
          <div class="ws-wrap">
            <Icon name="alertTriangle" size={15} className="tone-veto" />
            <span>
              <strong>快照滞后，开仓前请先核对实时行情。</strong>
              {store.freshness.staleReason ? ` ${store.freshness.staleReason}` : ''}
            </span>
          </div>
          <button
            type="button"
            class="ws-sm-btn"
            onClick={() => navigateTo('arena')}
          >
            查看赛场实时盘口
          </button>
        </div>
      )}

      {/* Hardware-Precision Broad-Market Switchboard (1.4fr 1fr 1fr 1fr) */}
      <div class="valve-grid">
        <div class="valve-cell valve-cell-primary">
          <div class="ws-row" style={{ flexWrap: 'nowrap' }}>
            <span class="type-engraved" style={{ whiteSpace: 'nowrap' }}>883421 · 全A</span>
            <StatusStamp
              kind={broadGate?.underPressure ? 'warn' : 'pass'}
              label={broadGate?.underPressure ? '高压线下' : '站上高压线'}
            />
          </div>
          <div class="ws-wrap" style={{ flexWrap: 'nowrap' }}>
            <span class="type-telemetry-xl tabular-nums">
              {broadGate ? formatPrice(broadClose, 'index') : '—'}
            </span>
            {broadGate ? <PctBadge value={broadGate.chgPct} /> : null}
          </div>
          <VernierGauge
            label="高压线投影"
            valueText={
              broadPLine > 0
                ? `${formatPrice(broadPLine, 'index')} (${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}%)`
                : '—'
            }
            pct={vernierPct}
            markerPct={68}
            tone={vernierTone}
            leftNote={broadGate?.ma20 ? `MA20 ${formatPrice(broadGate.ma20, 'index')}` : undefined}
            rightNote={broadGate?.ma60 ? `MA60 ${formatPrice(broadGate.ma60, 'index')}` : undefined}
          />
        </div>

        <div class="valve-cell">
          <div class="ws-row" style={{ flexWrap: 'nowrap' }}>
            <span class="type-engraved" style={{ whiteSpace: 'nowrap' }}>2.0 仓位阀</span>
            <span class="mono ws-muted" style={{ whiteSpace: 'nowrap' }}>
              {(snap?.tradeDate || secIdx?.tradeDate || '—').slice(5) || '—'}
            </span>
          </div>
          <div class="type-kpi tabular-nums" style={{ whiteSpace: 'nowrap' }}>{valveCapText}</div>
          <div class="valve-segments" aria-label={`允许仓位上限 ${valveCapPct}%`}>
            {Array.from({ length: 10 }, (_, idx) => {
              const cls =
                idx < litSegs
                  ? valveCapPct <= 30
                    ? 'valve-seg is-warn'
                    : 'valve-seg is-lit'
                  : 'valve-seg is-locked';
              return <span key={idx} class={cls} />;
            })}
          </div>
          <div class="ws-muted mono tabular-nums" style={{ whiteSpace: 'nowrap' }}>
            允许 {valveCapPct}% · 封锁 {100 - valveCapPct}%
          </div>
        </div>

        <div class="valve-cell">
          <div class="ws-row" style={{ flexWrap: 'nowrap' }}>
            <span class="type-engraved" style={{ whiteSpace: 'nowrap' }}>90 行业广度</span>
            <span class="mono ws-muted tabular-nums" style={{ whiteSpace: 'nowrap' }}>
              涨{secIdx?.summary?.upCount ?? 0}/跌{secIdx?.summary?.downCount ?? 0}
            </span>
          </div>
          <div class="type-kpi tabular-nums" style={{ whiteSpace: 'nowrap' }}>
            {gridPriorityCnt} <span class="ws-muted mono">/ {totalSectors} 优先</span>
          </div>
          <div class="stacked-micro-bar" title={`优先 ${gridPriorityCnt} · 中性 ${gridMidCnt} · 弱势 ${gridWeakCnt}`}>
            <span
              class="stacked-seg"
              style={{
                width: `${(gridPriorityCnt / Math.max(1, totalSectors)) * 100}%`,
                background: 'var(--up)',
              }}
            />
            <span
              class="stacked-seg"
              style={{
                width: `${(gridMidCnt / Math.max(1, totalSectors)) * 100}%`,
                background: 'var(--warn)',
              }}
            />
            <span
              class="stacked-seg"
              style={{
                width: `${(gridWeakCnt / Math.max(1, totalSectors)) * 100}%`,
                background: 'var(--border-strong)',
              }}
            />
          </div>
          <div class="ws-muted mono tabular-nums" style={{ whiteSpace: 'nowrap' }}>
            #5/#6 {(gridCounts['5'] || 0) + (gridCounts['6'] || 0)} · 过线{' '}
            {secIdx?.summary?.exitedPLineCount || 0}
          </div>
        </div>

        <div class="valve-cell">
          <div class="ws-row" style={{ flexWrap: 'nowrap' }}>
            <span class="type-engraved" style={{ whiteSpace: 'nowrap' }}>信号 · 排雷</span>
            <button
              type="button"
              class="ws-sm-btn"
              onClick={() => navigateTo('radar', { query: { layer: 'uzi', mode: 'stocks', filter: 'uzi_all' } })}
            >
              排雷池
            </button>
          </div>
          <div class="type-kpi tabular-nums" style={{ whiteSpace: 'nowrap' }}>
            B1 {secIdx?.summary?.signalCounts?.B1 || 0} · B2 {secIdx?.summary?.signalCounts?.B2 || 0} · 预{' '}
            {secIdx?.summary?.signalCounts?.PRE_B || 0}
          </div>
          <div class="stacked-micro-bar" title={`放行 ${uziGreen} · 谨慎 ${uziYellow} · 否决 ${uziRed}`}>
            <span
              class="stacked-seg"
              style={{ width: `${(uziGreen / uziTotal) * 100}%`, background: 'var(--live)' }}
            />
            <span
              class="stacked-seg"
              style={{ width: `${(uziYellow / uziTotal) * 100}%`, background: 'var(--warn)' }}
            />
            <span
              class="stacked-seg"
              style={{ width: `${(uziRed / uziTotal) * 100}%`, background: 'var(--veto)' }}
            />
          </div>
          <div class="ws-wrap mono ws-muted tabular-nums" style={{ fontSize: '11px' }}>
            <span class="ws-wrap" style={{ gap: '4px' }}>
              <HardwareLed tone="pass" /> 放行 {uziGreen}
            </span>
            <span class="ws-wrap" style={{ gap: '4px' }}>
              <HardwareLed tone="warn" /> 谨慎 {uziYellow}
            </span>
            <span class="ws-wrap" style={{ gap: '4px' }}>
              <HardwareLed tone="veto" /> 否决 {uziRed}
            </span>
          </div>
        </div>
      </div>

      {/* Compact Action Dispatch Strip */}
      <div class="wb-toolbar">
        <div class="ws-wrap" style={{ minWidth: 0, flex: '1 1 260px' }}>
          <span class={pillClass(snap?.portal?.regimeTone || 'warn')}>
            {stripUiEmoji(snap?.portal?.regimeTag) || '大盘总阀门'}
          </span>
          <span
            class="ws-sub"
            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            title={snap?.portal?.headline || broadGate?.posture || ''}
          >
            {stripUiEmoji(snap?.portal?.headline || broadGate?.posture) || '正在同步全 A 与商品总阀门...'}
          </span>
        </div>
        <button
          type="button"
          class="ws-sm-btn is-primary"
          onClick={() =>
            navigateTo('workbench', {
              market: activeChartPayload.market,
              query: {
                symbol: activeChartPayload.symbol,
                date: snap?.tradeDate || secIdx?.tradeDate,
              },
            })
          }
        >
          <span>在复盘台推演 {activeChartPayload.symbol}</span>
          <Icon name="chevronRight" size={13} />
        </button>
      </div>

      {/* Core Index Tabs for 120fps 3-Layer ChartEngine */}
      <div class="tab-strip">
        {[
          { key: '883421', label: '全A沪深 883421' },
          { key: '883957', label: '全A沪深京 883957' },
          { key: 'sh000001', label: '上证指数 000001' },
          { key: 'sz399635', label: '创业板等权 399635' },
          { key: 'sh000681', label: '科创价格 000681' },
          { key: 'comm_fut', label: '商品十指 COMM-10' },
        ].map((tab) => (
          <button
            key={tab.key}
            type="button"
            class={`tab-btn ${previewKey === tab.key ? 'is-active' : ''}`}
            onClick={() => setPreviewKey(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <InteractiveKlineStage
        symbol={activeChartPayload.symbol}
        title={activeChartPayload.title}
        bars={activeChartPayload.bars}
        theme={store.theme}
        upDownMode={store.upDownMode}
        threeSystem={activeChartPayload.overlay}
        defaultVisibleBars={120}
        heightPx={336}
      />

      {/* Priority Sectors & Right-Side Candidates */}
      <div style={{ padding: 'var(--pane-pad)' }} class="ws-col-scroll">
        <div>
          <SectionHeader
            index="01"
            title="九宫格优先行业（#5 / #6 / #8 / #9）"
            right={
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() => navigateTo('radar', { query: { filter: 'cell56' } })}
              >
                <span>进入 90 行业全池</span>
                <Icon name="chevronRight" size={13} />
              </button>
            }
          />
          <div class="ws-table-wrap">
            <table class="ws-table">
              <thead>
                <tr>
                  <th>二级行业</th>
                  <th>最新点位</th>
                  <th>涨跌幅</th>
                  <th>九宫格</th>
                  <th>高压线状态</th>
                  <th class="l2-only">空间 R:R</th>
                  <th>钻取</th>
                </tr>
              </thead>
              <tbody>
                {prioritySectors.map((sec) => (
                  <tr key={sec.code}>
                    <td>
                      <strong>{sec.name}</strong>
                      <span class="ws-code">{sec.code}</span>
                    </td>
                    <td class="mono tabular-nums">{formatPrice(sec.close, 'index')}</td>
                    <td>
                      <PctBadge value={sec.chg} />
                    </td>
                    <td>
                      <span class={pillClass(sec.cell >= 6 ? 'up' : 'warn')}>#{sec.cell} 格</span>
                    </td>
                    <td>
                      <span class={pillClass(sec.ex ? 'up' : 'flat')}>
                        {sec.ex ? '已过高压线' : '斜线收敛内'}
                      </span>
                    </td>
                    <td class="mono tabular-nums l2-only" style={{ whiteSpace: 'nowrap' }}>
                      {sec.rr.toFixed(2)} : 1
                    </td>
                    <td>
                      <button
                        type="button"
                        class="ws-sm-btn"
                        onClick={() => navigateTo('radar', { query: { sector: sec.code } })}
                      >
                        K线与排雷
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <SectionHeader
            index="02"
            title="今日右侧候选个股（B1 / B2 / Pre-B）"
            right={
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() => navigateTo('radar', { query: { layer: 'uzi', mode: 'stocks', filter: 'uzi_all' } })}
              >
                <span>打开 UZI 排雷池</span>
                <Icon name="chevronRight" size={13} />
              </button>
            }
          />
          <div class="ws-table-wrap">
            <table class="ws-table">
              <thead>
                <tr>
                  <th>标的</th>
                  <th>信号</th>
                  <th>收盘价</th>
                  <th>涨跌幅</th>
                  <th class="l2-only">触发 / 2N 止损</th>
                  <th class="l2-only">空间 R:R</th>
                  <th>执行</th>
                </tr>
              </thead>
              <tbody>
                {topSignals.map((stk) => {
                  const pct = formatSignedPct(stk.chg);
                  const uziItem = uziByCode.get(stk.code);
                  const ledTone =
                    uziItem?.vetoFlag === 'green'
                      ? 'pass'
                      : uziItem?.vetoFlag === 'red'
                        ? 'veto'
                        : uziItem?.vetoFlag === 'yellow'
                          ? 'warn'
                          : 'idle';
                  return (
                    <tr key={stk.code}>
                      <td>
                        <strong>{stk.name}</strong>
                        <span class="ws-code">{stk.code}</span>
                      </td>
                      <td>
                        <span class={pillClass(stk.sig)}>{stk.sig}</span>
                      </td>
                      <td class="mono tabular-nums">{formatPrice(stk.close, stk.code)}</td>
                      <td class={`mono tabular-nums ${toneClass(pct.dir)}`} style={{ fontWeight: 600 }}>
                        {pct.text}
                      </td>
                      <td class="mono tabular-nums l2-only" style={{ whiteSpace: 'nowrap' }}>
                        {formatPrice(stk.trig, stk.code)} / {formatPrice(stk.stop, stk.code)} (-{stk.spct.toFixed(1)}%)
                      </td>
                      <td class="mono tabular-nums l2-only" style={{ whiteSpace: 'nowrap' }}>
                        {stk.rr.toFixed(2)}R
                      </td>
                      <td>
                        <div class="ws-wrap" style={{ flexWrap: 'nowrap' }}>
                          <button
                            type="button"
                            class={`ws-sm-btn ${uziItem ? uziStatusClass(uziItem.vetoFlag) : ''}`}
                            title={`查看 ${stk.name} 买前排雷详情`}
                            onClick={() =>
                              navigateTo('radar', {
                                query: { symbol: stk.code, layer: 'uzi', mode: 'stocks' },
                              })
                            }
                          >
                            <HardwareLed tone={ledTone} />
                            <span>{uziVerdictText(uziItem?.vetoFlag)}</span>
                          </button>
                          <button
                            type="button"
                            class="ws-sm-btn is-primary"
                            onClick={() =>
                              navigateTo('workbench', {
                                market: 'ashare',
                                query: {
                                  symbol: stk.code,
                                  date: secIdx?.tradeDate || snap?.tradeDate,
                                  stop: String(stk.stop),
                                },
                              })
                            }
                          >
                            复盘
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );

  // 03 Right Pane: Alerts + Discipline Checklist + Three-System Verdicts + Evening Review
  const rightPane = (
    <div>
      <div class="ws-section">
        <SectionHeader
          index="01"
          title="异常预警队列"
          right={<span class="mono ws-muted tabular-nums">{snap?.portal?.focusAlerts?.length || 0} 条</span>}
        />
        {(snap?.portal?.focusAlerts || []).map((al, i) => {
          const isP0 = al.tag.includes('P0');
          const isP1 = al.tag.includes('P1');
          return (
            <div
              key={`${al.tag}_${i}`}
              class="ws-hair"
              style={{
                borderLeft: `2px solid ${isP0 ? 'var(--veto)' : isP1 ? 'var(--warn)' : 'var(--border-strong)'}`,
              }}
            >
              <div class="ws-row" style={{ marginBottom: '4px' }}>
                <span class={pillClass(al.tone || (isP0 ? 'up' : isP1 ? 'warn' : 'flat'))}>
                  {stripUiEmoji(al.tag)}
                </span>
              </div>
              <div class="ws-sub">{stripUiEmoji(al.text)}</div>
            </div>
          );
        })}
      </div>

      {checklistItems.length > 0 && (
        <div class="ws-section">
          <SectionHeader
            index="02"
            title="执行纪律核对单"
            right={
              <span class="badge-pill mono tabular-nums">
                {completedCount} / {checklistItems.length}
              </span>
            }
          />
          <div style={{ marginBottom: '8px' }}>
            <VernierGauge
              pct={Math.round((completedCount / Math.max(1, checklistItems.length)) * 100)}
              tone={completedCount === checklistItems.length ? 'up' : 'accent'}
            />
          </div>
          <div class="ws-hair-panel">
            {checklistItems.map((item, idx) => {
              const k = typeof item === 'string' ? `act_${idx}` : item.id || `act_${idx}`;
              const labelText = stripUiEmoji(typeof item === 'string' ? item : item.text);
              const done = Boolean(checkedActions[k]);
              return (
                <label key={k} class="ws-check-row">
                  <input
                    type="checkbox"
                    checked={done}
                    onChange={() => toggleActionCheck(k)}
                  />
                  <span style={{ textDecoration: done ? 'line-through' : 'none', opacity: done ? 0.65 : 1 }}>
                    {labelText}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
      )}

      <div class="ws-section">
        <SectionHeader
          index="03"
          title="三系统总阀门判词"
          right={
            reviewsBundle?.milestoneDates?.length ? (
              <select
                class="ws-sm-btn"
                aria-label="历史里程碑复盘切换"
                value={milestoneDate}
                onChange={(e) => setMilestoneDate(e.currentTarget.value)}
              >
                <option value="">最新 ({snap?.gate?.date || snap?.tradeDate || '当前'})</option>
                {reviewsBundle.milestoneDates.map((m) => (
                  <option key={m.date} value={m.date}>
                    {m.date} · {m.label}
                  </option>
                ))}
              </select>
            ) : null
          }
        />
        {activeGateOpinion?.consensus && (
          <div class="ws-hair-panel" style={{ fontSize: '12px', lineHeight: 1.55 }}>
            <strong>总评：</strong>
            {stripUiEmoji(activeGateOpinion.consensus)}
          </div>
        )}
        <SysSystemCard
          sysLabel="1.0 对数左包高压线"
          title={activeGateOpinion?.sys1?.title}
          chip={activeGateOpinion?.sys1?.chip}
          text={activeGateOpinion?.sys1?.text}
        />
        <SysSystemCard
          sysLabel="2.0 九宫格总阀门"
          title={
            activeGateOpinion?.sys2 && 'title' in activeGateOpinion.sys2
              ? activeGateOpinion.sys2.title
              : activeGateOpinion?.sys2 && 'posCap' in activeGateOpinion.sys2
                ? activeGateOpinion.sys2.posCap
                : undefined
          }
          chip={activeGateOpinion?.sys2?.chip}
          text={activeGateOpinion?.sys2?.text}
        />
        <SysSystemCard
          sysLabel="3.0 Avalon 20日箱体"
          title={activeGateOpinion?.sys3?.title}
          chip={activeGateOpinion?.sys3?.chip}
          text={activeGateOpinion?.sys3?.text}
        />
      </div>

      <div class="ws-section">
        <SectionHeader
          index="04"
          title="晚间复盘摘要"
          right={
            snap?.gate?.latestReview?.bvid ? (
              <a
                class="ext-link-btn"
                href={`https://www.bilibili.com/video/${snap.gate.latestReview.bvid}`}
                target="_blank"
                rel="noopener noreferrer"
                title="打开 B 站原视频"
              >
                <span>原视频</span>
                <Icon name="arrowUpRight" size={12} />
              </a>
            ) : null
          }
        />
        {snap?.gate?.latestReview ? (
          <div class="ws-hair">
            <div class="ws-row" style={{ marginBottom: '6px' }}>
              <strong style={{ fontSize: '12.5px' }}>{snap.gate.latestReview.title}</strong>
              <span class="mono ws-muted">{snap.gate.latestReview.date}</span>
            </div>
            <div class="ws-wrap">
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() =>
                  navigateTo('library', {
                    query: { tab: 'videos', bvid: snap.gate?.latestReview?.bvid },
                  })
                }
              >
                阅读精读笔记
              </button>
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() => navigateTo('arena', { query: { tab: 'audit' } })}
              >
                查看模拟盘审计
              </button>
            </div>
          </div>
        ) : null}

        {(reviewsBundle?.lastSyncLogs || snap?.gate?.lastSyncLogs)?.length ? (
          <div class="ws-hair-panel l2-only">
            <div class="type-engraved" style={{ marginBottom: '5px' }}>
              小时级同步日志
            </div>
            {(reviewsBundle?.lastSyncLogs || snap?.gate?.lastSyncLogs || []).slice(0, 3).map((line, i) => (
              <div key={i} class="mono ws-muted" style={{ fontSize: '11px', marginBottom: '3px' }}>
                {stripUiEmoji(line)}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      workspaceCode="01"
      showRibbon
      title="今日中枢"
      subtitle="全 A 总阀门与今日信号清单"
      topActions={
        <a
          href="./replay.html"
          class="ws-sm-btn is-primary"
          title="打开独立全屏回放终端 (Replay)"
        >
          <Icon name="replay" size={13} />
          <span>打开回放终端</span>
        </a>
      }
      leftTitle="全市场核心观察池"
      leftMeta={`${indicesList.length + futuresList.length} 标的`}
      rightTitle="预警 · 阀门 · 复盘"
      rightMeta={valveCapText}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
