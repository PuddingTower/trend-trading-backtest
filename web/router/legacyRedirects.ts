export interface LegacyRedirectSpec {
  filename: string;
  title: string;
  targetBase: string;
  defaultRoute: string;
  legacyHashMap?: Record<string, string>;
}

const SHARED_GENGGUI_HASH_MAP: Record<string, string> = {
  '#sectors': '/radar',
  '#uzi': '/radar?layer=uzi',
  '#arena': '/arena',
  '#skills': '/library?tab=rules',
  '#videos': '/library?tab=videos',
};

export const LEGACY_REDIRECT_SPECS: LegacyRedirectSpec[] = [
  {
    filename: 'genggui.html',
    title: '耿鬼观测台 · 烛台簿',
    targetBase: './index.html',
    defaultRoute: '/today',
    legacyHashMap: SHARED_GENGGUI_HASH_MAP,
  },
  {
    filename: 'observatory/index.html',
    title: '观测台 · 烛台簿',
    targetBase: '../index.html',
    defaultRoute: '/today',
    legacyHashMap: SHARED_GENGGUI_HASH_MAP,
  },
  {
    filename: 'uzi.html',
    title: 'UZI排雷 · 烛台簿',
    targetBase: './index.html',
    defaultRoute: '/radar?layer=uzi',
  },
  {
    filename: 'incubator.html',
    title: '赛场孵化 · 烛台簿',
    targetBase: './index.html',
    defaultRoute: '/arena?tab=incubator',
  },
  {
    filename: 'ashare.html',
    title: 'A股工作台 · 烛台簿',
    targetBase: './index.html',
    defaultRoute: '/workbench/ashare',
  },
  {
    filename: 'futures.html',
    title: '期货工作台 · 烛台簿',
    targetBase: './index.html',
    defaultRoute: '/workbench/futures',
  },
  {
    filename: 'futures_replay_trader.html',
    title: '期货复盘 · 烛台簿',
    targetBase: './index.html',
    defaultRoute: '/workbench/futures',
  },
  {
    filename: 'trendline_algorithms.html',
    title: '趋势线算法 · 烛台簿',
    targetBase: './index.html',
    defaultRoute: '/library?tab=algorithms',
  },
];

export function renderLegacyRedirectHtml(spec: LegacyRedirectSpec): string {
  const hashMapJson = spec.legacyHashMap ? JSON.stringify(spec.legacyHashMap) : '{}';
  const fallbackHref = `${spec.targetBase}#${spec.defaultRoute}`;
  const html =
    `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">` +
    `<meta http-equiv="refresh" content="0;url=${fallbackHref}">` +
    `<title>${spec.title}</title>` +
    `<script>(function(){var m=${hashMapJson};var h=location.hash||'';` +
    `var r=m[h]||(h.indexOf('#/')===0?h.slice(1):'${spec.defaultRoute}');` +
    `var q=location.search?location.search.slice(1):'';` +
    `if(q)r+=(r.indexOf('?')>=0?'&':'?')+q;` +
    `location.replace('${spec.targetBase}#'+r);})();</script></head>` +
    `<body><a href="${fallbackHref}">进入烛台簿 v2.0</a></body></html>`;

  const bytes = new TextEncoder().encode(html).length;
  if (bytes >= 1024) {
    throw new Error(`Legacy redirect ${spec.filename} exceeds 1 KB (${bytes} bytes)`);
  }
  return html;
}
