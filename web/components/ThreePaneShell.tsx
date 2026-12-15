import type {
  ComponentChildren,
  TargetedKeyboardEvent,
  TargetedPointerEvent,
  VNode,
} from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { RouteState } from '../router/router';
import {
  cockpitActions,
  useCockpitStore,
  type DensityMode,
  type DisclosureLayer,
  type FreshnessStatus,
} from '../store/cockpitStore';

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

function freshnessMeta(status: FreshnessStatus, latencyMs: number): { cls: string; text: string } {
  if (status === 'LIVE') {
    return { cls: 'fresh-live', text: `● LIVE · ${latencyMs}ms` };
  }
  if (status === 'DELAYED') {
    return { cls: 'fresh-delayed', text: '◐ DELAYED' };
  }
  return { cls: 'fresh-stale', text: '○ STALE' };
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
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: '6px',
          minWidth: 0,
          flex: '1 1 auto',
        }}
      >
        <span
          style={{
            fontWeight: 600,
            fontSize: '12px',
            color: 'var(--text-primary)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {title}
        </span>
        {meta ? (
          <span
            class="tabular-nums"
            style={{
              fontSize: '11px',
              color: 'var(--text-muted)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {meta}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        class="topbar-seg-btn mobile-only-btn"
        aria-label={closeLabel}
        onClick={onClose}
      >
        ✕
      </button>
    </div>
  );
}

/**
 * Shared three-pane cockpit shell with topbar controls, pointer-capture resizers, and mobile drawers.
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

  const beginDrag = (side: 'left' | 'right', e: TargetedPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore capture errors on synthetic pointers
    }
    const startWidth =
      side === 'left'
        ? state.leftCollapsed
          ? 0
          : state.leftWidth
        : state.rightCollapsed
          ? 0
          : state.rightWidth;
    dragRef.current = {
      side,
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth,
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
        cockpitActions.setLeftWidth((state.leftCollapsed ? 180 : state.leftWidth) - 16);
      } else {
        cockpitActions.setRightWidth((state.rightCollapsed ? 220 : state.rightWidth) + 16);
      }
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (side === 'left') {
        cockpitActions.setLeftWidth((state.leftCollapsed ? 180 : state.leftWidth) + 16);
      } else {
        cockpitActions.setRightWidth((state.rightCollapsed ? 220 : state.rightWidth) - 16);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      cockpitActions.resetPaneWidths();
    }
  };

  const fresh = freshnessMeta(state.freshness.status, state.freshness.latencyMs);
  const leftW = state.leftCollapsed ? 0 : state.leftWidth;
  const rightW = state.rightCollapsed ? 0 : state.rightWidth;
  const closeDrawer = () => cockpitActions.setMobileDrawer(null);

  return (
    <main
      data-workspace={route.workspace}
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: '1 1 auto',
        minWidth: 0,
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <header class="cockpit-topbar">
        <div class="topbar-left">
          <button
            type="button"
            class={`topbar-seg-btn mobile-only-btn ${state.mobileDrawer === 'left' ? 'is-active' : ''}`}
            aria-label="打开左侧观察池"
            aria-expanded={state.mobileDrawer === 'left'}
            onClick={() =>
              cockpitActions.setMobileDrawer(state.mobileDrawer === 'left' ? null : 'left')
            }
          >
            左池
          </button>

          <button
            type="button"
            class={`topbar-seg-btn mono ${state.leftCollapsed ? 'is-active' : ''}`}
            title={state.leftCollapsed ? '展开左栏' : '收起左栏'}
            aria-label={state.leftCollapsed ? '展开左栏' : '收起左栏'}
            aria-pressed={state.leftCollapsed}
            onClick={() => cockpitActions.toggleLeftCollapsed()}
          >
            [
          </button>

          <div
            class="topbar-title"
            style={{ display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 }}
          >
            <h1
              style={{
                margin: 0,
                fontSize: 'inherit',
                fontWeight: 600,
                lineHeight: 1.25,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {title}
            </h1>
            {subtitle ? (
              <span
                title={subtitle}
                style={{
                  fontSize: '12px',
                  fontWeight: 400,
                  color: 'var(--text-secondary)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {subtitle}
              </span>
            ) : null}
          </div>

          {topActions}
        </div>

        <div class="topbar-actions">
          <div
            class="topbar-seg"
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
                  class={`topbar-seg-btn tabular-nums ${active ? 'is-active' : ''}`}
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
            class="topbar-seg-btn"
            title={`界面密度：${DENSITY_LABEL[state.density]}（点击切换宽松 / 标准 / 高密）`}
            aria-label={`切换界面密度，当前${DENSITY_LABEL[state.density]}`}
            onClick={() => cockpitActions.cycleDensity()}
          >
            {DENSITY_LABEL[state.density]}
          </button>

          <span
            class={`fresh-badge ${fresh.cls} tabular-nums`}
            title={
              state.freshness.updatedAt
                ? `数据源 ${state.freshness.status} · 更新于 ${state.freshness.updatedAt}`
                : `数据源 ${state.freshness.status}`
            }
          >
            {fresh.text}
          </span>

          <button
            type="button"
            class={`topbar-seg-btn mono ${state.rightCollapsed ? 'is-active' : ''}`}
            title={state.rightCollapsed ? '展开右栏' : '收起右栏'}
            aria-label={state.rightCollapsed ? '展开右栏' : '收起右栏'}
            aria-pressed={state.rightCollapsed}
            onClick={() => cockpitActions.toggleRightCollapsed()}
          >
            ]
          </button>

          <button
            type="button"
            class={`topbar-seg-btn mobile-only-btn ${state.mobileDrawer === 'right' ? 'is-active' : ''}`}
            aria-label="打开右侧风控面板"
            aria-expanded={state.mobileDrawer === 'right'}
            onClick={() =>
              cockpitActions.setMobileDrawer(state.mobileDrawer === 'right' ? null : 'right')
            }
          >
            风控
          </button>
        </div>
      </header>

      <div
        class="three-pane-grid"
        style={{
          '--left-w': `${leftW}px`,
          '--right-w': `${rightW}px`,
          flex: '1 1 auto',
          minHeight: 0,
        }}
      >
        {state.mobileDrawer !== null ? (
          <div class="drawer-backdrop is-drawer-open" aria-hidden="true" onClick={closeDrawer} />
        ) : null}

        <aside
          class={`pane-surface pane-left ${state.leftCollapsed ? 'is-collapsed' : ''} ${
            state.mobileDrawer === 'left' ? 'is-drawer-open' : ''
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
          class={`pane-resizer ${draggingSide === 'left' ? 'is-dragging' : ''}`}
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

        <section class="pane-surface pane-center" aria-label={title}>
          {centerPane}
        </section>

        <div
          class={`pane-resizer ${draggingSide === 'right' ? 'is-dragging' : ''}`}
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
          class={`pane-surface pane-right ${state.rightCollapsed ? 'is-collapsed' : ''} ${
            state.mobileDrawer === 'right' ? 'is-drawer-open' : ''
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
