import type { VNode } from 'preact';

export type IconName =
  | 'today'
  | 'workbench'
  | 'radar'
  | 'arena'
  | 'library'
  | 'replay'
  | 'panelLeft'
  | 'panelLeftClose'
  | 'panelRight'
  | 'panelRightClose'
  | 'close'
  | 'chevronRight'
  | 'chevronDown'
  | 'arrowUpRight'
  | 'maximize'
  | 'minimize'
  | 'layers'
  | 'sliders'
  | 'command'
  | 'search'
  | 'sun'
  | 'moon'
  | 'settings'
  | 'refresh'
  | 'externalLink'
  | 'keyboard'
  | 'check'
  | 'alertTriangle'
  | 'shieldCheck'
  | 'shieldAlert'
  | 'lock'
  | 'unlock'
  | 'play'
  | 'pause'
  | 'stepBack'
  | 'stepForward'
  | 'fastForward'
  | 'skipStart'
  | 'skipEnd'
  | 'scissors'
  | 'shuffle'
  | 'crosshair'
  | 'bolt'
  | 'probe'
  | 'activity'
  | 'grid'
  | 'scatter'
  | 'cone'
  | 'portfolio'
  | 'camera'
  | 'upload'
  | 'download'
  | 'star'
  | 'starFilled'
  | 'note'
  | 'trash'
  | 'undo'
  | 'target'
  | 'filter'
  | 'return';

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  strokeWidth?: number;
}

export type LedTone = 'live' | 'pass' | 'warn' | 'veto' | 'idle' | 'accent';

export interface HardwareLedProps {
  tone: LedTone;
  pulse?: boolean;
  size?: number;
  label?: string;
  className?: string;
}

const LED_TONE_CLASS: Record<LedTone, string> = {
  live: 'led-live',
  pass: 'led-pass',
  warn: 'led-warn',
  veto: 'led-veto',
  idle: 'led-idle',
  accent: 'led-accent',
};

/**
 * 6px machined hardware status LED (replaces all raw green/yellow/red emojis).
 */
export function HardwareLed({
  tone,
  pulse = false,
  size = 6,
  label,
  className = '',
}: HardwareLedProps): VNode {
  const cls = `status-led ${LED_TONE_CLASS[tone]}${pulse ? ' led-pulse' : ''}${
    className ? ` ${className}` : ''
  }`;
  return (
    <span
      class={cls}
      style={size !== 6 ? { width: `${size}px`, height: `${size}px` } : undefined}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
    />
  );
}

/**
 * CNC optical candlestick & Vernier calibration mark for the 52px AppRail & Replay header.
 */
export function BrandMark({ size = 20 }: { size?: number }): VNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      class="icon-svg"
      aria-hidden="true"
    >
      <path
        d="M3.5 6h2.5M3.5 12h2M3.5 18h2.5"
        stroke="currentColor"
        stroke-opacity="0.45"
        stroke-width="1.5"
        stroke-linecap="round"
      />
      <path
        d="M13 3.5v3.5M13 17v3.5"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
      />
      <rect
        x="9.5"
        y="7"
        width="7"
        height="10"
        rx="1"
        fill="var(--accent)"
        stroke="var(--accent)"
        stroke-width="1"
      />
      <circle cx="19.5" cy="5.5" r="1.75" fill="var(--warn)" />
    </svg>
  );
}

// Compact 24x24 geometric SVG path table (1.5px optical stroke, zero raw emojis)
const ICON_PATHS: Record<IconName, string> = {
  today: 'M3 3h8v8H3ZM13 3h8v5h-8ZM13 10h8v11h-8ZM3 13h8v8H3Z',
  workbench: 'M6 4v3M6 14v5M4 7h4v7H4ZM12 3v3M12 16v4M10 6h4v10h-4ZM18 6v2M18 15v4M16 8h4v7h-4Z',
  radar: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM12 12l5.5-5.5',
  arena: 'M3 17l5-5 4 3 6-8 3 2M3 20h18',
  library: 'M3 5.5A2.5 2.5 0 0 1 5.5 3H11v17H5.5A2.5 2.5 0 0 0 3 21.5ZM21 5.5A2.5 2.5 0 0 0 18.5 3H13v17h5.5a2.5 2.5 0 0 1 2.5 1.5Z',
  replay: 'M3 4h18v16H3ZM10 8.5l6 3.5-6 3.5Z',
  panelLeft: 'M3 4h18v16H3ZM9 4v16M13 10l2 2-2 2',
  panelLeftClose: 'M3 4h18v16H3ZM9 4v16M15 10l-2 2 2 2',
  panelRight: 'M3 4h18v16H3ZM15 4v16M11 10l-2 2 2 2',
  panelRightClose: 'M3 4h18v16H3ZM15 4v16M9 10l2 2-2 2',
  close: 'M6 6l12 12M18 6L6 18',
  chevronRight: 'M9 6l6 6-6 6',
  chevronDown: 'M6 9l6 6 6-6',
  arrowUpRight: 'M7 17L17 7M9 7h8v8',
  maximize: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  minimize: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5',
  layers: 'M12 3L3 8l9 5 9-5-9-5ZM3 12.5l9 5 9-5M3 16.5l9 5 9-5',
  sliders: 'M4 7h4M12 7h8M10 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM4 17h9M17 17h3M15 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  command: 'M18 3a3 3 0 0 0-3 3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0 0-6Z',
  search: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM20 20l-4-4',
  sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z',
  settings: 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM12 3v2M12 19v2M4.2 7.5l1.7 1M18.1 15.5l1.7 1M4.2 16.5l1.7-1M18.1 8.5l1.7-1M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  refresh: 'M20 11a8 8 0 0 0-14.5-4.5L3 9M3 4v5h5M4 13a8 8 0 0 0 14.5 4.5L21 15M21 20v-5h-5',
  externalLink: 'M14 4h6v6M10 14L20 4M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5',
  keyboard: 'M2 5h20v14H2ZM6 9h.5M10 9h.5M14 9h.5M18 9h.5M7 13h.5M11 13h.5M15 13h.5M8 16h8',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  alertTriangle: 'M12 3L2.5 19.5h19L12 3ZM12 9.5v4.5M12 17h.01',
  shieldCheck: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3ZM9 12l2 2 4-4',
  shieldAlert: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3ZM12 8.5v4.5M12 16h.01',
  lock: 'M5 11h14v10H5ZM8 11V7a4 4 0 0 1 8 0v4',
  unlock: 'M5 11h14v10H5ZM8 11V7a4 4 0 0 1 7.6-1.7',
  play: 'M7 5l12 7-12 7Z',
  pause: 'M6 5h4v14H6ZM14 5h4v14h-4Z',
  stepBack: 'M6 5v14M18 5l-9 7 9 7Z',
  stepForward: 'M6 5l9 7-9 7ZM18 5v14',
  fastForward: 'M4 6l8 6-8 6ZM12 6l8 6-8 6Z',
  skipStart: 'M5 5v14M19 6l-7 6 7 6ZM12 6l-7 6 7 6Z',
  skipEnd: 'M19 5v14M5 6l7 6-7 6ZM12 6l7 6-7 6Z',
  scissors: 'M9 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM9 16.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM8.6 9.1L19.5 18M19.5 6L8.6 14.9',
  shuffle: 'M16 4h4v4M4 18L20 4M16 20h4v-4M14 14l6 6M4 6l5 5',
  crosshair: 'M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM12 2v4M12 18v4M2 12h4M18 12h4',
  bolt: 'M13 2L4 14h7l-1 8 10-12h-7l0-8Z',
  probe: 'M6 19h12M9 19v-3M12 4l4 4-5 5-4-4 5-5ZM14 10a5 5 0 0 1 2 9',
  activity: 'M2.5 12h4l2.5-7 5 14 2.5-7h5',
  grid: 'M3 3h18v18H3ZM9 3v18M15 3v18M3 9h18M3 15h18',
  scatter: 'M4 4v16h16M9 14h.01M12 9h.01M16 12h.01M18 7h.01',
  cone: 'M3 19L21 6M3 19l18-5M3 19h18M3 19l18-9',
  portfolio: 'M14 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM20 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z',
  camera: 'M4 7h3l2-2h6l2 2h3v12H4ZM15.2 13a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 0 1 6.4 0Z',
  upload: 'M12 16V4M7 9l5-5 5 5M4 19h16',
  download: 'M12 4v12M7 11l5 5 5-5M4 19h16',
  star: 'M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.4L12 17.8l-5.8 3 1.1-6.4L2.6 9.8l6.5-.9Z',
  starFilled: 'M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.4L12 17.8l-5.8 3 1.1-6.4L2.6 9.8l6.5-.9Z',
  note: 'M5 4h10l4 4v12H5ZM15 4v4h4M8 12h8M8 16h5',
  trash: 'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13',
  undo: 'M4 9h11a5 5 0 1 1 0 10H9M8 5L4 9l4 4',
  target: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  filter: 'M3 5h18l-7 8v6l-4-2v-4L3 5Z',
  return: 'M19 6v5a3 3 0 0 1-3 3H5M9 10l-4 4 4 4',
};

/**
 * Unified 1.5px stroke linear SVG icon kit — zero raw emojis in UI chrome.
 */
export function Icon({
  name,
  size = 16,
  className = '',
  strokeWidth = 1.5,
}: IconProps): VNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={name === 'starFilled' ? 'currentColor' : 'none'}
      stroke="currentColor"
      stroke-width={strokeWidth}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class={className ? `icon-svg ${className}` : 'icon-svg'}
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}
