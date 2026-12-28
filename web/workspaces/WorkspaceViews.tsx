import { Component, type ComponentChildren, type ComponentType, type VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ThreePaneShell } from '../components/ThreePaneShell';
import type { RouteState } from '../router/router';
import {
  cockpitActions,
  useCockpitStore,
  type CockpitState,
} from '../store/cockpitStore';
import { TodayWorkspace } from './today/TodayWorkspace';

type WorkspaceProps = { route: RouteState; store: CockpitState };

interface BoundaryProps {
  resetKey: string;
  children: ComponentChildren;
}

interface BoundaryState {
  err: string | null;
}

class WorkspaceErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { err: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { err: error instanceof Error ? error.message : String(error) };
  }

  componentDidUpdate(prevProps: BoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.err) {
      this.setState({ err: null });
    }
  }

  render() {
    if (this.state.err) {
      return (
        <div class="pane-scroll">
          <div class="ws-hair-panel">
            <h3 class="ws-h3" style={{ marginBottom: '6px' }}>工作区加载出现异常</h3>
            <div class="ws-sub" style={{ marginBottom: '10px' }}>{this.state.err}</div>
            <button
              type="button"
              class="ws-sm-btn is-primary"
              onClick={() => this.setState({ err: null })}
            >
              重新载入当前视图
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const loadedComponents: Partial<Record<RouteState['workspace'], ComponentType<WorkspaceProps>>> = {};
const inflightLoads: Partial<Record<RouteState['workspace'], Promise<ComponentType<WorkspaceProps>>>> = {};

function loadSecondaryWorkspace(
  ws: Exclude<RouteState['workspace'], 'today'>,
): Promise<ComponentType<WorkspaceProps>> {
  if (loadedComponents[ws]) {
    return Promise.resolve(loadedComponents[ws]!);
  }
  if (inflightLoads[ws]) {
    return inflightLoads[ws]!;
  }

  let loader: Promise<ComponentType<WorkspaceProps>>;
  if (ws === 'workbench') {
    loader = import('./workbench/WorkbenchWorkspace').then((m) => m.WorkbenchWorkspace);
  } else if (ws === 'radar') {
    loader = import('./radar/RadarWorkspace').then((m) => m.RadarWorkspace);
  } else if (ws === 'arena') {
    loader = import('./arena/ArenaWorkspace').then((m) => m.ArenaWorkspace);
  } else {
    loader = import('./library/LibraryWorkspace').then((m) => m.LibraryWorkspace);
  }

  const tracked = loader.then((Comp) => {
    loadedComponents[ws] = Comp;
    return Comp;
  });
  inflightLoads[ws] = tracked;
  return tracked;
}

const WORKSPACE_LOADING_META: Record<
  Exclude<RouteState['workspace'], 'today'>,
  { code: string; title: string; subtitle: string }
> = {
  workbench: {
    code: '02',
    title: '复盘与回测',
    subtitle: '载入复盘与回测...',
  },
  radar: {
    code: '03',
    title: '行业与排雷',
    subtitle: '载入行业与排雷...',
  },
  arena: {
    code: '04',
    title: '策略赛场',
    subtitle: '载入策略赛场...',
  },
  library: {
    code: '05',
    title: '研究与日志',
    subtitle: '载入研究与日志...',
  },
};

function DeferredWorkspaceHost({
  workspace,
  route,
  store,
}: {
  workspace: Exclude<RouteState['workspace'], 'today'>;
  route: RouteState;
  store: CockpitState;
}): VNode {
  const [loaded, setLoaded] = useState<{ comp: ComponentType<WorkspaceProps> | null }>(() => ({
    comp: loadedComponents[workspace] || null,
  }));

  useEffect(() => {
    const cached = loadedComponents[workspace];
    if (cached) {
      setLoaded({ comp: cached });
      return;
    }
    let active = true;
    void loadSecondaryWorkspace(workspace).then((Comp) => {
      if (active) setLoaded({ comp: Comp });
    });
    return () => {
      active = false;
    };
  }, [workspace]);

  if (loaded.comp) {
    const ActiveComp = loaded.comp;
    return <ActiveComp route={route} store={store} />;
  }

  const meta = WORKSPACE_LOADING_META[workspace];
  return (
    <ThreePaneShell
      route={route}
      workspaceCode={meta.code}
      showRibbon
      title={meta.title}
      subtitle={meta.subtitle}
      leftTitle="准备观察池"
      rightTitle="准备风控面板"
      leftPane={<div class="ws-muted">载入中...</div>}
      centerPane={
        <div class="pane-scroll">
          <div class="ws-muted">{meta.subtitle}</div>
        </div>
      }
      rightPane={<div class="ws-muted">载入中...</div>}
    />
  );
}

export function WorkspaceRouterView({ route }: { route: RouteState }): VNode {
  const store = useCockpitStore();

  useEffect(() => {
    void cockpitActions.bootstrapCockpitData();
    // Idle background warm-preload so clicking any 56px Rail workspace transitions in < 2ms with zero white screen
    if (typeof window !== 'undefined') {
      const warmAll = () => {
        void loadSecondaryWorkspace('radar');
        void loadSecondaryWorkspace('workbench');
        void loadSecondaryWorkspace('arena');
        void loadSecondaryWorkspace('library');
      };
      const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => number })
        .requestIdleCallback;
      if (typeof ric === 'function') {
        const id = ric(warmAll);
        return () => {
          const cic = (window as unknown as { cancelIdleCallback?: (h: number) => void })
            .cancelIdleCallback;
          cic?.(id);
        };
      }
      const timer = window.setTimeout(warmAll, 180);
      return () => window.clearTimeout(timer);
    }
    return;
  }, []);

  useEffect(() => {
    if (route.workspace === 'library') {
      void cockpitActions.ensureVideosDigest();
    }
  }, [route.workspace]);

  if (route.workspace === 'today') {
    return (
      <WorkspaceErrorBoundary resetKey={route.rawHash}>
        <TodayWorkspace route={route} store={store} />
      </WorkspaceErrorBoundary>
    );
  }

  return (
    <WorkspaceErrorBoundary resetKey={route.rawHash}>
      <DeferredWorkspaceHost
        key={route.workspace}
        workspace={route.workspace}
        route={route}
        store={store}
      />
    </WorkspaceErrorBoundary>
  );
}
