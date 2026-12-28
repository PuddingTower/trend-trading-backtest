/**
 * Institutional Quantitative Analytics HiDPI Canvas2D & SVG Charts
 * (web/workspaces/workbench/AnalyticsCharts.tsx)
 *
 * Zero external chart libraries. 100% reactive to Obsidian Dark / Alabaster Light
 * & CN / INTL polarity via live CSS custom properties from web/styles/tokens.css.
 * Works cleanly in BOTH Workbench (index.html) and Replay Pro (replay.html).
 */

import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  BlockBootstrapMonteCarloResult,
  CalendarReturnsMatrixResult,
  EquityCurvePointLike,
  MonteCarloHistogramBin,
  PortfolioCombinerResult,
  RHistogramBucket,
  RollingMetricPoint,
  SensitivitySurfaceResult,
  TradeMicrostructureItem,
  UnderwaterDrawdownResult,
} from '../../types/analytics.ts';
import { formatCompactNumber } from '../../utils/format.ts';

export interface ResolvedChartTokens {
  bgSurface: string;
  bgPanel: string;
  bgWell: string;
  borderHair: string;
  borderStrong: string;
  textDisplay: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  warn: string;
  live: string;
  veto: string;
  up: string;
  down: string;
  series: [string, string, string, string, string, string];
  uwLine: string;
  uwFillTop: string;
  uwFillBot: string;
  mcOuter: string;
  mcInner: string;
  mcMedian: string;
  mcActual: string;
  fontMono: string;
}

function readVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const val = styles?.getPropertyValue(name)?.trim();
  return val || fallback;
}

export function resolveLiveTokens(): ResolvedChartTokens {
  const s =
    typeof window !== 'undefined' && typeof document !== 'undefined'
      ? window.getComputedStyle(document.documentElement)
      : null;
  return {
    bgSurface: readVar(s, '--bg-surface', '#101217'),
    bgPanel: readVar(s, '--bg-panel', '#161921'),
    bgWell: readVar(s, '--bg-well', '#050608'),
    borderHair: readVar(s, '--border-hair', 'rgba(255,255,255,0.08)'),
    borderStrong: readVar(s, '--border-strong', 'rgba(255,255,255,0.16)'),
    textDisplay: readVar(s, '--text-display', '#F7F8FA'),
    textPrimary: readVar(s, '--text-primary', '#E3E6EC'),
    textSecondary: readVar(s, '--text-secondary', '#969EAE'),
    textMuted: readVar(s, '--text-muted', '#636B7A'),
    accent: readVar(s, '--accent', '#2F81F7'),
    warn: readVar(s, '--warn', '#E5930B'),
    live: readVar(s, '--live', '#1FB87A'),
    veto: readVar(s, '--veto', '#E5484D'),
    up: readVar(s, '--up', '#F04E54'),
    down: readVar(s, '--down', '#18B87A'),
    series: [
      readVar(s, '--series-1', '#2F81F7'),
      readVar(s, '--series-2', '#E5930B'),
      readVar(s, '--series-3', '#06B6D4'),
      readVar(s, '--series-4', '#F04E54'),
      readVar(s, '--series-5', '#18B87A'),
      readVar(s, '--series-6', '#94A3B8'),
    ],
    uwLine: readVar(s, '--uw-line', '#E5484D'),
    uwFillTop: readVar(s, '--uw-fill-top', 'rgba(229,72,77,0.24)'),
    uwFillBot: readVar(s, '--uw-fill-bot', 'rgba(229,72,77,0.02)'),
    mcOuter: readVar(s, '--mc-outer', 'rgba(47,129,247,0.08)'),
    mcInner: readVar(s, '--mc-inner', 'rgba(47,129,247,0.19)'),
    mcMedian: readVar(s, '--mc-median', '#2F81F7'),
    mcActual: readVar(s, '--mc-actual', '#E5930B'),
    fontMono: readVar(s, '--font-mono', 'ui-monospace, Menlo, Consolas, monospace'),
  };
}

function prepareHiDpiCanvas(canvas: HTMLCanvasElement): {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
} | null {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(120, Math.floor(rect.width));
  const h = Math.max(48, Math.floor(rect.height));
  const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function useResizeTick(ref: { current: HTMLElement | null }): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setTick((t) => t + 1));
    });
    ro.observe(el);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [ref]);
  return tick;
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
  const pct = v * 100;
  return `${pct > 0.0005 ? '+' : ''}${pct.toFixed(digits)}%`;
}

function fmtShortDate(d: string, maskDates?: boolean, idx?: number): string {
  if (maskDates) return `T+${(idx ?? 0) + 1}`;
  return String(d || '').slice(0, 10);
}

/* ============================================================================
 * 1. Dual-Pane Synchronized Equity + Benchmark + Underwater Drawdown Canvas
 * ============================================================================ */

export function EquityUnderwaterCanvas({
  equityCurve,
  underwater,
  manualCurve,
  benchmarkCurve,
  capital,
  theme,
  upDownMode,
  maskDates = false,
  compact = false,
}: {
  equityCurve: readonly EquityCurvePointLike[];
  underwater: UnderwaterDrawdownResult;
  manualCurve?: readonly EquityCurvePointLike[] | null;
  benchmarkCurve?: readonly { date: string; close: number }[] | null;
  capital: number;
  theme: 'dark' | 'light';
  upDownMode: 'cn' | 'intl';
  maskDates?: boolean;
  compact?: boolean;
}): VNode {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const eqCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const uwCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const resizeTick = useResizeTick(wrapRef);

  const aligned = useMemo(() => {
    const n = equityCurve.length;
    if (n < 2) return null;
    const dates = equityCurve.map((p) => String(p.date || ''));
    const eq = equityCurve.map((p) => Number(p.equity) || capital);
    const dd =
      underwater.usable && underwater.series.length === n
        ? underwater.series.map((p) => p.drawdownPct * 100)
        : (() => {
            let pk = eq[0] || capital;
            return eq.map((v) => {
              if (v > pk) pk = v;
              return pk > 0 ? ((v - pk) / pk) * 100 : 0;
            });
          })();

    let bench: number[] | null = null;
    if (benchmarkCurve && benchmarkCurve.length >= 2) {
      const b0 = benchmarkCurve[0].close || 1;
      bench = dates.map((_, i) => {
        const b = benchmarkCurve[Math.min(i, benchmarkCurve.length - 1)];
        return capital * ((b?.close || b0) / b0);
      });
    }

    let manual: number[] | null = null;
    if (manualCurve && manualCurve.length >= 2) {
      const hasMove = manualCurve.some((p) => Math.abs((p.equity || capital) - capital) > 1e-3);
      if (hasMove) {
        manual = dates.map((_, i) => {
          const m = manualCurve[Math.min(i, manualCurve.length - 1)];
          return Number(m?.equity) || capital;
        });
      }
    }
    return { n, dates, eq, dd, bench, manual };
  }, [equityCurve, underwater, manualCurve, benchmarkCurve, capital]);

  useEffect(() => {
    if (!aligned) return;
    const eqCanvas = eqCanvasRef.current;
    const uwCanvas = uwCanvasRef.current;
    if (!eqCanvas || !uwCanvas) return;

    const tk = resolveLiveTokens();
    const padL = 10;
    const padR = 58;

    // --- Upper pane: Equity + Benchmark + Manual ---
    const eqPrep = prepareHiDpiCanvas(eqCanvas);
    if (eqPrep) {
      const { ctx, w, h } = eqPrep;
      const padT = 10;
      const padB = 18;
      const plotW = Math.max(10, w - padL - padR);
      const plotH = Math.max(10, h - padT - padB);

      ctx.fillStyle = tk.bgSurface;
      ctx.fillRect(0, 0, w, h);

      let minV = capital;
      let maxV = capital;
      for (let i = 0; i < aligned.n; i++) {
        if (aligned.eq[i] < minV) minV = aligned.eq[i];
        if (aligned.eq[i] > maxV) maxV = aligned.eq[i];
        if (aligned.bench) {
          if (aligned.bench[i] < minV) minV = aligned.bench[i];
          if (aligned.bench[i] > maxV) maxV = aligned.bench[i];
        }
        if (aligned.manual) {
          if (aligned.manual[i] < minV) minV = aligned.manual[i];
          if (aligned.manual[i] > maxV) maxV = aligned.manual[i];
        }
      }
      const padSpan = Math.max(capital * 0.01, (maxV - minV) * 0.08);
      minV -= padSpan;
      maxV += padSpan;
      const span = Math.max(1, maxV - minV);
      const toX = (i: number) => padL + (i / Math.max(1, aligned.n - 1)) * plotW;
      const toY = (v: number) => padT + (1 - (v - minV) / span) * plotH;

      // Grid lines & right Y-axis labels
      ctx.font = `10px ${tk.fontMono}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (let g = 0; g <= 3; g++) {
        const y = padT + (g / 3) * plotH;
        const val = maxV - (g / 3) * span;
        ctx.strokeStyle = tk.borderHair;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(w - padR, y);
        ctx.stroke();

        ctx.fillStyle = tk.textMuted;
        const retPct = ((val - capital) / Math.max(1, capital)) * 100;
        ctx.fillText(`${retPct >= 0 ? '+' : ''}${retPct.toFixed(1)}%`, w - padR + 5, y);
      }

      // Baseline capital dashed
      const baseY = toY(capital);
      ctx.save();
      ctx.strokeStyle = tk.borderStrong;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(padL, baseY);
      ctx.lineTo(w - padR, baseY);
      ctx.stroke();
      ctx.restore();

      // Benchmark line
      if (aligned.bench) {
        ctx.save();
        ctx.strokeStyle = tk.series[5];
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        for (let i = 0; i < aligned.n; i++) {
          const x = toX(i);
          const y = toY(aligned.bench[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Manual replay line
      if (aligned.manual) {
        ctx.strokeStyle = tk.series[1];
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        for (let i = 0; i < aligned.n; i++) {
          const x = toX(i);
          const y = toY(aligned.manual[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }

      // Primary equity area + stroke
      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      grad.addColorStop(0, tk.mcInner);
      grad.addColorStop(1, 'rgba(47,129,247,0.0)');
      ctx.beginPath();
      ctx.moveTo(toX(0), padT + plotH);
      for (let i = 0; i < aligned.n; i++) ctx.lineTo(toX(i), toY(aligned.eq[i]));
      ctx.lineTo(toX(aligned.n - 1), padT + plotH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.strokeStyle = tk.series[0];
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < aligned.n; i++) {
        const x = toX(i);
        const y = toY(aligned.eq[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Hover crosshair
      if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < aligned.n) {
        const hx = toX(hoverIdx);
        const hy = toY(aligned.eq[hoverIdx]);
        ctx.save();
        ctx.strokeStyle = tk.textSecondary;
        ctx.setLineDash([2, 2]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hx, padT);
        ctx.lineTo(hx, padT + plotH);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = tk.series[0];
        ctx.beginPath();
        ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }

      // X-axis edge dates
      ctx.fillStyle = tk.textMuted;
      ctx.textBaseline = 'bottom';
      ctx.textAlign = 'left';
      ctx.fillText(fmtShortDate(aligned.dates[0], maskDates, 0), padL, h - 2);
      ctx.textAlign = 'right';
      ctx.fillText(
        fmtShortDate(aligned.dates[aligned.n - 1], maskDates, aligned.n - 1),
        w - padR,
        h - 2,
      );
    }

    // --- Lower pane: Underwater Drawdown ---
    const uwPrep = prepareHiDpiCanvas(uwCanvas);
    if (uwPrep) {
      const { ctx, w, h } = uwPrep;
      const padT = 8;
      const padB = 10;
      const plotW = Math.max(10, w - padL - padR);
      const plotH = Math.max(10, h - padT - padB);

      ctx.fillStyle = tk.bgSurface;
      ctx.fillRect(0, 0, w, h);

      let minDd = -2;
      for (const v of aligned.dd) if (v < minDd) minDd = v;
      minDd = minDd * 1.12;
      const toX = (i: number) => padL + (i / Math.max(1, aligned.n - 1)) * plotW;
      const toY = (ddPct: number) => padT + (ddPct / minDd) * plotH;

      // Zero top hairline & mid line
      ctx.strokeStyle = tk.borderHair;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, padT);
      ctx.lineTo(w - padR, padT);
      ctx.moveTo(padL, padT + plotH * 0.5);
      ctx.lineTo(w - padR, padT + plotH * 0.5);
      ctx.stroke();

      // Fill underwater area
      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      grad.addColorStop(0, tk.uwFillTop);
      grad.addColorStop(1, tk.uwFillBot);
      ctx.beginPath();
      ctx.moveTo(toX(0), padT);
      for (let i = 0; i < aligned.n; i++) ctx.lineTo(toX(i), toY(aligned.dd[i]));
      ctx.lineTo(toX(aligned.n - 1), padT);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // Underwater stroke
      ctx.strokeStyle = tk.uwLine;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let i = 0; i < aligned.n; i++) {
        const x = toX(i);
        const y = toY(aligned.dd[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Right axis labels
      ctx.font = `10px ${tk.fontMono}`;
      ctx.fillStyle = tk.textMuted;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('0.0%', w - padR + 5, padT + 2);
      ctx.fillStyle = tk.uwLine;
      ctx.fillText(`${minDd.toFixed(1)}%`, w - padR + 5, padT + plotH - 2);

      if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < aligned.n) {
        const hx = toX(hoverIdx);
        ctx.save();
        ctx.strokeStyle = tk.textSecondary;
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(hx, padT);
        ctx.lineTo(hx, padT + plotH);
        ctx.stroke();
        ctx.restore();
      }
    }
  }, [aligned, capital, theme, upDownMode, hoverIdx, resizeTick, maskDates]);

  if (!aligned) {
    return (
      <div class="an-canvas-card" style={{ padding: '18px', textAlign: 'center', color: 'var(--text-muted)' }}>
        样本 K 线不足，暂无法绘制净值与水下回撤双联画布。
      </div>
    );
  }

  const activeIdx = hoverIdx !== null ? Math.max(0, Math.min(aligned.n - 1, hoverIdx)) : aligned.n - 1;
  const activeEq = aligned.eq[activeIdx];
  const activeRet = ((activeEq - capital) / Math.max(1, capital)) * 100;
  const activeDd = aligned.dd[activeIdx];
  const activeBench = aligned.bench
    ? ((aligned.bench[activeIdx] - capital) / Math.max(1, capital)) * 100
    : null;
  const activeManual = aligned.manual
    ? ((aligned.manual[activeIdx] - capital) / Math.max(1, capital)) * 100
    : null;

  const onMove = (e: PointerEvent) => {
    const el = e.currentTarget as HTMLCanvasElement;
    const rect = el.getBoundingClientRect();
    const plotW = Math.max(10, rect.width - 68);
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - 10) / plotW));
    setHoverIdx(Math.round(ratio * (aligned.n - 1)));
  };

  return (
    <div
      ref={wrapRef}
      class="an-canvas-dual"
      style={{
        display: 'flex',
        flexDirection: 'column',
        border: '1px solid var(--border-hair)',
        background: 'var(--bg-surface)',
      }}
    >
      <div
        class="an-legend tabular-nums"
        style={{
          padding: '6px 10px',
          borderBottom: '1px solid var(--border-hair)',
          background: 'var(--bg-panel)',
          display: 'flex',
          flexWrap: 'wrap',
          gap: '6px 14px',
          fontSize: '11px',
        }}
      >
        <span class="mono" style={{ color: 'var(--text-muted)' }}>
          {fmtShortDate(aligned.dates[activeIdx], maskDates, activeIdx)}
        </span>
        <span class="an-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <span class="an-legend-swatch" style={{ width: '10px', height: '2px', background: 'var(--series-1)' }} />
          <span>
            净值 <b style={{ color: 'var(--text-display)' }}>¥{formatCompactNumber(activeEq, 0)}</b>{' '}
            <b class={activeRet >= 0 ? 'tone-up' : 'tone-down'}>
              ({activeRet >= 0 ? '▲+' : '▼'}{activeRet.toFixed(2)}%)
            </b>
          </span>
        </span>
        {activeManual !== null && (
          <span class="an-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <span class="an-legend-swatch" style={{ width: '10px', height: '2px', background: 'var(--series-2)' }} />
            <span>
              手动 <b class={activeManual >= 0 ? 'tone-up' : 'tone-down'}>{activeManual >= 0 ? '+' : ''}{activeManual.toFixed(2)}%</b>
            </span>
          </span>
        )}
        {activeBench !== null && (
          <span class="an-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <span class="an-legend-swatch" style={{ width: '10px', height: '2px', background: 'var(--series-6)' }} />
            <span>
              基准 <b>{activeBench >= 0 ? '+' : ''}{activeBench.toFixed(2)}%</b>
            </span>
          </span>
        )}
        <span class="an-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <span class="an-legend-swatch" style={{ width: '10px', height: '2px', background: 'var(--uw-line)' }} />
          <span>
            回撤深度 <b class="tone-veto">{activeDd.toFixed(2)}%</b>
          </span>
        </span>
      </div>
      <canvas
        ref={eqCanvasRef}
        class="an-canvas-equity"
        style={{ width: '100%', height: compact ? '132px' : '170px', display: 'block', cursor: 'crosshair' }}
        onPointerMove={onMove}
        onPointerLeave={() => setHoverIdx(null)}
      />
      <canvas
        ref={uwCanvasRef}
        class="an-canvas-underwater"
        style={{
          width: '100%',
          height: compact ? '64px' : '82px',
          display: 'block',
          borderTop: '1px solid var(--border-hair)',
          cursor: 'crosshair',
        }}
        onPointerMove={onMove}
        onPointerLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}

/* ============================================================================
 * 2. Calendar Monthly & Annual Returns Heatmap Matrix
 * ============================================================================ */

function hmCellMeta(v: number | null): { cls: string; bg: string; color: string } {
  if (v === null || !Number.isFinite(v) || Math.abs(v) < 1e-6) {
    return { cls: 'an-hm-zero', bg: 'var(--hm-zero)', color: 'var(--text-muted)' };
  }
  if (v >= 0.05) return { cls: 'an-hm-pos-hi', bg: 'var(--hm-pos-hi)', color: 'var(--text-display)' };
  if (v > 0) return { cls: 'an-hm-pos-lo', bg: 'var(--hm-pos-lo)', color: 'var(--up)' };
  if (v <= -0.05) return { cls: 'an-hm-neg-hi', bg: 'var(--hm-neg-hi)', color: 'var(--text-display)' };
  return { cls: 'an-hm-neg-lo', bg: 'var(--hm-neg-lo)', color: 'var(--down)' };
}

export function MonthlyReturnsHeatmap({
  calendar,
}: {
  calendar: CalendarReturnsMatrixResult;
}): VNode {
  if (!calendar.usable || calendar.rows.length === 0) {
    return (
      <div class="an-canvas-card" style={{ padding: '16px', color: 'var(--text-muted)' }}>
        {calendar.note || '当前区间长度不足以构建月度日历收益矩阵。'}
      </div>
    );
  }
  const s = calendar.summary;

  return (
    <div class="an-panel" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div
        class="an-kpi-strip tabular-nums"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))',
          border: '1px solid var(--border-hair)',
          background: 'var(--bg-panel)',
        }}
      >
        <div class="an-kpi-cell" style={{ padding: '7px 10px', borderRight: '1px solid var(--border-hair)' }}>
          <div class="an-kpi-label type-engraved">月度胜率</div>
          <div class="an-kpi-value type-kpi">{(s.winMonthRate * 100).toFixed(1)}%</div>
          <div class="an-kpi-sub mono">{s.winMonths} 涨 / {s.loseMonths} 跌</div>
        </div>
        <div class="an-kpi-cell" style={{ padding: '7px 10px', borderRight: '1px solid var(--border-hair)' }}>
          <div class="an-kpi-label type-engraved">年化 CAGR</div>
          <div class={`an-kpi-value type-kpi ${(s.cagr ?? 0) >= 0 ? 'tone-up' : 'tone-down'}`}>
            {fmtPct(s.cagr, 2)}
          </div>
          <div class="an-kpi-sub mono">月均 {fmtPct(s.avgMonthlyReturn, 2)}</div>
        </div>
        <div class="an-kpi-cell" style={{ padding: '7px 10px', borderRight: '1px solid var(--border-hair)' }}>
          <div class="an-kpi-label type-engraved">最佳单月</div>
          <div class="an-kpi-value type-kpi tone-up">{s.bestMonth ? fmtPct(s.bestMonth.value, 2) : '--'}</div>
          <div class="an-kpi-sub mono">
            {s.bestMonth ? `${s.bestMonth.year}-${String(s.bestMonth.month).padStart(2, '0')}` : '--'}
          </div>
        </div>
        <div class="an-kpi-cell" style={{ padding: '7px 10px', borderRight: '1px solid var(--border-hair)' }}>
          <div class="an-kpi-label type-engraved">最差单月</div>
          <div class="an-kpi-value type-kpi tone-down">{s.worstMonth ? fmtPct(s.worstMonth.value, 2) : '--'}</div>
          <div class="an-kpi-sub mono">
            {s.worstMonth ? `${s.worstMonth.year}-${String(s.worstMonth.month).padStart(2, '0')}` : '--'}
          </div>
        </div>
        {calendar.hasBenchmark && (
          <div class="an-kpi-cell" style={{ padding: '7px 10px' }}>
            <div class="an-kpi-label type-engraved">累计超额 Alpha</div>
            <div class={`an-kpi-value type-kpi ${(s.totalAlpha ?? 0) >= 0 ? 'tone-up' : 'tone-down'}`}>
              {fmtPct(s.totalAlpha, 2)}
            </div>
            <div class="an-kpi-sub mono">年化 {fmtPct(s.annualizedAlpha, 2)}</div>
          </div>
        )}
      </div>

      <div class="an-heatmap-wrap" style={{ width: '100%', overflowX: 'auto', border: '1px solid var(--border-hair)' }}>
        <table
          class="an-heatmap-table tabular-nums"
          style={{ width: '100%', borderCollapse: 'collapse', fontFamily: 'var(--font-mono)', fontSize: '11px' }}
        >
          <thead>
            <tr>
              <th style={{ padding: '5px 6px', textAlign: 'left', background: 'var(--bg-panel)', color: 'var(--text-muted)' }}>年份</th>
              {calendar.months.map((m) => (
                <th key={m} style={{ padding: '5px 6px', textAlign: 'right', background: 'var(--bg-panel)', color: 'var(--text-muted)' }}>{m}</th>
              ))}
              {['Q1', 'Q2', 'Q3', 'Q4'].map((q) => (
                <th key={q} style={{ padding: '5px 6px', textAlign: 'right', background: 'var(--bg-panel)', color: 'var(--text-muted)' }}>{q}</th>
              ))}
              <th style={{ padding: '5px 6px', textAlign: 'right', background: 'var(--bg-panel)', color: 'var(--text-display)' }}>YTD</th>
              {calendar.hasBenchmark && (
                <th style={{ padding: '5px 6px', textAlign: 'right', background: 'var(--bg-panel)', color: 'var(--accent)' }}>Alpha</th>
              )}
            </tr>
          </thead>
          <tbody>
            {calendar.rows.map((row) => {
              const ytdMeta = hmCellMeta(row.ytd);
              return (
                <tr key={row.year}>
                  <td style={{ padding: '5px 6px', fontWeight: 600, borderBottom: '1px solid var(--border-hair)' }}>{row.year}</td>
                  {row.months.map((val, idx) => {
                    const meta = hmCellMeta(val);
                    return (
                      <td
                        key={`${row.year}_m${idx}`}
                        class={`an-hm-cell ${meta.cls}`}
                        style={{
                          padding: '5px 6px',
                          textAlign: 'right',
                          background: meta.bg,
                          color: meta.color,
                          borderBottom: '1px solid var(--border-hair)',
                          borderRight: '1px solid var(--border-hair)',
                        }}
                      >
                        {val === null ? '--' : `${val > 0 ? '+' : ''}${(val * 100).toFixed(1)}%`}
                      </td>
                    );
                  })}
                  {row.quarters.map((qv, qIdx) => (
                    <td
                      key={`${row.year}_q${qIdx}`}
                      class="an-hm-cell"
                      style={{
                        padding: '5px 6px',
                        textAlign: 'right',
                        color: qv === null ? 'var(--text-muted)' : qv >= 0 ? 'var(--up)' : 'var(--down)',
                        borderBottom: '1px solid var(--border-hair)',
                        borderRight: '1px solid var(--border-hair)',
                      }}
                    >
                      {qv === null ? '--' : `${qv > 0 ? '+' : ''}${(qv * 100).toFixed(1)}%`}
                    </td>
                  ))}
                  <td
                    class={`an-hm-cell an-hm-ytd ${ytdMeta.cls}`}
                    style={{
                      padding: '5px 6px',
                      textAlign: 'right',
                      fontWeight: 700,
                      background: ytdMeta.bg,
                      color: ytdMeta.color,
                      borderBottom: '1px solid var(--border-hair)',
                      borderLeft: '1px solid var(--border-strong)',
                    }}
                  >
                    {row.ytd === null ? '--' : `${row.ytd > 0 ? '+' : ''}${(row.ytd * 100).toFixed(1)}%`}
                  </td>
                  {calendar.hasBenchmark && (
                    <td
                      class="an-hm-cell an-hm-alpha"
                      style={{
                        padding: '5px 6px',
                        textAlign: 'right',
                        color: row.alpha === null ? 'var(--text-muted)' : row.alpha >= 0 ? 'var(--accent)' : 'var(--down)',
                        fontWeight: 600,
                        borderBottom: '1px solid var(--border-hair)',
                      }}
                    >
                      {row.alpha === null ? '--' : `${row.alpha > 0 ? '+' : ''}${(row.alpha * 100).toFixed(1)}%`}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ============================================================================
 * 3. MAE% vs MFE% Interactive Scatter Plot & R-Multiple Distribution Histogram
 * ============================================================================ */

export function MaeMfeScatterCanvas({
  trades,
  theme,
  upDownMode,
  onSelectTrade,
  maskDates = false,
}: {
  trades: readonly TradeMicrostructureItem[];
  theme: 'dark' | 'light';
  upDownMode: 'cn' | 'intl';
  onSelectTrade?: (t: TradeMicrostructureItem) => void;
  maskDates?: boolean;
}): VNode {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hovered, setHovered] = useState<{ item: TradeMicrostructureItem; x: number; y: number } | null>(null);
  const ptsRef = useRef<Array<{ item: TradeMicrostructureItem; cx: number; cy: number; r: number }>>([]);
  const resizeTick = useResizeTick(hostRef);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !trades.length) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const tk = resolveLiveTokens();

    const padL = 42;
    const padR = 14;
    const padT = 14;
    const padB = 26;
    const plotW = Math.max(20, w - padL - padR);
    const plotH = Math.max(20, h - padT - padB);

    ctx.fillStyle = tk.bgSurface;
    ctx.fillRect(0, 0, w, h);

    let maxMae = 0.02;
    let maxMfe = 0.02;
    for (const t of trades) {
      if (t.maePct > maxMae) maxMae = t.maePct;
      if (t.mfePct > maxMfe) maxMfe = t.mfePct;
    }
    maxMae *= 1.15;
    maxMfe *= 1.15;

    const toX = (mae: number) => padL + (mae / maxMae) * plotW;
    const toY = (mfe: number) => padT + (1 - mfe / maxMfe) * plotH;

    // Grid & axes
    ctx.font = `10px ${tk.fontMono}`;
    for (let g = 0; g <= 4; g++) {
      const y = padT + (g / 4) * plotH;
      const x = padL + (g / 4) * plotW;
      ctx.strokeStyle = tk.borderHair;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();

      ctx.fillStyle = tk.textMuted;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${((1 - g / 4) * maxMfe * 100).toFixed(1)}%`, padL - 5, y);

      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`${((g / 4) * maxMae * 100).toFixed(1)}%`, x, padT + plotH + 4);
    }

    // 45° MFE = MAE Edge Ratio 1.0 reference line
    const diagMax = Math.min(maxMae, maxMfe);
    ctx.save();
    ctx.strokeStyle = tk.borderStrong;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(toX(0), toY(0));
    ctx.lineTo(toX(diagMax), toY(diagMax));
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = tk.textMuted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('MFE% (纵) vs MAE% (横) · 虚线 Edge=1.0', padL + 6, padT + 2);

    // Draw points
    const pts: Array<{ item: TradeMicrostructureItem; cx: number; cy: number; r: number }> = [];
    for (const item of trades) {
      const cx = toX(item.maePct);
      const cy = toY(item.mfePct);
      const r = Math.max(3.5, Math.min(8, 3.5 + Math.abs(item.rMultiple || 0) * 1.1));
      pts.push({ item, cx, cy, r });
      const isWin = item.netPnL >= 0;
      const isHov = hovered?.item.id === item.id;
      ctx.beginPath();
      ctx.arc(cx, cy, isHov ? r + 2 : r, 0, Math.PI * 2);
      ctx.fillStyle = isWin ? tk.up : tk.down;
      ctx.globalAlpha = isHov ? 1 : 0.76;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (isHov) {
        ctx.strokeStyle = tk.textDisplay;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
    ptsRef.current = pts;
  }, [trades, theme, upDownMode, hovered, resizeTick]);

  if (!trades.length) {
    return (
      <div class="an-canvas-card" style={{ padding: '18px', color: 'var(--text-muted)', textAlign: 'center' }}>
        暂无已平仓成交样本，完成回测或手动交易后展示 MAE / MFE 散点微结构。
      </div>
    );
  }

  const hitNearest = (e: MouseEvent) => {
    const el = e.currentTarget as HTMLCanvasElement;
    const rect = el.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let best: { item: TradeMicrostructureItem; x: number; y: number } | null = null;
    let bestDist = 18;
    for (const p of ptsRef.current) {
      const d = Math.hypot(p.cx - mx, p.cy - my);
      if (d < bestDist) {
        bestDist = d;
        best = { item: p.item, x: p.cx, y: p.cy };
      }
    }
    return best;
  };

  return (
    <div ref={hostRef} class="an-canvas-card" style={{ position: 'relative', border: '1px solid var(--border-hair)', background: 'var(--bg-surface)', padding: '6px' }}>
      <canvas
        ref={canvasRef}
        class="an-canvas-host"
        style={{ width: '100%', height: '200px', display: 'block', cursor: 'crosshair' }}
        onPointerMove={(e) => setHovered(hitNearest(e))}
        onPointerLeave={() => setHovered(null)}
        onClick={(e) => {
          const hit = hitNearest(e);
          if (hit && onSelectTrade) onSelectTrade(hit.item);
        }}
      />
      {hovered && (
        <div
          class="an-tooltip"
          style={{
            position: 'absolute',
            left: `${Math.min(hovered.x + 12, 240)}px`,
            top: `${Math.max(8, hovered.y - 44)}px`,
            pointerEvents: 'none',
            padding: '5px 8px',
            borderRadius: '4px',
            border: '1px solid var(--border-strong)',
            background: 'var(--glass-bg)',
            fontSize: '11px',
            fontFamily: 'var(--font-mono)',
            zIndex: 10,
          }}
        >
          <div>
            #{hovered.item.id} {hovered.item.dir === 'long' ? '多' : '空'} ·{' '}
            {fmtShortDate(hovered.item.entryDate, maskDates, hovered.item.entryIdx ?? 0)}
          </div>
          <div>
            MAE {(hovered.item.maePct * 100).toFixed(2)}% · MFE {(hovered.item.mfePct * 100).toFixed(2)}% ·{' '}
            {hovered.item.rMultiple >= 0 ? '+' : ''}{hovered.item.rMultiple.toFixed(2)}R
          </div>
          <div class={hovered.item.netPnL >= 0 ? 'tone-up' : 'tone-down'}>
            净盈亏 {hovered.item.netPnL >= 0 ? '+' : ''}¥{formatCompactNumber(hovered.item.netPnL, 0)}
          </div>
        </div>
      )}
    </div>
  );
}

export function RMultipleHistogramSvg({
  buckets,
  expectancyR,
}: {
  buckets: readonly RHistogramBucket[];
  expectancyR: number;
}): VNode {
  if (!buckets.length) {
    return (
      <div class="an-canvas-card" style={{ padding: '18px', color: 'var(--text-muted)', textAlign: 'center' }}>
        暂无 R 倍数分布样本。
      </div>
    );
  }
  const w = 420;
  const h = 196;
  const padL = 26;
  const padR = 10;
  const padT = 22;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxCount = Math.max(1, ...buckets.map((b) => b.count));
  const bw = plotW / Math.max(1, buckets.length);

  return (
    <div class="an-canvas-card" style={{ border: '1px solid var(--border-hair)', background: 'var(--bg-surface)', padding: '6px' }}>
      <svg class="an-svg-host" viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: '200px', display: 'block' }}>
        <text x={padL} y={13} fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">
          R 倍数分布直方图 · 期望 {expectancyR >= 0 ? '+' : ''}{expectancyR.toFixed(2)}R
        </text>
        <line x1={padL} y1={padT + plotH} x2={w - padR} y2={padT + plotH} stroke="var(--border-strong)" stroke-width="1" />
        {buckets.map((b, i) => {
          const bh = (b.count / maxCount) * plotH;
          const x = padL + i * bw + Math.max(2, bw * 0.14);
          const barW = Math.max(6, bw * 0.72);
          const y = padT + plotH - bh;
          const isPos = (b.minR ?? 0) >= 0;
          return (
            <g key={b.label}>
              <rect
                x={x}
                y={y}
                width={barW}
                height={Math.max(1, bh)}
                fill={isPos ? 'var(--up)' : 'var(--down)'}
                fill-opacity="0.78"
                rx="1"
              />
              {b.count > 0 && (
                <text
                  x={x + barW / 2}
                  y={Math.max(padT + 9, y - 3)}
                  text-anchor="middle"
                  fill="var(--text-secondary)"
                  font-size="9.5"
                  font-family="var(--font-mono)"
                >
                  {b.count}
                </text>
              )}
              <text
                x={x + barW / 2}
                y={padT + plotH + 14}
                text-anchor="middle"
                fill="var(--text-muted)"
                font-size="8.5"
                font-family="var(--font-mono)"
              >
                {b.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/* ============================================================================
 * 4. 500-Path Deterministic Block-Bootstrap Monte Carlo Cone & Terminal Hist
 * ============================================================================ */

export function MonteCarloConeCanvas({
  mc,
  theme,
  upDownMode,
  maskDates = false,
}: {
  mc: BlockBootstrapMonteCarloResult;
  theme: 'dark' | 'light';
  upDownMode: 'cn' | 'intl';
  maskDates?: boolean;
}): VNode {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const resizeTick = useResizeTick(hostRef);

  const n = mc.cone.steps.length;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !mc.usable || n < 2) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const tk = resolveLiveTokens();

    const padL = 10;
    const padR = 62;
    const padT = 12;
    const padB = 20;
    const plotW = Math.max(20, w - padL - padR);
    const plotH = Math.max(20, h - padT - padB);

    ctx.fillStyle = tk.bgSurface;
    ctx.fillRect(0, 0, w, h);

    let minV = mc.capital;
    let maxV = mc.capital;
    for (let i = 0; i < n; i++) {
      for (const v of [mc.cone.p5[i], mc.cone.p95[i], mc.cone.actual[i]]) {
        if (Number.isFinite(v)) {
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
      }
    }
    const padSpan = Math.max(mc.capital * 0.02, (maxV - minV) * 0.08);
    minV -= padSpan;
    maxV += padSpan;
    const span = Math.max(1, maxV - minV);
    const toX = (i: number) => padL + (i / Math.max(1, n - 1)) * plotW;
    const toY = (v: number) => padT + (1 - (v - minV) / span) * plotH;

    // Grid
    ctx.font = `10px ${tk.fontMono}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let g = 0; g <= 3; g++) {
      const y = padT + (g / 3) * plotH;
      const val = maxV - (g / 3) * span;
      ctx.strokeStyle = tk.borderHair;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      const ret = ((val - mc.capital) / Math.max(1, mc.capital)) * 100;
      ctx.fillStyle = tk.textMuted;
      ctx.fillText(`${ret >= 0 ? '+' : ''}${ret.toFixed(1)}%`, w - padR + 5, y);
    }

    // P5-P95 outer band
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = toX(i);
      const y = toY(mc.cone.p95[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let i = n - 1; i >= 0; i--) ctx.lineTo(toX(i), toY(mc.cone.p5[i]));
    ctx.closePath();
    ctx.fillStyle = tk.mcOuter;
    ctx.fill();

    // P25-P75 inner band
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = toX(i);
      const y = toY(mc.cone.p75[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let i = n - 1; i >= 0; i--) ctx.lineTo(toX(i), toY(mc.cone.p25[i]));
    ctx.closePath();
    ctx.fillStyle = tk.mcInner;
    ctx.fill();

    // Baseline
    ctx.save();
    ctx.strokeStyle = tk.borderStrong;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(padL, toY(mc.capital));
    ctx.lineTo(w - padR, toY(mc.capital));
    ctx.stroke();
    ctx.restore();

    // P50 median
    ctx.strokeStyle = tk.mcMedian;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = toX(i);
      const y = toY(mc.cone.p50[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Actual observed path
    if (mc.cone.actual.length === n) {
      ctx.save();
      ctx.strokeStyle = tk.mcActual;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = toX(i);
        const y = toY(mc.cone.actual[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < n) {
      const hx = toX(hoverIdx);
      ctx.save();
      ctx.strokeStyle = tk.textSecondary;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.restore();
    }

    ctx.fillStyle = tk.textMuted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`Step 0`, padL, h - 2);
    ctx.textAlign = 'right';
    ctx.fillText(`+${mc.horizonBars} 根 (${mc.paths} 路径 · 块长 ${mc.blockSize})`, w - padR, h - 2);
  }, [mc, n, theme, upDownMode, hoverIdx, resizeTick]);

  if (!mc.usable || n < 2) {
    return (
      <div class="an-canvas-card" style={{ padding: '16px', color: 'var(--text-muted)' }}>
        {mc.note || '净值序列过短，无法运行蒙特卡洛分块自助法模拟。'}
      </div>
    );
  }

  const idx = hoverIdx !== null ? Math.max(0, Math.min(n - 1, hoverIdx)) : n - 1;
  const pctOf = (v: number) => ((v - mc.capital) / Math.max(1, mc.capital)) * 100;

  return (
    <div ref={hostRef} class="an-canvas-card" style={{ border: '1px solid var(--border-hair)', background: 'var(--bg-surface)', padding: '6px 8px' }}>
      <div class="an-legend tabular-nums" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 12px', fontSize: '11px', marginBottom: '4px' }}>
        <span class="mono" style={{ color: 'var(--text-muted)' }}>
          {fmtShortDate(mc.cone.dates[idx] || `Step ${mc.cone.steps[idx]}`, maskDates, mc.cone.steps[idx])}
        </span>
        <span>P5 <b>{pctOf(mc.cone.p5[idx]).toFixed(1)}%</b></span>
        <span style={{ color: 'var(--mc-median)' }}>P50 <b>{pctOf(mc.cone.p50[idx]).toFixed(1)}%</b></span>
        <span>P95 <b>{pctOf(mc.cone.p95[idx]).toFixed(1)}%</b></span>
        {Number.isFinite(mc.cone.actual[idx]) && (
          <span style={{ color: 'var(--mc-actual)' }}>
            实测 <b>{pctOf(mc.cone.actual[idx]).toFixed(1)}%</b>
          </span>
        )}
      </div>
      <canvas
        ref={canvasRef}
        class="an-canvas-host"
        style={{ width: '100%', height: '205px', display: 'block', cursor: 'crosshair' }}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - 10) / Math.max(10, rect.width - 72)));
          setHoverIdx(Math.round(ratio * (n - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}

export function TerminalHistogramSvg({
  bins,
}: {
  bins: readonly MonteCarloHistogramBin[];
}): VNode {
  if (!bins.length) return <div />;
  const w = 440;
  const h = 112;
  const padL = 12;
  const padR = 12;
  const padT = 18;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxC = Math.max(1, ...bins.map((b) => b.count));
  const bw = plotW / bins.length;

  return (
    <div class="an-canvas-card" style={{ border: '1px solid var(--border-hair)', background: 'var(--bg-surface)', padding: '6px' }}>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: '112px', display: 'block' }}>
        <text x={padL} y={12} fill="var(--text-muted)" font-size="9.5" font-family="var(--font-mono)">
          期末收益率分布直方图 (500 路径)
        </text>
        <line x1={padL} y1={padT + plotH} x2={w - padR} y2={padT + plotH} stroke="var(--border-strong)" stroke-width="1" />
        {bins.map((b, i) => {
          const bh = (b.count / maxC) * plotH;
          const x = padL + i * bw + 1.5;
          const barW = Math.max(4, bw - 3);
          const pos = (b.minRet + b.maxRet) * 0.5 >= 0;
          return (
            <g key={b.label}>
              <rect
                x={x}
                y={padT + plotH - bh}
                width={barW}
                height={Math.max(1, bh)}
                fill={pos ? 'var(--accent)' : 'var(--down)'}
                fill-opacity="0.75"
                rx="1"
              />
              {(i === 0 || i === Math.floor(bins.length / 2) || i === bins.length - 1) && (
                <text
                  x={x + barW / 2}
                  y={h - 5}
                  text-anchor="middle"
                  fill="var(--text-muted)"
                  font-size="8.5"
                  font-family="var(--font-mono)"
                >
                  {`${(b.minRet * 100).toFixed(0)}%`}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/* ============================================================================
 * 5. Causal Rolling Sharpe / Sortino / Annualized Vol Canvas
 * ============================================================================ */

export function RollingMetricsCanvas({
  points,
  metric,
  windowLen,
  theme,
  upDownMode,
  maskDates = false,
}: {
  points: readonly RollingMetricPoint[];
  metric: 'sharpe' | 'sortino' | 'annualizedVol';
  windowLen: number;
  theme: 'dark' | 'light';
  upDownMode: 'cn' | 'intl';
  maskDates?: boolean;
}): VNode {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const resizeTick = useResizeTick(hostRef);

  const vals = useMemo(
    () =>
      points.map((p) => {
        const raw = metric === 'sharpe' ? p.sharpe : metric === 'sortino' ? p.sortino : p.annualizedVol * 100;
        return Number.isFinite(raw) ? raw : 0;
      }),
    [points, metric],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || points.length < 2) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const tk = resolveLiveTokens();

    const padL = 10;
    const padR = 54;
    const padT = 12;
    const padB = 20;
    const plotW = Math.max(20, w - padL - padR);
    const plotH = Math.max(20, h - padT - padB);

    ctx.fillStyle = tk.bgSurface;
    ctx.fillRect(0, 0, w, h);

    let minV = metric === 'annualizedVol' ? 0 : Math.min(0, ...vals);
    let maxV = Math.max(metric === 'annualizedVol' ? 10 : 0.5, ...vals);
    const pad = Math.max(0.2, (maxV - minV) * 0.12);
    if (metric !== 'annualizedVol') minV -= pad;
    maxV += pad;
    const span = Math.max(0.1, maxV - minV);
    const toX = (i: number) => padL + (i / Math.max(1, points.length - 1)) * plotW;
    const toY = (v: number) => padT + (1 - (v - minV) / span) * plotH;

    ctx.font = `10px ${tk.fontMono}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let g = 0; g <= 3; g++) {
      const y = padT + (g / 3) * plotH;
      const v = maxV - (g / 3) * span;
      ctx.strokeStyle = tk.borderHair;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.fillStyle = tk.textMuted;
      ctx.fillText(metric === 'annualizedVol' ? `${v.toFixed(0)}%` : v.toFixed(2), w - padR + 5, y);
    }

    if (metric !== 'annualizedVol') {
      const zy = toY(0);
      ctx.save();
      ctx.strokeStyle = tk.borderStrong;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(padL, zy);
      ctx.lineTo(w - padR, zy);
      ctx.stroke();
      ctx.restore();
    }

    const lineColor = metric === 'sharpe' ? tk.series[0] : metric === 'sortino' ? tk.series[2] : tk.series[1];
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const x = toX(i);
      const y = toY(vals[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < points.length) {
      const hx = toX(hoverIdx);
      ctx.save();
      ctx.strokeStyle = tk.textSecondary;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.restore();
    }
  }, [points, vals, metric, theme, upDownMode, hoverIdx, resizeTick]);

  if (points.length < 2) {
    return (
      <div class="an-canvas-card" style={{ padding: '16px', color: 'var(--text-muted)' }}>
        样本长度不足 {windowLen} 根，暂无法绘制滚动指标曲线。
      </div>
    );
  }

  const idx = hoverIdx !== null ? Math.max(0, Math.min(points.length - 1, hoverIdx)) : points.length - 1;
  const pt = points[idx];
  const label = metric === 'sharpe' ? '滚动 Sharpe' : metric === 'sortino' ? '滚动 Sortino' : '滚动年化波动';

  return (
    <div ref={hostRef} class="an-canvas-card" style={{ border: '1px solid var(--border-hair)', background: 'var(--bg-surface)', padding: '6px 8px' }}>
      <div class="an-legend tabular-nums" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px', fontSize: '11px', marginBottom: '4px' }}>
        <span class="mono" style={{ color: 'var(--text-muted)' }}>
          {fmtShortDate(pt.date, maskDates, pt.idx)} ({windowLen}根窗口)
        </span>
        <span>
          {label}: <b style={{ color: 'var(--text-display)' }}>
            {metric === 'annualizedVol' ? `${(pt.annualizedVol * 100).toFixed(1)}%` : vals[idx].toFixed(2)}
          </b>
        </span>
        <span>区间收益 <b class={pt.rollingReturn >= 0 ? 'tone-up' : 'tone-down'}>{fmtPct(pt.rollingReturn, 2)}</b></span>
        <span>日胜率 <b>{(pt.winRate * 100).toFixed(1)}%</b></span>
      </div>
      <canvas
        ref={canvasRef}
        class="an-canvas-host"
        style={{ width: '100%', height: '180px', display: 'block', cursor: 'crosshair' }}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - 10) / Math.max(10, rect.width - 64)));
          setHoverIdx(Math.round(ratio * (points.length - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}

/* ============================================================================
 * 6. 2D Parameter Sensitivity Surface Heatmap (Plateau vs Cliff)
 * ============================================================================ */

export function SensitivitySurfaceHeatmap({
  surface,
  onPickParams,
}: {
  surface: SensitivitySurfaceResult;
  onPickParams?: (params: Record<string, unknown>) => void;
}): VNode {
  if (!surface.usable || !surface.matrix.length) {
    return (
      <div class="an-canvas-card" style={{ padding: '16px', color: 'var(--text-muted)' }}>
        {surface.note || '运行多核网格寻优或 Walk-Forward 扫描后，将在此生成 2D 参数敏感性热力曲面。'}
      </div>
    );
  }
  const minS = surface.minScore ?? 0;
  const maxS = surface.maxScore ?? 1;
  const span = Math.max(1e-6, maxS - minS);

  const cellBg = (score: number | null): string => {
    if (score === null || !Number.isFinite(score)) return 'var(--bg-well)';
    const norm = Math.max(0, Math.min(1, (score - minS) / span));
    if (norm >= 0.78) return 'var(--hm-pos-hi)';
    if (norm >= 0.52) return 'var(--hm-pos-lo)';
    if (norm >= 0.3) return 'var(--hm-zero)';
    if (norm >= 0.14) return 'var(--hm-neg-lo)';
    return 'var(--hm-neg-hi)';
  };

  const cols = surface.xValues.length + 1;

  return (
    <div class="an-canvas-card" style={{ border: '1px solid var(--border-hair)', background: 'var(--bg-surface)', padding: '8px' }}>
      <div class="an-header" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', fontSize: '11px' }}>
        <span class="mono" style={{ color: 'var(--text-secondary)' }}>
          2D 参数曲面：{surface.yDim} (行) × {surface.xDim} (列)
        </span>
        <span class="mono" style={{ color: 'var(--text-muted)' }}>
          稳定分 {surface.stabilityScore.toFixed(0)} · 高原占比{' '}
          {surface.plateauRatio !== null ? `${(surface.plateauRatio * 100).toFixed(0)}%` : '--'}
        </span>
      </div>

      <div
        class="an-surface-grid"
        style={{
          display: 'grid',
          gridTemplateColumns: `56px repeat(${cols - 1}, minmax(44px, 1fr))`,
          gap: '2px',
          overflowX: 'auto',
          fontFamily: 'var(--font-mono)',
          fontSize: '10.5px',
        }}
      >
        <div class="an-surface-cell" style={{ background: 'var(--bg-panel)', color: 'var(--text-muted)', padding: '4px' }}>
          {surface.yDim}\{surface.xDim}
        </div>
        {surface.xValues.map((xv, xi) => (
          <div
            key={`xh_${xi}`}
            class="an-surface-cell"
            style={{ background: 'var(--bg-panel)', color: 'var(--text-muted)', padding: '4px', textAlign: 'center' }}
          >
            {String(xv)}
          </div>
        ))}
        {surface.matrix.map((row, yi) => (
          <>
            <div
              key={`yh_${yi}`}
              class="an-surface-cell"
              style={{ background: 'var(--bg-panel)', color: 'var(--text-muted)', padding: '4px', textAlign: 'center' }}
            >
              {String(surface.yValues[yi])}
            </div>
            {row.map((cell, xi) => (
              <button
                key={`c_${yi}_${xi}`}
                type="button"
                class={`an-surface-cell${cell.isBest ? ' is-peak' : ''}${cell.inPlateau ? ' is-plateau' : ''}`}
                style={{
                  background: cellBg(cell.score),
                  color: cell.score === null ? 'var(--text-muted)' : 'var(--text-display)',
                  padding: '5px 3px',
                  border: cell.isBest ? '1px solid var(--warn)' : '1px solid var(--border-hair)',
                  cursor: cell.params && onPickParams ? 'pointer' : 'default',
                }}
                title={
                  cell.score !== null
                    ? `${surface.xDim}=${String(cell.x)}, ${surface.yDim}=${String(cell.y)} | Sharpe ${cell.sharpe?.toFixed(2) ?? '--'} | 收益 ${fmtPct(cell.totalReturn, 1)} | 回撤 -${((cell.maxDDPct ?? 0) * 100).toFixed(1)}%`
                    : '无有效样本'
                }
                onClick={() => {
                  if (cell.params && onPickParams) onPickParams(cell.params);
                }}
              >
                {cell.score !== null ? cell.score.toFixed(2) : '--'}
              </button>
            ))}
          </>
        ))}
      </div>
    </div>
  );
}

/* ============================================================================
 * 7. Multi-Strategy Portfolio Combiner Equity Canvas
 * ============================================================================ */

export function PortfolioEquityCanvas({
  result,
  theme,
  upDownMode,
  maskDates = false,
}: {
  result: PortfolioCombinerResult;
  theme: 'dark' | 'light';
  upDownMode: 'cn' | 'intl';
  maskDates?: boolean;
}): VNode {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const resizeTick = useResizeTick(hostRef);

  const n = result.combinedEquity.length;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !result.usable || n < 2) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const tk = resolveLiveTokens();

    const padL = 10;
    const padR = 56;
    const padT = 12;
    const padB = 20;
    const plotW = Math.max(20, w - padL - padR);
    const plotH = Math.max(20, h - padT - padB);

    ctx.fillStyle = tk.bgSurface;
    ctx.fillRect(0, 0, w, h);

    let minV = 100;
    let maxV = 100;
    const scan = (arr: number[]) => {
      for (const v of arr) {
        if (Number.isFinite(v)) {
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
      }
    };
    const combNorm = result.combinedEquity.map((p) => p.normalized);
    const eqNorm = result.equalWeightEquity.map((p) => p.normalized);
    scan(combNorm);
    scan(eqNorm);
    for (const c of result.constituents) scan(c.normalizedEquity);

    const pad = Math.max(1.5, (maxV - minV) * 0.08);
    minV -= pad;
    maxV += pad;
    const span = Math.max(1, maxV - minV);
    const toX = (i: number) => padL + (i / Math.max(1, n - 1)) * plotW;
    const toY = (v: number) => padT + (1 - (v - minV) / span) * plotH;

    ctx.font = `10px ${tk.fontMono}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let g = 0; g <= 3; g++) {
      const y = padT + (g / 3) * plotH;
      const v = maxV - (g / 3) * span;
      ctx.strokeStyle = tk.borderHair;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.fillStyle = tk.textMuted;
      const ret = v - 100;
      ctx.fillText(`${ret >= 0 ? '+' : ''}${ret.toFixed(1)}%`, w - padR + 5, y);
    }

    // Constituents (subtle 1.2px)
    result.constituents.forEach((c, ci) => {
      const col = tk.series[(ci + 1) % tk.series.length];
      ctx.save();
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let i = 0; i < Math.min(n, c.normalizedEquity.length); i++) {
        const x = toX(i);
        const y = toY(c.normalizedEquity[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    });

    // Equal-weight baseline dashed
    ctx.save();
    ctx.strokeStyle = tk.series[5];
    ctx.lineWidth = 1.3;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = toX(i);
      const y = toY(eqNorm[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();

    // Combined portfolio primary curve
    ctx.strokeStyle = tk.series[0];
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = toX(i);
      const y = toY(combNorm[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < n) {
      const hx = toX(hoverIdx);
      ctx.save();
      ctx.strokeStyle = tk.textSecondary;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.restore();
    }
  }, [result, n, theme, upDownMode, hoverIdx, resizeTick]);

  if (!result.usable || n < 2) {
    return (
      <div class="an-canvas-card" style={{ padding: '16px', color: 'var(--text-muted)' }}>
        {result.note || '请至少选择 2 个策略进行多策略组合分析。'}
      </div>
    );
  }

  const idx = hoverIdx !== null ? Math.max(0, Math.min(n - 1, hoverIdx)) : n - 1;
  const combPt = result.combinedEquity[idx];
  const eqPt = result.equalWeightEquity[idx];

  return (
    <div ref={hostRef} class="an-canvas-card" style={{ border: '1px solid var(--border-hair)', background: 'var(--bg-surface)', padding: '6px 8px' }}>
      <div class="an-legend tabular-nums" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 12px', fontSize: '11px', marginBottom: '4px' }}>
        <span class="mono" style={{ color: 'var(--text-muted)' }}>
          {fmtShortDate(combPt.date, maskDates, idx)}
        </span>
        <span style={{ color: 'var(--series-1)' }}>
          合成组合 <b>{(combPt.normalized - 100) >= 0 ? '+' : ''}{(combPt.normalized - 100).toFixed(2)}%</b>
        </span>
        <span style={{ color: 'var(--series-6)' }}>
          等权基准 <b>{(eqPt.normalized - 100) >= 0 ? '+' : ''}{(eqPt.normalized - 100).toFixed(2)}%</b>
        </span>
      </div>
      <canvas
        ref={canvasRef}
        class="an-canvas-host"
        style={{ width: '100%', height: '195px', display: 'block', cursor: 'crosshair' }}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - 10) / Math.max(10, rect.width - 66)));
          setHoverIdx(Math.round(ratio * (n - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}
