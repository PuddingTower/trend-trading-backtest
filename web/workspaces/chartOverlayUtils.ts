import type { BarRecord } from '../engine/bridge/columnarBars.ts';
import type { ThreeSystemOverlay } from '../engine/chart/CandleBatcher.ts';

export type RawTupleBar = [string, number, number, number, number, number?];

export function tupleBarsToRecords(tuples: readonly RawTupleBar[] | null | undefined): BarRecord[] {
  if (!tuples || tuples.length === 0) return [];
  const out: BarRecord[] = new Array(tuples.length);
  let s5 = 0;
  let s10 = 0;
  let s20 = 0;
  let s60 = 0;

  for (let i = 0; i < tuples.length; i++) {
    const row = tuples[i];
    const open = Number(row[1]) || 0;
    const high = Number(row[2]) || open;
    const low = Number(row[3]) || open;
    const close = Number(row[4]) || open;
    const volume = Number(row[5] ?? 100) || 100;

    s5 += close;
    s10 += close;
    s20 += close;
    s60 += close;
    if (i >= 5) s5 -= out[i - 5].close;
    if (i >= 10) s10 -= out[i - 10].close;
    if (i >= 20) s20 -= out[i - 20].close;
    if (i >= 60) s60 -= out[i - 60].close;

    out[i] = {
      date: String(row[0] || ''),
      open,
      high,
      low,
      close,
      volume,
      ma5: i >= 4 ? s5 / 5 : null,
      ma10: i >= 9 ? s10 / 10 : null,
      ma20: i >= 19 ? s20 / 20 : null,
      ma60: i >= 59 ? s60 / 60 : null,
    };
  }
  return out;
}

export interface RawAnchorLineMeta {
  d1?: string;
  h1?: number;
  d2?: string;
  h2?: number;
  proj?: number;
  exited?: boolean;
  label?: string;
}

export interface RawThreeSystemMeta {
  pLine?: RawAnchorLineMeta | null;
  macroLine?: RawAnchorLineMeta | null;
  box20?: readonly [number, number] | null;
  keyLevels?: ReadonlyArray<{ type?: string; price: number; label: string }> | null;
  markers?: ReadonlyArray<{ date: string; kind: 'B1' | 'B2' | 'PRE_B' | 'S'; price: number; label: string }> | null;
}

function resolveAnchorIdx(
  bars: readonly BarRecord[],
  dateToIdx: Map<string, number>,
  rawDate: string | undefined,
): number | undefined {
  if (!rawDate || bars.length === 0) return undefined;
  const target = rawDate.slice(0, 10);
  const exact = dateToIdx.get(target);
  if (exact !== undefined) return exact;
  const firstDate = bars[0].date.slice(0, 10);
  if (target < firstDate) return undefined;
  // Fallback to the nearest trading bar on or after target date when holiday/non-trading date is given
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].date.slice(0, 10) >= target) return i;
  }
  return undefined;
}

function buildAnchorLine(
  bars: readonly BarRecord[],
  dateToIdx: Map<string, number>,
  raw: RawAnchorLineMeta | null | undefined,
  defaultLabel: string,
): ThreeSystemOverlay['pLine'] | undefined {
  if (!raw) return undefined;
  const x1Idx = resolveAnchorIdx(bars, dateToIdx, raw.d1);
  const x2Idx = resolveAnchorIdx(bars, dateToIdx, raw.d2);
  let proj = raw.proj;
  if (
    proj === undefined &&
    x1Idx !== undefined &&
    x2Idx !== undefined &&
    x2Idx > x1Idx &&
    raw.h1 &&
    raw.h2
  ) {
    const slopeLog = (Math.log(raw.h2) - Math.log(raw.h1)) / (x2Idx - x1Idx);
    proj = Math.exp(Math.log(raw.h1) + slopeLog * (bars.length - 1 - x1Idx));
  }
  return {
    x1Idx,
    y1Price: raw.h1,
    x2Idx,
    y2Price: raw.h2,
    proj,
    exited: raw.exited,
    label: raw.label || defaultLabel,
  };
}

/**
 * Compacts verbose key-level labels (stripping embedded duplicate price ranges and long dates)
 * so left-aligned Canvas callouts stay tight and never collide with candles.
 */
function compactKeyLevelLabel(rawLabel: string): string {
  const cleaned = String(rawLabel || '')
    .replace(/\s+\d+(?:\.\d+)?(?:\s*[-–—~]\s*\d+(?:\.\d+)?)?$/g, '')
    .replace(/^(?:\d{1,2}\.\d{1,2}|\d{6})\s+/, '')
    .trim();
  return cleaned.length > 10 ? cleaned.slice(0, 10) : cleaned || rawLabel;
}

function keyLevelPriority(type?: string): number {
  if (type === 'gap') return 0;
  if (type === 'major_sup') return 1;
  if (type === 'res') return 2;
  if (type === 'sup') return 3;
  return 4;
}

/**
 * Deduplicates and vertically spaces price-level annotations against pLine, box20, and each other
 * so labels never collide vertically or obscure active candles.
 */
function sanitizeKeyLevels(
  bars: readonly BarRecord[],
  rawLevels: ReadonlyArray<{ type?: string; price: number; label: string }> | null | undefined,
  box20: readonly [number, number] | null | undefined,
  pLineProj: number | undefined,
): Array<{ type?: string; price: number; label: string }> | undefined {
  if (!rawLevels || rawLevels.length === 0) return undefined;
  const valid = rawLevels.filter((lv) => Number.isFinite(lv.price) && lv.price > 0);
  if (valid.length === 0) return undefined;

  // Compute recent visible price envelope (last 120 bars) for proportional vertical collision spacing
  const tail = bars.slice(-120);
  let minP = Infinity;
  let maxP = -Infinity;
  for (const b of tail) {
    if (b.low > 0 && b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
  }
  if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) {
    return valid.slice(0, 3).map((lv) => ({ ...lv, label: compactKeyLevelLabel(lv.label) }));
  }

  const logSpan = Math.max(0.05, Math.log(maxP) - Math.log(minP));
  // Reserve ~11% of plot height between left-aligned callouts (~28px on a 250px kline pane)
  const minLogGap = Math.max(0.018, logSpan * 0.11);
  // Reference levels already drawn as dedicated overlays (box20 edges / pLine projection)
  const reservedPrices: number[] = [];
  if (box20 && box20[0] > 0 && box20[1] > box20[0]) {
    reservedPrices.push(box20[0], box20[1]);
  }
  if (typeof pLineProj === 'number' && pLineProj > 0) {
    reservedPrices.push(pLineProj);
  }

  const ranked = [...valid].sort((a, b) => keyLevelPriority(a.type) - keyLevelPriority(b.type));
  const picked: Array<{ type?: string; price: number; label: string }> = [];

  for (const lv of ranked) {
    if (picked.length >= 3) break;
    // Skip levels far outside recent visible canvas range so they don't crowd top/bottom borders
    if (lv.price < minP * 0.88 || lv.price > maxP * 1.16) continue;
    const lp = Math.log(lv.price);
    // Avoid duplicating box20 / pLine labels when multiple keyLevels exist
    if (valid.length > 1 && reservedPrices.some((rp) => Math.abs(Math.log(rp) - lp) < minLogGap * 0.55)) {
      continue;
    }
    if (picked.some((p) => Math.abs(Math.log(p.price) - lp) < minLogGap)) {
      continue;
    }
    picked.push({
      type: lv.type,
      price: lv.price,
      label: compactKeyLevelLabel(lv.label),
    });
  }

  if (picked.length === 0 && valid.length === 1) {
    picked.push({
      type: valid[0].type,
      price: valid[0].price,
      label: compactKeyLevelLabel(valid[0].label),
    });
  }

  return picked.length > 0 ? picked : undefined;
}

export function buildThreeSystemOverlay(
  bars: readonly BarRecord[],
  meta: RawThreeSystemMeta | null | undefined,
): ThreeSystemOverlay | null {
  if (!meta || bars.length === 0) return null;
  const dateToIdx = new Map<string, number>();
  for (let i = 0; i < bars.length; i++) {
    dateToIdx.set(bars[i].date.slice(0, 10), i);
  }

  const pLine = buildAnchorLine(bars, dateToIdx, meta.pLine, '对数高压线');
  const macroLine = buildAnchorLine(bars, dateToIdx, meta.macroLine, '上层压力线');
  const keyLevels = sanitizeKeyLevels(bars, meta.keyLevels, meta.box20, pLine?.proj);

  const signals: Array<{ barIdx: number; price: number; kind: 'B1' | 'B2' | 'PRE_B' | 'S'; label: string }> = [];
  if (meta.markers) {
    for (const m of meta.markers) {
      const idx = dateToIdx.get(m.date.slice(0, 10)) ?? bars.length - 1;
      signals.push({
        barIdx: idx,
        price: m.price,
        kind: m.kind,
        label: m.label || m.kind,
      });
    }
  }

  return {
    pLine,
    macroLine,
    box20: meta.box20 ?? undefined,
    keyLevels,
    signals: signals.length ? signals : undefined,
  };
}
