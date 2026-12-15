import type { VNode } from 'preact';
import { useEffect } from 'preact/hooks';
import { AppRail } from './components/AppRail';
import { CommandPalette } from './components/CommandPalette';
import { SystemDrawer } from './components/SystemDrawer';
import { useHashRoute } from './router/router';
import { cockpitActions, getCockpitState } from './store/cockpitStore';
import { WorkspaceRouterView } from './workspaces/WorkspaceViews';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export function App(): VNode {
  const route = useHashRoute();

  useEffect(() => {
    void cockpitActions.bootstrapCockpitData();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && key === 'k') {
        e.preventDefault();
        const cur = getCockpitState();
        cockpitActions.setPaletteOpen(!cur.paletteOpen);
        return;
      }

      if (e.key === 'Escape') {
        const cur = getCockpitState();
        if (cur.paletteOpen) {
          e.preventDefault();
          cockpitActions.setPaletteOpen(false);
          return;
        }
        if (cur.systemDrawerOpen) {
          e.preventDefault();
          cockpitActions.setSystemDrawerOpen(false);
          return;
        }
        if (cur.mobileDrawer) {
          e.preventDefault();
          cockpitActions.setMobileDrawer(null);
          return;
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;

      if (e.key === '/') {
        e.preventDefault();
        cockpitActions.setPaletteOpen(true);
        return;
      }
      if (e.key === '1') {
        cockpitActions.setLayer('L0');
        return;
      }
      if (e.key === '2') {
        cockpitActions.setLayer('L1');
        return;
      }
      if (e.key === '3') {
        cockpitActions.setLayer('L2');
        return;
      }
      if (e.key === '[') {
        cockpitActions.toggleLeftCollapsed();
        return;
      }
      if (e.key === ']') {
        cockpitActions.toggleRightCollapsed();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div class="cockpit-app">
      <AppRail route={route} />
      <div class="cockpit-main">
        <WorkspaceRouterView route={route} />
      </div>
      <CommandPalette />
      <SystemDrawer />
    </div>
  );
}
