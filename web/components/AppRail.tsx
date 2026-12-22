import type { CSSProperties, VNode } from 'preact';
import { WORKSPACE_META, navigateTo, type RouteState, type WorkspaceId } from '../router/router';
import {
  cockpitActions,
  useCockpitStore,
  type FreshnessStatus,
  type ThemeMode,
} from '../store/cockpitStore';

export interface AppRailProps {
  route: RouteState;
}

const SVG_ATTRS = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.75,
  'stroke-linecap': 'round' as const,
  'stroke-linejoin': 'round' as const,
  'aria-hidden': 'true' as const,
};

function WorkspaceIcon({ id }: { id: WorkspaceId }): VNode {
  switch (id) {
    case 'today':
      return (
        <svg {...SVG_ATTRS}>
          <rect x="3" y="3" width="8" height="8" rx="1.5" />
          <rect x="13" y="3" width="8" height="5" rx="1.5" />
          <rect x="13" y="10" width="8" height="11" rx="1.5" />
          <rect x="3" y="13" width="8" height="8" rx="1.5" />
        </svg>
      );
    case 'workbench':
      return (
        <svg {...SVG_ATTRS}>
          <path d="M6 4v3M6 14v5" />
          <rect x="4" y="7" width="4" height="7" rx="0.75" />
          <path d="M12 3v3M12 16v4" />
          <rect x="10" y="6" width="4" height="10" rx="0.75" />
          <path d="M18 6v2M18 15v4" />
          <rect x="16" y="8" width="4" height="7" rx="0.75" />
        </svg>
      );
    case 'radar':
      return (
        <svg {...SVG_ATTRS}>
          <circle cx="12" cy="12" r="9" />
          <circle cx="12" cy="12" r="4.5" />
          <path d="M12 12l5.5-5.5" />
          <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'arena':
      return (
        <svg {...SVG_ATTRS}>
          <path d="M6 9H4a2 2 0 0 1-2-2V5h4" />
          <path d="M18 9h2a2 2 0 0 0 2-2V5h-4" />
          <path d="M6 4h12v6a6 6 0 0 1-12 0V4Z" />
          <path d="M12 16v4M8 20h8" />
        </svg>
      );
    case 'library':
      return (
        <svg {...SVG_ATTRS}>
          <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H11v16H4.5A2.5 2.5 0 0 0 2 21V5.5Z" />
          <path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H13v16h6.5a2.5 2.5 0 0 1 2.5 2V5.5Z" />
        </svg>
      );
  }
}

function CommandIcon(): VNode {
  return (
    <svg {...SVG_ATTRS}>
      <path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3Z" />
    </svg>
  );
}

function ThemeIcon({ theme }: { theme: ThemeMode }): VNode {
  if (theme === 'dark') {
    return (
      <svg {...SVG_ATTRS}>
        <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
      </svg>
    );
  }

  return (
    <svg {...SVG_ATTRS}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
  );
}

function freshnessDotColor(status: FreshnessStatus): string {
  if (status === 'LIVE') return 'var(--live)';
  if (status === 'DELAYED') return 'var(--warn)';
  return 'var(--text-muted)';
}

function SystemGlyph({ theme, status }: { theme: ThemeMode; status: FreshnessStatus }): VNode {
  return (
    <span
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <ThemeIcon theme={theme} />
      <span
        aria-hidden="true"
        style={{
          position: 'absolute',
          top: '-2px',
          right: '-4px',
          width: '6px',
          height: '6px',
          borderRadius: '999px',
          background: freshnessDotColor(status),
          border: '1px solid var(--bg-canvas)',
        }}
      />
    </span>
  );
}

function WorkspaceButtons({
  activeWorkspace,
  btnStyle,
  onSelect,
}: {
  activeWorkspace: WorkspaceId;
  btnStyle?: CSSProperties;
  onSelect: (id: WorkspaceId) => void;
}): VNode {
  return (
    <>
      {WORKSPACE_META.map((w) => {
        const active = activeWorkspace === w.id;
        return (
          <button
            key={w.id}
            type="button"
            class={`rail-btn ${active ? 'is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            title={`${w.num} ${w.label}`}
            style={btnStyle}
            onClick={() => onSelect(w.id)}
          >
            <WorkspaceIcon id={w.id} />
            <span>{w.shortLabel}</span>
          </button>
        );
      })}
    </>
  );
}

function UtilityButtons({
  paletteOpen,
  systemDrawerOpen,
  theme,
  freshnessStatus,
  btnStyle,
  onOpenPalette,
  onToggleSystemDrawer,
}: {
  paletteOpen: boolean;
  systemDrawerOpen: boolean;
  theme: ThemeMode;
  freshnessStatus: FreshnessStatus;
  btnStyle?: CSSProperties;
  onOpenPalette: () => void;
  onToggleSystemDrawer: () => void;
}): VNode {
  return (
    <>
      <button
        type="button"
        class={`rail-btn ${paletteOpen ? 'is-active' : ''}`}
        title="全局命令面板 (⌘K / /)"
        aria-label="全局命令面板 (⌘K / /)"
        aria-expanded={paletteOpen}
        style={btnStyle}
        onClick={onOpenPalette}
      >
        <CommandIcon />
        <span class="mono">⌘K</span>
      </button>

      <button
        type="button"
        class={`rail-btn ${systemDrawerOpen ? 'is-active' : ''}`}
        title="系统设置、夜间模式与外链"
        aria-label="系统设置、夜间模式与外链"
        aria-expanded={systemDrawerOpen}
        style={btnStyle}
        onClick={onToggleSystemDrawer}
      >
        <SystemGlyph theme={theme} status={freshnessStatus} />
        <span>系统</span>
      </button>
    </>
  );
}

const MOBILE_BTN_STYLE: CSSProperties = { minWidth: '36px', minHeight: '40px' };

/**
 * Primary navigation rail (56px fixed desktop left rail + mobile bottom bar).
 */
export function AppRail({ route }: AppRailProps): VNode {
  const state = useCockpitStore();

  const handleWorkspaceClick = (id: WorkspaceId) => {
    navigateTo(id);
    cockpitActions.setMobileDrawer(null);
  };

  const handleOpenPalette = () => {
    cockpitActions.setMobileDrawer(null);
    cockpitActions.setPaletteOpen(true);
  };

  const handleToggleSystemDrawer = () => {
    cockpitActions.setMobileDrawer(null);
    cockpitActions.setSystemDrawerOpen(!state.systemDrawerOpen);
  };

  return (
    <>
      <aside class="app-rail" aria-label="主导航">
        <button
          type="button"
          class="rail-brand"
          title="烛台簿 Candle Ledger · 返回今日中枢"
          aria-label="返回今日中枢"
          onClick={() => handleWorkspaceClick('today')}
        >
          CL
        </button>

        <div class="rail-nav">
          <WorkspaceButtons activeWorkspace={route.workspace} onSelect={handleWorkspaceClick} />
          <a
            href="./replay.html"
            class="rail-btn"
            title="打开独立专业回放终端 (Candle Replay Pro · TradingView级手动回测)"
            style={{ color: 'var(--accent)', fontWeight: 600 }}
          >
            <svg {...SVG_ATTRS}>
              <polygon points="6 4 20 12 6 20 6 4" />
            </svg>
            <span>回放Pro</span>
          </a>
        </div>

        <div class="rail-footer">
          <UtilityButtons
            paletteOpen={state.paletteOpen}
            systemDrawerOpen={state.systemDrawerOpen}
            theme={state.theme}
            freshnessStatus={state.freshness.status}
            onOpenPalette={handleOpenPalette}
            onToggleSystemDrawer={handleToggleSystemDrawer}
          />
        </div>
      </aside>

      <nav
        class="mobile-bottom-nav"
        aria-label="移动端主导航"
        style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))' }}
      >
        <WorkspaceButtons
          activeWorkspace={route.workspace}
          btnStyle={MOBILE_BTN_STYLE}
          onSelect={handleWorkspaceClick}
        />
        <UtilityButtons
          paletteOpen={state.paletteOpen}
          systemDrawerOpen={state.systemDrawerOpen}
          theme={state.theme}
          freshnessStatus={state.freshness.status}
          btnStyle={MOBILE_BTN_STYLE}
          onOpenPalette={handleOpenPalette}
          onToggleSystemDrawer={handleToggleSystemDrawer}
        />
      </nav>
    </>
  );
}
