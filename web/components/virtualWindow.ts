export interface VirtualWindowResult<T> {
  filteredRows: T[];
  totalMatched: number;
  startIdx: number;
  endIdx: number;
  offsetY: number;
  totalHeight: number;
  visibleRows: T[];
}

/**
 * 纯无头过滤 + 排序 + 视口窗口切片管线（供 <VirtualList>、单元测试与 tools/bench_v2.js 共用实测）。
 * 即使面对 90 二级行业乃至 5,000 标的，DOM 永远仅挂载视口可见的 ~16-24 行（< 1ms）。
 */
export function filterAndWindowRows<T>(
  rows: readonly T[],
  predicate: ((item: T, index: number) => boolean) | null,
  compareFn: ((a: T, b: T) => number) | null,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = 5,
): VirtualWindowResult<T> {
  const safeRowH = Math.max(24, rowHeight | 0);
  const safeViewH = Math.max(safeRowH, viewportHeight | 0);
  const safeScroll = Math.max(0, scrollTop);

  let filtered: T[];
  if (!predicate) {
    filtered = compareFn ? rows.slice() : (rows as T[]);
  } else {
    filtered = [];
    for (let i = 0, len = rows.length; i < len; i++) {
      const item = rows[i];
      if (predicate(item, i)) {
        filtered.push(item);
      }
    }
  }

  if (compareFn && filtered.length > 1) {
    filtered.sort(compareFn);
  }

  const totalMatched = filtered.length;
  const totalHeight = totalMatched * safeRowH;
  const rawStart = Math.floor(safeScroll / safeRowH) - overscan;
  const startIdx = Math.max(0, Math.min(totalMatched, rawStart));
  const visibleCount = Math.ceil(safeViewH / safeRowH) + overscan * 2;
  const endIdx = Math.max(startIdx, Math.min(totalMatched, startIdx + visibleCount));
  const visibleRows = filtered.slice(startIdx, endIdx);

  return {
    filteredRows: filtered,
    totalMatched,
    startIdx,
    endIdx,
    offsetY: startIdx * safeRowH,
    totalHeight,
    visibleRows,
  };
}
