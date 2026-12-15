import type { VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ThreePaneShell } from '../../components/ThreePaneShell';
import { filterAndWindowRows, VirtualList } from '../../components/VirtualList';
import type { RiskCorridorState } from '../../engine/chart/RiskCorridor';
import { navigateTo, type RouteState } from '../../router/router';
import type {
  CockpitState,
  SectorIndexRow,
  StockPoolIndexRow,
} from '../../store/cockpitStore';
import { formatPrice, formatSignedPct } from '../../utils/format';
import {
  buildThreeSystemOverlay,
  InteractiveKlineStage,
  PctBadge,
  pillClass,
  SysSystemCard,
  toneClass,
  tupleBarsToRecords,
  useLazyJson,
  type RawTupleBar,
} from '../shared';

interface BarChunkDetail {
  code?: string;
  name?: string;
  sectorCode?: string;
  sectorName?: string;
  signal?: 'B1' | 'B2' | 'PRE_B' | 'S';
  signalLabel?: string;
  boardLabel?: string;
  date?: string;
  close?: number;
  chgPct?: number;
  chg5dPct?: number;
  chg20dPct?: number;
  amountYi?: number;
  volRatio?: number;
  atrRatio?: number;
  ma5?: number;
  ma20?: number;
  ma60?: number;
  cellNo?: number;
  cellLabel?: string;
  score?: number;
  triggerPrice?: number;
  stopPrice?: number;
  stopPct?: number;
  targetPrice?: number;
  spaceRR?: number;
  pLine?: {
    d1?: string;
    h1?: number;
    d2?: string;
    h2?: number;
    proj?: number;
    distPct?: number;
    exited?: boolean;
    label?: string;
  };
  box20?: [number, number];
  keyLevels?: Array<{ type?: string; price: number; label: string }>;
  markers?: Array<{ date: string; kind: 'B1' | 'B2' | 'PRE_B' | 'S'; price: number; label: string }>;
  sysVerdict?: string;
  sys1?: { title?: string; chip?: string; text?: string };
  sys2?: { title?: string; chip?: string; posCap?: string; text?: string };
  sys3?: { title?: string; chip?: string; text?: string };
}

interface BarChunkPayload {
  kind?: 'sector' | 'stock';
  code?: string;
  tradeDate?: string;
  detail?: BarChunkDetail;
  bars?: RawTupleBar[];
}

interface VisualCriticRecord {
  chartGrade?: 'A' | 'B' | 'C' | 'TOXIC' | string;
  patternTags?: string[];
  trapVisualCue?: string;
  overheadResistancePct?: number;
  volumeShape?: string;
  verdictOneLine?: string;
  tradeDate?: string;
}

interface UziRunItem {
  code: string;
  name: string;
  sectorName?: string;
  signal?: string;
  vetoFlag?: 'green' | 'yellow' | 'red';
  vetoLabel?: string;
  eventWindow15d?: string;
  eliminateOrKeepReason?: string;
  visualCritic?: VisualCriticRecord;
}

interface UziOverlayData {
  updatedAt?: string;
  latestRunDate?: string;
  visualCriticByCode?: Record<string, VisualCriticRecord>;
  disciplineGuard?: { role?: string };
  runs?: Array<{ runDate?: string; items?: UziRunItem[] }>;
}

export interface RadarListEntry {
  key: string;
  kind: 'sector' | 'stock';
  code: string;
  name: string;
  close: number;
  chgPct: number;
  cellNo: number;
  score: number;
  exitedPLine: boolean;
  rr: number;
  signal?: string;
  sectorCode?: string;
  trig?: number;
  stop?: number;
  stopPct?: number;
  vetoFlag?: 'green' | 'yellow' | 'red';
  vetoLabel?: string;
  chartGrade?: string;
}

type PoolMode = 'sectors' | 'stocks' | 'all';
type QuickFilter =
  | 'ALL'
  | 'cell56'
  | 'cell89'
  | 'exited'
  | 'B1'
  | 'B2'
  | 'PRE_B'
  | 'uzi_green'
  | 'uzi_red';

export function RadarWorkspace({
  route,
  store,
}: {
  route: RouteState;
  store: CockpitState;
}): VNode {
  const secIdx = store.sectorsIndex;
  const { data: uziData } = useLazyJson<UziOverlayData>('./observatory/data/uzi_overlay.json');

  const [uziEnabled, setUziEnabled] = useState<boolean>(() => route.query.layer === 'uzi');
  const [poolMode, setPoolMode] = useState<PoolMode>(() => {
    if (route.query.symbol || route.query.mode === 'stocks' || route.query.layer === 'uzi') {
      return route.query.sector ? 'sectors' : route.query.symbol ? 'all' : 'all';
    }
    return 'sectors';
  });
  const [quickFilter, setQuickFilter] = useState<QuickFilter>(() => {
    const f = route.query.filter as QuickFilter | undefined;
    return f || 'ALL';
  });
  const [searchQuery, setSearchQuery] = useState<string>(() => route.query.q || '');
  const [selectedCode, setSelectedCode] = useState<string>(() => {
    return (
      route.query.symbol ||
      route.query.sector ||
      secIdx?.sectors?.[0]?.code ||
      '881148'
    );
  });
  const [showCorridorOnStock, setShowCorridorOnStock] = useState(true);

  useEffect(() => {
    if (route.query.layer === 'uzi') {
      setUziEnabled(true);
    }
    if (route.query.symbol) {
      setSelectedCode(route.query.symbol);
      setPoolMode('all');
    } else if (route.query.sector) {
      setSelectedCode(route.query.sector);
      setPoolMode('sectors');
    }
    if (route.query.filter) {
      setQuickFilter(route.query.filter as QuickFilter);
    }
  }, [route.query.layer, route.query.symbol, route.query.sector, route.query.filter]);

  // Index UZI items by code
  const uziByCode = useMemo(() => {
    const map = new Map<string, UziRunItem>();
    for (const run of uziData?.runs || []) {
      for (const item of run.items || []) {
        if (item.code && !map.has(item.code)) {
          map.set(item.code, item);
        }
      }
    }
    return map;
  }, [uziData]);

  const uziSummaryCounts = useMemo(() => {
    let green = 0;
    let yellow = 0;
    let red = 0;
    for (const item of uziByCode.values()) {
      if (item.vetoFlag === 'green') green++;
      else if (item.vetoFlag === 'yellow') yellow++;
      else if (item.vetoFlag === 'red') red++;
    }
    return { green, yellow, red, total: uziByCode.size };
  }, [uziByCode]);

  // Merge 90 sectors + 38 signal/UZI stocks into unified typed entries
  const rawEntries = useMemo<RadarListEntry[]>(() => {
    const out: RadarListEntry[] = [];
    const sectors = secIdx?.sectors || [];
    const stocks = secIdx?.stockPool || [];
    const seenStocks = new Set<string>();

    if (poolMode === 'sectors' || poolMode === 'all') {
      for (const s of sectors) {
        out.push({
          key: `sec_${s.code}`,
          kind: 'sector',
          code: s.code,
          name: s.name,
          close: s.close,
          chgPct: s.chg,
          cellNo: s.cell,
          score: s.score,
          exitedPLine: Boolean(s.ex),
          rr: s.rr,
        });
      }
    }

    if (poolMode === 'stocks' || poolMode === 'all') {
      for (const st of stocks) {
        seenStocks.add(st.code);
        const uzi = uziByCode.get(st.code);
        const vc = uzi?.visualCritic || uziData?.visualCriticByCode?.[st.code];
        out.push({
          key: `stk_${st.code}`,
          kind: 'stock',
          code: st.code,
          name: st.name,
          close: st.close,
          chgPct: st.chg,
          cellNo: st.cell,
          score: 80 + st.rr * 3,
          exitedPLine: st.sig === 'B1' || st.sig === 'B2',
          rr: st.rr,
          signal: st.sig,
          sectorCode: st.sec,
          trig: st.trig,
          stop: st.stop,
          stopPct: st.spct,
          vetoFlag: uzi?.vetoFlag,
          vetoLabel: uzi?.vetoLabel,
          chartGrade: vc?.chartGrade,
        });
      }
    }
    return out;
  }, [secIdx, poolMode, uziByCode, uziData]);

  // < 1ms VirtualList filter + sort pipeline
  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const res = filterAndWindowRows(
      rawEntries,
      (item) => {
        if (q && !item.code.toLowerCase().includes(q) && !item.name.toLowerCase().includes(q)) {
          return false;
        }
        switch (quickFilter) {
          case 'cell56':
            return item.cellNo === 5 || item.cellNo === 6;
          case 'cell89':
            return item.cellNo === 8 || item.cellNo === 9;
          case 'exited':
            return item.exitedPLine;
          case 'B1':
          case 'B2':
          case 'PRE_B':
            return item.signal === quickFilter;
          case 'uzi_green':
            return item.vetoFlag === 'green';
          case 'uzi_red':
            return item.vetoFlag === 'red';
          default:
            return true;
        }
      },
      (a, b) => {
        const prio = (c: number) => (c === 5 || c === 6 || c === 9 || c === 8 ? 0 : 1);
        return prio(a.cellNo) - prio(b.cellNo) || b.score - a.score || b.chgPct - a.chgPct;
      },
      0,
      999999,
      58,
      0,
    );
    return res.filteredRows;
  }, [rawEntries, searchQuery, quickFilter]);

  // Load selected sector/stock bar shard on-demand (< 6 KB per shard, ASCII path)
  const chunkUrl = selectedCode ? `./observatory/data/bars_chunks/${selectedCode}.json` : null;
  const { data: chunkPayload, loading: chunkLoading } = useLazyJson<BarChunkPayload>(chunkUrl);

  const selectedEntry = useMemo(() => {
    const direct = rawEntries.find((e) => e.code === selectedCode);
    if (direct) return direct;
    const sec = secIdx?.sectors?.find((s: SectorIndexRow) => s.code === selectedCode);
    if (sec) {
      return {
        key: `sec_${sec.code}`,
        kind: 'sector' as const,
        code: sec.code,
        name: sec.name,
        close: sec.close,
        chgPct: sec.chg,
        cellNo: sec.cell,
        score: sec.score,
        exitedPLine: Boolean(sec.ex),
        rr: sec.rr,
      };
    }
    const stk = secIdx?.stockPool?.find((s: StockPoolIndexRow) => s.code === selectedCode);
    if (stk) {
      const uzi = uziByCode.get(stk.code);
      return {
        key: `stk_${stk.code}`,
        kind: 'stock' as const,
        code: stk.code,
        name: stk.name,
        close: stk.close,
        chgPct: stk.chg,
        cellNo: stk.cell,
        score: 85,
        exitedPLine: stk.sig === 'B1',
        rr: stk.rr,
        signal: stk.sig,
        sectorCode: stk.sec,
        trig: stk.trig,
        stop: stk.stop,
        stopPct: stk.spct,
        vetoFlag: uzi?.vetoFlag,
        vetoLabel: uzi?.vetoLabel,
      };
    }
    return null;
  }, [rawEntries, selectedCode, secIdx, uziByCode]);

  const chartBars = useMemo(() => tupleBarsToRecords(chunkPayload?.bars), [chunkPayload]);
  const detail = chunkPayload?.detail;

  const threeSystemOverlay = useMemo(() => {
    if (!detail || !chartBars.length) return null;
    return buildThreeSystemOverlay(chartBars, {
      pLine: detail.pLine,
      box20: detail.box20,
      keyLevels: detail.keyLevels,
      markers: detail.markers,
    });
  }, [detail, chartBars]);

  const stockCorridor = useMemo<RiskCorridorState | null>(() => {
    if (!showCorridorOnStock || chunkPayload?.kind !== 'stock' || !detail?.triggerPrice || !detail?.stopPrice) {
      return null;
    }
    const entry = detail.triggerPrice;
    const stop = detail.stopPrice;
    const risk = Math.max(0.01, Math.abs(entry - stop));
    const target = detail.targetPrice && detail.targetPrice > entry ? detail.targetPrice : entry + risk * 2.5;
    return {
      enabled: true,
      market: 'ashare',
      symbol: selectedCode,
      direction: 'long',
      entryPrice: entry,
      stopPrice: stop,
      targetPrice: target,
      equity: 200000,
      riskPct: 0.01,
      atr20: Math.max(0.01, risk * 0.5),
      multiplier: 100,
      tick: 0.01,
      marginRate: 1.0,
    };
  }, [showCorridorOnStock, chunkPayload?.kind, detail]);

  const activeUziItem = useMemo(() => uziByCode.get(selectedCode) || null, [uziByCode, selectedCode]);
  const activeVisualCritic = useMemo(
    () =>
      activeUziItem?.visualCritic ||
      uziData?.visualCriticByCode?.[selectedCode] ||
      null,
    [activeUziItem, uziData, selectedCode],
  );

  // Constituent signal stocks for the currently viewed sector
  const relatedSectorStocks = useMemo(() => {
    const pool = secIdx?.stockPool || [];
    const targetSecCode =
      chunkPayload?.kind === 'sector'
        ? selectedCode
        : detail?.sectorCode || selectedEntry?.sectorCode || '';
    if (!targetSecCode) return pool.slice(0, 6);
    const exact = pool.filter((s) => s.sec === targetSecCode);
    return exact.length > 0 ? exact : pool.slice(0, 6);
  }, [secIdx, chunkPayload?.kind, selectedCode, detail?.sectorCode, selectedEntry?.sectorCode]);

  // ① Left Pane: Search + Filter Chips + <VirtualList> (< 1ms filter/sort)
  const leftPane = (
    <div class="ws-flex-col">
      <div class="ws-filter-bar">
        <div class="topbar-seg" style={{ width: '100%' }}>
          {(
            [
              ['sectors', `行业 (${secIdx?.sectors?.length || 90})`],
              ['stocks', `信号股 (${secIdx?.stockPool?.length || 38})`],
              ['all', '全池混排'],
            ] as const
          ).map(([m, label]) => (
            <button
              key={m}
              type="button"
              class={`topbar-seg-btn ${poolMode === m ? 'is-active' : ''}`}
              style={{ flex: 1 }}
              onClick={() => setPoolMode(m)}
            >
              {label}
            </button>
          ))}
        </div>

        <input
          type="search"
          class="field-input"
          placeholder="检索行业/个股代码或名称..."
          value={searchQuery}
          onInput={(e) => setSearchQuery(e.currentTarget.value)}
        />

        <div class="ws-wrap">
          {(
            [
              ['ALL', '全部'],
              ['cell56', '#5/#6临界'],
              ['cell89', '#8/#9主升'],
              ['exited', '已过高压线'],
              ['B1', 'B1突破'],
              ['B2', 'B2破底翻'],
              ['PRE_B', 'Pre-B'],
            ] as const
          ).map(([fk, label]) => (
            <button
              key={fk}
              type="button"
              class={`ws-sm-btn ${quickFilter === fk ? 'is-active' : ''}`}
              onClick={() => {
                setQuickFilter(fk);
                if ((fk === 'B1' || fk === 'B2' || fk === 'PRE_B') && poolMode === 'sectors') {
                  setPoolMode('stocks');
                }
              }}
            >
              {label}
            </button>
          ))}
          {uziEnabled && (
            <>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_green' ? 'is-active' : ''}`}
                onClick={() => {
                  setQuickFilter('uzi_green');
                  if (poolMode === 'sectors') setPoolMode('stocks');
                }}
              >
                UZI绿灯
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_red' ? 'is-active' : ''}`}
                onClick={() => {
                  setQuickFilter('uzi_red');
                  if (poolMode === 'sectors') setPoolMode('stocks');
                }}
              >
                UZI红灯
              </button>
            </>
          )}
        </div>
      </div>

      <VirtualList
        items={filteredEntries}
        rowHeight={58}
        selectedKey={selectedEntry?.key}
        getKey={(item) => item.key}
        emptyText="当前筛选条件下无匹配行业或信号股"
        renderRow={(item) => {
          const pct = formatSignedPct(item.chgPct);
          const isSel = item.code === selectedCode;
          return (
            <button
              type="button"
              class={`data-row ws-row-btn ${isSel ? 'is-selected' : ''}`}
              style={{ height: '58px' }}
              onClick={() => setSelectedCode(item.code)}
            >
              <div class="data-row-main">
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                  <strong>{item.name}</strong>
                  <span class="ws-code">{item.code}</span>
                </span>
                <span class="ws-wrap" style={{ flexShrink: 0 }}>
                  <span class="tabular-nums" style={{ fontWeight: 600 }}>
                    {formatPrice(item.close, item.kind === 'sector' ? 'index' : item.code)}
                  </span>
                  <span class={`tabular-nums ${toneClass(pct.dir)}`} style={{ fontSize: '12px', fontWeight: 600 }}>
                    {pct.text}
                  </span>
                </span>
              </div>
              <div class="data-row-meta">
                <span class="ws-wrap">
                  <span class={pillClass(item.cellNo >= 6 ? 'up' : item.cellNo === 5 ? 'warn' : 'flat')}>
                    #{item.cellNo}
                  </span>
                  {item.signal && <span class={pillClass(item.signal)}>{item.signal}</span>}
                  {uziEnabled && item.vetoFlag && (
                    <span
                      class={pillClass(
                        item.vetoFlag === 'green'
                          ? 'down'
                          : item.vetoFlag === 'red'
                            ? 'up'
                            : 'warn',
                      )}
                    >
                      {item.vetoFlag === 'green' ? '绿灯' : item.vetoFlag === 'red' ? '红灯否决' : '黄灯'}
                    </span>
                  )}
                </span>
                <span class="tabular-nums">
                  {item.exitedPLine ? '过高压线 · ' : ''}R:R {item.rr.toFixed(2)}
                </span>
              </div>
            </button>
          );
        }}
      />
    </div>
  );

  // ② Center Pane: Real 120fps ChartEngine Three-System K-line + VisualCritic + Drill-Down
  const centerPane = (
    <div class="wb-center-shell" style={{ overflowY: 'auto' }}>
      <div class="wb-toolbar">
        <div class="ws-wrap">
          <strong style={{ fontSize: '14px' }}>
            {detail?.name || selectedEntry?.name || selectedCode}
          </strong>
          <span class="mono ws-muted">{selectedCode}</span>
          {detail?.cellLabel && (
            <span class={pillClass((detail.cellNo || 0) >= 6 ? 'up' : detail.cellNo === 5 ? 'warn' : 'flat')}>
              #{detail.cellNo} · {detail.cellLabel}
            </span>
          )}
          {detail?.signalLabel && <span class={pillClass(detail.signal)}>{detail.signalLabel}</span>}
          {detail?.pLine && (
            <span class={pillClass(detail.pLine.exited ? 'up' : 'flat')}>
              {detail.pLine.exited
                ? `已摆脱高压线 +${Math.abs(detail.pLine.distPct || 0).toFixed(2)}%`
                : `距高压线 ${(detail.pLine.distPct || 0).toFixed(2)}%`}
            </span>
          )}
        </div>

        <div class="ws-wrap">
          {chunkPayload?.kind === 'stock' && (
            <button
              type="button"
              class={`ws-sm-btn ${showCorridorOnStock ? 'is-active' : ''}`}
              onClick={() => setShowCorridorOnStock((v) => !v)}
            >
              2N走廊 {showCorridorOnStock ? 'ON' : 'OFF'}
            </button>
          )}
          <button
            type="button"
            class={`ws-sm-btn ${uziEnabled ? 'is-active' : ''}`}
            onClick={() => setUziEnabled((v) => !v)}
          >
            UZI排雷层 {uziEnabled ? '已开启' : '已关闭'}
          </button>
          <button
            type="button"
            class="ws-sm-btn is-primary"
            onClick={() =>
              navigateTo('workbench', {
                market: 'ashare',
                query: {
                  symbol: selectedCode,
                  date: chunkPayload?.tradeDate || secIdx?.tradeDate,
                  ...(detail?.stopPrice ? { stop: String(detail.stopPrice) } : {}),
                },
              })
            }
          >
            复盘验证 →
          </button>
        </div>
      </div>

      <InteractiveKlineStage
        symbol={chunkPayload?.kind === 'sector' ? '883421' : selectedCode}
        title={`${detail?.name || selectedEntry?.name || selectedCode} (${selectedCode})`}
        bars={chartBars}
        theme={store.theme}
        upDownMode={store.upDownMode}
        threeSystem={threeSystemOverlay}
        corridor={stockCorridor}
        defaultVisibleBars={105}
        heightPx={350}
      />

      <div style={{ padding: 'var(--pane-pad)' }} class="ws-col-scroll">
        {/* L2 Key Quantitative Metrics Grid */}
        <div class="wb-kpi-grid">
          <div class="wb-kpi-box">
            <div class="ws-kpi-label">最新收盘</div>
            <div class="ws-wrap" style={{ marginTop: '2px' }}>
              <strong class="tabular-nums" style={{ fontSize: '15px' }}>
                {detail?.close !== undefined
                  ? formatPrice(detail.close, chunkPayload?.kind === 'sector' ? 'index' : selectedCode)
                  : selectedEntry
                    ? formatPrice(selectedEntry.close, selectedEntry.kind === 'sector' ? 'index' : selectedCode)
                    : '—'}
              </strong>
              <PctBadge value={detail?.chgPct ?? selectedEntry?.chgPct ?? 0} />
            </div>
          </div>

          <div class="wb-kpi-box">
            <div class="ws-kpi-label">对数高压线投影</div>
            <div class="mono tabular-nums" style={{ fontSize: '14px', fontWeight: 600, marginTop: '2px' }}>
              {detail?.pLine?.proj
                ? formatPrice(detail.pLine.proj, chunkPayload?.kind === 'sector' ? 'index' : selectedCode)
                : '无近端压制'}
            </div>
          </div>

          <div class="wb-kpi-box">
            <div class="ws-kpi-label">3.0 阿瓦隆20日箱体</div>
            <div class="mono tabular-nums" style={{ fontSize: '13px', fontWeight: 600, marginTop: '2px' }}>
              {detail?.box20
                ? `[${formatPrice(detail.box20[0], chunkPayload?.kind === 'sector' ? 'index' : selectedCode)}, ${formatPrice(detail.box20[1], chunkPayload?.kind === 'sector' ? 'index' : selectedCode)}]`
                : '—'}
            </div>
          </div>

          <div class="wb-kpi-box">
            <div class="ws-kpi-label">触发位 / 物理止损位</div>
            <div class="mono tabular-nums" style={{ fontSize: '13px', fontWeight: 600, marginTop: '2px' }}>
              {detail?.triggerPrice && detail?.stopPrice
                ? `${formatPrice(detail.triggerPrice, selectedCode)} / ${formatPrice(detail.stopPrice, selectedCode)} (-${(detail.stopPct || 0).toFixed(1)}%)`
                : `空间盈亏比 ${(detail?.spaceRR ?? selectedEntry?.rr ?? 0).toFixed(2)} : 1`}
            </div>
          </div>

          <div class="wb-kpi-box l2-only">
            <div class="ws-kpi-label">量比 / ATR 收敛度</div>
            <div class="mono tabular-nums" style={{ fontSize: '13px', fontWeight: 600, marginTop: '2px' }}>
              {detail?.volRatio !== undefined ? `${detail.volRatio.toFixed(2)}x` : '—'} /{' '}
              {detail?.atrRatio !== undefined ? detail.atrRatio.toFixed(2) : '—'}
            </div>
          </div>
        </div>

        {/* VisualCritic Morphology Strip (Interactive Native Metadata replacing legacy static PNGs) */}
        {activeVisualCritic && (
          <div class="ws-hair-panel">
            <div class="ws-head" style={{ marginBottom: '6px' }}>
              <div class="ws-wrap">
                <strong style={{ fontSize: '12.5px' }}>VisualCritic 形态学评审</strong>
                <span
                  class={pillClass(
                    activeVisualCritic.chartGrade === 'A'
                      ? 'down'
                      : activeVisualCritic.chartGrade === 'TOXIC' || activeVisualCritic.chartGrade === 'C'
                        ? 'up'
                        : 'warn',
                  )}
                >
                  形态评级 {activeVisualCritic.chartGrade || 'B'}
                </span>
                {activeVisualCritic.volumeShape && (
                  <span class="badge-pill">{activeVisualCritic.volumeShape}</span>
                )}
              </div>
              {typeof activeVisualCritic.overheadResistancePct === 'number' && (
                <span class="mono ws-muted tabular-nums">
                  上方套牢盘距离 {activeVisualCritic.overheadResistancePct.toFixed(1)}%
                </span>
              )}
            </div>
            <div class="ws-sub" style={{ marginBottom: '6px' }}>
              {activeVisualCritic.verdictOneLine || activeVisualCritic.trapVisualCue}
            </div>
            {activeVisualCritic.patternTags?.length ? (
              <div class="ws-wrap">
                {activeVisualCritic.patternTags.map((tag) => (
                  <span key={tag} class="badge-pill ws-chip-accent">
                    {tag}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        )}

        {/* Macro -> Sector -> Stock 1ms Drill-Down Bar */}
        <div>
          <div class="ws-head">
            <h3 class="ws-h3">
              {chunkPayload?.kind === 'sector'
                ? `${detail?.name || ''} · 关联右侧信号股钻取`
                : `${detail?.sectorName ? `所属行业【${detail.sectorName}】` : '同批信号池'}联动标的`}
            </h3>
            {detail?.sectorCode && chunkPayload?.kind === 'stock' && (
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() => setSelectedCode(detail.sectorCode!)}
              >
                ↑ 查看所属行业 {detail.sectorName} ({detail.sectorCode})
              </button>
            )}
          </div>
          <div class="ws-wrap">
            {relatedSectorStocks.map((st) => {
              const uzi = uziByCode.get(st.code);
              return (
                <button
                  key={st.code}
                  type="button"
                  class={`ws-sm-btn ${selectedCode === st.code ? 'is-active' : ''}`}
                  onClick={() => setSelectedCode(st.code)}
                >
                  <span>{st.name}</span>
                  <span class="mono">{st.code}</span>
                  <span class={pillClass(st.sig)}>{st.sig}</span>
                  {uziEnabled && uzi?.vetoFlag && (
                    <span
                      class="ws-legend-dot"
                      style={{
                        background:
                          uzi.vetoFlag === 'green'
                            ? 'var(--down)'
                            : uzi.vetoFlag === 'red'
                              ? 'var(--up)'
                              : 'var(--warn)',
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );

  // ③ Right Pane: Switchable UZI Pre-Buy Mine-Clearing Layer + Three-System Verdicts + Key Levels Ladder
  const rightPane = (
    <div>
      <div class="ws-section">
        <div class="ws-hair-panel">
          <div class="ws-row" style={{ marginBottom: '6px' }}>
            <strong style={{ fontSize: '12.5px' }}>UZI 买前排雷图层</strong>
            <button
              type="button"
              class={`ws-sm-btn ${uziEnabled ? 'is-primary' : ''}`}
              onClick={() => setUziEnabled((v) => !v)}
            >
              {uziEnabled ? '● 已开启排雷' : '○ 纯趋势视图'}
            </button>
          </div>
          <div class="ws-muted">
            {uziEnabled
              ? `已叠开 15 日事件窗口与形态一票否决（全池绿灯 ${uziSummaryCounts.green} / 黄灯 ${uziSummaryCounts.yellow} / 红灯 ${uziSummaryCounts.red}）`
              : '当前已关闭排雷噪音，保持 100% 纯粹三系统价格行为与九宫格趋势视图。'}
          </div>
        </div>

        {uziEnabled && (
          <div class="ws-hair">
            <div class="ws-row" style={{ marginBottom: '6px' }}>
              <strong style={{ fontSize: '12.5px' }}>当前标的排雷结论</strong>
              {activeUziItem ? (
                <span
                  class={pillClass(
                    activeUziItem.vetoFlag === 'green'
                      ? 'down'
                      : activeUziItem.vetoFlag === 'red'
                        ? 'up'
                        : 'warn',
                  )}
                >
                  {activeUziItem.vetoLabel || activeUziItem.vetoFlag?.toUpperCase()}
                </span>
              ) : (
                <span class="badge-pill">行业指数 / 无个股否决项</span>
              )}
            </div>
            {activeUziItem ? (
              <>
                <div class="ws-sub" style={{ marginBottom: '6px' }}>
                  {activeUziItem.eliminateOrKeepReason || '满足买前排雷纪律。'}
                </div>
                {activeUziItem.eventWindow15d && (
                  <div class="mono ws-muted" style={{ fontSize: '11.5px' }}>
                    15日事件窗：{activeUziItem.eventWindow15d}
                  </div>
                )}
              </>
            ) : (
              <div class="ws-muted">
                点选左栏「信号股」或中栏底部关联个股，即可查看单票 15 日解禁/财报/减持排雷与 VisualCritic 诱多识别。
              </div>
            )}
          </div>
        )}
      </div>

      <div class="ws-section">
        <div class="ws-head">
          <h3 class="ws-h3">三系统综合判词</h3>
          {chunkLoading && <span class="ws-muted">加载分片...</span>}
        </div>
        {detail?.sysVerdict && (
          <div class="ws-hair-panel" style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
            {detail.sysVerdict}
          </div>
        )}
        <SysSystemCard
          sysLabel="1.0 对数左包斜线结构"
          title={detail?.sys1?.title}
          chip={detail?.sys1?.chip}
          text={detail?.sys1?.text}
        />
        <SysSystemCard
          sysLabel="2.0 九宫格与仓位上限"
          title={detail?.sys2?.title}
          chip={detail?.sys2?.chip}
          text={detail?.sys2?.text}
        />
        <SysSystemCard
          sysLabel="3.0 Avalon 20日水平箱体"
          title={detail?.sys3?.title}
          chip={detail?.sys3?.chip}
          text={detail?.sys3?.text}
        />
      </div>

      {detail?.keyLevels?.length ? (
        <div class="ws-section l2-only">
          <div class="ws-head">
            <h3 class="ws-h3">关键阻力 / 支撑阶梯</h3>
            <span class="ws-muted tabular-nums">{detail.keyLevels.length} 档</span>
          </div>
          {detail.keyLevels.map((lv, idx) => (
            <div key={`${lv.label}_${idx}`} class="ws-hair" style={{ padding: '7px 10px' }}>
              <div class="ws-row">
                <span class="ws-sub">{lv.label}</span>
                <span
                  class={`mono tabular-nums ${
                    lv.type === 'res' || lv.type === 'gap' ? 'tone-up' : 'tone-down'
                  }`}
                  style={{ fontWeight: 600 }}
                >
                  {formatPrice(lv.price, chunkPayload?.kind === 'sector' ? 'index' : selectedCode)}
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      title="③ 行业与排雷"
      subtitle="90 二级行业九宫格虚拟扫描 × 三系统原生划线 K 线 × UZI 买前排雷可开关图层"
      leftTitle="行业与信号虚拟池"
      leftMeta={`${filteredEntries.length} / ${rawEntries.length}`}
      rightTitle={uziEnabled ? 'UZI 排雷 · 三系统判词' : '三系统判词 (纯趋势)'}
      rightMeta={uziEnabled ? '排雷 ON' : '排雷 OFF'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
