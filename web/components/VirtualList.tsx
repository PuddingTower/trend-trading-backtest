import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { filterAndWindowRows, type VirtualWindowResult } from './virtualWindow';

export { filterAndWindowRows, type VirtualWindowResult };

export interface VirtualListProps<T> {
  items: readonly T[];
  rowHeight?: number;
  overscan?: number;
  selectedKey?: string;
  getKey: (item: T, index: number) => string;
  renderRow: (item: T, globalIndex: number) => VNode;
  emptyText?: string;
}

export function VirtualList<T>({
  items,
  rowHeight = 56,
  overscan = 6,
  selectedKey,
  getKey,
  renderRow,
  emptyText = '无匹配条目',
}: VirtualListProps<T>): VNode {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(520);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const updateHeight = () => {
      const h = el.clientHeight;
      if (h > 0) setViewportHeight(h);
    };
    updateHeight();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateHeight);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return;
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!selectedKey || !viewportRef.current) return;
    const idx = items.findIndex((it, i) => getKey(it, i) === selectedKey);
    if (idx < 0) return;
    const el = viewportRef.current;
    const itemTop = idx * rowHeight;
    const itemBottom = itemTop + rowHeight;
    if (itemTop < el.scrollTop) {
      el.scrollTop = itemTop;
      setScrollTop(itemTop);
    } else if (itemBottom > el.scrollTop + el.clientHeight && el.clientHeight > 0) {
      const nextTop = Math.max(0, itemBottom - el.clientHeight);
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
    }
  }, [selectedKey, items.length, rowHeight]);

  const win = useMemo(
    () => filterAndWindowRows(items, null, null, scrollTop, viewportHeight, rowHeight, overscan),
    [items, scrollTop, viewportHeight, rowHeight, overscan],
  );

  const onScroll = (e: Event) => {
    const target = e.currentTarget as HTMLDivElement;
    const nextTop = target.scrollTop;
    if (typeof requestAnimationFrame === 'function') {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        setScrollTop(nextTop);
      });
    } else {
      setScrollTop(nextTop);
    }
  };

  if (items.length === 0) {
    return <div class="cmd-empty">{emptyText}</div>;
  }

  return (
    <div ref={viewportRef} class="vlist-viewport" onScroll={onScroll}>
      <div class="vlist-phantom" style={{ height: `${win.totalHeight}px` }} />
      <div class="vlist-window" style={{ transform: `translate3d(0, ${win.offsetY}px, 0)` }}>
        {win.visibleRows.map((item, localIdx) => {
          const globalIdx = win.startIdx + localIdx;
          return (
            <div key={getKey(item, globalIdx)} style={{ height: `${rowHeight}px` }}>
              {renderRow(item, globalIdx)}
            </div>
          );
        })}
      </div>
    </div>
  );
}
