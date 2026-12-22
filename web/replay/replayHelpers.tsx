import type { VNode } from 'preact';
import { highLowPivots } from '../../src/analysis/pivots.js';
import { supertrend } from '../../src/analysis/supertrend.js';
import { volumeProfile } from '../../src/analysis/volumeProfile.js';
import { resolveBars } from '../../src/data/periods.js';
import { ASHARE_SPEC, resolveTradeSpec } from '../../src/markets/instrumentSpec.js';
import { roundTick } from '../../src/markets/marketRules.js';
import { parseSymbol } from '../../src/markets/symbolMeta.js';
import { tuplesToBars, type BarRecord } from '../engine/bridge/columnarBars.ts';
import type { ThreeSystemOverlay } from '../engine/chart/CandleBatcher.ts';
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
  const resolved = resolveTradeSpec(symbol);
  if (resolved.ok && resolved.spec) {
    return {
      spec: {
        ...resolved.spec,
        market,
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
  const isEtf = /^(?:51|56|58|159)\d{3,4}$/i.test(symbol);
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
  const idx = await fetchJsonCached<SectorsIndexBrief>('./observatory/data/sectors_index.json');
  if (!idx?.stockPool?.length) return [];
  const seen = new Set(ASHARE_REPLAY_PRESETS.map((p) => p.code));
  const out: ReplayPresetItem[] = [];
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

  // 1) Fast static shards for daily A-share / ETF when not forcing online sync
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

  // 2) Live multi-tier resolver (local proxy -> Eastmoney -> Tencent/Sina + 4h/weekly/monthly aggregation)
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
      // fall through to offline deterministic anchor
    }
  }

  // 3) Offline deterministic benchmark anchor so static airgapped environments never go blank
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

export function EquityCurveSvg({
  points,
  initialCapital,
}: {
  points: Array<{ date: string; equity: number }>;
  initialCapital: number;
}): VNode {
  if (!points || points.length < 2) {
    return (
      <div class="tv-card tv-muted" style={{ textAlign: 'center', padding: '24px 12px' }}>
        推进 K 线或完成首笔交易后，这里将实时绘制资金净值曲线与最大回撤阴影。
      </div>
    );
  }
  const w = 720;
  const h = 118;
  const padX = 8;
  const padY = 10;
  let minEq = initialCapital;
  let maxEq = initialCapital;
  for (const p of points) {
    if (p.equity < minEq) minEq = p.equity;
    if (p.equity > maxEq) maxEq = p.equity;
  }
  const span = Math.max(1, maxEq - minEq);
  const toX = (idx: number) => padX + (idx / Math.max(1, points.length - 1)) * (w - padX * 2);
  const toY = (eq: number) => padY + (1 - (eq - minEq) / span) * (h - padY * 2);

  const lineCoords = points.map((p, i) => `${toX(i).toFixed(1)},${toY(p.equity).toFixed(1)}`).join(' ');
  const baseY = toY(initialCapital);
  const lastEq = points[points.length - 1].equity;
  const stroke = lastEq >= initialCapital ? 'var(--tv-up)' : 'var(--tv-down)';
  const areaCoords = `${padX},${h - padY} ${lineCoords} ${toX(points.length - 1).toFixed(1)},${h - padY}`;

  return (
    <svg class="tv-equity-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <line x1={padX} y1={baseY} x2={w - padX} y2={baseY} stroke="var(--tv-border-strong)" stroke-dasharray="4 4" stroke-width="1" />
      <polygon points={areaCoords} fill={lastEq >= initialCapital ? 'var(--tv-up-bg)' : 'var(--tv-down-bg)'} />
      <polyline fill="none" stroke={stroke} stroke-width="2" points={lineCoords} />
    </svg>
  );
}
