import { useEffect, useState } from 'preact/hooks';

export type ThemeMode = 'light' | 'dark';
export type UpDownMode = 'cn' | 'intl';
export type DensityMode = 'spacious' | 'standard' | 'compact';
export type DisclosureLayer = 'L0' | 'L1' | 'L2';
export type FreshnessStatus = 'LIVE' | 'DELAYED' | 'STALE';

export interface PortalIndexItem {
  id?: string;
  code: string;
  name: string;
  date: string;
  close: number;
  prevClose?: number;
  chgPct: number;
  pLineDistPct?: number;
  underPressure?: boolean;
  statusLabel?: string;
}

export interface PortalFuturesSnapItem {
  sym: string;
  name: string;
  date: string;
  close: number;
  chg: number;
  hi20?: number;
  lo20?: number;
}

export interface PortalFocusAlert {
  tag: string;
  tone?: string;
  text: string;
  href?: string;
}

export interface PortalArenaPlayer {
  id: string;
  shortName: string;
  name: string;
  color: string;
  rank: number;
  totalReturnPct: number;
  dayChangePct: number;
  maxDrawdownPct: number;
  positionCount: number;
  exposurePct: number;
  winRatePct: number | null;
  note: string;
}

export interface PortalSnapshotData {
  version: string;
  tradeDate: string;
  updatedAt: string;
  syncSchedule?: string;
  portal?: {
    tradeDate?: string;
    updatedAt?: string;
    headline?: string;
    regimeTag?: string;
    regimeTone?: string;
    summary?: string;
    focusAlerts?: PortalFocusAlert[];
    actionChecklist?: Array<{ id: string; text: string }>;
    pinnedLinks?: Array<{ title: string; desc: string; href: string; tag?: string }>;
    lastSyncNote?: string;
  };
  indices?: PortalIndexItem[];
  futuresSnap?: PortalFuturesSnapItem[];
  replayReal?: Record<string, Array<[string, number, number, number, number]>>;
  gate?: {
    date?: string;
    consensus?: string;
    sys1?: { title?: string; chip?: string; text?: string };
    sys2?: { posCap?: string; chip?: string; cellNo?: number; cellLabel?: string; text?: string };
    sys3?: { title?: string; chip?: string; text?: string };
    lastSyncLogs?: string[];
    latestReview?: { date?: string; status?: string; title?: string; bvid?: string };
  };
  arena?: {
    tradeDate?: string;
    initialCapital?: number;
    seasonId?: string;
    lastAiDecisionDate?: string;
    aiDecisionSummary?: string;
    cn?: PortalArenaPlayer[];
    futures?: PortalArenaPlayer[];
  };
  videoDigests?: {
    totalCount?: number;
    updatedAt?: string;
    seriesOverview?: Array<{ key: string; label: string; count: number; desc: string }>;
    latestDaily?: Array<{
      id: string;
      series: string;
      seriesLabel: string;
      date: string;
      bvid: string;
      title: string;
      duration: string;
      url: string;
      summary: string;
      takeaways?: string[];
    }>;
  };
  uzi?: {
    status?: string;
    latestRunDate?: string;
    headline?: string;
    topPick?: string;
    counts?: { total?: number; green?: number; yellow?: number; red?: number; coreTop5?: number };
    shadowDays?: number;
    shadowTarget?: number;
  };
  weeklyAudit?: {
    asOfDate?: string;
    accountingOk?: boolean;
    anomalyCount?: number;
    uziSampleStatus?: string;
    uziSampleLabel?: string;
    latestHeadline?: string;
    proposalCount?: number;
  };
  incubator?: {
    updatedAt?: string;
    latestHeadline?: string;
    total?: number;
    passCount?: number;
    killedCount?: number;
  };
}

export interface SectorIndexRow {
  code: string;
  name: string;
  close: number;
  chg: number;
  cell: number;
  score: number;
  ex: number;
  rr: number;
  cnt: number;
  vid: number;
}

export interface StockPoolIndexRow {
  code: string;
  name: string;
  sec: string;
  sig: string;
  close: number;
  chg: number;
  cell: number;
  trig: number;
  stop: number;
  spct: number;
  rr: number;
}

export interface SectorsIndexData {
  version: string;
  tradeDate: string;
  updatedAt: string;
  chunkDir: string;
  broadGate: {
    code: string;
    name: string;
    date: string;
    close: number;
    chgPct: number;
    ma20: number;
    ma60: number;
    pLineProj: number;
    distToPLinePct: number;
    underPressure: boolean;
    posCap: string;
    posture: string;
  };
  summary: {
    totalSectors?: number;
    upCount?: number;
    downCount?: number;
    exitedPLineCount?: number;
    gridCounts?: Record<string, number>;
    signalCounts?: Record<string, number>;
  };
  signalMeta?: Record<string, { kind: string; label: string; shortLabel: string; chip: string; desc: string }>;
  sectors: SectorIndexRow[];
  stockPool: StockPoolIndexRow[];
}

export interface VideoEpisode {
  id: string;
  series: string;
  seriesLabel: string;
  epNo?: number;
  date: string;
  bvid: string;
  title: string;
  duration: string;
  url: string;
  summary: string;
  takeaways?: string[];
  boardEvidence?: string[];
  pitfalls?: string[];
}

export interface VideosDigestData {
  version: string;
  updatedAt: string;
  totalCount: number;
  seriesOverview: Array<{ key: string; label: string; count: number; desc: string }>;
  episodes: VideoEpisode[];
}

export interface CockpitState {
  theme: ThemeMode;
  upDownMode: UpDownMode;
  density: DensityMode;
  layer: DisclosureLayer;
  leftWidth: number;
  rightWidth: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  mobileDrawer: 'left' | 'right' | null;
  paletteOpen: boolean;
  systemDrawerOpen: boolean;
  freshness: {
    status: FreshnessStatus;
    latencyMs: number;
    updatedAt: string;
    tradeDate: string;
    hasLocalBackend: boolean;
    staleReason?: string;
    ageMinutes?: number;
  };
  portalSnapshot: PortalSnapshotData | null;
  sectorsIndex: SectorsIndexData | null;
  videosDigest: VideosDigestData | null;
  loadingData: boolean;
}

const PREFS_KEY = 'cl_v2_prefs';

function detectLocalBackend(): boolean {
  if (typeof window === 'undefined') return false;
  const host = String(window.location?.hostname || '').toLowerCase();
  const proto = String(window.location?.protocol || '').toLowerCase();
  if (host.endsWith('github.io') || proto === 'https:') {
    if (host === 'localhost' || host === '127.0.0.1') return true;
    return false;
  }
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.startsWith('192.168.') ||
    host.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}

function loadSavedPrefs(): Partial<CockpitState> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<CockpitState> = {};
    if (parsed.theme === 'light' || parsed.theme === 'dark') out.theme = parsed.theme;
    if (parsed.upDownMode === 'cn' || parsed.upDownMode === 'intl') out.upDownMode = parsed.upDownMode;
    if (parsed.density === 'spacious' || parsed.density === 'standard' || parsed.density === 'compact') {
      out.density = parsed.density;
    }
    if (parsed.layer === 'L0' || parsed.layer === 'L1' || parsed.layer === 'L2') out.layer = parsed.layer;
    if (typeof parsed.leftWidth === 'number') out.leftWidth = clamp(parsed.leftWidth, 180, 380);
    if (typeof parsed.rightWidth === 'number') out.rightWidth = clamp(parsed.rightWidth, 220, 440);
    return out;
  } catch {
    return {};
  }
}

const saved = loadSavedPrefs();

let state: CockpitState = {
  theme: saved.theme ?? 'dark',
  upDownMode: saved.upDownMode ?? 'cn',
  density: saved.density ?? 'spacious',
  layer: saved.layer ?? 'L2',
  leftWidth: saved.leftWidth ?? 240,
  rightWidth: saved.rightWidth ?? 296,
  leftCollapsed: false,
  rightCollapsed: false,
  mobileDrawer: null,
  paletteOpen: false,
  systemDrawerOpen: false,
  freshness: {
    status: 'DELAYED',
    latencyMs: 0,
    updatedAt: '',
    tradeDate: '',
    hasLocalBackend: detectLocalBackend(),
  },
  portalSnapshot: null,
  sectorsIndex: null,
  videosDigest: null,
  loadingData: false,
};

const listeners = new Set<(next: CockpitState) => void>();

function applyDomAttributes(s: CockpitState): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', s.theme);
  root.setAttribute('data-updown', s.upDownMode);
  root.setAttribute('data-density', s.density);
  root.setAttribute('data-layer', s.layer);
}

function savePrefs(s: CockpitState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        theme: s.theme,
        upDownMode: s.upDownMode,
        density: s.density,
        layer: s.layer,
        leftWidth: s.leftWidth,
        rightWidth: s.rightWidth,
      }),
    );
  } catch {
    // ignore storage quota errors
  }
}

function setState(patch: Partial<CockpitState>, persist = false): void {
  state = { ...state, ...patch };
  applyDomAttributes(state);
  if (persist) savePrefs(state);
  for (const fn of listeners) fn(state);
}

applyDomAttributes(state);

let bootstrapPromise: Promise<void> | null = null;
let videosPromise: Promise<VideosDigestData | null> | null = null;

function parseSnapshotTimestampMs(ts: string): number {
  const s = String(ts || '').trim();
  if (!s) return NaN;
  // Safari 对 'YYYY-MM-DD HH:mm:ss' 返回 NaN，统一转为 ISO 并为无时区后缀的时间戳补 +08:00
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const withTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)
    ? normalized
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(normalized)
      ? `${normalized}+08:00`
      : normalized;
  return Date.parse(withTz);
}

function isCnTradingHoursNowClient(): boolean {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60_000;
  const bj = new Date(utcMs + 8 * 3600_000);
  const wd = bj.getDay();
  if (wd === 0 || wd === 6) return false;
  const hm = bj.getHours() * 60 + bj.getMinutes();
  return hm >= 9 * 60 + 25 && hm <= 15 * 60 + 5;
}

function computeRealFreshness(
  snap: PortalSnapshotData | null,
  idx: SectorsIndexData | null,
): { status: FreshnessStatus; staleReason: string; ageMinutes: number } {
  if (!snap && !idx) {
    return { status: 'STALE', staleReason: '未读取到任何核心快照数据', ageMinutes: -1 };
  }
  const topDate = snap?.tradeDate || idx?.tradeDate || '';
  const portalDate = snap?.portal?.tradeDate || '';
  const gateDate = snap?.gate?.date || '';
  const mismatches: string[] = [];
  if (topDate && portalDate && portalDate !== topDate) {
    mismatches.push(`首页简报停留在 ${portalDate} (落后行情 ${topDate})`);
  }
  if (topDate && gateDate && gateDate !== topDate) {
    mismatches.push(`三系统判词停留在 ${gateDate} (落后行情 ${topDate})`);
  }
  if (mismatches.length > 0) {
    return { status: 'STALE', staleReason: `数据脑裂：${mismatches.join('；')}`, ageMinutes: -1 };
  }

  const updatedAt = snap?.updatedAt || idx?.updatedAt || '';
  const parsedMs = updatedAt ? parseSnapshotTimestampMs(updatedAt) : NaN;
  if (!Number.isFinite(parsedMs)) {
    return { status: 'DELAYED', staleReason: '快照缺少有效更新时间戳', ageMinutes: -1 };
  }
  const ageMin = Math.max(0, Math.round((Date.now() - parsedMs) / 60_000));
  const inTrading = isCnTradingHoursNowClient();
  if (inTrading) {
    if (ageMin > 240) {
      return {
        status: 'STALE',
        staleReason: `交易时段内快照已超过 ${Math.round(ageMin / 60)} 小时未更新（最后更新 ${updatedAt.slice(5, 16).replace('T', ' ')}）`,
        ageMinutes: ageMin,
      };
    }
    if (ageMin > 75) {
      return {
        status: 'DELAYED',
        staleReason: `交易时段快照距今 ${ageMin} 分钟`,
        ageMinutes: ageMin,
      };
    }
    return { status: 'LIVE', staleReason: '', ageMinutes: ageMin };
  }

  // Off-hours / weekend: <= 16h is LIVE; <= 64h (covers normal weekend) is DELAYED; older is STALE
  if (ageMin <= 960) {
    return { status: 'LIVE', staleReason: '', ageMinutes: ageMin };
  }
  if (ageMin <= 3840) {
    return { status: 'DELAYED', staleReason: `休市缓存（距今 ${Math.round(ageMin / 60)} 小时）`, ageMinutes: ageMin };
  }
  return {
    status: 'STALE',
    staleReason: `快照严重滞后（距今 ${Math.round(ageMin / 60)} 小时，最后更新 ${updatedAt.slice(0, 10)}）`,
    ageMinutes: ageMin,
  };
}

async function fetchJsonSafely<T>(url: string): Promise<T | null> {
  if (typeof fetch !== 'function') return null;
  try {
    const resp = await fetch(url, { cache: 'no-cache' });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

export const cockpitActions = {
  setTheme(theme: ThemeMode): void {
    setState({ theme }, true);
  },
  toggleTheme(): void {
    setState({ theme: state.theme === 'light' ? 'dark' : 'light' }, true);
  },
  setUpDownMode(upDownMode: UpDownMode): void {
    setState({ upDownMode }, true);
  },
  setDensity(density: DensityMode): void {
    setState({ density }, true);
  },
  cycleDensity(): void {
    const order: DensityMode[] = ['spacious', 'standard', 'compact'];
    const idx = order.indexOf(state.density);
    setState({ density: order[(idx + 1) % order.length] }, true);
  },
  setLayer(layer: DisclosureLayer): void {
    setState({ layer }, true);
  },
  setLeftWidth(width: number): void {
    setState({ leftWidth: clamp(width, 180, 380), leftCollapsed: false }, true);
  },
  setRightWidth(width: number): void {
    setState({ rightWidth: clamp(width, 220, 440), rightCollapsed: false }, true);
  },
  resetPaneWidths(): void {
    setState({ leftWidth: 240, rightWidth: 296, leftCollapsed: false, rightCollapsed: false }, true);
  },
  toggleLeftCollapsed(): void {
    setState({ leftCollapsed: !state.leftCollapsed });
  },
  toggleRightCollapsed(): void {
    setState({ rightCollapsed: !state.rightCollapsed });
  },
  setMobileDrawer(mobileDrawer: 'left' | 'right' | null): void {
    setState({ mobileDrawer });
  },
  setPaletteOpen(paletteOpen: boolean): void {
    setState({ paletteOpen, systemDrawerOpen: paletteOpen ? false : state.systemDrawerOpen });
  },
  setSystemDrawerOpen(systemDrawerOpen: boolean): void {
    setState({ systemDrawerOpen, paletteOpen: systemDrawerOpen ? false : state.paletteOpen });
  },
  async refreshData(): Promise<void> {
    if (typeof fetch !== 'function') return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    setState({ loadingData: true });
    try {
      const [snap, idx] = await Promise.all([
        fetchJsonSafely<PortalSnapshotData>('./observatory/data/portal_snapshot.json'),
        fetchJsonSafely<SectorsIndexData>('./observatory/data/sectors_index.json'),
      ]);
      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const latencyMs = Math.max(1, Math.round(t1 - t0));
      const updatedAt = snap?.updatedAt || idx?.updatedAt || '';
      const tradeDate = snap?.tradeDate || idx?.tradeDate || '';
      const realFresh = computeRealFreshness(snap ?? state.portalSnapshot, idx ?? state.sectorsIndex);

      setState({
        portalSnapshot: snap ?? state.portalSnapshot,
        sectorsIndex: idx ?? state.sectorsIndex,
        loadingData: false,
        freshness: {
          status: realFresh.status,
          latencyMs,
          updatedAt,
          tradeDate,
          hasLocalBackend: detectLocalBackend(),
          staleReason: realFresh.staleReason,
          ageMinutes: realFresh.ageMinutes,
        },
      });
    } catch {
      setState({
        loadingData: false,
        freshness: {
          ...state.freshness,
          status: 'STALE',
          hasLocalBackend: detectLocalBackend(),
        },
      });
    }
  },
  bootstrapCockpitData(): Promise<void> {
    if (!bootstrapPromise) {
      bootstrapPromise = cockpitActions.refreshData();
    }
    return bootstrapPromise;
  },
  async ensureVideosDigest(): Promise<VideosDigestData | null> {
    if (state.videosDigest) return state.videosDigest;
    if (!videosPromise) {
      videosPromise = fetchJsonSafely<VideosDigestData>('./observatory/data/videos_digest.json')
        .then((data) => {
          if (data) setState({ videosDigest: data });
          else videosPromise = null; // 失败时不锁死缓存，允许后续重试
          return data;
        })
        .catch(() => {
          videosPromise = null;
          return null;
        });
    }
    return videosPromise;
  },
};

export function getCockpitState(): CockpitState {
  return state;
}

export type MarketKey = 'ashare' | 'futures';

export const DEFAULT_SYMBOL_BY_MARKET: Record<MarketKey, string> = {
  ashare: '588000',
  futures: 'RB0',
};

const ASHARE_CODE_RE = /^(?:(?:sh|sz|bj|ss)\.?)?\d{6}(?:\.(?:sh|sz|bj|ss))?$/i;
const FUTURES_CODE_RE = /^[A-Za-z]{1,3}\d{0,4}$/;

/**
 * Cross-market symbol compatibility guard: prevents stale A-share codes (e.g. 588000 / 159915)
 * from firing invalid futures requests during ashare <-> futures workspace switches, and vice versa.
 */
export function isSymbolCompatibleWithMarket(symbol: string | null | undefined, market: MarketKey): boolean {
  const s = String(symbol || '').trim();
  if (!s) return false;
  if (market === 'ashare') return ASHARE_CODE_RE.test(s);
  return !ASHARE_CODE_RE.test(s) && FUTURES_CODE_RE.test(s);
}

export function resolveMarketSymbol(symbol: string | null | undefined, market: MarketKey): string {
  const s = String(symbol || '').trim();
  if (isSymbolCompatibleWithMarket(s, market)) {
    return market === 'futures' ? s.toUpperCase() : s;
  }
  return DEFAULT_SYMBOL_BY_MARKET[market];
}

export interface SafeBarChunkPayload {
  code: string;
  bars: Array<[string, number, number, number, number, number?]>;
  detail?: Record<string, unknown> | null;
  source: 'chunk' | 'replayReal' | 'fallback';
  missingChunk?: boolean;
}

/**
 * Checks whether a code is known to have a staged bars_chunks/<code>.json file in sectorsIndex.
 */
export function hasIndexedBarChunk(code: string, idx: SectorsIndexData | null = state.sectorsIndex): boolean {
  const clean = String(code || '').trim();
  if (!clean || !idx) return false;
  return (
    idx.sectors.some((s) => s.code === clean) ||
    idx.stockPool.some((s) => s.code === clean)
  );
}

/**
 * Resolves bar chunk directory consistently under `./observatory/data/` when given a bare relative
 * path (e.g. `"bars_chunks"` from `sectors_index.json`), while preserving explicit paths that already
 * reference `observatory/data` or absolute `/...` / `http(s)://...` prefixes.
 */
export function resolveBarChunkDir(chunkDir?: string | null): string {
  const raw = String(chunkDir || '').trim().replace(/\/+$/, '');
  if (!raw) return './observatory/data/bars_chunks';
  if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) return raw;
  const withoutDot = raw.replace(/^\.\//, '');
  if (withoutDot.startsWith('observatory/data/') || withoutDot === 'observatory/data') {
    return `./${withoutDot}`;
  }
  return `./observatory/data/${withoutDot}`;
}

/**
 * Safely fetches an optional observatory bars_chunks/<code>.json without throwing 503/404 crashes
 * when an UZI symbol (e.g. 601169) is not present in the staged bars_chunks directory.
 * Falls back cleanly to portalSnapshot.replayReal[code] or benchmark 883421 when missing.
 */
export async function fetchBarChunkSafely(
  code: string,
  opts: { allowUnindexedFetch?: boolean; fallbackCode?: string } = {},
): Promise<SafeBarChunkPayload | null> {
  const clean = String(code || '').trim();
  if (!clean) return null;

  const idx = state.sectorsIndex;
  const indexed = hasIndexedBarChunk(clean, idx);
  const normalizedDir = resolveBarChunkDir(idx?.chunkDir);

  if (indexed || opts.allowUnindexedFetch || !idx) {
    const raw = await fetchJsonSafely<{ bars?: Array<[string, number, number, number, number, number?]>; detail?: Record<string, unknown> }>(
      `${normalizedDir.replace(/\/$/, '')}/${encodeURIComponent(clean)}.json`,
    );
    if (raw && Array.isArray(raw.bars) && raw.bars.length > 0) {
      return { code: clean, bars: raw.bars, detail: raw.detail ?? null, source: 'chunk' };
    }
  }

  const replayReal = state.portalSnapshot?.replayReal;
  if (replayReal && Array.isArray(replayReal[clean]) && replayReal[clean].length > 0) {
    return { code: clean, bars: replayReal[clean], detail: null, source: 'replayReal', missingChunk: true };
  }

  const fb = opts.fallbackCode ?? '883421';
  if (fb && replayReal && Array.isArray(replayReal[fb]) && replayReal[fb].length > 0) {
    return { code: fb, bars: replayReal[fb], detail: null, source: 'fallback', missingChunk: true };
  }
  return null;
}

export function useCockpitStore(): CockpitState {
  const [snap, setSnap] = useState<CockpitState>(() => state);

  useEffect(() => {
    listeners.add(setSnap);
    setSnap(state);
    return () => {
      listeners.delete(setSnap);
    };
  }, []);

  return snap;
}
