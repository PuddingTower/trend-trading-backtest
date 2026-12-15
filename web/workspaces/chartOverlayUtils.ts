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

export interface RawThreeSystemMeta {
  pLine?: {
    d1?: string;
    h1?: number;
    d2?: string;
    h2?: number;
    proj?: number;
    exited?: boolean;
    label?: string;
  } | null;
  box20?: readonly [number, number] | null;
  keyLevels?: ReadonlyArray<{ type?: string; price: number; label: string }> | null;
  markers?: ReadonlyArray<{ date: string; kind: 'B1' | 'B2' | 'PRE_B' | 'S'; price: number; label: string }> | null;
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

  let pLine: ThreeSystemOverlay['pLine'] | undefined;
  if (meta.pLine) {
    const x1Idx = meta.pLine.d1 ? dateToIdx.get(meta.pLine.d1.slice(0, 10)) : undefined;
    const x2Idx = meta.pLine.d2 ? dateToIdx.get(meta.pLine.d2.slice(0, 10)) : undefined;
    let proj = meta.pLine.proj;
    if (
      proj === undefined &&
      x1Idx !== undefined &&
      x2Idx !== undefined &&
      x2Idx > x1Idx &&
      meta.pLine.h1 &&
      meta.pLine.h2
    ) {
      const slopeLog = (Math.log(meta.pLine.h2) - Math.log(meta.pLine.h1)) / (x2Idx - x1Idx);
      proj = Math.exp(Math.log(meta.pLine.h1) + slopeLog * (bars.length - 1 - x1Idx));
    }
    pLine = {
      x1Idx,
      y1Price: meta.pLine.h1,
      x2Idx,
      y2Price: meta.pLine.h2,
      proj,
      exited: meta.pLine.exited,
      label: meta.pLine.label || '对数高压线',
    };
  }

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
    box20: meta.box20 ?? undefined,
    keyLevels: meta.keyLevels ?? undefined,
    signals: signals.length ? signals : undefined,
  };
}
