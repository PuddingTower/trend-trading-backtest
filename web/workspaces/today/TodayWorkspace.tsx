import type { VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ThreePaneShell } from '../../components/ThreePaneShell';
import { navigateTo, type RouteState } from '../../router/router';
import type {
  CockpitState,
  PortalFuturesSnapItem,
  PortalIndexItem,
} from '../../store/cockpitStore';
import { formatPrice, formatSignedPct } from '../../utils/format';
import { indexLatestUziItems, uziStatusClass, type UziOverlayData } from '../radar/uziUtils';
import {
  buildThreeSystemOverlay,
  computeRangePct,
  InstrumentRow,
  InteractiveKlineStage,
  PctBadge,
  pillClass,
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

  const uziByCode = useMemo(() => indexLatestUziItems(uziData).byCode, [uziData]);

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
        market: 'ashare' as const,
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

  // Priority Nine-Grid (#5, #6, #8, #9) sectors
  const prioritySectors = useMemo(() => {
    const list = secIdx?.sectors || [];
    return list
      .filter((s) => s.cell === 5 || s.cell === 6 || s.cell === 8 || s.cell === 9)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10);
  }, [secIdx]);

  // Top B1 / B2 / PRE_B stock candidates
  const topSignals = useMemo(() => {
    const pool = secIdx?.stockPool || [];
    return pool.filter((s) => s.sig === 'B1' || s.sig === 'B2' || s.sig === 'PRE_B').slice(0, 8);
  }, [secIdx]);

  // Active Three-System Gate Opinion (supports milestone historical review switching)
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

  // ① Left Pane: 7 Core Indices + Commodity Futures Watchlist (with L2 buffer bars)
  const leftPane = (
    <div class="data-list">
      <div class="pane-header" style={{ background: 'var(--bg-surface)' }}>
        <span>A股七大核心指数</span>
        <span class="ws-muted tabular-nums">{indicesList.length} 项</span>
      </div>
      {indicesList.map((idxItem: PortalIndexItem) => {
        const mKey = mapIndexIdToMarketKey(idxItem);
        const hasChart = Boolean(marketBundle?.indices?.[mKey]?.bars?.length || mKey === '883421');
        const dist = idxItem.pLineDistPct;
        const bufPct =
          typeof dist === 'number'
            ? Math.max(8, Math.min(96, Math.round(55 + dist * 6)))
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
              ? `高压线下 ${dist.toFixed(2)}%`
              : `站上高压线 +${Math.abs(dist).toFixed(2)}%`
            : idxItem.statusLabel || '宽基观测';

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
            metaRight={hasChart ? '点击切主图' : '复盘台 →'}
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

      <div class="pane-header" style={{ background: 'var(--bg-surface)', borderTop: '1px solid var(--border-hair)' }}>
        <span>商品期货主力观察池</span>
        <button
          type="button"
          class={`ws-sm-btn ${previewKey === 'comm_fut' ? 'is-active' : ''}`}
          onClick={() => setPreviewKey('comm_fut')}
        >
          联动主图
        </button>
      </div>
      {futuresList.map((fut: PortalFuturesSnapItem) => {
        const rangePct = computeRangePct(fut.close, fut.lo20 ?? fut.close * 0.96, fut.hi20 ?? fut.close * 1.04);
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
            metaLeft={
              fut.lo20 !== undefined && fut.hi20 !== undefined
                ? `20日区间 [${formatPrice(fut.lo20, fut.sym)}, ${formatPrice(fut.hi20, fut.sym)}]`
                : '主力连续观察'
            }
            metaRight={`${rangePct}% 分位 →`}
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

  // ② Center Pane: BLUF Dispatch Conclusion + 120fps 3-Layer ChartEngine + Priority Nine-Grid & Signal Pool
  const centerPane = (
    <div class="wb-center-shell" style={{ overflowY: 'auto' }}>
      {store.freshness.status === 'STALE' && (
        <div
          class="wb-toast"
          role="alert"
          style={{
            margin: '8px var(--pane-pad) 0',
            borderColor: 'var(--veto)',
            background: 'var(--veto-bg)',
            color: 'var(--veto)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap',
          }}
        >
          <span>
            <strong>⚠ 数据滞后警告（禁止据此盲目开仓）：</strong>
            {store.freshness.staleReason || '检测到快照未及时更新，请核实后再决策。'}
          </span>
          <button
            type="button"
            class="ws-sm-btn"
            onClick={() => navigateTo('arena')}
          >
            切到 ④ 赛场看直连实时盘口 →
          </button>
        </div>
      )}
      <div class="bluf-strip">
        <div class="ws-row" style={{ flexWrap: 'wrap' }}>
          <div class="ws-wrap">
            <span class={pillClass(snap?.portal?.regimeTone || 'warn')}>
              {snap?.portal?.regimeTag || broadGate?.posCap || '大盘总阀门'}
            </span>
            <strong style={{ fontSize: '14px' }}>
              {snap?.portal?.headline || broadGate?.posture || '正在同步全A与商品总阀门...'}
            </strong>
          </div>
          <div class="ws-wrap">
            <span class="ws-muted mono tabular-nums">
              交易日 {snap?.tradeDate || secIdx?.tradeDate || '—'}
            </span>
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
              在 ② 复盘台推演 {activeChartPayload.symbol} →
            </button>
          </div>
        </div>
        <div class="ws-sub">
          {snap?.portal?.summary || broadGate?.posture || ''}
        </div>
        <div class="bluf-kpi-grid l1-only">
          <div class="bluf-kpi">
            <span class="ws-kpi-label">同花顺全A (883421)</span>
            <div class="ws-wrap">
              <span class="ws-kpi-val tabular-nums">
                {broadGate ? formatPrice(broadGate.close, 'index') : '—'}
              </span>
              {broadGate && <PctBadge value={broadGate.chgPct} />}
            </div>
            <span class="ws-muted tabular-nums l2-only">
              高压线 {broadGate?.pLineProj ? formatPrice(broadGate.pLineProj, 'index') : '—'} (
              {broadGate?.distToPLinePct !== undefined ? `${broadGate.distToPLinePct}%` : '—'})
            </span>
          </div>
          <div class="bluf-kpi">
            <span class="ws-kpi-label">2.0 总仓位封顶</span>
            <span class="ws-kpi-val">{broadGate?.posCap || '≤30% 快进快出'}</span>
            <span class="ws-muted tabular-nums l2-only">
              MA20 {broadGate?.ma20 ? formatPrice(broadGate.ma20, 'index') : '—'} · MA60{' '}
              {broadGate?.ma60 ? formatPrice(broadGate.ma60, 'index') : '—'}
            </span>
          </div>
          <div class="bluf-kpi">
            <span class="ws-kpi-label">九宫格 #5/#6 临界池</span>
            <span class="ws-kpi-val tabular-nums">
              {(secIdx?.summary?.gridCounts?.['5'] || 0) + (secIdx?.summary?.gridCounts?.['6'] || 0)} 个行业
            </span>
            <span class="ws-muted tabular-nums l2-only">
              #5 双临界 {secIdx?.summary?.gridCounts?.['5'] || 0} · #6 小突{' '}
              {secIdx?.summary?.gridCounts?.['6'] || 0} · 已过高压线{' '}
              {secIdx?.summary?.exitedPLineCount || 0}
            </span>
          </div>
          <div class="bluf-kpi">
            <span class="ws-kpi-label">右侧信号 & UZI 排雷</span>
            <span class="ws-kpi-val tabular-nums">
              B1 {secIdx?.summary?.signalCounts?.B1 || 0} / Pre-B {secIdx?.summary?.signalCounts?.PRE_B || 0}
            </span>
            <div class="ws-row l2-only">
              <span class="ws-muted tabular-nums">
                B2 {secIdx?.summary?.signalCounts?.B2 || 0} · UZI 绿 {snap?.uzi?.counts?.green ?? '—'} / 红{' '}
                {snap?.uzi?.counts?.red ?? '—'}
              </span>
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() => navigateTo('radar', { query: { layer: 'uzi', mode: 'stocks', filter: 'uzi_all' } })}
              >
                看排雷池 →
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Quick Core Index Tabs for 3-Layer ChartEngine */}
      <div class="tab-strip">
        {[
          { key: '883421', label: '全A沪深 883421' },
          { key: '883957', label: '全A沪深京 883957' },
          { key: 'sh000001', label: '上证指数 000001' },
          { key: 'sz399635', label: '创业板等权 399635' },
          { key: 'sh000681', label: '科创价格 000681' },
          { key: 'comm_fut', label: '商品期货联动' },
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
        heightPx={330}
      />

      {/* Nine-Grid Priority Sectors & Right-Side Signal Pool */}
      <div style={{ padding: 'var(--pane-pad)' }} class="ws-col-scroll">
        <div>
          <div class="ws-head">
            <h3 class="ws-h3">2.0 九宫格优先备选行业（#5 双临界 / #6 小级别突破 / #8·#9 主升）</h3>
            <button
              type="button"
              class="ws-sm-btn"
              onClick={() => navigateTo('radar', { query: { filter: 'cell56' } })}
            >
              进入 90 行业全池扫描 →
            </button>
          </div>
          <div class="ws-table-wrap">
            <table class="ws-table">
              <thead>
                <tr>
                  <th>二级行业</th>
                  <th>最新点位</th>
                  <th>涨跌幅</th>
                  <th>九宫格</th>
                  <th>高压线状态</th>
                  <th class="l2-only">空间盈亏比</th>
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
                    <td class="tabular-nums">{formatPrice(sec.close, 'index')}</td>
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
                    <td class="tabular-nums l2-only">{sec.rr.toFixed(2)} : 1</td>
                    <td>
                      <button
                        type="button"
                        class="ws-sm-btn"
                        onClick={() => navigateTo('radar', { query: { sector: sec.code } })}
                      >
                        K线与排雷 →
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <div class="ws-head">
            <h3 class="ws-h3">今日发车候选个股池（B1 放量突破 / B2 破底翻 / Pre-B 临界）</h3>
            <button
              type="button"
              class="ws-sm-btn"
              onClick={() => navigateTo('radar', { query: { layer: 'uzi', mode: 'stocks', filter: 'uzi_all' } })}
            >
              叠开 UZI 买前排雷 →
            </button>
          </div>
          <div class="ws-table-wrap">
            <table class="ws-table">
              <thead>
                <tr>
                  <th>标的</th>
                  <th>信号</th>
                  <th>收盘价</th>
                  <th>涨跌幅</th>
                  <th class="l2-only">触发 / 2N止损</th>
                  <th class="l2-only">空间 R:R</th>
                  <th>执行</th>
                </tr>
              </thead>
              <tbody>
                {topSignals.map((stk) => {
                  const pct = formatSignedPct(stk.chg);
                  const uziItem = uziByCode.get(stk.code);
                  const uziBtnText =
                    uziItem?.vetoFlag === 'green'
                      ? '🟢 绿灯排雷'
                      : uziItem?.vetoFlag === 'red'
                        ? '🔴 红灯排雷'
                        : uziItem?.vetoFlag === 'yellow'
                          ? '🟡 黄灯排雷'
                          : '排雷';
                  return (
                    <tr key={stk.code}>
                      <td>
                        <strong>{stk.name}</strong>
                        <span class="ws-code">{stk.code}</span>
                      </td>
                      <td>
                        <span class={pillClass(stk.sig)}>{stk.sig}</span>
                      </td>
                      <td class="tabular-nums">{formatPrice(stk.close, stk.code)}</td>
                      <td class={`tabular-nums ${toneClass(pct.dir)}`} style={{ fontWeight: 600 }}>
                        {pct.text}
                      </td>
                      <td class="mono tabular-nums l2-only">
                        {formatPrice(stk.trig, stk.code)} / {formatPrice(stk.stop, stk.code)} (-{stk.spct.toFixed(1)}%)
                      </td>
                      <td class="tabular-nums l2-only">{stk.rr.toFixed(2)}R</td>
                      <td>
                        <div class="ws-wrap">
                          <button
                            type="button"
                            class={`ws-sm-btn ${uziItem ? uziStatusClass(uziItem.vetoFlag) : ''}`}
                            title={uziItem ? `查看 ${stk.name} UZI 四切片排雷详情` : `进入 UZI 排雷池查看 ${stk.name}`}
                            onClick={() =>
                              navigateTo('radar', {
                                query: { symbol: stk.code, layer: 'uzi', mode: 'stocks' },
                              })
                            }
                          >
                            {uziBtnText}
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
                            复盘 →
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

  // ③ Right Pane: P0/P1/P2 Focus Alerts + Action Checklist + 2.0 Three-System Gate + Evening Review
  const rightPane = (
    <div>
      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">P0 / P1 / P2 异常预警队列</h3>
          <span class="ws-muted tabular-nums">{snap?.portal?.focusAlerts?.length || 0} 条</span>
        </div>
        {(snap?.portal?.focusAlerts || []).map((al, i) => (
          <div key={`${al.tag}_${i}`} class="ws-hair">
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <span class={pillClass(al.tone || (al.tag.includes('P0') ? 'up' : al.tag.includes('P1') ? 'warn' : 'flat'))}>
                {al.tag}
              </span>
            </div>
            <div class="ws-sub">{al.text}</div>
          </div>
        ))}
      </div>

      {checklistItems.length > 0 && (
        <div class="ws-section">
          <div class="ws-head">
            <h3 class="ws-h3">今日执行纪律核对单</h3>
            <span class="badge-pill tabular-nums">
              {completedCount} / {checklistItems.length} 已核
            </span>
          </div>
          <div class="ws-hair-panel">
            {checklistItems.map((item, idx) => {
              const k = typeof item === 'string' ? `act_${idx}` : item.id || `act_${idx}`;
              const labelText = typeof item === 'string' ? item : item.text;
              const done = Boolean(checkedActions[k]);
              return (
                <label key={k} class="ws-check-row">
                  <input
                    type="checkbox"
                    checked={done}
                    onChange={() => toggleActionCheck(k)}
                  />
                  <span style={{ textDecoration: done ? 'line-through' : 'none', opacity: done ? 0.68 : 1 }}>
                    {labelText}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
      )}

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">三系统大盘总阀门判词</h3>
          {reviewsBundle?.milestoneDates?.length ? (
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
          ) : null}
        </div>
        {activeGateOpinion?.consensus && (
          <div class="ws-hair-panel" style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
            <strong>总评：</strong>
            {activeGateOpinion.consensus}
          </div>
        )}
        <SysSystemCard
          sysLabel="1.0 位置与左包高压线"
          title={activeGateOpinion?.sys1?.title}
          chip={activeGateOpinion?.sys1?.chip}
          text={activeGateOpinion?.sys1?.text}
        />
        <SysSystemCard
          sysLabel="2.0 总仓位与九宫格阀门"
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
          sysLabel="3.0 Avalon 20日箱体机械线"
          title={activeGateOpinion?.sys3?.title}
          chip={activeGateOpinion?.sys3?.chip}
          text={activeGateOpinion?.sys3?.text}
        />
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">晚间复盘提炼摘要</h3>
          {snap?.gate?.latestReview?.bvid && (
            <a
              class="ext-link-btn"
              href={`https://www.bilibili.com/video/${snap.gate.latestReview.bvid}`}
              target="_blank"
              rel="noopener noreferrer"
              title="打开 B 站原视频"
            >
              原视频 ↗
            </a>
          )}
        </div>
        {snap?.gate?.latestReview ? (
          <div class="ws-hair">
            <div class="ws-row" style={{ marginBottom: '4px' }}>
              <strong style={{ fontSize: '12.5px' }}>{snap.gate.latestReview.title}</strong>
              <span class="mono ws-muted">{snap.gate.latestReview.date}</span>
            </div>
            <div class="ws-wrap" style={{ marginTop: '6px' }}>
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() =>
                  navigateTo('library', {
                    query: { tab: 'videos', bvid: snap.gate?.latestReview?.bvid },
                  })
                }
              >
                阅读精读笔记 →
              </button>
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() => navigateTo('arena', { query: { tab: 'audit' } })}
              >
                查看虚拟盘审计 →
              </button>
            </div>
          </div>
        ) : null}

        {(reviewsBundle?.lastSyncLogs || snap?.gate?.lastSyncLogs)?.length ? (
          <div class="ws-hair-panel l2-only">
            <div class="ws-kpi-label" style={{ marginBottom: '4px' }}>
              小时级数据流同步日志
            </div>
            {(reviewsBundle?.lastSyncLogs || snap?.gate?.lastSyncLogs || []).slice(0, 3).map((line, i) => (
              <div key={i} class="mono ws-muted" style={{ fontSize: '11px', marginBottom: '3px' }}>
                · {line}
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
      title="① 今日中枢"
      subtitle="全A三系统总阀门 × 七大指数与十大期货观察池 × 今日发车结论单"
      topActions={
        <a
          href="./replay.html"
          class="ws-sm-btn is-primary"
          title="打开独立全屏 TradingView 级手动回测与 K 线回放训练终端"
        >
          ▶ 独立手动回测终端 ↗
        </a>
      }
      leftTitle="全市场核心观察池"
      leftMeta={`${indicesList.length + futuresList.length} 标的`}
      rightTitle="预警 · 阀门 · 复盘"
      rightMeta={broadGate?.posCap || '≤30%'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
