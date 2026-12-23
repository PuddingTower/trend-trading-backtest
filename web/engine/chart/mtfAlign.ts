export interface AlignBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export function alignHigherTimeframeBars(
  ltfBars: readonly AlignBar[],
  htfBars: readonly AlignBar[],
  cursorIdx: number,
  bucketKeyFn: (dateStr: string) => string = (d) => String(d).slice(0, 10),
): AlignBar[] {
  if (!ltfBars.length || cursorIdx < 0) return [];
  const safeCursor = Math.min(cursorIdx, ltfBars.length - 1);
  const curBucket = bucketKeyFn(ltfBars[safeCursor].date);
  const closed = htfBars.filter((b) => bucketKeyFn(b.date) < curBucket);

  let open = 0;
  let high = -Infinity;
  let low = Infinity;
  let close = 0;
  let volume = 0;
  let started = false;
  for (let i = 0; i <= safeCursor; i++) {
    const b = ltfBars[i];
    if (bucketKeyFn(b.date) !== curBucket) continue;
    if (!started) {
      open = b.open;
      started = true;
    }
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
    close = b.close;
    volume += b.volume || 0;
  }
  if (!started) return closed;
  return [...closed, { date: curBucket, open, high, low, close, volume }];
}
