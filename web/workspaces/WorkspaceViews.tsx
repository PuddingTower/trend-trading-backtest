import type { ComponentType, VNode } from 'preact';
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
  { title: string; subtitle: string }
> = {
  workbench: {
    title: '② 复盘与回测',
    subtitle: '正在挂载 120fps 三层 Canvas 引擎与多核 Worker 池...',
  },
  radar: {
    title: '③ 行业与排雷',
    subtitle: '正在挂载 90 行业虚拟列表与 UZI 买前排雷图层...',
  },
  arena: {
    title: '④ 赛场与孵化',
    subtitle: '正在挂载 11 席虚拟盘净值对比与策略打假车间...',
  },
  library: {
    title: '⑤ 规则与精读',
    subtitle: '正在挂载 37 期视频精读、趋势线算法画布与复盘日志...',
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
  const [Comp, setComp] = useState<ComponentType<WorkspaceProps> | null>(
    () => loadedComponents[workspace] || null,
  );

  useEffect(() => {
    const cached = loadedComponents[workspace];
    if (cached) {
      setComp(() => cached);
      return;
    }
    let active = true;
    void loadSecondaryWorkspace(workspace).then((Loaded) => {
      if (active) setComp(() => Loaded);
    });
    return () => {
      active = false;
    };
  }, [workspace]);

  if (Comp) {
    return <Comp route={route} store={store} />;
  }

  const meta = WORKSPACE_LOADING_META[workspace];
  return (
    <ThreePaneShell
      route={route}
      title={meta.title}
      subtitle={meta.subtitle}
      leftTitle="准备观察池"
      rightTitle="准备风控面板"
      leftPane={<div class="ws-muted">加载中...</div>}
      centerPane={
        <div class="pane-scroll">
          <div class="ws-muted">{meta.subtitle}</div>
        </div>
      }
      rightPane={<div class="ws-muted">加载中...</div>}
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
    return <TodayWorkspace route={route} store={store} />;
  }

  return (
    <DeferredWorkspaceHost
      workspace={route.workspace}
      route={route}
      store={store}
    />
  );
}
