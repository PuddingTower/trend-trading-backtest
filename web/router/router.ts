import { useEffect, useState } from 'preact/hooks';

export type WorkspaceId = 'today' | 'workbench' | 'radar' | 'arena' | 'library';
export type MarketKind = 'ashare' | 'futures';

export interface RouteState {
  workspace: WorkspaceId;
  market: MarketKind;
  query: Record<string, string>;
  rawHash: string;
}

export const WORKSPACE_META: Array<{
  id: WorkspaceId;
  num: string;
  label: string;
  shortLabel: string;
  href: string;
}> = [
  { id: 'today', num: '01', label: '今日中枢', shortLabel: '今日', href: '#/today' },
  { id: 'workbench', num: '02', label: '复盘与回测', shortLabel: '复盘', href: '#/workbench/ashare' },
  { id: 'radar', num: '03', label: '行业与排雷', shortLabel: '行业', href: '#/radar' },
  { id: 'arena', num: '04', label: '策略赛场', shortLabel: '赛场', href: '#/arena' },
  { id: 'library', num: '05', label: '研究与日志', shortLabel: '精读', href: '#/library' },
];

export function parseHashRoute(hashStr = ''): RouteState {
  const raw = String(hashStr || '').trim();
  const stripped = raw.replace(/^#/, '');
  const qIdx = stripped.indexOf('?');
  const pathPart = (qIdx >= 0 ? stripped.slice(0, qIdx) : stripped).replace(/^\/+/, '').toLowerCase();
  const searchPart = qIdx >= 0 ? stripped.slice(qIdx + 1) : '';

  const query: Record<string, string> = {};
  if (searchPart) {
    const params = new URLSearchParams(searchPart);
    params.forEach((v, k) => {
      query[k] = v;
    });
  }

  let workspace: WorkspaceId = 'today';
  let market: MarketKind = 'ashare';

  if (!pathPart || pathPart === 'today' || pathPart === 'hub' || pathPart === 'dashboard') {
    workspace = 'today';
  } else if (pathPart.startsWith('workbench')) {
    workspace = 'workbench';
    const seg = pathPart.split('/')[1] || '';
    if (seg === 'futures' || query.market === 'futures') {
      market = 'futures';
    }
  } else if (pathPart.startsWith('radar') || pathPart === 'sectors' || pathPart === 'uzi') {
    workspace = 'radar';
    if (pathPart === 'uzi' && !query.layer) query.layer = 'uzi';
  } else if (pathPart.startsWith('arena') || pathPart === 'incubator' || pathPart === 'audit') {
    workspace = 'arena';
    if (pathPart === 'incubator' && !query.tab) query.tab = 'incubator';
  } else if (pathPart.startsWith('library') || pathPart === 'videos' || pathPart === 'skills' || pathPart === 'rules') {
    workspace = 'library';
    if (pathPart === 'videos' && !query.tab) query.tab = 'videos';
    if ((pathPart === 'skills' || pathPart === 'rules') && !query.tab) query.tab = 'rules';
  }

  return {
    workspace,
    market,
    query,
    rawHash: raw || '#/today',
  };
}

export function buildHashHref(
  workspace: WorkspaceId,
  opts?: { market?: MarketKind; query?: Record<string, string | undefined> },
): string {
  let base = `#/${workspace}`;
  if (workspace === 'workbench') {
    base = `#/workbench/${opts?.market === 'futures' ? 'futures' : 'ashare'}`;
  }
  const params = new URLSearchParams();
  if (opts?.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== '') {
        params.set(k, v);
      }
    }
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function navigateTo(
  workspace: WorkspaceId,
  opts?: { market?: MarketKind; query?: Record<string, string | undefined> },
): void {
  if (typeof window === 'undefined') return;
  const target = buildHashHref(workspace, opts);
  if (window.location.hash !== target) {
    window.location.hash = target;
  }
}

export function useHashRoute(): RouteState {
  const getInitial = () => {
    if (typeof window === 'undefined') return parseHashRoute('#/today');
    return parseHashRoute(window.location.hash);
  };

  const [route, setRoute] = useState<RouteState>(getInitial);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
      window.history.replaceState(null, '', '#/today');
      setRoute(parseHashRoute('#/today'));
    }
    const onHashChange = () => {
      setRoute(parseHashRoute(window.location.hash));
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return route;
}
