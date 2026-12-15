import type { TargetedInputEvent, TargetedKeyboardEvent, VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { navigateTo } from '../router/router';
import {
  cockpitActions,
  getCockpitState,
  useCockpitStore,
  type DensityMode,
  type DisclosureLayer,
  type ThemeMode,
  type UpDownMode,
  type VideoEpisode,
} from '../store/cockpitStore';
import { formatPrice, formatSignedPct } from '../utils/format';

type PaletteGroupId =
  | 'workspaces'
  | 'markets'
  | 'stocks'
  | 'sectors'
  | 'rules'
  | 'videos'
  | 'actions';

interface PaletteItem {
  key: string;
  group: PaletteGroupId;
  groupLabel: string;
  code?: string;
  title: string;
  subtitle?: string;
  badgeText?: string;
  badgeTone?: 'up' | 'down' | 'warn' | 'flat';
  priceText?: string;
  pctText?: string;
  pctTone?: 'up' | 'down' | 'warn' | 'flat';
  hint?: string;
  codeLower: string;
  titleLower: string;
  searchLower: string;
  onSelect: () => void;
}

interface PaletteGroupBlock {
  group: PaletteGroupId;
  label: string;
  items: PaletteItem[];
}

interface BuiltinRuleEntry {
  id: string;
  title: string;
  badge: string;
  subtitle: string;
  keywords: string;
}

const BUILTIN_STRATEGY_RULES: readonly BuiltinRuleEntry[] = [
  {
    id: 'maCross',
    title: '双均线交叉',
    badge: '均线趋势',
    subtitle: '短期与中长期均线金叉/死叉信号',
    keywords: 'macross ma cross 双均线 交叉 均线',
  },
  {
    id: 'donchianBreak',
    title: '唐奇安通道突破 2N止损',
    badge: '海龟 M3',
    subtitle: '20/55日高点突破 · 0.5N加仓 · 2N止损',
    keywords: 'donchianbreak donchian turtle m3 海龟 唐奇安 通道 突破 2n 55日',
  },
  {
    id: 'dualThrust',
    title: 'Dual Thrust',
    badge: '日内突破',
    subtitle: '前N日波幅区间上下轨对称突破',
    keywords: 'dualthrust dual thrust 日内 区间 突破',
  },
  {
    id: 'macdTrend',
    title: 'MACD 趋势',
    badge: '动量趋势',
    subtitle: 'DIF/DEA 零轴与柱状线趋势过滤',
    keywords: 'macdtrend macd dif dea 趋势 动量',
  },
  {
    id: 'genggui_2_0',
    title: '2.0 轮回化势诀九宫格',
    badge: '耿鬼 2.0',
    subtitle: '全A高压线总仓位阀门 · 大小级别3×3九宫格',
    keywords: 'genggui_2_0 genggui 2.0 轮回化势诀 九宫格 高压线 阀门 耿鬼',
  },
  {
    id: 'avalon_3_0',
    title: '3.0 Avalon 水平箱体',
    badge: 'Avalon 3.0',
    subtitle: '去斜线水平箱体 · 1%-2% 以损定仓',
    keywords: 'avalon_3_0 avalon 3.0 水平箱体 以损定仓 1% 耿鬼',
  },
  {
    id: 'minervini_m4',
    title: 'Minervini VCP 支点',
    badge: 'VCP M4',
    subtitle: '趋势模板8条件 · 波动收缩支点突破',
    keywords: 'minervini_m4 minervini m4 vcp 支点 pivot 趋势模板 魔法师',
  },
];

const WORKSPACE_ITEMS_SPEC: ReadonlyArray<{
  id: string;
  title: string;
  subtitle: string;
  hint: string;
  keywords: string;
  run: () => void;
}> = [
  {
    id: 'today',
    title: '① 今日中枢',
    subtitle: '全A高压线 · 今日发车结论 · P0待办',
    hint: '#/today',
    keywords: 'today hub 今日中枢 门户 首页 发车',
    run: () => navigateTo('today'),
  },
  {
    id: 'workbench-ashare',
    title: '② 复盘与回测 · A股 (T+1)',
    subtitle: '120fps三层K线 · 100股整手 · 2N反算器',
    hint: '#/workbench/ashare',
    keywords: 'workbench ashare a股 股票 复盘 回测 t+1',
    run: () => navigateTo('workbench', { market: 'ashare' }),
  },
  {
    id: 'workbench-futures',
    title: '② 复盘与回测 · 期货 (T+0)',
    subtitle: '双向持仓 · 保证金 · 逐日盯市与主连复盘',
    hint: '#/workbench/futures',
    keywords: 'workbench futures 期货 商品 复盘 回测 t+0',
    run: () => navigateTo('workbench', { market: 'futures' }),
  },
  {
    id: 'radar',
    title: '③ 行业与排雷 (90行业)',
    subtitle: '九宫格轮动 · 90二级行业 · 38信号股',
    hint: '#/radar',
    keywords: 'radar sectors 90行业 九宫格 行业 排雷',
    run: () => navigateTo('radar'),
  },
  {
    id: 'radar-uzi',
    title: '③ 行业与排雷 · UZI买前排雷图层',
    subtitle: '红黄绿灯二审 · VisualCritic形态评估',
    hint: '#/radar?layer=uzi',
    keywords: 'radar uzi 排雷 红黄绿灯 买前排雷 图层',
    run: () => navigateTo('radar', { query: { layer: 'uzi' } }),
  },
  {
    id: 'arena',
    title: '④ 赛场与孵化 · Skill对决',
    subtitle: 'S2 20万实盘结算 · 多策略净值回撤对比',
    hint: '#/arena',
    keywords: 'arena skill 赛场 对决 虚拟盘 净值',
    run: () => navigateTo('arena'),
  },
  {
    id: 'arena-incubator',
    title: '④ 赛场与孵化 · 策略打假车间',
    subtitle: 'CSCV过拟合 · 样本外与滑点打假孵化器',
    hint: '#/arena?tab=incubator',
    keywords: 'arena incubator 孵化 打假 车间 cscv 样本外',
    run: () => navigateTo('arena', { query: { tab: 'incubator' } }),
  },
  {
    id: 'library-videos',
    title: '⑤ 规则与精读 · 视频精读库',
    subtitle: '5大系列37期B站复盘与全模态笔记',
    hint: '#/library?tab=videos',
    keywords: 'library videos 视频精读 37期 bilibili b站',
    run: () => navigateTo('library', { query: { tab: 'videos' } }),
  },
  {
    id: 'library-algorithms',
    title: '⑤ 规则与精读 · 趋势线算法画布',
    subtitle: '对数左包络高压线 · 水平箱体算法实验',
    hint: '#/library?tab=algorithms',
    keywords: 'library algorithms trendline 趋势线 算法画布',
    run: () => navigateTo('library', { query: { tab: 'algorithms' } }),
  },
];

const EMPTY_LIMITS: Record<PaletteGroupId, number> = {
  workspaces: 9,
  markets: 16,
  stocks: 12,
  sectors: 12,
  rules: 7,
  videos: 8,
  actions: 6,
};

const GROUP_ORDER: readonly PaletteGroupId[] = [
  'workspaces',
  'markets',
  'stocks',
  'sectors',
  'rules',
  'videos',
  'actions',
];

const GROUP_LABELS: Record<PaletteGroupId, string> = {
  workspaces: '工作区',
  markets: '指数与期货',
  stocks: '信号股池',
  sectors: '90 行业',
  rules: '策略规则',
  videos: '视频精读',
  actions: '系统动作',
};

const DENSITY_LABELS: Record<DensityMode, string> = {
  spacious: '宽松',
  standard: '标准',
  compact: '高密',
};

const LAYER_LABELS: Record<DisclosureLayer, string> = {
  L0: '极简',
  L1: '扫描',
  L2: '全量',
};

const THEME_LABELS: Record<ThemeMode, string> = {
  light: 'Stripe Light',
  dark: 'Night Dark',
};

const UPDOWN_LABELS: Record<UpDownMode, string> = {
  cn: '红涨绿跌',
  intl: '绿涨红跌',
};

function dirToTone(dir: 'up' | 'down' | 'flat'): 'up' | 'down' | 'flat' {
  return dir;
}

function signalBadgeTone(sig: string): 'up' | 'down' | 'warn' | 'flat' {
  if (sig === 'B1' || sig === 'B2') return 'up';
  if (sig === 'PRE_B') return 'warn';
  if (sig === 'S') return 'down';
  return 'flat';
}

function cellTone(cell: number): 'up' | 'down' | 'warn' | 'flat' {
  if (cell === 6 || cell === 9) return 'up';
  if (cell === 5 || cell === 8) return 'warn';
  if (cell === 1 || cell === 4 || cell === 7) return 'down';
  return 'flat';
}

function toneClassName(tone: 'up' | 'down' | 'warn' | 'flat' | undefined): string {
  if (tone === 'up') return 'tone-up';
  if (tone === 'down') return 'tone-down';
  if (tone === 'warn') return 'tone-warn';
  return 'tone-flat';
}

function fuzzySubsequenceScore(target: string, token: string): number {
  if (!target || !token || token.length > target.length) return 0;
  let ti = 0;
  let qi = 0;
  let streak = 0;
  let score = 0;
  while (ti < target.length && qi < token.length) {
    if (target.charCodeAt(ti) === token.charCodeAt(qi)) {
      score += 6 + streak * 4;
      if (ti === 0) score += 10;
      streak += 1;
      qi += 1;
    } else {
      streak = 0;
    }
    ti += 1;
  }
  return qi === token.length ? Math.min(120, score) : 0;
}

function scoreToken(item: PaletteItem, token: string): number {
  if (!token) return 1;
  if (item.codeLower === token) return 1000;
  if (item.titleLower === token) return 960;
  if (item.codeLower && item.codeLower.startsWith(token)) return 640;
  if (item.titleLower.startsWith(token)) return 520;
  if (item.codeLower && item.codeLower.includes(token)) return 360;
  if (item.titleLower.includes(token)) return 280;
  if (item.searchLower.includes(token)) return 140;

  const codeFuzzy = item.codeLower ? fuzzySubsequenceScore(item.codeLower, token) : 0;
  const titleFuzzy = fuzzySubsequenceScore(item.titleLower, token);
  return Math.max(codeFuzzy, titleFuzzy);
}

function scoreItem(item: PaletteItem, tokens: readonly string[]): number {
  let total = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const s = scoreToken(item, tokens[i]);
    if (s <= 0) return 0;
    total += s;
  }
  return total;
}

export function CommandPalette(): VNode | null {
  const state = useCockpitStore();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state.paletteOpen) return;
    setQuery('');
    setActiveIndex(0);
    void cockpitActions.ensureVideosDigest();
    if (inputRef.current) {
      inputRef.current.focus();
    }
    const rafId =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            if (inputRef.current && typeof document !== 'undefined' && document.activeElement !== inputRef.current) {
              inputRef.current.focus();
            }
          })
        : 0;
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [state.paletteOpen]);

  const baseItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    for (const ws of WORKSPACE_ITEMS_SPEC) {
      const titleLower = ws.title.toLowerCase();
      items.push({
        key: `ws:${ws.id}`,
        group: 'workspaces',
        groupLabel: GROUP_LABELS.workspaces,
        title: ws.title,
        subtitle: ws.subtitle,
        hint: ws.hint,
        codeLower: ws.id.toLowerCase(),
        titleLower,
        searchLower: `${titleLower} ${ws.subtitle.toLowerCase()} ${ws.hint.toLowerCase()} ${ws.keywords}`,
        onSelect: ws.run,
      });
    }

    const indices = state.portalSnapshot?.indices ?? [];
    for (const idx of indices) {
      const pct = formatSignedPct(idx.chgPct);
      const priceText = formatPrice(idx.close, idx.code, 'index');
      const codeLower = (idx.code || '').toLowerCase();
      const titleLower = (idx.name || '').toLowerCase();
      items.push({
        key: `idx:${idx.code}`,
        group: 'markets',
        groupLabel: GROUP_LABELS.markets,
        code: idx.code,
        title: idx.name,
        subtitle: idx.date ? `指数 · ${idx.date}` : '指数',
        badgeText: '指数',
        badgeTone: 'flat',
        priceText,
        pctText: pct.text,
        pctTone: dirToTone(pct.dir),
        codeLower,
        titleLower,
        searchLower: `${codeLower} ${titleLower} 指数 index ashare`,
        onSelect: () => navigateTo('workbench', { market: 'ashare', query: { symbol: idx.code } }),
      });
    }

    const futures = state.portalSnapshot?.futuresSnap ?? [];
    for (const fut of futures) {
      const pct = formatSignedPct(fut.chg);
      const priceText = formatPrice(fut.close, fut.sym, 'futures');
      const codeLower = (fut.sym || '').toLowerCase();
      const titleLower = (fut.name || '').toLowerCase();
      items.push({
        key: `fut:${fut.sym}`,
        group: 'markets',
        groupLabel: GROUP_LABELS.markets,
        code: fut.sym,
        title: fut.name,
        subtitle: fut.date ? `期货连续 · ${fut.date}` : '期货连续',
        badgeText: 'T+0',
        badgeTone: 'flat',
        priceText,
        pctText: pct.text,
        pctTone: dirToTone(pct.dir),
        codeLower,
        titleLower,
        searchLower: `${codeLower} ${titleLower} 期货 futures commodity`,
        onSelect: () => navigateTo('workbench', { market: 'futures', query: { symbol: fut.sym } }),
      });
    }

    const sectors = state.sectorsIndex?.sectors ?? [];
    const sectorNameByCode = new Map<string, string>();
    for (const sec of sectors) {
      sectorNameByCode.set(sec.code, sec.name);
      const pct = formatSignedPct(sec.chg);
      const priceText = formatPrice(sec.close, sec.code, 'index');
      const codeLower = (sec.code || '').toLowerCase();
      const titleLower = (sec.name || '').toLowerCase();
      const rrText = Number.isFinite(sec.rr) ? sec.rr.toFixed(2) : '--';
      const scoreText = Number.isFinite(sec.score) ? sec.score.toFixed(1) : '--';
      items.push({
        key: `sec:${sec.code}`,
        group: 'sectors',
        groupLabel: GROUP_LABELS.sectors,
        code: sec.code,
        title: sec.name,
        subtitle: `RR ${rrText} · 评分 ${scoreText}`,
        badgeText: `#${sec.cell}`,
        badgeTone: cellTone(sec.cell),
        priceText,
        pctText: pct.text,
        pctTone: dirToTone(pct.dir),
        codeLower,
        titleLower,
        searchLower: `${codeLower} ${titleLower} 行业 sector #${sec.cell} ${sec.cell}号`,
        onSelect: () => navigateTo('radar', { query: { sector: sec.code } }),
      });
    }

    const stockPool = state.sectorsIndex?.stockPool ?? [];
    for (const stk of stockPool) {
      const pct = formatSignedPct(stk.chg);
      const priceText = formatPrice(stk.close, stk.code, 'ashare');
      const sectorName = sectorNameByCode.get(stk.sec) ?? stk.sec ?? '';
      const codeLower = (stk.code || '').toLowerCase();
      const titleLower = (stk.name || '').toLowerCase();
      const sigLower = (stk.sig || '').toLowerCase();
      const sigAlias = stk.sig === 'PRE_B' ? 'pre-b preb 临界' : sigLower;
      const rrText = Number.isFinite(stk.rr) ? stk.rr.toFixed(2) : '--';
      items.push({
        key: `stk:${stk.code}`,
        group: 'stocks',
        groupLabel: GROUP_LABELS.stocks,
        code: stk.code,
        title: stk.name,
        subtitle: `${sectorName} · 止损 ${formatPrice(stk.stop, stk.code, 'ashare')} · RR ${rrText}`,
        badgeText: stk.sig,
        badgeTone: signalBadgeTone(stk.sig),
        priceText,
        pctText: pct.text,
        pctTone: dirToTone(pct.dir),
        codeLower,
        titleLower,
        searchLower: `${codeLower} ${titleLower} ${sectorName.toLowerCase()} ${(stk.sec || '').toLowerCase()} ${sigLower} ${sigAlias} 个股`,
        onSelect: () => navigateTo('workbench', { market: 'ashare', query: { symbol: stk.code } }),
      });
    }

    for (const rule of BUILTIN_STRATEGY_RULES) {
      const codeLower = rule.id.toLowerCase();
      const titleLower = rule.title.toLowerCase();
      items.push({
        key: `rule:${rule.id}`,
        group: 'rules',
        groupLabel: GROUP_LABELS.rules,
        code: rule.id,
        title: rule.title,
        subtitle: rule.subtitle,
        badgeText: rule.badge,
        badgeTone: 'flat',
        hint: `#/library?tab=rules&rule=${rule.id}`,
        codeLower,
        titleLower,
        searchLower: `${codeLower} ${titleLower} ${rule.badge.toLowerCase()} ${rule.subtitle.toLowerCase()} ${rule.keywords}`,
        onSelect: () => navigateTo('library', { query: { tab: 'rules', rule: rule.id } }),
      });
    }

    const episodes: readonly VideoEpisode[] =
      state.videosDigest?.episodes && state.videosDigest.episodes.length > 0
        ? state.videosDigest.episodes
        : state.portalSnapshot?.videoDigests?.latestDaily ?? [];
    for (let i = 0; i < episodes.length; i += 1) {
      const ep = episodes[i];
      const codeLower = (ep.bvid || '').toLowerCase();
      const titleLower = (ep.title || '').toLowerCase();
      const seriesLabel = ep.seriesLabel || ep.series || '视频精读';
      const epTag = typeof ep.epNo === 'number' && ep.epNo > 0 ? `EP${ep.epNo}` : ep.date;
      items.push({
        key: `vid:${ep.id || ep.bvid}:${i}`,
        group: 'videos',
        groupLabel: GROUP_LABELS.videos,
        code: ep.bvid,
        title: ep.title,
        subtitle: `${seriesLabel} · ${epTag} · ${ep.duration || ''}`.replace(/ · $/, ''),
        badgeText: seriesLabel,
        badgeTone: 'flat',
        codeLower,
        titleLower,
        searchLower: `${codeLower} ${titleLower} ${(ep.series || '').toLowerCase()} ${seriesLabel.toLowerCase()} ${ep.date || ''} ${(ep.summary || '').toLowerCase()} 视频`,
        onSelect: () => navigateTo('library', { query: { tab: 'videos', ep: ep.bvid } }),
      });
    }

    items.push(
      {
        key: 'act:theme',
        group: 'actions',
        groupLabel: GROUP_LABELS.actions,
        title: '切换夜间模式',
        subtitle: `当前: ${THEME_LABELS[state.theme]} · 点击切换 Light / Night Dark`,
        badgeText: state.theme === 'dark' ? 'Night Dark' : 'Stripe Light',
        badgeTone: 'flat',
        codeLower: 'theme-toggle',
        titleLower: '切换夜间模式',
        searchLower: '切换夜间模式 theme dark light night 夜间 日间 主题',
        onSelect: () => cockpitActions.toggleTheme(),
      },
      {
        key: 'act:updown',
        group: 'actions',
        groupLabel: GROUP_LABELS.actions,
        title: '切换红涨绿跌 / 绿涨红跌',
        subtitle: `当前: ${UPDOWN_LABELS[state.upDownMode]}`,
        badgeText: state.upDownMode === 'cn' ? '▲红/▼绿' : '▲绿/▼红',
        badgeTone: state.upDownMode === 'cn' ? 'up' : 'down',
        codeLower: 'updown-toggle',
        titleLower: '切换红涨绿跌 / 绿涨红跌',
        searchLower: '切换红涨绿跌 绿涨红跌 涨跌配色 cn intl color',
        onSelect: () => {
          const cur = getCockpitState().upDownMode;
          cockpitActions.setUpDownMode(cur === 'cn' ? 'intl' : 'cn');
        },
      },
      {
        key: 'act:layer-l0',
        group: 'actions',
        groupLabel: GROUP_LABELS.actions,
        title: '切换披露层级: L0 极简',
        subtitle: `当前: ${state.layer} (${LAYER_LABELS[state.layer]})`,
        badgeText: 'L0',
        badgeTone: state.layer === 'L0' ? 'warn' : 'flat',
        codeLower: 'l0',
        titleLower: '切换披露层级: l0 极简',
        searchLower: 'l0 极简 披露 layer 渐进披露',
        onSelect: () => cockpitActions.setLayer('L0'),
      },
      {
        key: 'act:layer-l1',
        group: 'actions',
        groupLabel: GROUP_LABELS.actions,
        title: '切换披露层级: L1 扫描',
        subtitle: `当前: ${state.layer} (${LAYER_LABELS[state.layer]})`,
        badgeText: 'L1',
        badgeTone: state.layer === 'L1' ? 'warn' : 'flat',
        codeLower: 'l1',
        titleLower: '切换披露层级: l1 扫描',
        searchLower: 'l1 扫描 披露 layer 渐进披露',
        onSelect: () => cockpitActions.setLayer('L1'),
      },
      {
        key: 'act:layer-l2',
        group: 'actions',
        groupLabel: GROUP_LABELS.actions,
        title: '切换披露层级: L2 全量',
        subtitle: `当前: ${state.layer} (${LAYER_LABELS[state.layer]})`,
        badgeText: 'L2',
        badgeTone: state.layer === 'L2' ? 'warn' : 'flat',
        codeLower: 'l2',
        titleLower: '切换披露层级: l2 全量',
        searchLower: 'l2 全量 披露 layer 渐进披露',
        onSelect: () => cockpitActions.setLayer('L2'),
      },
      {
        key: 'act:density',
        group: 'actions',
        groupLabel: GROUP_LABELS.actions,
        title: '循环切换信息密度 (宽松 / 标准 / 高密)',
        subtitle: `当前: ${DENSITY_LABELS[state.density]}`,
        badgeText: DENSITY_LABELS[state.density],
        badgeTone: 'flat',
        codeLower: 'density-cycle',
        titleLower: '循环切换信息密度 (宽松 / 标准 / 高密)',
        searchLower: 'density 密度 宽松 标准 高密 切换',
        onSelect: () => cockpitActions.cycleDensity(),
      },
    );

    return items;
  }, [
    state.portalSnapshot,
    state.sectorsIndex,
    state.videosDigest,
    state.theme,
    state.upDownMode,
    state.layer,
    state.density,
  ]);

  const { groups, flatItems } = useMemo<{
    groups: PaletteGroupBlock[];
    flatItems: PaletteItem[];
  }>(() => {
    const trimmed = query.trim().toLowerCase();
    const bucket = new Map<PaletteGroupId, Array<{ item: PaletteItem; score: number }>>();

    if (!trimmed) {
      for (const item of baseItems) {
        let list = bucket.get(item.group);
        if (!list) {
          list = [];
          bucket.set(item.group, list);
        }
        if (list.length < EMPTY_LIMITS[item.group]) {
          list.push({ item, score: 1 });
        }
      }

      const outGroups: PaletteGroupBlock[] = [];
      const outFlat: PaletteItem[] = [];
      for (const g of GROUP_ORDER) {
        const entries = bucket.get(g);
        if (!entries || entries.length === 0) continue;
        const items = entries.map((e) => e.item);
        outGroups.push({ group: g, label: GROUP_LABELS[g], items });
        outFlat.push(...items);
      }
      return { groups: outGroups, flatItems: outFlat };
    }

    const tokens = trimmed.split(/\s+/).filter(Boolean);
    for (const item of baseItems) {
      const s = scoreItem(item, tokens);
      if (s <= 0) continue;
      let list = bucket.get(item.group);
      if (!list) {
        list = [];
        bucket.set(item.group, list);
      }
      list.push({ item, score: s });
    }

    const scoredGroups: Array<{
      group: PaletteGroupId;
      orderIdx: number;
      topScore: number;
      items: PaletteItem[];
    }> = [];

    GROUP_ORDER.forEach((g, orderIdx) => {
      const entries = bucket.get(g);
      if (!entries || entries.length === 0) return;
      entries.sort((a, b) => b.score - a.score);
      scoredGroups.push({
        group: g,
        orderIdx,
        topScore: entries[0].score,
        items: entries.slice(0, 24).map((e) => e.item),
      });
    });

    scoredGroups.sort((a, b) => b.topScore - a.topScore || a.orderIdx - b.orderIdx);

    const outGroups: PaletteGroupBlock[] = [];
    const outFlat: PaletteItem[] = [];
    let remaining = 72;
    for (const g of scoredGroups) {
      if (remaining <= 0) break;
      const sliced = g.items.slice(0, remaining);
      remaining -= sliced.length;
      outGroups.push({ group: g.group, label: GROUP_LABELS[g.group], items: sliced });
      outFlat.push(...sliced);
    }
    return { groups: outGroups, flatItems: outFlat };
  }, [baseItems, query]);

  const safeActiveIndex = flatItems.length > 0 ? Math.min(activeIndex, flatItems.length - 1) : 0;

  useEffect(() => {
    if (!state.paletteOpen || !listRef.current) return;
    const activeEl = listRef.current.querySelector('.cmd-item.is-active');
    if (activeEl && typeof (activeEl as HTMLElement).scrollIntoView === 'function') {
      (activeEl as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
  }, [safeActiveIndex, state.paletteOpen, query]);

  useEffect(() => {
    if (!state.paletteOpen || typeof window === 'undefined') return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cockpitActions.setPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [state.paletteOpen]);

  if (!state.paletteOpen) return null;

  const closePalette = () => {
    cockpitActions.setPaletteOpen(false);
  };

  const executeItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    item.onSelect();
    cockpitActions.setPaletteOpen(false);
  };

  const handleInput = (e: TargetedInputEvent<HTMLInputElement>) => {
    setQuery(e.currentTarget.value);
    setActiveIndex(0);
  };

  const handleKeyDown = (e: TargetedKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((safeActiveIndex + 1) % flatItems.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((safeActiveIndex - 1 + flatItems.length) % flatItems.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      if (e.isComposing) return;
      e.preventDefault();
      executeItem(flatItems[safeActiveIndex]);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePalette();
    }
  };

  let runningIndex = 0;

  return (
    <div
      class="cmd-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) closePalette();
      }}
    >
      <div
        class="cmd-modal"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="cmd-head">
          <input
            ref={inputRef}
            type="text"
            class="cmd-input"
            style={{ fontSize: '16px' }}
            value={query}
            onInput={handleInput}
            placeholder="搜索工作区、股票/期货代码、90行业、策略规则或37期视频..."
            aria-label="全局命令搜索"
            autocomplete="off"
            spellcheck={false}
          />
          <kbd class="cmd-kbd">ESC</kbd>
        </div>

        <div class="cmd-list" ref={listRef} role="listbox" aria-label="命令检索结果">
          {flatItems.length === 0 ? (
            <div class="cmd-empty">
              未找到匹配 <span class="mono">"{query.trim()}"</span> 的工作区、标的、行业、规则或视频
            </div>
          ) : (
            groups.map((grp) => (
              <div key={grp.group}>
                <div class="cmd-group">{grp.label}</div>
                {grp.items.map((item) => {
                  const idx = runningIndex;
                  runningIndex += 1;
                  const isActive = idx === safeActiveIndex;
                  return (
                    <div
                      key={item.key}
                      role="option"
                      aria-selected={isActive}
                      class={`cmd-item${isActive ? ' is-active' : ''}`}
                      style={{ cursor: 'pointer' }}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => executeItem(item)}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          minWidth: 0,
                          flex: '1 1 auto',
                        }}
                      >
                        {item.code ? (
                          <span class="mono" style={{ flexShrink: 0, opacity: 0.85 }}>
                            {item.code}
                          </span>
                        ) : null}
                        {item.badgeText ? (
                          <span
                            class={`badge-pill ${toneClassName(item.badgeTone)}`}
                            style={{ flexShrink: 0 }}
                          >
                            {item.badgeText}
                          </span>
                        ) : null}
                        <span
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontWeight: 500,
                          }}
                        >
                          {item.title}
                        </span>
                        {item.subtitle ? (
                          <span
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              fontSize: '12px',
                              opacity: 0.7,
                            }}
                          >
                            {item.subtitle}
                          </span>
                        ) : null}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '10px',
                          flexShrink: 0,
                        }}
                      >
                        {item.priceText ? (
                          <span class="tabular-nums" style={{ fontWeight: 500 }}>
                            {item.priceText}
                          </span>
                        ) : null}
                        {item.pctText ? (
                          <span class={`tabular-nums ${toneClassName(item.pctTone)}`}>
                            {item.pctText}
                          </span>
                        ) : null}
                        {!item.priceText && !item.pctText && item.hint ? (
                          <span class="mono" style={{ fontSize: '11px', opacity: 0.65 }}>
                            {item.hint}
                          </span>
                        ) : null}
                        {isActive ? <kbd class="cmd-kbd">↵</kbd> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export default CommandPalette;
