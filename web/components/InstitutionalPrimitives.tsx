import type { ComponentChildren, VNode } from 'preact';
import { HardwareLed, type LedTone } from './Icons';

export type GaugeTone = 'accent' | 'up' | 'down' | 'warn';

const GAUGE_TONE_CLASS: Record<GaugeTone, string> = {
  accent: 'tone-accent',
  up: 'tone-up',
  down: 'tone-down',
  warn: 'tone-warn',
};

export interface VernierGaugeProps {
  label?: string;
  valueText?: string;
  /** Progress percentage clamped to [0, 100]. */
  pct: number;
  /** Optional marker position along [0, 100] (e.g. pressure line or threshold). */
  markerPct?: number;
  tone?: GaugeTone;
  leftNote?: string;
  rightNote?: string;
}

/**
 * Optical Vernier calibration gauge for pressure-line distance, exposure caps, and risk limits.
 */
export function VernierGauge({
  label,
  valueText,
  pct,
  markerPct,
  tone = 'accent',
  leftNote,
  rightNote,
}: VernierGaugeProps): VNode {
  const safePct = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  const hasMarker = typeof markerPct === 'number' && Number.isFinite(markerPct);
  const safeMarker = hasMarker ? Math.max(0, Math.min(100, markerPct)) : 0;
  const toneCls = GAUGE_TONE_CLASS[tone];

  return (
    <div class="vernier-gauge">
      {label || valueText ? (
        <div class="vernier-head">
          {label ? <span class="vernier-label">{label}</span> : <span />}
          {valueText ? (
            <span class={`vernier-val mono tabular-nums ${toneCls}`}>{valueText}</span>
          ) : null}
        </div>
      ) : null}
      <div class="vernier-track">
        <div class={`vernier-fill ${toneCls}`} style={{ width: `${safePct}%` }} />
        {hasMarker ? <span class="vernier-needle" style={{ left: `${safeMarker}%` }} /> : null}
      </div>
      {leftNote || rightNote ? (
        <div class="vernier-meta mono tabular-nums">
          <span>{leftNote || ''}</span>
          <span>{rightNote || ''}</span>
        </div>
      ) : null}
    </div>
  );
}

export type MetricTone = 'up' | 'down' | 'warn' | 'flat' | 'live' | 'veto' | 'accent';

const METRIC_TONE_CLASS: Record<MetricTone, string> = {
  up: 'tone-up',
  down: 'tone-down',
  warn: 'tone-warn',
  flat: 'tone-flat',
  live: 'tone-live',
  veto: 'tone-veto',
  accent: 'tone-accent',
};

export interface KpiMetricCellProps {
  label: string;
  value: string;
  sub?: string;
  tone?: MetricTone;
}

/**
 * Hairline institutional KPI readout cell (zero nested rounded cards).
 */
export function KpiMetricCell({ label, value, sub, tone }: KpiMetricCellProps): VNode {
  const toneCls = tone ? ` ${METRIC_TONE_CLASS[tone]}` : '';
  return (
    <div class="an-kpi-cell">
      <div class="an-kpi-label type-engraved">{label}</div>
      <div class={`an-kpi-value type-kpi tabular-nums${toneCls}`}>{value}</div>
      {sub ? <div class="an-kpi-sub mono tabular-nums">{sub}</div> : null}
    </div>
  );
}

export type VerdictKind = 'pass' | 'warn' | 'veto' | 'watch' | 'overfit' | 'idle';

export interface StatusStampProps {
  kind: VerdictKind;
  label: string;
  code?: string;
}

const STAMP_LED_TONE: Record<VerdictKind, LedTone> = {
  pass: 'pass',
  warn: 'warn',
  veto: 'veto',
  watch: 'accent',
  overfit: 'veto',
  idle: 'idle',
};

const VERDICT_CLASS: Record<VerdictKind, string> = {
  pass: 'verdict-pass',
  warn: 'verdict-warn',
  veto: 'verdict-veto',
  watch: 'verdict-watch',
  overfit: 'verdict-overfit',
  idle: 'verdict-idle',
};

/**
 * Clinical hardware-LED status stamp for UZI gating, leakProbe assertions, and 4-Gate Falsification.
 */
export function StatusStamp({ kind, label, code }: StatusStampProps): VNode {
  return (
    <span class={`verdict-stamp ${VERDICT_CLASS[kind]}`}>
      <HardwareLed tone={STAMP_LED_TONE[kind]} />
      {code ? <span class="mono">{code}</span> : null}
      <span>{label}</span>
    </span>
  );
}

export interface SectionHeaderProps {
  index?: string;
  title: string;
  subtitle?: string;
  right?: ComponentChildren;
}

/**
 * Machined hairline section header with optional double-digit mono index (01..06).
 */
export function SectionHeader({ index, title, subtitle, right }: SectionHeaderProps): VNode {
  return (
    <div class="inst-sec-head">
      <div class="inst-sec-left">
        {index ? <span class="inst-sec-idx mono">{index}</span> : null}
        <h3 class="inst-sec-title">{title}</h3>
        {subtitle ? <span class="inst-sec-sub">{subtitle}</span> : null}
      </div>
      {right ? <div class="inst-sec-right">{right}</div> : null}
    </div>
  );
}
