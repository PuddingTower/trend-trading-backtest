import type { ComponentType, VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { AppRail } from './components/AppRail';
import { navigateTo, useHashRoute } from './router/router';
import { cockpitActions, getCockpitState, useCockpitStore } from './store/cockpitStore';
import { WorkspaceRouterView } from './workspaces/WorkspaceViews';

type OverlayComp = ComponentType;
let cachedPalette: OverlayComp | null = null;
let cachedDrawer: OverlayComp | null = null;
let palettePromise: Promise<OverlayComp> | null = null;
let drawerPromise: Promise<OverlayComp> | null = null;

function loadCommandPalette(): Promise<OverlayComp> {
  if (cachedPalette) return Promise.resolve(cachedPalette);
  if (!palettePromise) {
    palettePromise = import('./components/CommandPalette').then((m) => {
      cachedPalette = m.CommandPalette;
      return m.CommandPalette;
    });
  }
  return palettePromise;
}

function loadSystemDrawer(): Promise<OverlayComp> {
  if (cachedDrawer) return Promise.resolve(cachedDrawer);
  if (!drawerPromise) {
    drawerPromise = import('./components/SystemDrawer').then((m) => {
      cachedDrawer = m.SystemDrawer;
      return m.SystemDrawer;
    });
  }
  return drawerPromise;
}

function DeferredOverlays(): VNode {
  const { paletteOpen, systemDrawerOpen } = useCockpitStore();
  const [PaletteComp, setPaletteComp] = useState<OverlayComp | null>(() => cachedPalette);
  const [DrawerComp, setDrawerComp] = useState<OverlayComp | null>(() => cachedDrawer);

  useEffect(() => {
    if (paletteOpen && !PaletteComp) {
      void loadCommandPalette().then((Comp) => setPaletteComp(() => Comp));
    }
  }, [paletteOpen, PaletteComp]);

  useEffect(() => {
    if (systemDrawerOpen && !DrawerComp) {
      void loadSystemDrawer().then((Comp) => setDrawerComp(() => Comp));
    }
  }, [systemDrawerOpen, DrawerComp]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const warm = () => {
      void loadCommandPalette().then((Comp) => setPaletteComp(() => Comp));
      void loadSystemDrawer().then((Comp) => setDrawerComp(() => Comp));
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => number })
      .requestIdleCallback;
    if (typeof ric === 'function') {
      const id = ric(warm);
      return () => {
        const cic = (window as unknown as { cancelIdleCallback?: (h: number) => void })
          .cancelIdleCallback;
        cic?.(id);
      };
    }
    const timer = window.setTimeout(warm, 240);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <>
      {PaletteComp ? <PaletteComp /> : null}
      {DrawerComp ? <DrawerComp /> : null}
    </>
  );
}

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
    let chordAt = 0;
    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && key === 'k') {
        e.preventDefault();
        const cur = getCockpitState();
        cockpitActions.setPaletteOpen(!cur.paletteOpen);
        return;
      }

      if (e.key === 'Escape') {
        chordAt = 0;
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

      const now = Date.now();
      if (chordAt && now - chordAt <= 900) {
        chordAt = 0;
        if (key === 't') { e.preventDefault(); navigateTo('today'); return; }
        if (key === 'w') { e.preventDefault(); navigateTo('workbench', { market: 'ashare' }); return; }
        if (key === 'r') { e.preventDefault(); navigateTo('radar'); return; }
        if (key === 'a') { e.preventDefault(); navigateTo('arena'); return; }
        if (key === 'l') { e.preventDefault(); navigateTo('library'); return; }
      }
      if (key === 'g') {
        chordAt = now;
        return;
      }
      chordAt = 0;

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
      <DeferredOverlays />
    </div>
  );
}
