import type { VNode } from 'preact';
import { WORKSPACE_META, navigateTo, type RouteState, type WorkspaceId } from '../router/router';
import {
  cockpitActions,
  useCockpitStore,
  type FreshnessStatus,
} from '../store/cockpitStore';
import { BrandMark, HardwareLed, Icon, type IconName, type LedTone } from './Icons';

export interface AppRailProps {
  route: RouteState;
}

const WORKSPACE_INDEX: Record<WorkspaceId, string> = {
  today: '01',
  workbench: '02',
  radar: '03',
  arena: '04',
  library: '05',
};

const WORKSPACE_ICON: Record<WorkspaceId, IconName> = {
  today: 'today',
  workbench: 'workbench',
  radar: 'radar',
  arena: 'arena',
  library: 'library',
};

const WORKSPACE_TITLE: Record<WorkspaceId, string> = {
  today: '01 今日中枢 (g t)',
  workbench: '02 复盘与回测 (g w)',
  radar: '03 行业与排雷 (g r)',
  arena: '04 策略赛场 (g a)',
  library: '05 研究与日志 (g l)',
};

function freshnessLedTone(status: FreshnessStatus): LedTone {
  if (status === 'LIVE') return 'live';
  if (status === 'DELAYED') return 'warn';
  return 'veto';
}

function WorkspaceButtons({
  activeWorkspace,
  onSelect,
}: {
  activeWorkspace: WorkspaceId;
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
            class={`rail-btn${active ? ' is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            title={WORKSPACE_TITLE[w.id] || `${WORKSPACE_INDEX[w.id]} ${w.label}`}
            onClick={() => onSelect(w.id)}
          >
            <Icon name={WORKSPACE_ICON[w.id]} size={18} />
            <span class="rail-btn-label">{w.shortLabel}</span>
          </button>
        );
      })}
    </>
  );
}

/**
 * Primary navigation rail:
 * - Desktop: 52px machined vertical rail (01-06 including Replay Pro) + ⌘K, 1-click Theme, System Drawer.
 * - Mobile (<=1023px): Clean 6-slot bottom bar including Replay Pro (>=44px touch targets).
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

  const handleToggleTheme = () => {
    cockpitActions.toggleTheme();
  };

  const ledTone = freshnessLedTone(state.freshness.status);

  return (
    <>
      <aside class="app-rail" aria-label="主导航">
        <button
          type="button"
          class="rail-brand"
          title="烛台簿 · Candle Ledger (返回今日中枢)"
          aria-label="返回今日中枢"
          onClick={() => handleWorkspaceClick('today')}
        >
          <BrandMark size={20} />
        </button>

        <nav class="rail-nav" aria-label="六大工作区">
          <WorkspaceButtons activeWorkspace={route.workspace} onSelect={handleWorkspaceClick} />
          <a
            href="./replay.html"
            class="rail-btn"
            title="06 回放终端 (Replay · 独立全屏 K 线回放)"
          >
            <Icon name="replay" size={18} />
            <span class="rail-btn-label">回放</span>
          </a>
        </nav>

        <div class="rail-footer">
          <button
            type="button"
            class={`rail-btn${state.paletteOpen ? ' is-active' : ''}`}
            title="全局命令面板 (⌘K / /)"
            aria-label="全局命令面板"
            aria-expanded={state.paletteOpen}
            onClick={handleOpenPalette}
          >
            <Icon name="command" size={17} />
            <span class="rail-btn-label mono">⌘K</span>
          </button>

          <button
            type="button"
            class="rail-btn"
            title={
              state.theme === 'dark'
                ? '切换至 Alabaster 浅色模式'
                : '切换至 Obsidian 深色模式'
            }
            aria-label="切换深浅主题"
            onClick={handleToggleTheme}
          >
            <Icon name={state.theme === 'dark' ? 'sun' : 'moon'} size={17} />
            <span class="rail-btn-label">{state.theme === 'dark' ? '浅色' : '深色'}</span>
          </button>

          <button
            type="button"
            class={`rail-btn${state.systemDrawerOpen ? ' is-active' : ''}`}
            title="系统设置与数据链路"
            aria-label="系统设置与数据链路"
            aria-expanded={state.systemDrawerOpen}
            onClick={handleToggleSystemDrawer}
          >
            <span class="rail-icon-wrap">
              <Icon name="settings" size={17} />
              <span class="rail-led-badge" aria-hidden="true">
                <HardwareLed tone={ledTone} size={6} />
              </span>
            </span>
            <span class="rail-btn-label">系统</span>
          </button>
        </div>
      </aside>

      <nav class="mobile-bottom-nav" aria-label="移动端主导航">
        <WorkspaceButtons activeWorkspace={route.workspace} onSelect={handleWorkspaceClick} />
        <a
          href="./replay.html"
          class="rail-btn"
          title="06 回放终端 (Replay)"
        >
          <Icon name="replay" size={18} />
          <span class="rail-btn-label">回放</span>
        </a>
      </nav>
    </>
  );
}
