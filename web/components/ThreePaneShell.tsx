import type {
  ComponentChildren,
  TargetedKeyboardEvent,
  TargetedPointerEvent,
  VNode,
} from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { RouteState, WorkspaceId } from '../router/router';
import {
  cockpitActions,
  useCockpitStore,
  type DensityMode,
  type DisclosureLayer,
  type FreshnessStatus,
} from '../store/cockpitStore';
import { HardwareLed, Icon, type LedTone } from './Icons';
import { TelemetryRibbon } from './TelemetryRibbon';

export interface ThreePaneShellProps {
  route: RouteState;
  title: string;
  subtitle?: string;
  topActions?: ComponentChildren;
  leftTitle: string;
  leftMeta?: string;
  rightTitle: string;
  rightMeta?: string;
  leftPane: ComponentChildren;
  centerPane: ComponentChildren;
  rightPane: ComponentChildren;
  /** Optional v3.0 extensions (fully backward compatible). */
  showRibbon?: boolean;
  workspaceCode?: string;
}

const LAYERS: Array<{ id: DisclosureLayer; title: string }> = [
  { id: 'L0', title: 'L0 极简视图 · 快捷键 1' },
  { id: 'L1', title: 'L1 扫描视图 · 快捷键 2' },
  { id: 'L2', title: 'L2 全量风控 · 快捷键 3' },
];

const DENSITY_LABEL: Record<DensityMode, string> = {
  spacious: '宽松',
  standard: '标准',
  compact: '高密',
};

const WORKSPACE_CODES: Record<WorkspaceId, string> = {
  today: '01',
  workbench: '02',
  radar: '03',
  arena: '04',
  library: '05',
};

// Wider comfortable optical defaults (avoids truncating Chinese names when store holds legacy 240/296)
const OPTICAL_DEFAULT_LEFT_W = 272;
const OPTICAL_DEFAULT_RIGHT_W = 312;
const LEGACY_STORE_LEFT_W = 240;
const LEGACY_STORE_RIGHT_W = 296;

function stripLegacyCircledPrefix(rawTitle: string): string {
  return rawTitle.replace(/^[\u2460-\u2469]\s*/, '').trim();
}

function freshnessMeta(
  status: FreshnessStatus,
  latencyMs: number,
): { cls: string; led: LedTone; text: string } {
  if (status === 'LIVE') {
    return { cls: 'fresh-live', led: 'live', text: `LIVE · ${latencyMs}ms` };
  }
  if (status === 'DELAYED') {
    return { cls: 'fresh-delayed', led: 'warn', text: 'DELAYED' };
  }
  return { cls: 'fresh-stale', led: 'veto', text: 'STALE' };
}

interface DragState {
  side: 'left' | 'right';
  pointerId: number;
  startX: number;
  startWidth: number;
}

function PaneHeader({
  title,
  meta,
  closeLabel,
  onClose,
}: {
  title: string;
  meta?: string;
  closeLabel: string;
  onClose: () => void;
}): VNode {
  return (
    <div class="pane-header">
      <div class="pane-header-main">
        <span class="pane-header-title">{title}</span>
        {meta ? <span class="pane-header-meta tabular-nums">{meta}</span> : null}
      </div>
      <button
        type="button"
        class="topbar-icon-btn mobile-only-btn"
        aria-label={closeLabel}
        onClick={onClose}
      >
        <Icon name="close" size={15} />
      </button>
    </div>
  );
}

/**
 * Full-bleed 100dvh machined three-pane cockpit shell:
 * - Single-row 44px topbar with crisp SVG collapse icons & zero topbar-actions clipping
 * - Optional 28px live TelemetryRibbon (L1/L2 desktop)
 * - Wider optical sidebar defaults (272px / 312px) with precision pointer-capture resizers
 */
export function ThreePaneShell({
  route,
  title,
  subtitle,
  topActions,
  leftTitle,
  leftMeta,
  rightTitle,
  rightMeta,
  leftPane,
  centerPane,
  rightPane,
  showRibbon = true,
  workspaceCode,
}: ThreePaneShellProps): VNode {
  const state = useCockpitStore();
  const [draggingSide, setDraggingSide] = useState<'left' | 'right' | null>(null);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    if (!state.mobileDrawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !state.paletteOpen && !state.systemDrawerOpen) {
        cockpitActions.setMobileDrawer(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state.mobileDrawer, state.paletteOpen, state.systemDrawerOpen]);

  const resolvedLeftW =
    state.leftWidth === LEGACY_STORE_LEFT_W ? OPTICAL_DEFAULT_LEFT_W : state.leftWidth;
  const resolvedRightW =
    state.rightWidth === LEGACY_STORE_RIGHT_W ? OPTICAL_DEFAULT_RIGHT_W : state.rightWidth;
  const leftW = state.leftCollapsed ? 0 : resolvedLeftW;
  const rightW = state.rightCollapsed ? 0 : resolvedRightW;

  const beginDrag = (side: 'left' | 'right', e: TargetedPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore synthetic pointer capture errors
    }
    dragRef.current = {
      side,
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: side === 'left' ? leftW : rightW,
    };
    setDraggingSide(side);
  };

  const moveDrag = (e: TargetedPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    if (drag.side === 'left') {
      cockpitActions.setLeftWidth(drag.startWidth + dx);
    } else {
      cockpitActions.setRightWidth(drag.startWidth - dx);
    }
  };

  const endDrag = (e: TargetedPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore release errors
    }
    dragRef.current = null;
    setDraggingSide(null);
  };

  const handleResizerKeyDown = (
    side: 'left' | 'right',
    e: TargetedKeyboardEvent<HTMLDivElement>,
  ) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (side === 'left') {
        cockpitActions.setLeftWidth((state.leftCollapsed ? 196 : resolvedLeftW) - 16);
      } else {
        cockpitActions.setRightWidth((state.rightCollapsed ? 240 : resolvedRightW) + 16);
      }
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (side === 'left') {
        cockpitActions.setLeftWidth((state.leftCollapsed ? 196 : resolvedLeftW) + 16);
      } else {
        cockpitActions.setRightWidth((state.rightCollapsed ? 240 : resolvedRightW) - 16);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      cockpitActions.resetPaneWidths();
    }
  };

  const fresh = freshnessMeta(state.freshness.status, state.freshness.latencyMs);
  const cleanTitle = stripLegacyCircledPrefix(title);
  const idxCode = workspaceCode ?? WORKSPACE_CODES[route.workspace];
  const closeDrawer = () => cockpitActions.setMobileDrawer(null);

  return (
    <main class="cockpit-workspace" data-workspace={route.workspace}>
      <header class="cockpit-topbar">
        <div class="topbar-left">
          <button
            type="button"
            class={`topbar-seg-btn mobile-only-btn${state.mobileDrawer === 'left' ? ' is-active' : ''}`}
            aria-label="打开左侧观察池"
            aria-expanded={state.mobileDrawer === 'left'}
            onClick={() =>
              cockpitActions.setMobileDrawer(state.mobileDrawer === 'left' ? null : 'left')
            }
          >
            <Icon name="panelLeft" size={15} />
            <span>左池</span>
          </button>

          <button
            type="button"
            class={`topbar-icon-btn desktop-only-btn${state.leftCollapsed ? ' is-active' : ''}`}
            title={state.leftCollapsed ? '展开左栏 ([)' : '收起左栏 ([)'}
            aria-label={state.leftCollapsed ? '展开左栏' : '收起左栏'}
            aria-pressed={state.leftCollapsed}
            onClick={() => cockpitActions.toggleLeftCollapsed()}
          >
            <Icon name={state.leftCollapsed ? 'panelLeft' : 'panelLeftClose'} size={16} />
          </button>

          <div class="topbar-title">
            <span class="topbar-index mono">{idxCode}</span>
            <h1 class="topbar-title-text" title={cleanTitle}>
              {cleanTitle}
            </h1>
            {subtitle ? (
              <span class="topbar-subtitle" title={subtitle}>
                {subtitle}
              </span>
            ) : null}
          </div>

          {topActions ? <div class="topbar-slot">{topActions}</div> : null}
        </div>

        <div class="topbar-actions">
          <div
            class="topbar-seg desktop-only-btn"
            role="group"
            aria-label="渐进披露层级 (快捷键 1 / 2 / 3)"
            title="渐进披露层级 · 快捷键 1 / 2 / 3"
          >
            {LAYERS.map((item) => {
              const active = state.layer === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  class={`topbar-seg-btn tabular-nums${active ? ' is-active' : ''}`}
                  title={item.title}
                  aria-pressed={active}
                  onClick={() => cockpitActions.setLayer(item.id)}
                >
                  {item.id}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            class="topbar-seg-btn topbar-pill-btn desktop-only-btn"
            title={`界面密度：${DENSITY_LABEL[state.density]}（点击切换宽松 / 标准 / 高密）`}
            aria-label={`切换界面密度，当前${DENSITY_LABEL[state.density]}`}
            onClick={() => cockpitActions.cycleDensity()}
          >
            {DENSITY_LABEL[state.density]}
          </button>

          <button
            type="button"
            class="topbar-cmd-btn wide-only-btn"
            title="全局命令面板 (⌘K / /)"
            aria-label="打开全局命令面板"
            onClick={() => cockpitActions.setPaletteOpen(true)}
          >
            <Icon name="search" size={13} />
            <span>搜索</span>
            <kbd class="cmd-kbd">/</kbd>
          </button>

          <button
            type="button"
            class="topbar-icon-btn mobile-only-btn"
            title="全局命令面板"
            aria-label="打开全局命令面板"
            onClick={() => {
              cockpitActions.setMobileDrawer(null);
              cockpitActions.setPaletteOpen(true);
            }}
          >
            <Icon name="search" size={15} />
          </button>

          <span
            class={`fresh-badge ${fresh.cls} tabular-nums`}
            title={
              state.freshness.updatedAt
                ? `数据源 ${state.freshness.status} · 更新于 ${state.freshness.updatedAt}`
                : `数据源 ${state.freshness.status}`
            }
          >
            <HardwareLed tone={fresh.led} size={6} />
            <span>{fresh.text}</span>
          </span>

          <button
            type="button"
            class={`topbar-icon-btn mobile-only-btn${state.systemDrawerOpen ? ' is-active' : ''}`}
            title="系统设置、主题与数据链路"
            aria-label="系统设置与数据链路"
            onClick={() => {
              cockpitActions.setMobileDrawer(null);
              cockpitActions.setSystemDrawerOpen(!state.systemDrawerOpen);
            }}
          >
            <Icon name="settings" size={15} />
          </button>

          <button
            type="button"
            class={`topbar-icon-btn desktop-only-btn${state.rightCollapsed ? ' is-active' : ''}`}
            title={state.rightCollapsed ? '展开右栏 (])' : '收起右栏 (])'}
            aria-label={state.rightCollapsed ? '展开右栏' : '收起右栏'}
            aria-pressed={state.rightCollapsed}
            onClick={() => cockpitActions.toggleRightCollapsed()}
          >
            <Icon name={state.rightCollapsed ? 'panelRight' : 'panelRightClose'} size={16} />
          </button>

          <button
            type="button"
            class={`topbar-seg-btn mobile-only-btn${state.mobileDrawer === 'right' ? ' is-active' : ''}`}
            aria-label="打开右侧风控面板"
            aria-expanded={state.mobileDrawer === 'right'}
            onClick={() =>
              cockpitActions.setMobileDrawer(state.mobileDrawer === 'right' ? null : 'right')
            }
          >
            <span>风控</span>
            <Icon name="panelRight" size={15} />
          </button>
        </div>
      </header>

      {showRibbon ? <TelemetryRibbon /> : null}

      <div
        class="three-pane-grid"
        style={{
          ...(state.leftCollapsed || state.leftWidth !== LEGACY_STORE_LEFT_W
            ? { '--left-w': `${leftW}px` }
            : {}),
          ...(state.rightCollapsed || state.rightWidth !== LEGACY_STORE_RIGHT_W
            ? { '--right-w': `${rightW}px` }
            : {}),
        }}
      >
        {state.mobileDrawer !== null ? (
          <div class="drawer-backdrop is-drawer-open" aria-hidden="true" onClick={closeDrawer} />
        ) : null}

        <aside
          class={`pane-surface pane-left${state.leftCollapsed ? ' is-collapsed' : ''}${
            state.mobileDrawer === 'left' ? ' is-drawer-open' : ''
          }`}
          aria-label={leftTitle}
        >
          <PaneHeader
            title={leftTitle}
            meta={leftMeta}
            closeLabel="关闭左侧抽屉"
            onClose={closeDrawer}
          />
          <div class="pane-scroll">{leftPane}</div>
        </aside>

        <div
          class={`pane-resizer${draggingSide === 'left' ? ' is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整左栏宽度（双击恢复默认）"
          aria-valuemin={180}
          aria-valuemax={380}
          aria-valuenow={leftW}
          tabIndex={0}
          title="拖拽调整左栏宽度 · 双击重置"
          onPointerDown={(e) => beginDrag('left', e)}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDblClick={() => cockpitActions.resetPaneWidths()}
          onKeyDown={(e) => handleResizerKeyDown('left', e)}
        />

        <section class="pane-surface pane-center" aria-label={cleanTitle}>
          {centerPane}
        </section>

        <div
          class={`pane-resizer${draggingSide === 'right' ? ' is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整右栏宽度（双击恢复默认）"
          aria-valuemin={220}
          aria-valuemax={440}
          aria-valuenow={rightW}
          tabIndex={0}
          title="拖拽调整右栏宽度 · 双击重置"
          onPointerDown={(e) => beginDrag('right', e)}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDblClick={() => cockpitActions.resetPaneWidths()}
          onKeyDown={(e) => handleResizerKeyDown('right', e)}
        />

        <aside
          class={`pane-surface pane-right${state.rightCollapsed ? ' is-collapsed' : ''}${
            state.mobileDrawer === 'right' ? ' is-drawer-open' : ''
          }`}
          aria-label={rightTitle}
        >
          <PaneHeader
            title={rightTitle}
            meta={rightMeta}
            closeLabel="关闭右侧抽屉"
            onClose={closeDrawer}
          />
          <div class="pane-scroll">{rightPane}</div>
        </aside>
      </div>
    </main>
  );
}
