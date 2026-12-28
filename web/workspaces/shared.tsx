import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Icon } from '../components/Icons';
import type { BarRecord } from '../engine/bridge/columnarBars';
import type { ThreeSystemOverlay } from '../engine/chart/CandleBatcher';
import type {
  ChartEngine as ChartEngineInstance,
  CrosshairSnapshot,
} from '../engine/chart/ChartEngine';
import type { RiskCorridorState } from '../engine/chart/RiskCorridor';
import {
  formatPrice,
  formatSignedPct,
  type AssetPrecisionKind,
} from '../utils/format';
import {
  buildThreeSystemOverlay,
  tupleBarsToRecords,
  type RawThreeSystemMeta,
  type RawTupleBar,
} from './chartOverlayUtils';

export {
  buildThreeSystemOverlay,
  tupleBarsToRecords,
  type RawThreeSystemMeta,
  type RawTupleBar,
};

const RAW_EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2460}-\u{2473}\u{FE0F}]/gu;

/** Strips raw emojis & circled numerals from external JSON labels so UI chrome remains 100% clinical. */
export function stripUiEmoji(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(RAW_EMOJI_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Deduplicated Lazy JSON Loader
// ---------------------------------------------------------------------------

const jsonCache = new Map<string, unknown>();
const jsonInFlight = new Map<string, Promise<unknown>>();

export function fetchLazyJson<T>(url: string): Promise<T | null> {
  if (jsonCache.has(url)) {
    return Promise.resolve(jsonCache.get(url) as T);
  }
  if (typeof fetch !== 'function') {
    return Promise.resolve(null);
  }
  let p = jsonInFlight.get(url);
  if (!p) {
    p = fetch(url, { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .then((parsed) => {
        if (parsed) jsonCache.set(url, parsed);
        jsonInFlight.delete(url);
        return parsed;
      })
      .catch(() => {
        jsonInFlight.delete(url);
        return null;
      });
    jsonInFlight.set(url, p);
  }
  return p as Promise<T | null>;
}

export function useLazyJson<T>(url: string | null): { data: T | null; loading: boolean } {
  const [data, setData] = useState<T | null>(() =>
    url && jsonCache.has(url) ? (jsonCache.get(url) as T) : null,
  );
  const [loading, setLoading] = useState<boolean>(() => Boolean(url && !jsonCache.has(url)));

  useEffect(() => {
    if (!url) {
      setData(null);
      setLoading(false);
      return;
    }
    if (jsonCache.has(url)) {
      setData(jsonCache.get(url) as T);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void fetchLazyJson<T>(url).then((res) => {
      if (active) {
        setData(res ?? null);
        setLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [url]);

  return { data, loading };
}

// ---------------------------------------------------------------------------
// Reusable 120fps 3-Layer Interactive ChartEngine Stage (Async Code-Split Chunk)
// ---------------------------------------------------------------------------

type ChartEngineModule = typeof import('../engine/chart/ChartEngine');
let cachedChartMod: ChartEngineModule | null = null;
let chartModPromise: Promise<ChartEngineModule> | null = null;

function loadChartEngineModule(): Promise<ChartEngineModule> {
  if (cachedChartMod) return Promise.resolve(cachedChartMod);
  if (!chartModPromise) {
    chartModPromise = import('../engine/chart/ChartEngine').then((m) => {
      cachedChartMod = m;
      return m;
    });
  }
  return chartModPromise;
}

export interface InteractiveKlineStageProps {
  symbol: string;
  title?: string;
  bars: readonly BarRecord[];
  theme: 'light' | 'dark';
  upDownMode: 'cn' | 'intl';
  threeSystem?: ThreeSystemOverlay | null;
  corridor?: RiskCorridorState | null;
  defaultVisibleBars?: number;
  heightPx?: number;
}

export function InteractiveKlineStage({
  symbol,
  title,
  bars,
  theme,
  upDownMode,
  threeSystem = null,
  corridor = null,
  defaultVisibleBars = 120,
  heightPx = 340,
}: InteractiveKlineStageProps): VNode {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<ChartEngineInstance | null>(null);
  const [engineReady, setEngineReady] = useState<boolean>(() => Boolean(cachedChartMod));
  const [logScale, setLogScale] = useState(true);
  const [hudText, setHudText] = useState('');

  const defaultHud = useMemo(() => {
    if (!bars.length) return '等待 K 线分片...';
    const last = bars[bars.length - 1];
    const prev = bars.length > 1 ? bars[bars.length - 2].close : last.open;
    const chgPct = prev > 0 ? ((last.close - prev) / prev) * 100 : 0;
    const chg = formatSignedPct(chgPct);
    return `${last.date}  开 ${formatPrice(last.open, symbol)}  高 ${formatPrice(last.high, symbol)}  低 ${formatPrice(last.low, symbol)}  收 ${formatPrice(last.close, symbol)} (${chg.text})`;
  }, [bars, symbol]);

  useEffect(() => {
    let active = true;
    let instance: ChartEngineInstance | null = null;

    void loadChartEngineModule().then((mod) => {
      if (!active || !hostRef.current) return;
      instance = new mod.ChartEngine({
        theme,
        upDownMode,
        logScale,
        symbol,
        layer0Options: {
          symbol,
          showMA: true,
          showMA60: true,
          threeSystem,
        },
        corridor,
        onCrosshairChange: (snap: CrosshairSnapshot | null) => {
          setHudText(snap ? mod.formatCrosshairHudText(snap, symbol) : '');
        },
      });
      instance.mount(hostRef.current);
      instance.setData(bars, {
        visibleEndIdx: bars.length,
        visibleBars: Math.min(Math.max(30, bars.length), defaultVisibleBars),
        resetScroll: true,
      });
      engineRef.current = instance;
      setEngineReady(true);
    });

    return () => {
      active = false;
      instance?.unmount();
      if (engineRef.current === instance) {
        engineRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.applyConfig({
      theme,
      upDownMode,
      logScale,
      symbol,
      layer0Options: {
        symbol,
        showMA: true,
        showMA60: true,
        threeSystem,
      },
      corridor,
    });
  }, [engineReady, theme, upDownMode, logScale, symbol, threeSystem, corridor]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setData(bars, {
      visibleEndIdx: bars.length,
      visibleBars: Math.min(Math.max(30, bars.length), defaultVisibleBars),
      resetScroll: true,
    });
    setHudText('');
  }, [engineReady, bars, symbol, defaultVisibleBars]);

  const resetViewport = () => {
    const engine = engineRef.current;
    if (!engine || !bars.length) return;
    engine.setData(bars, {
      visibleEndIdx: bars.length,
      visibleBars: Math.min(Math.max(30, bars.length), defaultVisibleBars),
      resetScroll: true,
    });
  };

  return (
    <div class="ws-chart-stage">
      <div class="ws-chart-bar">
        <div class="ws-chart-hud tabular-nums">
          {title ? <strong>{title}</strong> : null}
          <span class="mono">{hudText || defaultHud}</span>
        </div>
        <div class="ws-chart-ctrl">
          <button
            type="button"
            class={`ws-sm-btn mono ${logScale ? 'is-active' : ''}`}
            onClick={() => setLogScale((v) => !v)}
            title="切换对数/算术坐标（1.0/2.0 高压线标准为对数坐标）"
          >
            {logScale ? 'LOG' : 'LIN'}
          </button>
          <button type="button" class="ws-sm-btn" onClick={resetViewport} title="重置视口缩放">
            <Icon name="refresh" size={12} />
            <span>重置</span>
          </button>
        </div>
      </div>
      <div ref={hostRef} class="ws-chart-host" style={{ height: `${heightPx}px` }} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Formatting & Row Primitives
// ---------------------------------------------------------------------------

export function toneClass(t?: 'up' | 'down' | 'warn' | 'flat'): string {
  return t === 'up' ? 'tone-up' : t === 'down' ? 'tone-down' : t === 'warn' ? 'tone-warn' : 'tone-flat';
}

export function pillClass(tone?: string): string {
  if (!tone) return 'badge-pill';
  const t = tone.toLowerCase();
  if (t.includes('up') || t.includes('bull') || t.includes('red') || t === 'b1' || t === 'b2') {
    return 'badge-pill tone-up';
  }
  if (t.includes('down') || t.includes('bear') || t.includes('green') || t === 's') {
    return 'badge-pill tone-down';
  }
  if (t.includes('warn') || t.includes('amber') || t.includes('yellow') || t === 'pre_b') {
    return 'badge-pill tone-warn';
  }
  return 'badge-pill';
}

export function PctBadge({ value }: { value: number }): VNode {
  const f = formatSignedPct(value);
  return <span class={`badge-pill tabular-nums ${toneClass(f.dir)}`}>{f.text}</span>;
}

export function inferAShareKind(code: string): AssetPrecisionKind {
  if (/^(51|56|58|159)/.test(code)) return 'etf';
  if (/^(88|000300|000852|399)/.test(code) || code.startsWith('sh000') || code.startsWith('sz399')) return 'index';
  return 'ashare';
}

export function computeRangePct(value: number, low: number, high: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
    return 50;
  }
  return Math.max(4, Math.min(98, Math.round(((value - low) / (high - low)) * 100)));
}

/**
 * 2-tier optical instrument row:
 * - Row 1: full readable name (never truncated into ambiguous collisions) + dual-encoded ▲/▼ delta.
 * - Row 2: mono code + compact status/range on left, crisp tabular price on right.
 * - Row 3 (L2): 3px Vernier buffer gauge.
 */
export function InstrumentRow({
  selected,
  name,
  code,
  price,
  symbolOrKind,
  chgPct,
  metaLeft,
  metaRight,
  bufferPct,
  bufferTone = 'flat',
  onClick,
}: {
  selected?: boolean;
  name: string;
  code: string;
  price: number;
  symbolOrKind?: string | AssetPrecisionKind;
  chgPct: number;
  metaLeft?: string;
  metaRight?: string;
  bufferPct?: number;
  bufferTone?: 'up' | 'down' | 'warn' | 'flat';
  onClick: () => void;
}): VNode {
  const pct = formatSignedPct(chgPct);
  return (
    <button
      type="button"
      class={`data-row ws-row-btn ${selected ? 'is-selected' : ''}`}
      title={`${name} (${code})`}
      onClick={onClick}
    >
      <div class="data-row-main">
        <strong
          style={{
            fontWeight: 600,
            color: 'var(--text-display)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: 0,
            flex: '1 1 auto',
          }}
        >
          {name}
        </strong>
        <span
          class={`tabular-nums ${toneClass(pct.dir)}`}
          style={{ fontSize: '12px', fontWeight: 600, flexShrink: 0, whiteSpace: 'nowrap' }}
        >
          {pct.text}
        </span>
      </div>
      <div class="data-row-meta">
        <span
          class="mono"
          style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}
        >
          {code}
          {metaLeft ? ` · ${metaLeft}` : ''}
        </span>
        <span class="mono tabular-nums" style={{ flexShrink: 0, fontWeight: 600, color: 'var(--text-primary)' }}>
          {formatPrice(price, symbolOrKind ?? code)}
        </span>
      </div>
      {metaRight ? (
        <div class="data-row-meta l2-only">
          <span class="mono tabular-nums" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {metaRight}
          </span>
        </div>
      ) : null}
      {typeof bufferPct === 'number' && (
        <div class="stop-buffer-track l2-only" title={`区间分位 ${bufferPct}%`}>
          <div
            class={`stop-buffer-fill ${bufferTone !== 'flat' ? toneClass(bufferTone) : ''}`}
            style={{ width: `${Math.max(4, Math.min(100, bufferPct))}%` }}
          />
        </div>
      )}
    </button>
  );
}

export function SysSystemCard({
  sysLabel,
  title,
  chip,
  text,
}: {
  sysLabel: string;
  title?: string;
  chip?: string;
  text?: string;
}): VNode {
  return (
    <div class="ws-hair">
      <div class="ws-row" style={{ marginBottom: '4px' }}>
        <strong style={{ fontSize: '12px', color: 'var(--text-display)' }}>{sysLabel}</strong>
        {title && <span class={pillClass(chip)}>{stripUiEmoji(title)}</span>}
      </div>
      <div class="ws-sub">{text || '暂无该分系统判词'}</div>
    </div>
  );
}
