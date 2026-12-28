export interface VisualCriticRecord {
  chartGrade?: 'A' | 'B' | 'C' | 'TOXIC' | string;
  patternTags?: string[];
  trapVisualCue?: string;
  overheadResistancePct?: number;
  volumeShape?: string;
  verdictOneLine?: string;
  tradeDate?: string;
}

export interface UziRunItem {
  code: string;
  name: string;
  sectorName?: string;
  sectorCellNo?: number;
  signal?: string;
  signalLabel?: string;
  close?: number;
  chgPct?: number;
  triggerPrice?: number;
  stopPrice?: number;
  stopPct?: number;
  spaceRR?: number;
  vetoFlag?: 'green' | 'yellow' | 'red';
  vetoLabel?: string;
  versusRank?: number;
  trapScore?: number;
  trapSignalsHit?: string[];
  eventWindow15d?: string;
  capitalTag?: string;
  lhbSummary?: string;
  catalystOneLine?: string;
  schoolD?: string;
  schoolF?: string;
  narrativeTag?: string;
  poolTier?: string;
  eliminateOrKeepReason?: string;
  visualCritic?: VisualCriticRecord;
  runTradeDate?: string;
}

export interface UziOverlayRun {
  tradeDate?: string;
  runDate?: string;
  headline?: string;
  topPicks?: string[];
  items?: UziRunItem[];
}

export interface UziOverlayData {
  updatedAt?: string;
  latestRunDate?: string;
  visualCriticByCode?: Record<string, VisualCriticRecord>;
  disciplineGuard?: { role?: string };
  runs?: UziOverlayRun[];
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
  sectorName?: string;
  trig?: number;
  stop?: number;
  stopPct?: number;
  vetoFlag?: 'green' | 'yellow' | 'red';
  vetoLabel?: string;
  versusRank?: number;
  chartGrade?: string;
}

export type RadarQuickFilter =
  | 'ALL'
  | 'cell56'
  | 'cell89'
  | 'exited'
  | 'B1'
  | 'B2'
  | 'PRE_B'
  | 'uzi_all'
  | 'uzi_green'
  | 'uzi_yellow'
  | 'uzi_red';

/**
 * Index UZI items scoped strictly to the latest active run date so expired
 * prior-day batches never inflate counts or stamp stale veto flags onto new signals.
 */
export function indexLatestUziItems(uziData: UziOverlayData | null | undefined): {
  targetDate: string;
  byCode: Map<string, UziRunItem>;
  sortedList: UziRunItem[];
  counts: { green: number; yellow: number; red: number; total: number };
} {
  const byCode = new Map<string, UziRunItem>();
  const runs = uziData?.runs || [];
  const targetDate =
    uziData?.latestRunDate || runs[0]?.tradeDate || runs[0]?.runDate || '';

  for (const run of runs) {
    const rDate = run.tradeDate || run.runDate || targetDate;
    if (targetDate && rDate && rDate !== targetDate) continue;
    for (const item of run.items || []) {
      if (item.code && !byCode.has(item.code)) {
        byCode.set(item.code, { ...item, runTradeDate: rDate });
      }
    }
  }

  const flagRank = (f?: string) => (f === 'green' ? 0 : f === 'yellow' ? 1 : f === 'red' ? 2 : 3);
  const sortedList = [...byCode.values()].sort(
    (a, b) =>
      flagRank(a.vetoFlag) - flagRank(b.vetoFlag) ||
      (a.versusRank ?? 999) - (b.versusRank ?? 999) ||
      (b.spaceRR ?? 0) - (a.spaceRR ?? 0),
  );

  let green = 0;
  let yellow = 0;
  let red = 0;
  for (const item of byCode.values()) {
    if (item.vetoFlag === 'green') green++;
    else if (item.vetoFlag === 'yellow') yellow++;
    else if (item.vetoFlag === 'red') red++;
  }

  return {
    targetDate,
    byCode,
    sortedList,
    counts: { green, yellow, red, total: byCode.size },
  };
}

export function filterRadarEntry(
  item: RadarListEntry,
  searchQuery: string,
  quickFilter: RadarQuickFilter,
  gridCell?: number | null,
): boolean {
  const q = searchQuery.trim().toLowerCase();
  if (q && !item.code.toLowerCase().includes(q) && !item.name.toLowerCase().includes(q)) {
    return false;
  }
  if (typeof gridCell === 'number' && gridCell >= 1 && gridCell <= 9 && item.cellNo !== gridCell) {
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
    case 'uzi_all':
      return Boolean(item.vetoFlag);
    case 'uzi_green':
      return item.vetoFlag === 'green';
    case 'uzi_yellow':
      return item.vetoFlag === 'yellow';
    case 'uzi_red':
      return item.vetoFlag === 'red';
    default:
      return true;
  }
}

export function compareRadarEntries(
  a: RadarListEntry,
  b: RadarListEntry,
  prioritizeUzi: boolean,
): number {
  if (prioritizeUzi) {
    const uziPriority = (f?: string) => (f === 'green' ? 0 : f === 'yellow' ? 1 : f === 'red' ? 2 : 3);
    const ua = uziPriority(a.vetoFlag);
    const ub = uziPriority(b.vetoFlag);
    if (ua !== ub) return ua - ub;
    if (a.versusRank !== undefined || b.versusRank !== undefined) {
      const ra = a.versusRank ?? 999;
      const rb = b.versusRank ?? 999;
      if (ra !== rb) return ra - rb;
    }
  }
  const prio = (c: number) => (c === 5 || c === 6 || c === 9 || c === 8 ? 0 : 1);
  return prio(a.cellNo) - prio(b.cellNo) || b.score - a.score || b.chgPct - a.chgPct;
}

/** Non-inverting semantic status class for UZI traffic-light badges/buttons. */
export function uziStatusClass(flag?: 'green' | 'yellow' | 'red' | string): string {
  if (flag === 'green') return 'status-pass';
  if (flag === 'red') return 'status-veto';
  if (flag === 'yellow') return 'status-warn';
  return '';
}

/** Canonical de-AI-ified UZI status label (zero raw emojis). */
export function uziVerdictText(flag?: 'green' | 'yellow' | 'red' | string): string {
  if (flag === 'green') return '放行';
  if (flag === 'yellow') return '谨慎';
  if (flag === 'red') return '否决';
  return '待检';
}

/** Non-inverting semantic status class for VisualCritic morphological grades. */
export function gradeStatusClass(grade?: string): string {
  if (grade === 'A' || grade === 'A+') return 'status-pass';
  if (grade === 'TOXIC' || grade === 'C') return 'status-veto';
  return 'status-warn';
}
