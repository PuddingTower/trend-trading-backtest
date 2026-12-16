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

import {
  compareRadarEntries,
  filterRadarEntry,
  gradeStatusClass,
  indexLatestUziItems,
  uziStatusClass,
  type RadarListEntry,
  type RadarQuickFilter,
  type UziOverlayData,
} from './uziUtils';

export type { RadarListEntry };
type PoolMode = 'sectors' | 'stocks' | 'all';
type QuickFilter = RadarQuickFilter;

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
    if (route.query.sector) return 'sectors';
    if (route.query.symbol || route.query.mode === 'stocks' || route.query.layer === 'uzi') {
      return 'stocks';
    }
    return 'sectors';
  });
  const [quickFilter, setQuickFilter] = useState<QuickFilter>(() => {
    const f = route.query.filter as QuickFilter | undefined;
    if (f) return f;
    if (route.query.layer === 'uzi' && !route.query.symbol) return 'uzi_all';
    return 'ALL';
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
    if (route.query.sector) {
      setSelectedCode(route.query.sector);
      setPoolMode('sectors');
    } else if (route.query.symbol) {
      setSelectedCode(route.query.symbol);
      setPoolMode('stocks');
      setQuickFilter((route.query.filter as QuickFilter) || 'ALL');
    } else if (route.query.mode === 'stocks' || route.query.layer === 'uzi') {
      setPoolMode('stocks');
      if (route.query.filter) {
        setQuickFilter(route.query.filter as QuickFilter);
      } else if (route.query.layer === 'uzi') {
        setQuickFilter('uzi_all');
      }
    } else if (route.query.filter) {
      setQuickFilter(route.query.filter as QuickFilter);
    }
  }, [route.query.layer, route.query.symbol, route.query.sector, route.query.mode, route.query.filter]);

  const uziIndexed = useMemo(() => indexLatestUziItems(uziData), [uziData]);
  const uziByCode = uziIndexed.byCode;
  const uziSortedList = uziIndexed.sortedList;
  const uziSummaryCounts = uziIndexed.counts;

  const topUziGreen = useMemo(
    () => uziSortedList.find((x) => x.vetoFlag === 'green') || uziSortedList[0] || null,
    [uziSortedList],
  );

  // When entering UZI mode without a specific stock symbol, auto-focus Top1 UZI green pick once (never hijack user drill-down clicks)
  useEffect(() => {
    if (!uziEnabled || route.query.symbol || route.query.sector) return;
    if (quickFilter.startsWith('uzi_') && topUziGreen && !uziByCode.has(selectedCode)) {
      setSelectedCode(topUziGreen.code);
    }
  }, [uziEnabled, quickFilter, topUziGreen, uziByCode, route.query.symbol, route.query.sector]);

  const mergedStockCount = useMemo(() => {
    const set = new Set<string>();
    for (const s of secIdx?.stockPool || []) set.add(s.code);
    for (const c of uziByCode.keys()) set.add(c);
    return set.size;
  }, [secIdx, uziByCode]);

  // Merge 90 sectors + signal/UZI stocks into unified typed entries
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
          versusRank: uzi?.versusRank,
          chartGrade: vc?.chartGrade,
        });
      }
      for (const uzi of uziSortedList) {
        if (seenStocks.has(uzi.code)) continue;
        seenStocks.add(uzi.code);
        const vc = uzi.visualCritic || uziData?.visualCriticByCode?.[uzi.code];
        out.push({
          key: `stk_${uzi.code}`,
          kind: 'stock',
          code: uzi.code,
          name: uzi.name,
          close: uzi.close || 0,
          chgPct: uzi.chgPct || 0,
          cellNo: uzi.sectorCellNo || 5,
          score: 75 + (uzi.spaceRR || 0) * 3,
          exitedPLine: uzi.signal === 'B1' || uzi.signal === 'B2',
          rr: uzi.spaceRR || 0,
          signal: uzi.signal,
          sectorName: uzi.sectorName,
          trig: uzi.triggerPrice,
          stop: uzi.stopPrice,
          stopPct: uzi.stopPct,
          vetoFlag: uzi.vetoFlag,
          vetoLabel: uzi.vetoLabel,
          versusRank: uzi.versusRank,
          chartGrade: vc?.chartGrade,
        });
      }
    }
    return out;
  }, [secIdx, poolMode, uziByCode, uziSortedList, uziData]);

  // < 1ms VirtualList filter + sort pipeline
  const filteredEntries = useMemo(() => {
    const prioritizeUzi = uziEnabled || quickFilter.startsWith('uzi_');
    const res = filterAndWindowRows(
      rawEntries,
      (item) => filterRadarEntry(item, searchQuery, quickFilter),
      (a, b) => compareRadarEntries(a, b, prioritizeUzi),
      0,
      999999,
      58,
      0,
    );
    return res.filteredRows;
  }, [rawEntries, searchQuery, quickFilter, uziEnabled]);

  const jumpToUziBucket = (bucket: 'uzi_all' | 'uzi_green' | 'uzi_yellow' | 'uzi_red') => {
    setUziEnabled(true);
    setPoolMode('stocks');
    setQuickFilter(bucket);
    const match =
      bucket === 'uzi_all'
        ? topUziGreen || uziSortedList[0]
        : uziSortedList.find((x) => `uzi_${x.vetoFlag}` === bucket);
    if (match) {
      setSelectedCode(match.code);
    }
  };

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
      const vc = uzi?.visualCritic || uziData?.visualCriticByCode?.[stk.code];
      return {
        key: `stk_${stk.code}`,
        kind: 'stock' as const,
        code: stk.code,
        name: stk.name,
        close: stk.close,
        chgPct: stk.chg,
        cellNo: stk.cell,
        score: 85,
        exitedPLine: stk.sig === 'B1' || stk.sig === 'B2',
        rr: stk.rr,
        signal: stk.sig,
        sectorCode: stk.sec,
        trig: stk.trig,
        stop: stk.stop,
        stopPct: stk.spct,
        vetoFlag: uzi?.vetoFlag,
        vetoLabel: uzi?.vetoLabel,
        versusRank: uzi?.versusRank,
        chartGrade: vc?.chartGrade,
      };
    }
    const uziOnly = uziByCode.get(selectedCode);
    if (uziOnly) {
      return {
        key: `stk_${uziOnly.code}`,
        kind: 'stock' as const,
        code: uziOnly.code,
        name: uziOnly.name,
        close: uziOnly.close || 0,
        chgPct: uziOnly.chgPct || 0,
        cellNo: uziOnly.sectorCellNo || 5,
        score: 80,
        exitedPLine: uziOnly.signal === 'B1' || uziOnly.signal === 'B2',
        rr: uziOnly.spaceRR || 0,
        signal: uziOnly.signal,
        sectorName: uziOnly.sectorName,
        trig: uziOnly.triggerPrice,
        stop: uziOnly.stopPrice,
        stopPct: uziOnly.stopPct,
        vetoFlag: uziOnly.vetoFlag,
        vetoLabel: uziOnly.vetoLabel,
        versusRank: uziOnly.versusRank,
      };
    }
    return null;
  }, [rawEntries, selectedCode, secIdx, uziByCode, uziData]);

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
        <div class="ws-seg-grid" role="group" aria-label="标的池视图切换">
          {(
            [
              ['sectors', `行业 ${secIdx?.sectors?.length || 90}`],
              ['stocks', `信号+排雷 ${mergedStockCount}`],
              ['all', '全池混排'],
            ] as const
          ).map(([m, label]) => (
            <button
              key={m}
              type="button"
              class={`topbar-seg-btn ${poolMode === m ? 'is-active' : ''}`}
              title={label}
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
                class={`ws-sm-btn ${quickFilter === 'uzi_all' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_all')}
              >
                已排雷 {uziSummaryCounts.total}
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_green' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_green')}
              >
                🟢绿 {uziSummaryCounts.green}
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_yellow' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_yellow')}
              >
                🟡黄 {uziSummaryCounts.yellow}
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_red' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_red')}
              >
                🔴红 {uziSummaryCounts.red}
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
                  {uziEnabled && item.kind === 'stock' && (
                    item.vetoFlag ? (
                      <span class={`badge-pill ${uziStatusClass(item.vetoFlag)}`}>
                        {item.vetoFlag === 'green' ? '🟢绿灯' : item.vetoFlag === 'red' ? '🔴否决' : '🟡谨慎'}
                        {item.versusRank ? ` #${item.versusRank}` : ''}
                      </span>
                    ) : (
                      <span class="badge-pill">待排雷</span>
                    )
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
            onClick={() => {
              const next = !uziEnabled;
              setUziEnabled(next);
              if (next && poolMode === 'sectors') {
                setPoolMode('stocks');
                setQuickFilter('uzi_all');
                if (topUziGreen && !uziByCode.has(selectedCode)) {
                  setSelectedCode(topUziGreen.code);
                }
              } else if (!next && quickFilter.startsWith('uzi_')) {
                setQuickFilter('ALL');
              }
            }}
          >
            UZI排雷层 {uziEnabled ? '已开启' : '已关闭'}
          </button>
          <button
            type="button"
            class="ws-sm-btn is-primary"
            onClick={() => {
              const resolvedStop = detail?.stopPrice ?? selectedEntry?.stop;
              navigateTo('workbench', {
                market: 'ashare',
                query: {
                  symbol: selectedCode,
                  date: chunkPayload?.tradeDate || secIdx?.tradeDate,
                  ...(resolvedStop ? { stop: String(resolvedStop) } : {}),
                },
              });
            }}
          >
            复盘验证 →
          </button>
        </div>
      </div>

      {uziEnabled && (
        <div class="ws-hair-panel" style={{ margin: '8px var(--pane-pad) 0' }}>
          <div class="ws-row" style={{ flexWrap: 'wrap', gap: '8px' }}>
            <div class="ws-wrap">
              <strong>UZI 买前排雷导览</strong>
              {activeUziItem ? (
                <>
                  <span class={`badge-pill ${uziStatusClass(activeUziItem.vetoFlag)}`}>
                    {activeUziItem.vetoLabel || activeUziItem.vetoFlag?.toUpperCase()}
                    {activeUziItem.versusRank ? ` · PK第${activeUziItem.versusRank}顺位` : ''}
                  </span>
                  {activeUziItem.capitalTag && <span class="badge-pill">{activeUziItem.capitalTag}</span>}
                </>
              ) : selectedEntry?.kind === 'stock' ? (
                <span class="badge-pill">⏳ 尚未入批 UZI 排雷（仅做趋势观察）</span>
              ) : (
                <span class="badge-pill">行业指数视图 · 点左侧或右侧按钮切换个股排雷</span>
              )}
            </div>
            <div class="ws-wrap">
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_all' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_all')}
              >
                全部已排雷 ({uziSummaryCounts.total})
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_green' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_green')}
              >
                🟢 绿灯 ({uziSummaryCounts.green})
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_yellow' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_yellow')}
              >
                🟡 黄灯 ({uziSummaryCounts.yellow})
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_red' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_red')}
              >
                🔴 红灯 ({uziSummaryCounts.red})
              </button>
              {!activeUziItem && topUziGreen && (
                <button
                  type="button"
                  class="ws-sm-btn is-primary"
                  onClick={() => {
                    setPoolMode('stocks');
                    setQuickFilter('uzi_all');
                    setSelectedCode(topUziGreen.code);
                  }}
                >
                  看绿灯 Top1 {topUziGreen.name} →
                </button>
              )}
            </div>
          </div>
          <div class="ws-sub" style={{ marginTop: '4px' }}>
            {activeUziItem
              ? activeUziItem.eliminateOrKeepReason || activeUziItem.eventWindow15d || '已通过买前排雷检查。'
              : selectedEntry?.kind === 'stock'
                ? `${selectedEntry.name} (${selectedEntry.code}) 属于今日信号池，尚未进入最近一批 UZI 重点排雷名单；可点击右侧「全部已排雷 (${uziSummaryCounts.total})」或「看绿灯 Top1」直接浏览已排雷标的。`
                : '当前选中的是二级行业指数；点击上方「🟢 绿灯」或「全部已排雷」即可切到已完成 4 切片排雷的单只个股。'}
          </div>
        </div>
      )}

      {!chunkLoading && chartBars.length === 0 && activeUziItem ? (
        <div class="ws-hair-panel" style={{ margin: 'var(--pane-pad)' }}>
          <div class="ws-row" style={{ marginBottom: '6px' }}>
            <strong>{activeUziItem.name} ({activeUziItem.code}) · UZI 批次独立入选股</strong>
            <span class="badge-pill">{activeUziItem.runTradeDate || uziData?.latestRunDate || '最近批次'}</span>
          </div>
          <div class="ws-sub" style={{ marginBottom: '8px' }}>
            该标的为最近 UZI 排雷批次入选股（{activeUziItem.sectorName || '信号池'} / {activeUziItem.signalLabel || activeUziItem.signal || '临界买点'}），暂未随最新扫描生成日K分片文件；下方与右栏已完整展示触发位、2N止损、VisualCritic 形态评级与四切片排雷报告。
          </div>
          {secIdx?.stockPool?.[0] && (
            <button
              type="button"
              class="ws-sm-btn"
              onClick={() => {
                setPoolMode('stocks');
                setQuickFilter('ALL');
                setSelectedCode(secIdx.stockPool[0].code);
              }}
            >
              切到今日带 K 线信号股 ({secIdx.stockPool[0].name}) →
            </button>
          )}
        </div>
      ) : (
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
      )}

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
                : selectedEntry?.trig && selectedEntry?.stop
                  ? `${formatPrice(selectedEntry.trig, selectedCode)} / ${formatPrice(selectedEntry.stop, selectedCode)} (-${(selectedEntry.stopPct || 0).toFixed(1)}%)`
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
                <span class={`badge-pill ${gradeStatusClass(activeVisualCritic.chartGrade)}`}>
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
                onClick={() => {
                  setPoolMode('sectors');
                  setQuickFilter('ALL');
                  setSelectedCode(detail.sectorCode!);
                }}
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
                  onClick={() => {
                    setPoolMode('stocks');
                    if (quickFilter.startsWith('uzi_') && !uziByCode.has(st.code)) {
                      setQuickFilter('ALL');
                    }
                    setSelectedCode(st.code);
                  }}
                >
                  <span>{st.name}</span>
                  <span class="mono">{st.code}</span>
                  <span class={pillClass(st.sig)}>{st.sig}</span>
                  {uziEnabled && uzi?.vetoFlag && (
                    <span class={`badge-pill ${uziStatusClass(uzi.vetoFlag)}`}>
                      {uzi.vetoFlag === 'green' ? '🟢' : uzi.vetoFlag === 'red' ? '🔴' : '🟡'}
                    </span>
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
              onClick={() => {
                const next = !uziEnabled;
                setUziEnabled(next);
                if (next && poolMode === 'sectors') {
                  setPoolMode('stocks');
                  setQuickFilter('uzi_all');
                  if (topUziGreen && !uziByCode.has(selectedCode)) {
                    setSelectedCode(topUziGreen.code);
                  }
                } else if (!next && quickFilter.startsWith('uzi_')) {
                  setQuickFilter('ALL');
                }
              }}
            >
              {uziEnabled ? '● 已开启排雷' : '○ 纯趋势视图'}
            </button>
          </div>
          <div class="ws-muted">
            {uziEnabled
              ? `已叠开 15 日事件窗口与形态一票否决（已排雷 ${uziSummaryCounts.total} 只：绿 ${uziSummaryCounts.green} / 黄 ${uziSummaryCounts.yellow} / 红 ${uziSummaryCounts.red}）`
              : '当前已关闭排雷噪音，保持 100% 纯粹三系统价格行为与九宫格趋势视图。'}
          </div>
        </div>

        {uziEnabled && (
          <div class="ws-hair">
            <div class="ws-row" style={{ marginBottom: '6px' }}>
              <strong style={{ fontSize: '12.5px' }}>当前标的排雷结论</strong>
              {activeUziItem ? (
                <span class={`badge-pill ${uziStatusClass(activeUziItem.vetoFlag)}`}>
                  {activeUziItem.vetoLabel || activeUziItem.vetoFlag?.toUpperCase()}
                </span>
              ) : selectedEntry?.kind === 'stock' ? (
                <span class="badge-pill">⏳ 尚未入批 UZI 排雷</span>
              ) : (
                <span class="badge-pill">行业指数视图</span>
              )}
            </div>
            {activeUziItem ? (
              <>
                <div class="ws-wrap" style={{ marginBottom: '6px' }}>
                  {activeUziItem.versusRank !== undefined && (
                    <span class="badge-pill">同日PK 第{activeUziItem.versusRank}顺位</span>
                  )}
                  {activeUziItem.trapScore !== undefined && (
                    <span class="badge-pill">毒图/陷阱分 {activeUziItem.trapScore}</span>
                  )}
                  {activeUziItem.capitalTag && <span class="badge-pill">{activeUziItem.capitalTag}</span>}
                  {activeUziItem.narrativeTag && <span class="badge-pill">{activeUziItem.narrativeTag}</span>}
                </div>
                <div class="ws-sub" style={{ marginBottom: '6px' }}>
                  {activeUziItem.eliminateOrKeepReason || '满足买前排雷纪律。'}
                </div>
                {activeUziItem.trapSignalsHit?.length ? (
                  <div class="ws-sub" style={{ marginBottom: '6px' }}>
                    <strong>命中硬雷：</strong>
                    {activeUziItem.trapSignalsHit.join(' · ')}
                  </div>
                ) : null}
                {activeUziItem.eventWindow15d && (
                  <div class="mono ws-muted" style={{ fontSize: '11.5px', marginBottom: '6px' }}>
                    <strong>① 15日事件窗：</strong>
                    {activeUziItem.eventWindow15d}
                  </div>
                )}
                {activeUziItem.lhbSummary && (
                  <div class="ws-muted" style={{ fontSize: '11.5px', marginBottom: '6px' }}>
                    <strong>② 资金与龙虎榜：</strong>
                    {activeUziItem.lhbSummary}
                  </div>
                )}
                {activeUziItem.catalystOneLine && (
                  <div class="ws-muted" style={{ fontSize: '11.5px', marginBottom: '4px' }}>
                    <strong>③ 催化共振：</strong>
                    {activeUziItem.catalystOneLine}
                  </div>
                )}
                {(activeUziItem.schoolD || activeUziItem.schoolF) && (
                  <div class="ws-muted" style={{ fontSize: '11.5px' }}>
                    {activeUziItem.schoolD ? `D组技术：${activeUziItem.schoolD}` : ''}
                    {activeUziItem.schoolD && activeUziItem.schoolF ? ' ｜ ' : ''}
                    {activeUziItem.schoolF ? `F组资金：${activeUziItem.schoolF}` : ''}
                  </div>
                )}
              </>
            ) : (
              <>
                <div class="ws-muted" style={{ marginBottom: '8px' }}>
                  {selectedEntry?.kind === 'stock'
                    ? `${selectedEntry.name} (${selectedEntry.code}) 暂未列入最近一批 UZI 4 切片排雷名单。请点击下方按钮直接定位到已完成排雷的标的：`
                    : '当前正在查看行业指数（非单只个股）。点击下方按钮切到已排雷个股池查看单票 15 日解禁/财报/减持排雷：'}
                </div>
                <div class="ws-wrap">
                  {topUziGreen && (
                    <button
                      type="button"
                      class="ws-sm-btn is-primary"
                      onClick={() => {
                        setPoolMode('stocks');
                        setQuickFilter('uzi_all');
                        setSelectedCode(topUziGreen.code);
                      }}
                    >
                      查看绿灯 Top1 ({topUziGreen.name}) →
                    </button>
                  )}
                  <button
                    type="button"
                    class="ws-sm-btn"
                    onClick={() => jumpToUziBucket('uzi_all')}
                  >
                    仅看全部已排雷 ({uziSummaryCounts.total})
                  </button>
                </div>
              </>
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
