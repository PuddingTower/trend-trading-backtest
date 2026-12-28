import type { VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { HardwareLed, Icon } from '../../components/Icons';
import {
  KpiMetricCell,
  SectionHeader,
  StatusStamp,
  VernierGauge,
  type VerdictKind,
} from '../../components/InstitutionalPrimitives';
import { ThreePaneShell } from '../../components/ThreePaneShell';
import { filterAndWindowRows, VirtualList } from '../../components/VirtualList';
import type { RiskCorridorState } from '../../engine/chart/RiskCorridor';
import { navigateTo, type RouteState } from '../../router/router';
import {
  fetchBarChunkSafely,
  type CockpitState,
  type SectorIndexRow,
  type StockPoolIndexRow,
} from '../../store/cockpitStore';
import { formatPrice, formatSignedPct } from '../../utils/format';
import {
  buildThreeSystemOverlay,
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
import {
  compareRadarEntries,
  filterRadarEntry,
  indexLatestUziItems,
  uziStatusClass,
  uziVerdictText,
  type RadarListEntry,
  type RadarQuickFilter,
  type UziOverlayData,
} from './uziUtils';

export type { RadarListEntry };

const BARS_CHUNK_BASE_PATH = './observatory/data/bars_chunks/';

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

interface ResolvedChunkState {
  code: string;
  kind: 'sector' | 'stock';
  source: 'chunk' | 'replayReal' | 'fallback';
  missingChunk: boolean;
  tradeDate?: string;
  detail: BarChunkDetail | null;
  bars: RawTupleBar[];
}

type PoolMode = 'sectors' | 'stocks' | 'all';
type QuickFilter = RadarQuickFilter;

const chunkMemCache = new Map<string, ResolvedChunkState>();

// 3x3 Nine-Grid Matrix order: top row Big Strong (#7,#8,#9), mid Big Critical (#4,#5,#6), bottom Big Weak (#1,#2,#3)
const NINE_GRID_ORDER = [7, 8, 9, 4, 5, 6, 1, 2, 3] as const;
const PRIORITY_CELLS = new Set<number>([5, 6, 8, 9]);
const WEAK_CELLS = new Set<number>([1, 4]);

function criticGradeClass(grade?: string): string {
  const g = String(grade || 'B').toUpperCase();
  if (g === 'A+') return 'critic-grade critic-grade-aplus';
  if (g === 'A') return 'critic-grade critic-grade-a';
  if (g === 'TOXIC') return 'critic-grade critic-grade-toxic';
  if (g === 'C') return 'critic-grade critic-grade-c';
  return 'critic-grade critic-grade-b';
}

function uziFlagToVerdict(flag?: string): VerdictKind {
  if (flag === 'green') return 'pass';
  if (flag === 'yellow') return 'warn';
  if (flag === 'red') return 'veto';
  return 'idle';
}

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
  const [selectedGridCell, setSelectedGridCell] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>(() => route.query.q || '');
  const [selectedCode, setSelectedCode] = useState<string>(() => {
    return (
      route.query.symbol ||
      route.query.sector ||
      secIdx?.sectors?.[0]?.code ||
      '881149'
    );
  });
  const [showCorridorOnStock, setShowCorridorOnStock] = useState(true);
  const [chunkState, setChunkState] = useState<ResolvedChunkState | null>(null);
  const [chunkLoading, setChunkLoading] = useState<boolean>(false);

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

  // When entering UZI mode without a specific stock symbol, auto-focus Top1 UZI green pick once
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

  const sectorGridCounts = useMemo(() => {
    const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0, 9: 0 };
    if (secIdx?.sectors?.length) {
      for (const s of secIdx.sectors) {
        if (s.cell >= 1 && s.cell <= 9) counts[s.cell] += 1;
      }
    } else if (secIdx?.summary?.gridCounts) {
      for (let c = 1; c <= 9; c++) {
        counts[c] = Number(secIdx.summary.gridCounts[String(c)] || 0);
      }
    }
    return counts;
  }, [secIdx]);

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

  // < 1ms VirtualList filter + sort pipeline (incl. interactive 3x3 Nine-Grid cell filter)
  const filteredEntries = useMemo(() => {
    const prioritizeUzi = uziEnabled || quickFilter.startsWith('uzi_');
    const res = filterAndWindowRows(
      rawEntries,
      (item) => filterRadarEntry(item, searchQuery, quickFilter, selectedGridCell),
      (a, b) => compareRadarEntries(a, b, prioritizeUzi),
      0,
      999999,
      58,
      0,
    );
    return res.filteredRows;
  }, [rawEntries, searchQuery, quickFilter, selectedGridCell, uziEnabled]);

  const jumpToUziBucket = (bucket: 'uzi_all' | 'uzi_green' | 'uzi_yellow' | 'uzi_red') => {
    setUziEnabled(true);
    setPoolMode('stocks');
    setSelectedGridCell(null);
    setQuickFilter(bucket);
    const match =
      bucket === 'uzi_all'
        ? topUziGreen || uziSortedList[0]
        : uziSortedList.find((x) => `uzi_${x.vetoFlag}` === bucket);
    if (match) {
      setSelectedCode(match.code);
    }
  };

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

  const isSelectedUziCode = uziByCode.has(selectedCode);

  // Safe chunk loader using fetchBarChunkSafely (zero HTTP 503/404 on unindexed UZI codes; loads backfilled UZI shards)
  useEffect(() => {
    if (!selectedCode) {
      setChunkState(null);
      setChunkLoading(false);
      return;
    }
    const cacheKey = `${BARS_CHUNK_BASE_PATH}${selectedCode}`;
    const cached = chunkMemCache.get(cacheKey);
    if (cached && cached.source === 'chunk') {
      setChunkState(cached);
      setChunkLoading(false);
      return;
    }

    let active = true;
    setChunkLoading(true);
    void fetchBarChunkSafely(selectedCode, {
      allowUnindexedFetch: isSelectedUziCode,
      fallbackCode: '883421',
    }).then((payload) => {
      if (!active) return;
      if (payload && payload.bars.length > 0) {
        const det = (payload.detail as BarChunkDetail | null) ?? null;
        const isSector =
          selectedEntry?.kind === 'sector' ||
          (!det?.signal && !det?.sectorCode && selectedCode.startsWith('881'));
        const resolved: ResolvedChunkState = {
          code: payload.code,
          kind: isSector ? 'sector' : 'stock',
          source: payload.source,
          missingChunk: Boolean(payload.missingChunk),
          tradeDate: det?.date || secIdx?.tradeDate,
          detail: det,
          bars: payload.bars as RawTupleBar[],
        };
        if (payload.source === 'chunk') {
          chunkMemCache.set(cacheKey, resolved);
        }
        setChunkState(resolved);
      } else {
        setChunkState(null);
      }
      setChunkLoading(false);
    });

    return () => {
      active = false;
    };
  }, [selectedCode, isSelectedUziCode, secIdx, store.portalSnapshot, selectedEntry?.kind]);

  const chartBars = useMemo(() => tupleBarsToRecords(chunkState?.bars), [chunkState]);
  const detail = chunkState?.detail || null;
  const activeKind: 'sector' | 'stock' =
    chunkState?.source === 'chunk'
      ? chunkState.kind
      : selectedEntry?.kind || (selectedCode.startsWith('881') ? 'sector' : 'stock');

  const threeSystemOverlay = useMemo(() => {
    if (!chartBars.length) return null;
    if (detail) {
      return buildThreeSystemOverlay(chartBars, {
        pLine: detail.pLine,
        box20: detail.box20,
        keyLevels: detail.keyLevels,
        markers: detail.markers,
      });
    }
    // Fallback benchmark 883421 overlay when displaying unindexed UZI stock
    if (chunkState?.missingChunk && secIdx?.broadGate?.pLineProj) {
      return buildThreeSystemOverlay(chartBars, {
        pLine: {
          proj: secIdx.broadGate.pLineProj,
          exited: !secIdx.broadGate.underPressure,
          label: '全A高压线',
        },
      });
    }
    return null;
  }, [detail, chartBars, chunkState?.missingChunk, secIdx?.broadGate]);

  const stockCorridor = useMemo<RiskCorridorState | null>(() => {
    if (
      !showCorridorOnStock ||
      chunkState?.source !== 'chunk' ||
      activeKind !== 'stock' ||
      !detail?.triggerPrice ||
      !detail?.stopPrice
    ) {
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
  }, [showCorridorOnStock, chunkState?.source, activeKind, detail, selectedCode]);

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
      activeKind === 'sector'
        ? selectedCode
        : detail?.sectorCode || selectedEntry?.sectorCode || '';
    if (!targetSecCode) return pool.slice(0, 6);
    const exact = pool.filter((s) => s.sec === targetSecCode);
    return exact.length > 0 ? exact : pool.slice(0, 6);
  }, [secIdx, activeKind, selectedCode, detail?.sectorCode, selectedEntry?.sectorCode]);

  // 01 Left Pane: Interactive 3x3 Nine-Grid Matrix + Compact Segments + <VirtualList>
  const leftPane = (
    <div class="ws-flex-col">
      {/* Interactive 3x3 Nine-Grid Sector Filter Matrix */}
      <div class="nine-grid-wrap">
        <div class="ws-row" style={{ marginBottom: '5px' }}>
          <span class="type-engraved">3×3 九宫格交叉筛选</span>
          {selectedGridCell !== null ? (
            <button
              type="button"
              class="ws-sm-btn is-active"
              style={{ minHeight: '22px', padding: '0 6px' }}
              onClick={() => setSelectedGridCell(null)}
            >
              已锁 #{selectedGridCell} · 清除
            </button>
          ) : (
            <span class="mono ws-muted" style={{ fontSize: '10px' }}>点击任意格筛选</span>
          )}
        </div>
        <div class="nine-grid-matrix" role="group" aria-label="3x3 行业九宫格筛选矩阵">
          {NINE_GRID_ORDER.map((cell) => {
            const cnt = sectorGridCounts[cell] || 0;
            const isActive = selectedGridCell === cell;
            const cls = [
              'nine-grid-cell',
              PRIORITY_CELLS.has(cell) ? 'is-priority' : '',
              WEAK_CELLS.has(cell) ? 'is-weak' : '',
              isActive ? 'is-active' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={cell}
                type="button"
                class={cls}
                aria-pressed={isActive}
                title={`九宫格 #${cell}（${cnt} 个行业）`}
                onClick={() => {
                  setSelectedGridCell((prev) => (prev === cell ? null : cell));
                  if (quickFilter === 'cell56' || quickFilter === 'cell89') {
                    setQuickFilter('ALL');
                  }
                }}
              >
                <span class="nine-grid-num">#{cell}</span>
                <span class="nine-grid-count">{cnt}</span>
              </button>
            );
          })}
        </div>
        <div class="nine-grid-axis">
          <span>纵: 大级别 弱→强</span>
          <span>横: 小级别 弱→强</span>
        </div>
      </div>

      <div class="ws-filter-bar">
        <div class="ws-seg-grid" role="group" aria-label="标的池视图切换">
          {(
            [
              ['sectors', `行业 ${secIdx?.sectors?.length || 90}`],
              ['stocks', `个股 ${mergedStockCount}`],
              ['all', '全池'],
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
          placeholder="搜索代码或行业名..."
          value={searchQuery}
          onInput={(e) => setSearchQuery(e.currentTarget.value)}
        />

        <div class="ws-wrap">
          {(
            [
              ['ALL', '全部'],
              ['cell56', '#5/#6'],
              ['cell89', '#8/#9'],
              ['exited', '过高压线'],
              ['B1', 'B1'],
              ['B2', 'B2'],
              ['PRE_B', 'Pre-B'],
            ] as const
          ).map(([fk, label]) => (
            <button
              key={fk}
              type="button"
              class={`ws-sm-btn ${quickFilter === fk && selectedGridCell === null ? 'is-active' : ''}`}
              onClick={() => {
                setSelectedGridCell(null);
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
                <HardwareLed tone="pass" />
                <span>放行 {uziSummaryCounts.green}</span>
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_yellow' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_yellow')}
              >
                <HardwareLed tone="warn" />
                <span>谨慎 {uziSummaryCounts.yellow}</span>
              </button>
              <button
                type="button"
                class={`ws-sm-btn ${quickFilter === 'uzi_red' ? 'is-active' : ''}`}
                onClick={() => jumpToUziBucket('uzi_red')}
              >
                <HardwareLed tone="veto" />
                <span>否决 {uziSummaryCounts.red}</span>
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
          const ledTone =
            item.vetoFlag === 'green'
              ? 'pass'
              : item.vetoFlag === 'red'
                ? 'veto'
                : item.vetoFlag === 'yellow'
                  ? 'warn'
                  : 'idle';
          return (
            <button
              type="button"
              class={`data-row ws-row-btn ${isSel ? 'is-selected' : ''}`}
              style={{ height: '58px' }}
              title={`${item.name} (${item.code})`}
              onClick={() => setSelectedCode(item.code)}
            >
              <div class="data-row-main">
                <strong
                  style={{
                    color: 'var(--text-display)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                    flex: '1 1 auto',
                  }}
                >
                  {item.name}
                </strong>
                <span
                  class={`mono tabular-nums ${toneClass(pct.dir)}`}
                  style={{ fontSize: '12px', fontWeight: 600, flexShrink: 0, whiteSpace: 'nowrap' }}
                >
                  {pct.text}
                </span>
              </div>
              <div class="data-row-meta">
                <span class="ws-wrap" style={{ gap: '4px', flexWrap: 'nowrap', overflow: 'hidden' }}>
                  <span class="mono">{item.code}</span>
                  <span class={pillClass(item.cellNo >= 6 ? 'up' : item.cellNo === 5 ? 'warn' : 'flat')}>
                    #{item.cellNo}
                  </span>
                  {item.signal && <span class={pillClass(item.signal)}>{item.signal}</span>}
                  {uziEnabled && item.kind === 'stock' && (
                    <span class={`badge-pill ${item.vetoFlag ? uziStatusClass(item.vetoFlag) : ''}`}>
                      <HardwareLed tone={ledTone} />
                      <span>{uziVerdictText(item.vetoFlag)}</span>
                    </span>
                  )}
                </span>
                <span class="mono tabular-nums" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                  {formatPrice(item.close, item.kind === 'sector' ? 'index' : item.code)}
                </span>
              </div>
            </button>
          );
        }}
      />
    </div>
  );

  // 02 Center Pane: 120fps Three-System K-line + VisualCritic Grade Bar + Institutional KPI Strip
  const activeCloseVal =
    detail?.close ?? selectedEntry?.close ?? activeUziItem?.close;
  const activeChgPct =
    detail?.chgPct ?? selectedEntry?.chgPct ?? activeUziItem?.chgPct ?? 0;
  const activeTrig = detail?.triggerPrice ?? selectedEntry?.trig ?? activeUziItem?.triggerPrice;
  const activeStop = detail?.stopPrice ?? selectedEntry?.stop ?? activeUziItem?.stopPrice;
  const activeStopPct = detail?.stopPct ?? selectedEntry?.stopPct ?? activeUziItem?.stopPct ?? 0;
  const activeRR = detail?.spaceRR ?? selectedEntry?.rr ?? activeUziItem?.spaceRR ?? 0;

  const centerPane = (
    <div class="wb-center-shell" style={{ overflowY: 'auto' }}>
      <div class="wb-toolbar">
        <div class="ws-wrap" style={{ minWidth: 0 }}>
          <strong style={{ fontSize: '14px', color: 'var(--text-display)' }}>
            {detail?.name || selectedEntry?.name || activeUziItem?.name || selectedCode}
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
                ? `过高压线 +${Math.abs(detail.pLine.distPct || 0).toFixed(2)}%`
                : `距高压线 ${(detail.pLine.distPct || 0).toFixed(2)}%`}
            </span>
          )}
        </div>

        <div class="ws-wrap">
          {activeKind === 'stock' && chunkState?.source === 'chunk' && (
            <button
              type="button"
              class={`ws-sm-btn ${showCorridorOnStock ? 'is-active' : ''}`}
              onClick={() => setShowCorridorOnStock((v) => !v)}
            >
              2N 走廊 {showCorridorOnStock ? 'ON' : 'OFF'}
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
            <Icon name="layers" size={13} />
            <span>UZI 排雷 {uziEnabled ? 'ON' : 'OFF'}</span>
          </button>
          <button
            type="button"
            class="ws-sm-btn is-primary"
            onClick={() => {
              const resolvedStop = detail?.stopPrice ?? selectedEntry?.stop ?? activeUziItem?.stopPrice;
              navigateTo('workbench', {
                market: 'ashare',
                query: {
                  symbol: selectedCode,
                  date: chunkState?.tradeDate || secIdx?.tradeDate,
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
        <div class="critic-bar">
          <div class="ws-wrap">
            <span class="type-engraved">UZI 排雷</span>
            {activeUziItem ? (
              <>
                <StatusStamp
                  kind={uziFlagToVerdict(activeUziItem.vetoFlag)}
                  code={activeUziItem.versusRank ? `#${activeUziItem.versusRank}` : undefined}
                  label={uziVerdictText(activeUziItem.vetoFlag)}
                />
                {activeUziItem.capitalTag && (
                  <span class="badge-pill">{stripUiEmoji(activeUziItem.capitalTag)}</span>
                )}
              </>
            ) : activeKind === 'stock' ? (
              <StatusStamp kind="idle" label="未入本批排雷（仅趋势跟踪）" />
            ) : (
              <span class="ws-muted">当前为行业指数。切换「已排雷」或「放行」筛选查看单票排雷详情。</span>
            )}
          </div>
          <div class="ws-wrap">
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
              <HardwareLed tone="pass" /> 放行 {uziSummaryCounts.green}
            </button>
            <button
              type="button"
              class={`ws-sm-btn ${quickFilter === 'uzi_yellow' ? 'is-active' : ''}`}
              onClick={() => jumpToUziBucket('uzi_yellow')}
            >
              <HardwareLed tone="warn" /> 谨慎 {uziSummaryCounts.yellow}
            </button>
            <button
              type="button"
              class={`ws-sm-btn ${quickFilter === 'uzi_red' ? 'is-active' : ''}`}
              onClick={() => jumpToUziBucket('uzi_red')}
            >
              <HardwareLed tone="veto" /> 否决 {uziSummaryCounts.red}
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
                放行首推 {topUziGreen.name}
              </button>
            )}
          </div>
        </div>
      )}

      {chunkState?.missingChunk && (
        <div class="wb-toast" style={{ margin: '8px var(--pane-pad) 0' }}>
          <div class="ws-row" style={{ flexWrap: 'wrap' }}>
            <span>
              <strong>{selectedEntry?.name || activeUziItem?.name || selectedCode} ({selectedCode})</strong>{' '}
              为近期排雷入选标的，暂未生成独立日 K 分片；下方展示同花顺全 A 基准走势，右栏已加载完整四切片排雷与形态评审。
            </span>
            {secIdx?.stockPool?.[0] && (
              <button
                type="button"
                class="ws-sm-btn"
                onClick={() => {
                  setPoolMode('stocks');
                  setQuickFilter('ALL');
                  setSelectedGridCell(null);
                  setSelectedCode(secIdx.stockPool[0].code);
                }}
              >
                查看带日K信号股 ({secIdx.stockPool[0].name})
              </button>
            )}
          </div>
        </div>
      )}

      <InteractiveKlineStage
        symbol={chunkState?.missingChunk ? '883421' : activeKind === 'sector' ? '883421' : selectedCode}
        title={
          chunkState?.missingChunk
            ? `基准参照 · 同花顺全A (883421) · 当前选中 ${selectedEntry?.name || activeUziItem?.name || selectedCode}`
            : `${detail?.name || selectedEntry?.name || selectedCode} (${selectedCode})`
        }
        bars={chartBars}
        theme={store.theme}
        upDownMode={store.upDownMode}
        threeSystem={threeSystemOverlay}
        corridor={stockCorridor}
        defaultVisibleBars={105}
        heightPx={340}
      />

      {/* VisualCritic Morphology Strip */}
      {activeVisualCritic && (
        <div class="critic-bar">
          <div class="ws-wrap" style={{ flex: '1 1 280px', minWidth: 0 }}>
            <span class={criticGradeClass(activeVisualCritic.chartGrade)}>
              {activeVisualCritic.chartGrade || 'B'}
            </span>
            <div style={{ minWidth: 0, flex: '1 1 200px' }}>
              <div class="ws-wrap" style={{ marginBottom: '2px' }}>
                <strong style={{ fontSize: '12px', color: 'var(--text-display)' }}>VisualCritic 形态评审</strong>
                {activeVisualCritic.volumeShape && (
                  <span class="badge-pill">{activeVisualCritic.volumeShape}</span>
                )}
                {activeVisualCritic.patternTags?.map((tag) => (
                  <span key={tag} class="badge-pill ws-chip-accent">
                    {tag}
                  </span>
                ))}
              </div>
              <div class="ws-sub">
                {activeVisualCritic.verdictOneLine || activeVisualCritic.trapVisualCue}
              </div>
            </div>
          </div>
          {typeof activeVisualCritic.overheadResistancePct === 'number' && (
            <div style={{ width: '180px', flexShrink: 0 }}>
              <VernierGauge
                label="上方套牢盘距离"
                valueText={`${activeVisualCritic.overheadResistancePct.toFixed(1)}%`}
                pct={Math.max(6, Math.min(100, Math.round(activeVisualCritic.overheadResistancePct * 5)))}
                tone={activeVisualCritic.overheadResistancePct <= 3 ? 'up' : 'warn'}
              />
            </div>
          )}
        </div>
      )}

      <div style={{ padding: 'var(--pane-pad)' }} class="ws-col-scroll">
        {/* Institutional KPI Strip (no orphan wrapping on R:R) */}
        <div class="an-kpi-strip">
          <KpiMetricCell
            label="最新收盘"
            value={
              activeCloseVal !== undefined
                ? formatPrice(activeCloseVal, activeKind === 'sector' ? 'index' : selectedCode)
                : '—'
            }
            sub={formatSignedPct(activeChgPct).text}
            tone={formatSignedPct(activeChgPct).dir}
          />
          <KpiMetricCell
            label="对数高压线投影"
            value={
              detail?.pLine?.proj
                ? formatPrice(detail.pLine.proj, activeKind === 'sector' ? 'index' : selectedCode)
                : '无近端压制'
            }
            sub={
              detail?.pLine?.distPct !== undefined
                ? `${detail.pLine.distPct >= 0 ? '+' : ''}${detail.pLine.distPct.toFixed(2)}%`
                : undefined
            }
          />
          <KpiMetricCell
            label="3.0 20日箱体"
            value={
              detail?.box20
                ? `${formatPrice(detail.box20[0], activeKind === 'sector' ? 'index' : selectedCode)}–${formatPrice(detail.box20[1], activeKind === 'sector' ? 'index' : selectedCode)}`
                : '—'
            }
          />
          <KpiMetricCell
            label={activeTrig && activeStop ? '触发 / 止损位' : '空间盈亏比'}
            value={
              activeTrig && activeStop
                ? `${formatPrice(activeTrig, selectedCode)} / ${formatPrice(activeStop, selectedCode)}`
                : `${activeRR.toFixed(2)}:1`
            }
            sub={
              activeTrig && activeStop
                ? `止损 -${activeStopPct.toFixed(1)}% · R:R ${activeRR.toFixed(2)}:1`
                : '右侧空间比'
            }
          />
          <KpiMetricCell
            label="量比 / ATR"
            value={`${detail?.volRatio !== undefined ? `${detail.volRatio.toFixed(2)}x` : '—'} / ${
              detail?.atrRatio !== undefined ? detail.atrRatio.toFixed(2) : '—'
            }`}
          />
        </div>

        {/* Macro -> Sector -> Stock 1ms Drill-Down Bar */}
        <div>
          <SectionHeader
            index="01"
            title={
              activeKind === 'sector'
                ? `${detail?.name || selectedEntry?.name || ''} · 关联右侧信号股`
                : `${detail?.sectorName ? `所属行业「${detail.sectorName}」` : '同批信号池'}联动标的`
            }
            right={
              detail?.sectorCode && activeKind === 'stock' ? (
                <button
                  type="button"
                  class="ws-sm-btn"
                  onClick={() => {
                    setPoolMode('sectors');
                    setQuickFilter('ALL');
                    setSelectedGridCell(null);
                    setSelectedCode(detail.sectorCode!);
                  }}
                >
                  ↑ 查看所属行业 {detail.sectorName} ({detail.sectorCode})
                </button>
              ) : null
            }
          />
          <div class="ws-wrap">
            {relatedSectorStocks.map((st) => {
              const uzi = uziByCode.get(st.code);
              const ledTone =
                uzi?.vetoFlag === 'green'
                  ? 'pass'
                  : uzi?.vetoFlag === 'red'
                    ? 'veto'
                    : uzi?.vetoFlag === 'yellow'
                      ? 'warn'
                      : 'idle';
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
                  <span class="mono ws-muted">{st.code}</span>
                  <span class={pillClass(st.sig)}>{st.sig}</span>
                  {uziEnabled && uzi?.vetoFlag && <HardwareLed tone={ledTone} />}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );

  // 03 Right Pane: Clinical 4-Slice UZI Structural View + Three-System Verdicts + Key Levels
  const rightPane = (
    <div>
      <div class="ws-section">
        <div class="ws-row" style={{ marginBottom: '6px' }}>
          <span class="type-engraved">UZI 买前排雷图层</span>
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
            <HardwareLed tone={uziEnabled ? 'pass' : 'idle'} />
            <span>{uziEnabled ? '排雷已开' : '纯趋势视图'}</span>
          </button>
        </div>
        <div class="ws-muted" style={{ marginBottom: '8px' }}>
          {uziEnabled
            ? `已排雷 ${uziSummaryCounts.total} 只：放行 ${uziSummaryCounts.green} / 谨慎 ${uziSummaryCounts.yellow} / 否决 ${uziSummaryCounts.red}`
            : '排雷图层已关闭，当前仅显示三系统结构与九宫格趋势。'}
        </div>

        {uziEnabled && (
          <div>
            <div class="ws-row" style={{ marginBottom: '8px' }}>
              <strong style={{ fontSize: '12.5px', color: 'var(--text-display)' }}>裁决印章</strong>
              {activeUziItem ? (
                <StatusStamp
                  kind={uziFlagToVerdict(activeUziItem.vetoFlag)}
                  code={activeUziItem.versusRank ? `PK #${activeUziItem.versusRank}` : undefined}
                  label={uziVerdictText(activeUziItem.vetoFlag)}
                />
              ) : activeKind === 'stock' ? (
                <StatusStamp kind="idle" label="未入批" />
              ) : (
                <StatusStamp kind="idle" label="行业指数" />
              )}
            </div>

            {activeUziItem ? (
              <>
                <div class="ws-wrap" style={{ marginBottom: '8px' }}>
                  {activeUziItem.trapScore !== undefined && (
                    <span class="badge-pill mono">陷阱分 {activeUziItem.trapScore}</span>
                  )}
                  {activeUziItem.capitalTag && (
                    <span class="badge-pill">{stripUiEmoji(activeUziItem.capitalTag)}</span>
                  )}
                  {activeUziItem.narrativeTag && (
                    <span class="badge-pill">{stripUiEmoji(activeUziItem.narrativeTag)}</span>
                  )}
                </div>
                <div class="ws-sub" style={{ marginBottom: '8px' }}>
                  {stripUiEmoji(activeUziItem.eliminateOrKeepReason) || '满足买前排雷纪律。'}
                </div>
                {activeUziItem.trapSignalsHit?.length ? (
                  <div class="editorial-callout editorial-callout-veto" style={{ marginBottom: '8px', fontSize: '11.5px' }}>
                    <strong>命中否决项：</strong>
                    {activeUziItem.trapSignalsHit.join(' · ')}
                  </div>
                ) : null}

                <div class="uzi-spec-list">
                  {activeUziItem.eventWindow15d && (
                    <div class="uzi-spec-row">
                      <span class="uzi-spec-idx">01</span>
                      <div class="uzi-spec-body">
                        <div class="type-engraved" style={{ marginBottom: '2px' }}>15 日事件窗</div>
                        <div class="mono" style={{ fontSize: '11.5px' }}>{stripUiEmoji(activeUziItem.eventWindow15d)}</div>
                      </div>
                    </div>
                  )}
                  {activeUziItem.lhbSummary && (
                    <div class="uzi-spec-row">
                      <span class="uzi-spec-idx">02</span>
                      <div class="uzi-spec-body">
                        <div class="type-engraved" style={{ marginBottom: '2px' }}>资金与龙虎榜</div>
                        <div>{stripUiEmoji(activeUziItem.lhbSummary)}</div>
                      </div>
                    </div>
                  )}
                  {activeUziItem.catalystOneLine && (
                    <div class="uzi-spec-row">
                      <span class="uzi-spec-idx">03</span>
                      <div class="uzi-spec-body">
                        <div class="type-engraved" style={{ marginBottom: '2px' }}>催化共振</div>
                        <div>{stripUiEmoji(activeUziItem.catalystOneLine)}</div>
                      </div>
                    </div>
                  )}
                  {(activeUziItem.schoolD || activeUziItem.schoolF) && (
                    <div class="uzi-spec-row">
                      <span class="uzi-spec-idx">04</span>
                      <div class="uzi-spec-body">
                        <div class="type-engraved" style={{ marginBottom: '2px' }}>D / F 分组评定</div>
                        <div>
                          {activeUziItem.schoolD ? `D 组技术：${stripUiEmoji(activeUziItem.schoolD)}` : ''}
                          {activeUziItem.schoolD && activeUziItem.schoolF ? ' · ' : ''}
                          {activeUziItem.schoolF ? `F 组资金：${stripUiEmoji(activeUziItem.schoolF)}` : ''}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div>
                <div class="ws-muted" style={{ marginBottom: '8px' }}>
                  {activeKind === 'stock'
                    ? `${selectedEntry?.name || selectedCode} (${selectedCode}) 未入本批排雷（仅趋势跟踪）。`
                    : '当前为行业指数。切换「已排雷」或「放行」筛选查看单票排雷详情。'}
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
                      查看放行首推 ({topUziGreen.name})
                    </button>
                  )}
                  <button
                    type="button"
                    class="ws-sm-btn"
                    onClick={() => jumpToUziBucket('uzi_all')}
                  >
                    全部已排雷 ({uziSummaryCounts.total})
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div class="ws-section">
        <SectionHeader
          index="02"
          title="三系统综合判词"
          right={chunkLoading ? <span class="mono ws-muted">载入分片...</span> : null}
        />
        {detail?.sysVerdict && (
          <div class="ws-hair-panel" style={{ fontSize: '12px', lineHeight: 1.55 }}>
            {stripUiEmoji(detail.sysVerdict)}
          </div>
        )}
        <SysSystemCard
          sysLabel="1.0 对数左包斜线"
          title={detail?.sys1?.title}
          chip={detail?.sys1?.chip}
          text={detail?.sys1?.text}
        />
        <SysSystemCard
          sysLabel="2.0 九宫格与仓位"
          title={detail?.sys2?.title}
          chip={detail?.sys2?.chip}
          text={detail?.sys2?.text}
        />
        <SysSystemCard
          sysLabel="3.0 Avalon 20日箱体"
          title={detail?.sys3?.title}
          chip={detail?.sys3?.chip}
          text={detail?.sys3?.text}
        />
      </div>

      {detail?.keyLevels?.length ? (
        <div class="ws-section l2-only">
          <SectionHeader
            index="03"
            title="关键阻力 / 支撑阶梯"
            right={<span class="mono ws-muted tabular-nums">{detail.keyLevels.length} 档</span>}
          />
          {detail.keyLevels.map((lv, idx) => (
            <div key={`${lv.label}_${idx}`} class="ws-hair" style={{ padding: '7px 10px' }}>
              <div class="ws-row">
                <span class="ws-sub">{lv.label}</span>
                <span
                  class={`mono tabular-nums ${
                    lv.type === 'res' || lv.type === 'gap' ? 'tone-up' : 'tone-down'
                  }`}
                  style={{ fontWeight: 600, whiteSpace: 'nowrap' }}
                >
                  {formatPrice(lv.price, activeKind === 'sector' ? 'index' : selectedCode)}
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
      workspaceCode="03"
      showRibbon
      title="行业与排雷"
      subtitle="90 二级行业九宫格与买前排雷"
      leftTitle="行业与信号虚拟池"
      leftMeta={`${filteredEntries.length} / ${rawEntries.length}`}
      rightTitle={uziEnabled ? 'UZI 排雷 · 三系统判词' : '三系统判词'}
      rightMeta={uziEnabled ? '排雷 ON' : '纯趋势'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
