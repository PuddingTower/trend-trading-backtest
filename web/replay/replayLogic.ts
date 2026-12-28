/**
 * Pure TypeScript business logic for Candle Replay Pro (zero JSX, Node 24 native-importable for tests).
 */
import { highLowPivots } from '../../src/analysis/pivots.js';
import { supertrend } from '../../src/analysis/supertrend.js';
import { volumeProfile } from '../../src/analysis/volumeProfile.js';
import { resolveBars } from '../../src/data/periods.js';
import { ASHARE_SPEC, resolveTradeSpec } from '../../src/markets/instrumentSpec.js';
import { roundTick } from '../../src/markets/marketRules.js';
import { parseSymbol } from '../../src/markets/symbolMeta.js';
import { pickBlindSegment } from '../../src/replay/blind.js';
import { tuplesToBars, type BarRecord } from '../engine/bridge/columnarBars.ts';
import type { ThreeSystemOverlay } from '../engine/chart/CandleBatcher.ts';
import type { ChartDrawingItem } from '../engine/chart/RiskCorridor.ts';
import type { AssetPrecisionKind } from '../utils/format.ts';

export type ReplayMarket = 'ashare' | 'futures';
export type ReplayPeriod = 'daily' | 'weekly' | 'monthly' | '4h' | '60m';
export type ReplayAdjust = 'qfq' | 'hfq' | 'none';

export interface ReplayPresetItem {
  code: string;
  name: string;
  market: ReplayMarket;
  exchange: string;
  tag: string;
  tick: number;
  mult: number;
  fallbackClose?: number;
}

export const FUTURES_REPLAY_PRESETS: ReplayPresetItem[] = [
  { code: 'RB0', name: '螺纹钢主连', market: 'futures', exchange: 'SHFE', tag: '黑色 · 10吨/手', tick: 1, mult: 10, fallbackClose: 3180 },
  { code: 'AU0', name: '沪金主连', market: 'futures', exchange: 'SHFE', tag: '贵金属 · 1000克/手', tick: 0.02, mult: 1000, fallbackClose: 798.24 },
  { code: 'AG0', name: '沪银主连', market: 'futures', exchange: 'SHFE', tag: '贵金属 · 15千克/手', tick: 1, mult: 15, fallbackClose: 8142 },
  { code: 'CU0', name: '沪铜主连', market: 'futures', exchange: 'SHFE', tag: '有色 · 5吨/手', tick: 10, mult: 5, fallbackClose: 75820 },
  { code: 'AL0', name: '沪铝主连', market: 'futures', exchange: 'SHFE', tag: '有色 · 5吨/手', tick: 5, mult: 5, fallbackClose: 20450 },
  { code: 'SC0', name: '原油主连', market: 'futures', exchange: 'INE', tag: '能源 · 1000桶/手', tick: 0.1, mult: 1000, fallbackClose: 541.6 },
  { code: 'I0', name: '铁矿石主连', market: 'futures', exchange: 'DCE', tag: '黑色 · 100吨/手', tick: 0.5, mult: 100, fallbackClose: 768.5 },
  { code: 'JM0', name: '焦煤主连', market: 'futures', exchange: 'DCE', tag: '黑色 · 60吨/手', tick: 1, mult: 60, fallbackClose: 1120 },
  { code: 'M0', name: '豆粕主连', market: 'futures', exchange: 'DCE', tag: '农产品 · 10吨/手', tick: 1, mult: 10, fallbackClose: 2896 },
  { code: 'P0', name: '棕榈油主连', market: 'futures', exchange: 'DCE', tag: '油脂 · 10吨/手', tick: 2, mult: 10, fallbackClose: 8620 },
  { code: 'TA0', name: 'PTA主连', market: 'futures', exchange: 'CZCE', tag: '化工 · 5吨/手', tick: 2, mult: 5, fallbackClose: 4862 },
  { code: 'SA0', name: '纯碱主连', market: 'futures', exchange: 'CZCE', tag: '化工 · 20吨/手', tick: 1, mult: 20, fallbackClose: 1420 },
  { code: 'FG0', name: '玻璃主连', market: 'futures', exchange: 'CZCE', tag: '建材 · 20吨/手', tick: 1, mult: 20, fallbackClose: 1210 },
  { code: 'IF0', name: '沪深300股指', market: 'futures', exchange: 'CFFEX', tag: '股指 · 300元/点', tick: 0.2, mult: 300, fallbackClose: 3920 },
  { code: 'IM0', name: '中证1000股指', market: 'futures', exchange: 'CFFEX', tag: '股指 · 200元/点', tick: 0.2, mult: 200, fallbackClose: 6150 },
];

export const ASHARE_REPLAY_PRESETS: ReplayPresetItem[] = [
  { code: '588000', name: '科创50ETF', market: 'ashare', exchange: 'SH', tag: 'ETF · 3位小数 · ±20%', tick: 0.001, mult: 100 },
  { code: '159915', name: '创业板ETF', market: 'ashare', exchange: 'SZ', tag: 'ETF · 3位小数 · ±20%', tick: 0.001, mult: 100 },
  { code: '510300', name: '沪深300ETF', market: 'ashare', exchange: 'SH', tag: '宽基ETF · 3位小数', tick: 0.001, mult: 100 },
  { code: '510500', name: '中证500ETF', market: 'ashare', exchange: 'SH', tag: '宽基ETF · 3位小数', tick: 0.001, mult: 100 },
  { code: '512480', name: '半导体ETF', market: 'ashare', exchange: 'SH', tag: '行业ETF · 3位小数', tick: 0.001, mult: 100 },
  { code: '518880', name: '黄金ETF', market: 'ashare', exchange: 'SH', tag: '商品ETF · T+0', tick: 0.001, mult: 100 },
  { code: '600519', name: '贵州茅台', market: 'ashare', exchange: 'SH', tag: '沪市主板 · ±10%', tick: 0.01, mult: 100 },
  { code: '300750', name: '宁德时代', market: 'ashare', exchange: 'SZ', tag: '创业板 · ±20%', tick: 0.01, mult: 100 },
  { code: '002594', name: '比亚迪', market: 'ashare', exchange: 'SZ', tag: '深市主板 · ±10%', tick: 0.01, mult: 100 },
  { code: '688111', name: '金山办公', market: 'ashare', exchange: 'SH', tag: '科创板 · ±20%', tick: 0.01, mult: 100 },
  { code: '603191', name: '望变电气', market: 'ashare', exchange: 'SH', tag: '沪市主板 · ±10%', tick: 0.01, mult: 100 },
  { code: '000001', name: '平安银行', market: 'ashare', exchange: 'SZ', tag: '深市主板 · ±10%', tick: 0.01, mult: 100 },
];

export interface ReplayJournalNote {
  tradeId: number;
  symbol: string;
  tag: string;
  note: string;
  updatedAt: string;
}

export interface PendingEntryOrder {
  id: string;
  direction: 'long' | 'short';
  orderType: 'stop' | 'limit';
  triggerPrice: number;
  lots: number;
  stopPrice?: number;
  targetPrice?: number;
  trailPct?: number;
  createdAtIdx: number;
  createdAtDate: string;
}

export interface ReplayPersistedPrefs {
  theme: 'dark' | 'light';
  upDownMode: 'cn' | 'intl';
  logScale: boolean;
  magnetSnap: boolean;
  playSpeedMs: number;
  accountCapital: number;
  riskPct: number;
  showMA: boolean;
  showMA60: boolean;
  showVP: boolean;
  showSupertrend: boolean;
  showPivots: boolean;
  autoAttachBracket: boolean;
  blindPoolMode: 'pool' | 'current';
  blindNormalizePrice: boolean;
}

export const DEFAULT_REPLAY_PREFS: ReplayPersistedPrefs = {
  theme: 'dark',
  upDownMode: 'cn',
  logScale: true,
  magnetSnap: true,
  playSpeedMs: 420,
  accountCapital: 200000,
  riskPct: 0.01,
  showMA: true,
  showMA60: true,
  showVP: false,
  showSupertrend: false,
  showPivots: false,
  autoAttachBracket: true,
  blindPoolMode: 'pool',
  blindNormalizePrice: true,
};

const PREFS_STORAGE_KEY = 'candle_replay_pro_prefs_v1';
const COCKPIT_PREFS_KEY = 'cl_v2_prefs';
const DRAWINGS_STORAGE_KEY = 'candle_replay_pro_drawings_v1';
const WATCHLIST_STORAGE_KEY = 'candle_replay_pro_pins_v1';

export function loadReplayPrefs(): ReplayPersistedPrefs {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_REPLAY_PREFS };
  try {
    const rawReplay = localStorage.getItem(PREFS_STORAGE_KEY);
    const rawCockpit = localStorage.getItem(COCKPIT_PREFS_KEY);
    const parsedReplay = rawReplay ? (JSON.parse(rawReplay) as Partial<ReplayPersistedPrefs>) : {};
    const parsedCockpit = rawCockpit ? (JSON.parse(rawCockpit) as Record<string, unknown>) : {};
    const syncedTheme: 'dark' | 'light' =
      parsedCockpit.theme === 'light' || parsedCockpit.theme === 'dark'
        ? parsedCockpit.theme
        : parsedReplay.theme === 'light' || parsedReplay.theme === 'dark'
          ? parsedReplay.theme
          : DEFAULT_REPLAY_PREFS.theme;
    const syncedUpDown: 'cn' | 'intl' =
      parsedCockpit.upDownMode === 'intl' || parsedCockpit.upDownMode === 'cn'
        ? parsedCockpit.upDownMode
        : parsedReplay.upDownMode === 'intl' || parsedReplay.upDownMode === 'cn'
          ? parsedReplay.upDownMode
          : DEFAULT_REPLAY_PREFS.upDownMode;
    return {
      ...DEFAULT_REPLAY_PREFS,
      ...parsedReplay,
      theme: syncedTheme,
      upDownMode: syncedUpDown,
    };
  } catch {
    return { ...DEFAULT_REPLAY_PREFS };
  }
}

export function saveReplayPrefs(prefs: ReplayPersistedPrefs): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    const rawCockpit = localStorage.getItem(COCKPIT_PREFS_KEY);
    const prevCockpit = rawCockpit ? (JSON.parse(rawCockpit) as Record<string, unknown>) : {};
    localStorage.setItem(
      COCKPIT_PREFS_KEY,
      JSON.stringify({
        ...prevCockpit,
        theme: prefs.theme,
        upDownMode: prefs.upDownMode,
      }),
    );
  } catch {
    // ignore
  }
}

export function loadDrawingsForKey(bucketKey: string): ChartDrawingItem[] {
  if (typeof localStorage === 'undefined' || !bucketKey) return [];
  try {
    const raw = localStorage.getItem(DRAWINGS_STORAGE_KEY);
    if (!raw) return [];
    const map = JSON.parse(raw) as Record<string, ChartDrawingItem[]>;
    return Array.isArray(map[bucketKey]) ? map[bucketKey] : [];
  } catch {
    return [];
  }
}

export function saveDrawingsForKey(bucketKey: string, items: ChartDrawingItem[]): void {
  if (typeof localStorage === 'undefined' || !bucketKey) return;
  try {
    const raw = localStorage.getItem(DRAWINGS_STORAGE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, ChartDrawingItem[]>) : {};
    if (!items.length) {
      delete map[bucketKey];
    } else {
      map[bucketKey] = items.slice(-80);
    }
    const keys = Object.keys(map);
    if (keys.length > 60) {
      for (const oldKey of keys.slice(0, keys.length - 60)) delete map[oldKey];
    }
    localStorage.setItem(DRAWINGS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function loadPinnedSymbols(): string[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(WATCHLIST_STORAGE_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown[]) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  }
}

export function savePinnedSymbols(codes: string[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify([...new Set(codes)].slice(0, 80)));
  } catch {
    // ignore
  }
}

export function evaluatePendingEntryOnBar(
  order: PendingEntryOrder,
  bar: BarRecord,
  barIdx: number,
  tick: number,
): { triggered: boolean; fillPrice: number } {
  if (!order || !bar || barIdx <= order.createdAtIdx) {
    return { triggered: false, fillPrice: 0 };
  }
  const trig = order.triggerPrice;
  if (order.direction === 'long') {
    if (order.orderType === 'stop') {
      if (bar.high >= trig - 1e-9) {
        return { triggered: true, fillPrice: roundTick(Math.max(bar.open, trig), tick) };
      }
    } else if (bar.low <= trig + 1e-9) {
      return { triggered: true, fillPrice: roundTick(Math.min(bar.open, trig), tick) };
    }
  } else if (order.orderType === 'stop') {
    if (bar.low <= trig + 1e-9) {
      return { triggered: true, fillPrice: roundTick(Math.min(bar.open, trig), tick) };
    }
  } else if (bar.high >= trig - 1e-9) {
    return { triggered: true, fillPrice: roundTick(Math.max(bar.open, trig), tick) };
  }
  return { triggered: false, fillPrice: 0 };
}

export interface StrategyParamField {
  key: string;
  label: string;
  step: number;
  min: number;
  max: number;
}

export const STRATEGY_OPTIMIZER_SPECS: Record<
  string,
  { fields: StrategyParamField[]; grids: Record<string, unknown[]> }
> = {
  maCross: {
    fields: [
      { key: 'fast', label: '快线', step: 1, min: 2, max: 60 },
      { key: 'slow', label: '慢线', step: 1, min: 8, max: 200 },
      { key: 'stopAtr', label: '止损ATR', step: 0.5, min: 0, max: 6 },
      { key: 'trailAtr', label: '吊灯ATR', step: 0.5, min: 0, max: 8 },
    ],
    grids: { fast: [5, 8, 10, 12, 15, 20], slow: [25, 30, 40, 50, 60, 80], stopAtr: [0, 2, 2.5], trailAtr: [2, 3] },
  },
  donchianBreak: {
    fields: [
      { key: 'entry', label: '突破周期', step: 1, min: 5, max: 120 },
      { key: 'exit', label: '离场周期', step: 1, min: 3, max: 60 },
      { key: 'stopAtr', label: '止损ATR', step: 0.5, min: 0, max: 6 },
    ],
    grids: { entry: [10, 15, 20, 30, 40, 55], exit: [5, 10, 15, 20], stopAtr: [1.5, 2, 2.5] },
  },
  dualThrust: {
    fields: [
      { key: 'n', label: '回看天数', step: 1, min: 1, max: 20 },
      { key: 'k1', label: '上轨K1', step: 0.05, min: 0.1, max: 1.5 },
      { key: 'k2', label: '下轨K2', step: 0.05, min: 0.1, max: 1.5 },
    ],
    grids: { n: [2, 4, 6, 8], k1: [0.35, 0.5, 0.65, 0.8], k2: [0.4, 0.55, 0.7, 0.85] },
  },
  macdTrend: {
    fields: [
      { key: 'fast', label: '快EMA', step: 1, min: 4, max: 40 },
      { key: 'slow', label: '慢EMA', step: 1, min: 12, max: 80 },
      { key: 'signal', label: 'DEA', step: 1, min: 3, max: 30 },
      { key: 'trailAtr', label: '吊灯ATR', step: 0.5, min: 0, max: 8 },
    ],
    grids: { fast: [8, 12, 16], slow: [22, 26, 34], signal: [7, 9, 12], trailAtr: [2, 3, 4] },
  },
  hhLlStructure: {
    fields: [
      { key: 'swingPct', label: '摆动幅度', step: 0.01, min: 0.01, max: 0.15 },
      { key: 'lookback', label: '结构回看', step: 1, min: 1, max: 5 },
      { key: 'trailAtr', label: '吊灯ATR', step: 0.5, min: 0, max: 8 },
    ],
    grids: { swingPct: [0.025, 0.04, 0.06, 0.08], lookback: [1, 2, 3], trailAtr: [2, 2.5, 3.5] },
  },
  rsiReversion: {
    fields: [
      { key: 'period', label: 'RSI周期', step: 1, min: 4, max: 30 },
      { key: 'low', label: '超卖线', step: 2, min: 10, max: 45 },
      { key: 'high', label: '超买线', step: 2, min: 55, max: 90 },
      { key: 'exitLevel', label: '回归平仓', step: 2, min: 40, max: 60 },
    ],
    grids: { period: [7, 14, 21], low: [25, 30, 35], high: [65, 70, 75], exitLevel: [50] },
  },
  minerviniTemplate: {
    fields: [
      { key: 'pivotLook', label: '枢轴周期', step: 5, min: 10, max: 60 },
      { key: 'pivotVolMul', label: '放量倍数', step: 0.1, min: 0.8, max: 3 },
      { key: 'stopPct', label: '硬止损%', step: 0.01, min: 0.03, max: 0.15 },
    ],
    grids: { pivotLook: [15, 20, 25, 35], pivotVolMul: [1.0, 1.2, 1.5], stopPct: [0.06, 0.075, 0.09] },
  },
  trendRegime: {
    fields: [
      { key: 'maLen', label: '趋势均线', step: 10, min: 20, max: 200 },
      { key: 'adxMin', label: '最小ADX', step: 2, min: 10, max: 40 },
      { key: 'breakout', label: '突破周期', step: 5, min: 10, max: 60 },
      { key: 'stopAtr', label: '止损ATR', step: 0.5, min: 1, max: 5 },
    ],
    grids: { maLen: [50, 80, 100], adxMin: [18, 22, 26], breakout: [15, 20, 30], stopAtr: [2, 2.5] },
  },
  nVolumePattern: {
    fields: [
      { key: 'startMul', label: '起涨倍量', step: 0.1, min: 1.1, max: 3.5 },
      { key: 'shrinkMul', label: '缩量上限', step: 0.05, min: 0.4, max: 1.2 },
      { key: 'breakMul', label: '突破倍量', step: 0.1, min: 1.0, max: 3.0 },
      { key: 'stopAtr', label: '止损ATR', step: 0.5, min: 1, max: 5 },
    ],
    grids: { startMul: [1.5, 1.8, 2.2], shrinkMul: [0.8, 0.95, 1.1], breakMul: [1.3, 1.5, 1.8], stopAtr: [2, 2.5] },
  },
};

const staticJsonCache = new Map<string, unknown>();

async function fetchJsonCached<T>(url: string): Promise<T | null> {
  if (staticJsonCache.has(url)) return staticJsonCache.get(url) as T;
  if (typeof fetch !== 'function') return null;
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return null;
    const data = (await res.json()) as T;
    staticJsonCache.set(url, data);
    return data;
  } catch {
    return null;
  }
}

export function isFuturesSymbol(raw = ''): boolean {
  const clean = raw.trim().toUpperCase();
  if (!clean || clean === 'COMM_FUT') return false;
  if (/^(?:SH|SZ|BJ)?\d{6}$/i.test(clean)) return false;
  return /^[A-Z]{1,3}\d{0,4}$/.test(clean);
}

export function inferReplayAssetKind(code: string, market: ReplayMarket): AssetPrecisionKind {
  if (market === 'futures') return 'futures';
  if (/^(?:sh|sz)?(?:51|56|58|159)\d{3,4}$/i.test(code)) return 'etf';
  if (/^(?:88|sh000|sz399|comm_fut)/i.test(code)) return 'index';
  return 'ashare';
}

export function resolveReplaySpec(symbol: string, market: ReplayMarket) {
  const isEtf = market === 'ashare' && /^(?:sh|sz)?(?:51|56|58|159)\d{3,4}$/i.test(symbol);
  const resolved = resolveTradeSpec(symbol);
  if (resolved.ok && resolved.spec) {
    return {
      spec: {
        ...resolved.spec,
        market,
        tick: isEtf ? 0.001 : Number(resolved.spec.tick) || (market === 'futures' ? 1 : 0.01),
        limitPct: isEtf
          ? /^(?:588|159)\d{3}$/.test(symbol)
            ? 0.2
            : 0.1
          : resolved.spec.limitPct,
        stampTax: isEtf ? null : resolved.spec.stampTax,
        tradable: true,
      },
      warning: resolved.warning || null,
      parsed: resolved.parsed || null,
    };
  }
  if (market === 'futures') {
    const preset = FUTURES_REPLAY_PRESETS.find((p) => p.code === symbol) || FUTURES_REPLAY_PRESETS[0];
    return {
      spec: {
        name: preset.name,
        market: 'futures',
        multiplier: preset.mult,
        tick: preset.tick,
        marginRate: 0.1,
        fee: { mode: 'rate', value: 0.0001 },
        closeTodayFee: { mode: 'rate', value: 0.0001 },
        allowShortByDefault: true,
        tPlus1: false,
        tradable: true,
      },
      warning: null,
      parsed: null,
    };
  }
  return {
    spec: {
      ...ASHARE_SPEC,
      name: symbol,
      market: 'ashare',
      tick: isEtf ? 0.001 : 0.01,
      limitPct: /^(?:68|30|588|159)\d{3,4}$/.test(symbol) ? 0.2 : 0.1,
      stampTax: isEtf ? null : ASHARE_SPEC.stampTax,
      tradable: true,
    },
    warning: null,
    parsed: null,
  };
}

interface SectorsIndexBrief {
  sectors?: Array<{ code: string; name: string }>;
  stockPool?: Array<{ code: string; name: string; close?: number; chg?: number; sig?: string }>;
}

interface BarChunkPayload {
  detail?: {
    name?: string;
    pLine?: { proj?: number; exited?: boolean };
    box20?: [number, number];
    keyLevels?: Array<{ type: string; price: number; label: string }>;
  };
  bars?: Array<[string, number, number, number, number, number?]>;
}

interface EtfBarsPayload {
  etfBars?: Record<string, Array<[string, number, number, number, number, number?]>>;
}

interface CnActiveBarsPayload {
  stockNames?: Record<string, string>;
  stockBars?: Record<string, Array<[string, number, number, number, number, number?]>>;
}

interface MarketBundlePayload {
  indices?: Record<string, { name?: string; bars?: Array<[string, number, number, number, number, number?]> }>;
}

function scaleAnchorBars(anchorBars: readonly BarRecord[], targetClose: number, tick: number): BarRecord[] {
  if (!anchorBars.length) return [];
  const lastClose = anchorBars[anchorBars.length - 1].close || 1;
  const ratio = targetClose > 0 && lastClose > 0 ? targetClose / lastClose : 1;
  return anchorBars.map((b) => {
    const o = roundTick(b.open * ratio, tick);
    const c = roundTick(b.close * ratio, tick);
    const h = roundTick(Math.max(o, c, b.high * ratio), tick);
    const l = roundTick(Math.min(o, c, b.low * ratio), tick);
    return { date: b.date, open: o, high: h, low: l, close: c, volume: Math.max(100, Math.round((b.volume || 10000) * 1.1)) };
  });
}

export async function loadSectorsStockCatalog(): Promise<ReplayPresetItem[]> {
  const [idx, cnActive] = await Promise.all([
    fetchJsonCached<SectorsIndexBrief>('./observatory/data/sectors_index.json'),
    fetchJsonCached<CnActiveBarsPayload>('./observatory/data/arena_cn_active_bars.json'),
  ]);
  const seen = new Set(ASHARE_REPLAY_PRESETS.map((p) => p.code));
  const out: ReplayPresetItem[] = [];

  if (idx?.stockPool?.length) {
    for (const s of idx.stockPool) {
      if (!s.code || seen.has(s.code)) continue;
      seen.add(s.code);
      const isEtf = /^(?:51|56|58|159)\d{3,4}$/.test(s.code);
      out.push({
        code: s.code,
        name: s.name || s.code,
        market: 'ashare',
        exchange: s.code.startsWith('6') || s.code.startsWith('5') ? 'SH' : 'SZ',
        tag: s.sig ? `观测池 · ${s.sig}` : '观测池标的',
        tick: isEtf ? 0.001 : 0.01,
        mult: 100,
        fallbackClose: s.close,
      });
    }
  }

  if (cnActive?.stockBars) {
    for (const code of Object.keys(cnActive.stockBars)) {
      if (!code || seen.has(code)) continue;
      seen.add(code);
      const nm = cnActive.stockNames?.[code] || code;
      out.push({
        code,
        name: nm,
        market: 'ashare',
        exchange: code.startsWith('6') ? 'SH' : 'SZ',
        tag: '赛场活跃股 · 本地秒开',
        tick: 0.01,
        mult: 100,
      });
    }
  }
  return out;
}

export interface LoadedBarsResult {
  bars: BarRecord[];
  name: string;
  sourceLabel: string;
  threeSystem: ThreeSystemOverlay | null;
  caveat?: string | null;
}

export async function loadReplayBars(opts: {
  symbol: string;
  market: ReplayMarket;
  period: ReplayPeriod;
  adjust: ReplayAdjust;
  tick: number;
  forceLive?: boolean;
}): Promise<LoadedBarsResult> {
  const { symbol, market, period, adjust, tick, forceLive } = opts;
  const preset = [...FUTURES_REPLAY_PRESETS, ...ASHARE_REPLAY_PRESETS].find((p) => p.code === symbol);

  if (!forceLive && period === 'daily' && market === 'ashare') {
    const idx = await fetchJsonCached<SectorsIndexBrief>('./observatory/data/sectors_index.json');
    const inShards = Boolean(
      idx?.sectors?.some((s) => s.code === symbol) || idx?.stockPool?.some((s) => s.code === symbol),
    );
    if (inShards) {
      const chunk = await fetchJsonCached<BarChunkPayload>(`./observatory/data/bars_chunks/${symbol}.json`);
      if (chunk?.bars && chunk.bars.length >= 10) {
        return {
          bars: tuplesToBars(chunk.bars),
          name: chunk.detail?.name || preset?.name || symbol,
          sourceLabel: `静态分片 bars_chunks/${symbol}`,
          threeSystem: chunk.detail
            ? {
                pLine: chunk.detail.pLine?.proj
                  ? { proj: chunk.detail.pLine.proj, exited: chunk.detail.pLine.exited, label: '对数高压线' }
                  : undefined,
                box20: chunk.detail.box20,
                keyLevels: chunk.detail.keyLevels,
              }
            : null,
        };
      }
    }

    const etfJson = await fetchJsonCached<EtfBarsPayload>('./observatory/data/arena_etf_bars.json');
    const etfTuples = etfJson?.etfBars?.[symbol];
    if (etfTuples && etfTuples.length >= 10) {
      return {
        bars: tuplesToBars(etfTuples),
        name: preset?.name || symbol,
        sourceLabel: '场内ETF快照库',
        threeSystem: null,
      };
    }

    const cnActive = await fetchJsonCached<CnActiveBarsPayload>('./observatory/data/arena_cn_active_bars.json');
    const cnTuples = cnActive?.stockBars?.[symbol];
    if (cnTuples && cnTuples.length >= 10) {
      return {
        bars: tuplesToBars(cnTuples),
        name: cnActive?.stockNames?.[symbol] || preset?.name || symbol,
        sourceLabel: 'A股活跃标的快照库',
        threeSystem: null,
      };
    }

    const mktJson = await fetchJsonCached<MarketBundlePayload>('./observatory/data/market_bundle.json');
    const idxEntry = mktJson?.indices?.[symbol];
    if (idxEntry?.bars && idxEntry.bars.length >= 10) {
      return {
        bars: tuplesToBars(idxEntry.bars),
        name: idxEntry.name || preset?.name || symbol,
        sourceLabel: '指数快照库',
        threeSystem: null,
      };
    }
  }

  const parsed = parseSymbol(symbol);
  if (parsed.ok) {
    try {
      const res = await resolveBars({
        market,
        symbol,
        secid: parsed.secid,
        sinaSymbol: (parsed as { sinaSymbol?: string; sinaCode?: string }).sinaSymbol || (parsed as { sinaCode?: string }).sinaCode || null,
        period,
        adjust: market === 'futures' ? 'none' : adjust,
        forceOnline: Boolean(forceLive),
        withSettlement: market === 'futures' && period === 'daily',
      });
      if (res && res.ok && Array.isArray(res.bars) && res.bars.length >= 10) {
        return {
          bars: res.bars as BarRecord[],
          name: (res as { name?: string }).name || (parsed as { name?: string }).name || preset?.name || symbol,
          sourceLabel: `实时行情 (${res.source})`,
          threeSystem: null,
          caveat: (res as { caveat?: string | null }).caveat || null,
        };
      }
    } catch {
      // fall through
    }
  }

  const mktJson = await fetchJsonCached<MarketBundlePayload>('./observatory/data/market_bundle.json');
  const anchorKey = market === 'futures' ? 'comm_fut' : 'sh000001';
  const anchorTuples = mktJson?.indices?.[anchorKey]?.bars || mktJson?.indices?.['sh000001']?.bars || [];
  if (anchorTuples.length >= 10) {
    const anchorBars = tuplesToBars(anchorTuples);
    const targetClose = preset?.fallbackClose || (market === 'futures' ? 3200 : 12.5);
    return {
      bars: scaleAnchorBars(anchorBars, targetClose, tick),
      name: preset?.name || symbol,
      sourceLabel: `离线基准序列 (${anchorKey}) · 点「同步行情」直连实时源`,
      threeSystem: null,
    };
  }

  return { bars: [], name: preset?.name || symbol, sourceLabel: '无可用数据源', threeSystem: null };
}

export interface BlindSessionEnhanced {
  pick: unknown;
  bars: BarRecord[];
  startIdx: number;
  endIdx: number;
  revealIdx: number;
  seed: number;
  rangeLen: number;
  label: string;
  realSymbol: string;
  realName: string;
  realStartDate: string;
  realEndDate: string;
  realBenchReturnPct: number;
  priceNormalized: boolean;
  blindTick: number;
}

export function anonymizeBlindBars(
  rawSegment: readonly BarRecord[],
  revealStartIdx: number,
  normalizePrice: boolean,
  origTick: number,
): { bars: BarRecord[]; blindTick: number } {
  if (!rawSegment.length) return { bars: [], blindTick: origTick };
  const refBar = rawSegment[Math.min(rawSegment.length - 1, Math.max(0, revealStartIdx))] || rawSegment[0];
  const ratio = normalizePrice && refBar.close > 0 ? 100 / refBar.close : 1;
  const blindTick = normalizePrice ? 0.01 : origTick;

  const dayMap = new Map<string, string>();
  let daySeq = 0;
  const out: BarRecord[] = rawSegment.map((b) => {
    const rawDate = String(b.date || '');
    const dayPart = rawDate.slice(0, 10);
    const timeSuffix = rawDate.length > 10 ? rawDate.slice(10) : '';
    let synDay = dayMap.get(dayPart);
    if (!synDay) {
      synDay = new Date(Date.UTC(2000, 0, 3) + daySeq * 86400000).toISOString().slice(0, 10);
      daySeq++;
      dayMap.set(dayPart, synDay);
    }
    const o = roundTick(b.open * ratio, blindTick);
    const c = roundTick(b.close * ratio, blindTick);
    const h = roundTick(Math.max(o, c, b.high * ratio), blindTick);
    const l = roundTick(Math.min(o, c, b.low * ratio), blindTick);
    return {
      date: `${synDay}${timeSuffix}`,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: b.volume || 0,
    };
  });

  return { bars: out, blindTick };
}

export async function buildBlindTrainingSession(opts: {
  market: ReplayMarket;
  period: ReplayPeriod;
  adjust: ReplayAdjust;
  currentSymbol: string;
  currentName: string;
  currentBars: BarRecord[];
  origTick: number;
  poolMode: 'pool' | 'current';
  normalizePrice: boolean;
  seed?: number;
}): Promise<BlindSessionEnhanced | null> {
  const seed = opts.seed ?? Date.now();
  const candidates: Array<{ code: string; name: string; bars: BarRecord[]; tick: number }> = [];

  if (opts.poolMode === 'pool') {
    if (opts.market === 'ashare' && opts.period === 'daily') {
      const [cnActive, etfJson] = await Promise.all([
        fetchJsonCached<CnActiveBarsPayload>('./observatory/data/arena_cn_active_bars.json'),
        fetchJsonCached<EtfBarsPayload>('./observatory/data/arena_etf_bars.json'),
      ]);
      if (cnActive?.stockBars) {
        for (const [code, tuples] of Object.entries(cnActive.stockBars)) {
          if (tuples && tuples.length >= 65) {
            candidates.push({
              code,
              name: cnActive.stockNames?.[code] || code,
              bars: tuplesToBars(tuples),
              tick: 0.01,
            });
          }
        }
      }
      if (etfJson?.etfBars) {
        for (const [code, tuples] of Object.entries(etfJson.etfBars)) {
          if (tuples && tuples.length >= 65) {
            const preset = ASHARE_REPLAY_PRESETS.find((p) => p.code === code);
            candidates.push({
              code,
              name: preset?.name || `ETF ${code}`,
              bars: tuplesToBars(tuples),
              tick: 0.001,
            });
          }
        }
      }
    } else if (opts.market === 'futures') {
      const randPreset =
        FUTURES_REPLAY_PRESETS[Math.floor(((seed % 997) / 997) * FUTURES_REPLAY_PRESETS.length)] || FUTURES_REPLAY_PRESETS[0];
      if (randPreset.code !== opts.currentSymbol) {
        const loaded = await loadReplayBars({
          symbol: randPreset.code,
          market: 'futures',
          period: opts.period,
          adjust: 'none',
          tick: randPreset.tick,
        });
        if (loaded.bars.length >= 60) {
          candidates.push({
            code: randPreset.code,
            name: loaded.name || randPreset.name,
            bars: loaded.bars,
            tick: randPreset.tick,
          });
        }
      }
    }
  }

  if (opts.currentBars.length >= 50 && (opts.poolMode === 'current' || candidates.length === 0)) {
    candidates.push({
      code: opts.currentSymbol,
      name: opts.currentName,
      bars: opts.currentBars,
      tick: opts.origTick,
    });
  }

  if (!candidates.length) return null;
  const minBars = Math.min(...candidates.map((c) => c.bars.length));
  const rangeLen = Math.min(120, Math.max(48, Math.floor(Math.max(minBars, 80) * 0.65)));

  const rawPicked = pickBlindSegment(
    candidates.map((c) => ({
      name: `${c.name} (${c.code})`,
      symbol: { symbol: c.code, realName: c.name, tick: c.tick },
      bars: c.bars,
    })),
    { rangeLen, seed },
  ) as {
    pick: { symbol: { symbol: string; realName: string; tick: number } };
    bars: BarRecord[];
    startIdx: number;
    endIdx: number;
    seed: number;
    rangeLen: number;
    label: string;
  } | null;

  if (!rawPicked || rawPicked.bars.length < 40) return null;
  const warmupCursor = Math.min(rawPicked.bars.length - 10, 35);
  const realStart = rawPicked.bars[warmupCursor] || rawPicked.bars[0];
  const realEnd = rawPicked.bars[rawPicked.bars.length - 1];
  const realBenchReturnPct =
    realStart && realStart.close > 0 ? ((realEnd.close - realStart.close) / realStart.close) * 100 : 0;

  const { bars: anonBars, blindTick } = anonymizeBlindBars(
    rawPicked.bars,
    warmupCursor - 1,
    opts.normalizePrice,
    rawPicked.pick.symbol.tick,
  );

  return {
    pick: rawPicked.pick,
    bars: anonBars,
    startIdx: rawPicked.startIdx,
    endIdx: rawPicked.endIdx,
    revealIdx: warmupCursor,
    seed: rawPicked.seed,
    rangeLen: rawPicked.rangeLen,
    label: `${rawPicked.label} [${String(realStart.date).slice(0, 10)} ~ ${String(realEnd.date).slice(0, 10)}]`,
    realSymbol: rawPicked.pick.symbol.symbol,
    realName: rawPicked.pick.symbol.realName,
    realStartDate: String(realStart.date).slice(0, 10),
    realEndDate: String(realEnd.date).slice(0, 10),
    realBenchReturnPct,
    priceNormalized: opts.normalizePrice,
    blindTick,
  };
}

export function computeCausalOverlays(
  visibleSlice: BarRecord[],
  totalLen: number,
  tick: number,
  flags: { vp: boolean; supertrend: boolean; pivots: boolean },
) {
  const vpOverlay =
    flags.vp && visibleSlice.length >= 10
      ? (() => {
          const vp = volumeProfile(visibleSlice.slice(-160), { bins: 36, tick });
          return vp ? { bins: vp.bins, pocPrice: vp.poc.price, vah: vp.vah, val: vp.val } : null;
        })()
      : null;

  const stOverlay =
    flags.supertrend && visibleSlice.length >= 15
      ? (() => {
          const raw = supertrend(visibleSlice, { period: 10, multiplier: 3 });
          const padded = new Array(totalLen).fill(null);
          for (let i = 0; i < raw.length; i++) {
            padded[i] = raw[i] ? { value: raw[i].value, trend: raw[i].trend as 1 | -1 } : null;
          }
          return padded;
        })()
      : null;

  const pivotsOverlay =
    flags.pivots && visibleSlice.length >= 15 ? highLowPivots(visibleSlice, { left: 5, right: 5 }).slice(0, 6) : null;

  return { vpOverlay, stOverlay, pivotsOverlay };
}

export function buildReplayReviewMarkdown(opts: {
  symbol: string;
  symbolName: string;
  market: ReplayMarket;
  period: ReplayPeriod;
  startDate: string;
  endDate: string;
  initialCapital: number;
  stats: Record<string, number>;
  strategyName?: string;
  strategyReturnPct?: number | null;
  trades: Array<{
    id: number;
    direction: string;
    entryTime: string;
    exitTime: string;
    entryPrice: number;
    exitPrice: number;
    lots: number;
    holdingBars: number;
    exitTag?: string;
    exitReason?: string;
    fee: number;
    netPnL: number;
  }>;
  journalMap: Record<string, ReplayJournalNote>;
}): string {
  const lines: string[] = [
    `# 烛台回放终端 · 复盘报告 (${opts.symbolName} ${opts.symbol})`,
    '',
    `- **市场口径**：${opts.market === 'futures' ? '期货 T+0 双向保证金' : 'A股/ETF T+1 现货'} · 周期 \`${opts.period}\``,
    `- **复盘区间**：\`${opts.startDate}\` ~ \`${opts.endDate}\``,
    `- **初始资金**：¥${Math.round(opts.initialCapital).toLocaleString()} → **期末净值**：¥${Math.round(opts.stats.currentEquity || opts.initialCapital).toLocaleString()}`,
    `- **总收益率**：${(opts.stats.returnRate || 0) >= 0 ? '+' : ''}${(opts.stats.returnRate || 0).toFixed(2)}% ｜ **最大回撤**：-${(opts.stats.maxDrawdownPercent || 0).toFixed(2)}%`,
    `- **胜率 / 笔数**：${(opts.stats.winRate || 0).toFixed(1)}% (${opts.stats.winCount || 0}胜 / ${opts.stats.lossCount || 0}负，共 ${opts.stats.totalTrades || 0} 笔)`,
    `- **盈亏比 / 期望R**：Payoff ${(opts.stats.avgProfitRatio || 0).toFixed(2)} · 盈亏因子 ${(opts.stats.profitFactor || 0).toFixed(2)} · 单笔期望 ${(opts.stats.expectancyR || 0).toFixed(2)}R`,
  ];
  if (opts.strategyName && typeof opts.strategyReturnPct === 'number') {
    lines.push(`- **同轨策略对照 (${opts.strategyName})**：${opts.strategyReturnPct >= 0 ? '+' : ''}${opts.strategyReturnPct.toFixed(2)}%`);
  }
  lines.push('', '## 逐笔成交与复盘心得', '');
  if (!opts.trades.length) {
    lines.push('> 本轮复盘暂无已平仓交易记录。');
  } else {
    lines.push('| # | 方向 | 开仓 | 平仓 | 数量 | 持仓 | 净盈亏 | 标签 | 复盘心得 |');
    lines.push('|---|------|------|------|------|------|--------|------|----------|');
    for (const t of opts.trades) {
      const note = opts.journalMap[`${opts.symbol}_${t.id}`];
      const qty = opts.market === 'futures' ? `${t.lots}手` : `${t.lots * 100}股`;
      const pnl = `${t.netPnL >= 0 ? '+' : ''}¥${Math.round(t.netPnL)}`;
      lines.push(
        `| #${t.id} | ${t.direction === 'long' ? '做多' : '做空'} | ${t.entryTime} @ ${t.entryPrice} | ${t.exitTime} @ ${t.exitPrice} | ${qty} | ${t.holdingBars}根 | ${pnl} | ${note?.tag || t.exitTag || '-'} | ${(note?.note || '-').replace(/\|/g, '｜')} |`,
      );
    }
  }
  return lines.join('\n');
}
