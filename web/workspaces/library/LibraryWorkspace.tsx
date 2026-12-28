import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  CHECKLIST,
  DEFAULT_TAGS,
  groupStats,
  makeEntry,
  reconcile,
  TAG_GROUPS,
} from '../../../src/replay/journal.js';
import { Icon } from '../../components/Icons';
import {
  KpiMetricCell,
  SectionHeader,
  StatusStamp,
} from '../../components/InstitutionalPrimitives';
import { ThreePaneShell } from '../../components/ThreePaneShell';
import { VirtualList } from '../../components/VirtualList';
import type { BarRecord } from '../../engine/bridge/columnarBars';
import { resolveChartPalette } from '../../engine/chart/CandleBatcher';
import { navigateTo, type MarketKind, type RouteState } from '../../router/router';
import type { CockpitState, VideoEpisode } from '../../store/cockpitStore';
import { formatPrice, formatSignedPct } from '../../utils/format';
import {
  toneClass,
  tupleBarsToRecords,
  useLazyJson,
  type RawTupleBar,
} from '../shared';

type LibraryTab = 'videos' | 'rules' | 'algorithms' | 'journal';
type AlgoId =
  | 'log_pline'
  | 'avalon_box20'
  | 'causal_pivots'
  | 'zigzag'
  | 'ols_channel'
  | 'ransac'
  | 'convex_hull';

interface RulebookSpec {
  id: string;
  name: string;
  market: string;
  defaultSymbol: string;
  targetMarket: MarketKind;
  entry: string;
  sizing: string;
  stopAndTrail: string;
  exit: string;
}

const RULEBOOK_SPECS: RulebookSpec[] = [
  {
    id: 'sys1_pline',
    name: '1.0 位置与对数左包高压线体系',
    market: 'A股全市场 / 宽基 / 行业指数',
    defaultSymbol: '883421',
    targetMarket: 'ashare',
    entry: '在对数坐标下自阶段最高点向右连接次高点形成左包下降高压线，中间严禁被任何上影线刺穿。仅当收盘站稳高压线右侧并放量突破次级水平箱体颈线（B1）或破底翻收复前低（B2）时入场。',
    sizing: '斜线压制下方严禁重仓抄底。单笔风险不超过账户净值 1.0%，按触发位至止损位距离反算 100 股整手。',
    stopAndTrail: 'B1 止损位设于突破阳线低点或近端收敛小平台下沿；B2 止损位锁死假摔最低点下方 1 个最小变动单位。',
    exit: '跌破止损位无条件次日离场（遵守 T+1）。触及上方前高密集成交区或缺口下沿且空间盈亏比衰减至 < 1:1 时分批兑现。',
  },
  {
    id: 'sys2_ninegrid',
    name: '2.0 大盘总阀门与九宫格行业轮动',
    market: 'A股 90 二级行业与个股选股池',
    defaultSymbol: '603191',
    targetMarket: 'ashare',
    entry: '先看同花顺全A (883421) 总阀门决定总仓位上限（高压线下 <=30% 快进快出，站上高压线且过 MA60 放开至 70%）。选股严格聚焦九宫格 #5（双临界）、#6（大临界小突破）与 #9（双放量主升）。',
    sizing: '受全A阀门硬约束：防守期总仓 <= 30%，单行业暴露 <= 15%，单票 <= 10%。',
    stopAndTrail: 'ATR 收敛突破后以 20 日均线或箱体上沿作为保本推进线，严禁在 #1/#4 双弱势格逆势摊平。',
    exit: '大盘总阀门重新跌回关键支撑或个股收盘触发 S 破位信号时立即降仓。',
  },
  {
    id: 'sys3_avalon',
    name: '3.0 阿瓦隆 (Avalon) 20 日纯水平箱体',
    market: 'A股 ETF / 商品期货主力连续',
    defaultSymbol: '510300',
    targetMarket: 'ashare',
    entry: '摒弃主观画斜线：仅以前 20 个交易日（不含当日，零未来函数）最高价与最低价构成纯机械水平箱体 [Lo20, Hi20]，收盘价 > Hi20 右侧跟多。',
    sizing: '海龟 ATR(20) 波动率等价配权：Unit = (账户净值 × 1%) / (2 × ATR20 × 合约乘数)。',
    stopAndTrail: '初始 2N 止损 = 入场价 - 2 × ATR20；随趋势推进使用 10 日或 20 日低点单向棘轮上移止损。',
    exit: '收盘跌破箱体下沿 Lo20（或 10 日跟踪低点）机械平仓，不主观臆测支撑。',
  },
  {
    id: 'turtle_2n',
    name: '海龟 20/55 双通道 + 2N 风控走廊',
    market: '商品期货 T+0 (RB0 / AU0 / CU0 / SC0)',
    defaultSymbol: 'RB0',
    targetMarket: 'futures',
    entry: '短周期系统突破前 20 日高点做多、跌破前 20 日低点做空；长周期系统采用前 55 日高低点过滤震荡假突破。',
    sizing: '严格 1% 账户风险预算除以 2N 止损距离反算手数，最大总风险敞口不超过 4 个相关性独立品种。',
    stopAndTrail: '开仓同步挂入 2N 止损条件单；每顺势推进 0.5N 可加仓 1 单位（最多 4 单位），所有止损统一上移至最新入场位 - 2N。',
    exit: '多单触及前 10/20 日最低价或 2N 止损线盘中即刻平仓（期货 T+0 逐日盯市防强平）。',
  },
  {
    id: 'ema_pullback',
    name: 'EMA20/60 趋势带缩量回踩企稳',
    market: 'A股趋势龙头 / 宽基 ETF',
    defaultSymbol: '588000',
    targetMarket: 'ashare',
    entry: '多头排列（Close > EMA20 > EMA60 且 EMA60 斜率向上）确立后，缩量回踩 EMA20 附近收出放量包络阳线确认企稳买点。',
    sizing: '回踩止损距离极窄（通常 3%–5%），在同等 1% 风险额下可获得更高盈亏比 R 倍数（常见 > 3R）。',
    stopAndTrail: '止损位紧贴回踩结构最低点下方 0.5 ATR；跌破 EMA60 视为大级别趋势失效。',
    exit: '偏离 EMA20 超过 3.5 倍 ATR 出现高位放量长上影减半，余仓沿 EMA20 跟踪至收盘跌破。',
  },
  {
    id: 'uzi_guard',
    name: 'UZI 买前排雷一票否决纪律',
    market: 'A股个股买前风控闸门',
    defaultSymbol: '002339',
    targetMarket: 'ashare',
    entry: 'UZI 不单独产生买点，仅对已触发 B1/B2/Pre-B 技术信号的候选票做买前排雷：绿灯放行，黄灯仓位减半，红灯直接否决。',
    sizing: '红灯否决标的强制仓位 = 0%，不因技术形态强行通融。',
    stopAndTrail: '重点剔除未来 15 日大额解禁或减持、财报风险窗口，以及 VisualCritic 评级 TOXIC 的高位巨量诱多形态。',
    exit: '持仓期间若突发重大立案或业绩变脸事件，次日集合竞价优先风控离场。',
  },
];

interface AlgoSpec {
  id: AlgoId;
  name: string;
  causalBadge: string;
  formula: string;
  desc: string;
}

const ALGO_SPECS: AlgoSpec[] = [
  {
    id: 'log_pline',
    name: '01 · 对数左包下降高压线 (1.0/2.0 标准)',
    causalBadge: '因果无泄漏',
    formula: 'y(t) = exp( ln(H_peak) + m · (t - t_peak) ),  ∀k∈(t_peak, t_now], ln H_k <= ln y(k)',
    desc: '在对数价格空间从阶段最高点向右寻找上凸包切线锚点，确保两点之间及右侧未突破前没有任何上影线刺穿斜线。',
  },
  {
    id: 'avalon_box20',
    name: '02 · 阿瓦隆 N 日纯水平箱体 (3.0 标准)',
    causalBadge: 't-1 严格因果',
    formula: 'Hi_N(t) = max_{k ∈ [t-N, t-1]} High_k,   Lo_N(t) = min_{k ∈ [t-N, t-1]} Low_k',
    desc: '仅使用截至上一根 K 线 [t-N, t-1] 的高低极值构建水平通道，当日收盘突破上沿触发确定性信号，零主观重绘。',
  },
  {
    id: 'causal_pivots',
    name: '03 · 右确认分形枢轴与未来函数延迟对比',
    causalBadge: '可显式展示 k 根延迟',
    formula: 'PivotHigh(i) ⇔ High_i = max_{m ∈ [i-k, i+k]} High_m  (实盘须在 t = i + k 收盘才可确认)',
    desc: '画布同时标出枢轴真实极值位置与 i + k 右确认时刻的垂直虚线，直观暴露在 bar i 当天提前标注的未来数据泄漏。',
  },
  {
    id: 'zigzag',
    name: '04 · ZigZag 百分比转折骨架',
    causalBadge: '历史固定 · 末端重绘警示',
    formula: '|P_t - P_pivot| / P_pivot >= θ%  ⇒ 确认上一转折段；最后一笔虚线随最新价实时漂移',
    desc: '过滤小于 θ% 的次级毛刺提取波段骨架；已确认历史折线绘为实线，存在重绘风险的最后一笔标为警示虚线。',
  },
  {
    id: 'ols_channel',
    name: '05 · OLS 最小二乘对数线性回归通道 (±2σ)',
    causalBadge: '滚动窗口因果',
    formula: 'min_{α,β} ∑ (ln C_t - α - β·t)^2,   Upper/Lower = exp(α + β·t ± 2·σ_resid)',
    desc: '对近端窗口收盘价做对数最小二乘拟合中轴与 ±2 倍残差标准差平行通道，衡量趋势斜率与偏离度。',
  },
  {
    id: 'ransac',
    name: '06 · RANSAC 抗离群假摔毛刺拟合',
    causalBadge: '鲁棒内点共识',
    formula: 'argmax_{L(p1,p2)} ∑_{i} 1( |ln P_i - L(i)| <= ε_ATR )',
    desc: '通过双点采样最大化容差带内触碰内点数（Inliers），自动忽略单根长下影假摔毛刺对斜率的拉偏。',
  },
  {
    id: 'convex_hull',
    name: '07 · 上下凸包包络通道 (Monotone Chain)',
    causalBadge: '几何极值边界',
    formula: 'UpperHull = ConcaveChain({(t, ln High_t)}),  LowerHull = ConvexChain({(t, ln Low_t)})',
    desc: '用计算几何单调链同时求出窗口内高点的上凸包与低点的下凸包，揭示收敛三角形与楔形挤压结构。',
  },
];

const JOURNAL_STORAGE_KEY = 'cl_v2_replay_journal_entries';
const JOURNAL_CHECKLIST_KEY = 'cl_v2_replay_journal_checklist';

interface StoredJournalTrade {
  id: string;
  symbol: string;
  dir: 'long' | 'short';
  entryDate: string;
  exitDate: string;
  netPnL: number;
  holdingBars: number;
  note: string;
  tags: Record<string, string[]>;
  updatedAt: string;
}

const SEED_JOURNAL_TRADES: StoredJournalTrade[] = [
  makeEntry(
    {
      id: 101,
      symbol: '603191',
      dir: 'long',
      entryDate: '2026-12-11',
      exitDate: '2026-12-15',
      netPnL: 3420,
      holdingBars: 4,
    },
    {
      symbol: '603191',
      note: '摆脱对数高压线后放量突破 20 日箱体上沿 B1 入场，按 2N 锁死 12.58 止损位顺势持有。',
      tags: { setup: ['突破', '趋势跟随'], 失误: [], 情绪: ['冷静'], 市场环境: ['单边'] },
    },
  ),
  makeEntry(
    {
      id: 102,
      symbol: 'RB0',
      dir: 'short',
      entryDate: '2026-12-03',
      exitDate: '2026-12-09',
      netPnL: -1180,
      holdingBars: 5,
    },
    {
      symbol: 'RB0',
      note: '大盘商品箱体内半山腰提前猜破位追空，止损放得过紧被次日反抽打掉。',
      tags: { setup: ['区间'], 失误: ['追高', '止损过紧'], 情绪: ['犹豫'], 市场环境: ['震荡'] },
    },
  ),
];

function loadJournalTrades(): StoredJournalTrade[] {
  if (typeof localStorage === 'undefined') return SEED_JOURNAL_TRADES;
  try {
    const raw = localStorage.getItem(JOURNAL_STORAGE_KEY);
    if (!raw) return SEED_JOURNAL_TRADES;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : SEED_JOURNAL_TRADES;
  } catch {
    return SEED_JOURNAL_TRADES;
  }
}

function loadChecklistState(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(JOURNAL_CHECKLIST_KEY);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function isSparseAutoIndexedEpisode(ep: VideoEpisode): boolean {
  const noEvidence = !ep.boardEvidence || ep.boardEvidence.length === 0;
  const noPitfalls = !ep.pitfalls || ep.pitfalls.length === 0;
  if (!noEvidence || !noPitfalls) return false;
  if (ep.summary.includes('待深度') || ep.summary.includes('自动巡检入库')) return true;
  const tk = ep.takeaways || [];
  return tk.length <= 3 && tk.every((line) => /^(标题|发布时间|状态)：/.test(line));
}

// ---------------------------------------------------------------------------
// Interactive HiDPI Trendline Algorithm Lab Canvas
// ---------------------------------------------------------------------------

function TrendlineAlgorithmCanvas({
  bars,
  algo,
  paramK,
  showLeakComparison,
  theme,
  upDownMode,
}: {
  bars: readonly BarRecord[];
  algo: AlgoId;
  paramK: number;
  showLeakComparison: boolean;
  theme: 'light' | 'dark';
  upDownMode: 'cn' | 'intl';
}): VNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const slice = useMemo(() => bars.slice(-110), [bars]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(280, Math.floor(rect.width || 720));
    const h = Math.max(260, Math.floor(rect.height || 310));
    const dpr = typeof window !== 'undefined' ? Math.min(3, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const pal = resolveChartPalette(theme, upDownMode);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.bgSurface;
    ctx.fillRect(0, 0, w, h);

    const n = slice.length;
    if (n < 10) return;

    const padL = 10;
    const padR = 64;
    const padT = 16;
    const padB = 24;
    const plotW = Math.max(80, w - padL - padR);
    const plotH = Math.max(80, h - padT - padB);

    let minLog = Infinity;
    let maxLog = -Infinity;
    for (const b of slice) {
      const lh = Math.log(Math.max(0.01, b.high));
      const ll = Math.log(Math.max(0.01, b.low));
      if (lh > maxLog) maxLog = lh;
      if (ll < minLog) minLog = ll;
    }
    const span = Math.max(0.02, maxLog - minLog);
    minLog -= span * 0.08;
    maxLog += span * 0.1;

    const pitch = plotW / n;
    const halfW = Math.max(1, pitch * 0.34);
    const xOf = (i: number) => padL + (i + 0.5) * pitch;
    const yLog = (lv: number) => padT + (1 - (lv - minLog) / (maxLog - minLog)) * plotH;
    const yPrice = (p: number) => yLog(Math.log(Math.max(0.01, p)));

    ctx.strokeStyle = pal.gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let t = 0; t <= 4; t++) {
      const y = padT + (t / 4) * plotH;
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
    }
    ctx.stroke();

    for (let i = 0; i < n; i++) {
      const b = slice[i];
      const x = xOf(i);
      const up = b.close >= b.open;
      ctx.strokeStyle = up ? pal.up : pal.down;
      ctx.fillStyle = up ? pal.up : pal.down;
      ctx.beginPath();
      ctx.moveTo(x, yPrice(b.high));
      ctx.lineTo(x, yPrice(b.low));
      ctx.stroke();
      const yo = yPrice(b.open);
      const yc = yPrice(b.close);
      ctx.fillRect(x - halfW, Math.min(yo, yc), halfW * 2, Math.max(1.4, Math.abs(yc - yo)));
    }

    ctx.save();
    if (algo === 'log_pline') {
      let peakIdx = 0;
      for (let i = 1; i < n - 6; i++) {
        if (slice[i].high > slice[peakIdx].high) peakIdx = i;
      }
      const lp = Math.log(slice[peakIdx].high);
      let bestAnchor = Math.min(n - 2, peakIdx + 5);
      let maxSlope = -Infinity;
      for (let j = peakIdx + Math.max(3, paramK); j < n - 1; j++) {
        const s = (Math.log(slice[j].high) - lp) / (j - peakIdx);
        if (s < 0 && s > maxSlope) {
          maxSlope = s;
          bestAnchor = j;
        }
      }
      if (!Number.isFinite(maxSlope)) {
        maxSlope = (Math.log(slice[bestAnchor].high) - lp) / Math.max(1, bestAnchor - peakIdx);
      }
      const projEnd = Math.exp(lp + maxSlope * (n - 1 - peakIdx));

      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(xOf(peakIdx), yLog(lp));
      ctx.lineTo(xOf(n - 1), yPrice(projEnd));
      ctx.stroke();

      for (const idx of [peakIdx, bestAnchor]) {
        ctx.fillStyle = pal.accent;
        ctx.beginPath();
        ctx.arc(xOf(idx), yPrice(slice[idx].high), 4, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (algo === 'avalon_box20') {
      const win = Math.max(8, paramK * 4);
      const end = n - 1;
      const start = Math.max(0, end - win);
      let hi = -Infinity;
      let lo = Infinity;
      for (let i = start; i < end; i++) {
        if (slice[i].high > hi) hi = slice[i].high;
        if (slice[i].low < lo) lo = slice[i].low;
      }
      const yHi = yPrice(hi);
      const yLo = yPrice(lo);
      ctx.fillStyle = theme === 'dark' ? 'rgba(47, 129, 247, 0.12)' : 'rgba(0, 82, 204, 0.08)';
      ctx.fillRect(xOf(start), yHi, xOf(end) - xOf(start), Math.max(2, yLo - yHi));
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(xOf(start), yHi);
      ctx.lineTo(xOf(end), yHi);
      ctx.moveTo(xOf(start), yLo);
      ctx.lineTo(xOf(end), yLo);
      ctx.stroke();
    } else if (algo === 'causal_pivots') {
      const k = Math.max(2, paramK);
      for (let i = k; i < n - k; i++) {
        let isHi = true;
        let isLo = true;
        for (let m = i - k; m <= i + k; m++) {
          if (m === i) continue;
          if (slice[m].high >= slice[i].high) isHi = false;
          if (slice[m].low <= slice[i].low) isLo = false;
        }
        if (isHi || isLo) {
          const px = xOf(i);
          const py = yPrice(isHi ? slice[i].high : slice[i].low);
          const confirmX = xOf(i + k);
          ctx.fillStyle = isHi ? pal.up : pal.down;
          ctx.beginPath();
          ctx.arc(px, py, 4, 0, Math.PI * 2);
          ctx.fill();

          if (showLeakComparison) {
            ctx.strokeStyle = pal.warn;
            ctx.lineWidth = 1.2;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(confirmX, py);
            ctx.lineTo(confirmX, yPrice(slice[i + k].close));
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }
      }
    } else if (algo === 'zigzag') {
      const pctThresh = Math.max(1.5, paramK * 0.9) / 100;
      const pts: Array<{ idx: number; price: number }> = [{ idx: 0, price: slice[0].close }];
      let dir = 0;
      for (let i = 1; i < n; i++) {
        const last = pts[pts.length - 1];
        const hiChg = (slice[i].high - last.price) / last.price;
        const loChg = (slice[i].low - last.price) / last.price;
        if (dir >= 0 && slice[i].high > last.price && dir === 1) {
          pts[pts.length - 1] = { idx: i, price: slice[i].high };
        } else if (dir <= 0 && slice[i].low < last.price && dir === -1) {
          pts[pts.length - 1] = { idx: i, price: slice[i].low };
        } else if (dir <= 0 && hiChg >= pctThresh) {
          pts.push({ idx: i, price: slice[i].high });
          dir = 1;
        } else if (dir >= 0 && loChg <= -pctThresh) {
          pts.push({ idx: i, price: slice[i].low });
          dir = -1;
        }
      }
      pts.push({ idx: n - 1, price: slice[n - 1].close });
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let p = 0; p < pts.length - 1; p++) {
        const x = xOf(pts[p].idx);
        const y = yPrice(pts[p].price);
        if (p === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      if (pts.length >= 2) {
        const a = pts[pts.length - 2];
        const b = pts[pts.length - 1];
        ctx.strokeStyle = pal.warn;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(xOf(a.idx), yPrice(a.price));
        ctx.lineTo(xOf(b.idx), yPrice(b.price));
        ctx.stroke();
        ctx.setLineDash([]);
      }
    } else if (algo === 'ols_channel') {
      const win = Math.min(n, Math.max(25, paramK * 12));
      const start = n - win;
      let sx = 0;
      let sy = 0;
      let sxx = 0;
      let sxy = 0;
      for (let i = 0; i < win; i++) {
        const ly = Math.log(slice[start + i].close);
        sx += i;
        sy += ly;
        sxx += i * i;
        sxy += i * ly;
      }
      const denom = win * sxx - sx * sx || 1;
      const beta = (win * sxy - sx * sy) / denom;
      const alpha = (sy - beta * sx) / win;
      let rss = 0;
      for (let i = 0; i < win; i++) {
        const err = Math.log(slice[start + i].close) - (alpha + beta * i);
        rss += err * err;
      }
      const sigma = Math.sqrt(rss / Math.max(1, win - 2));
      const x1 = xOf(start);
      const x2 = xOf(n - 1);
      const m1 = alpha;
      const m2 = alpha + beta * (win - 1);

      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x1, yLog(m1));
      ctx.lineTo(x2, yLog(m2));
      ctx.stroke();

      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, yLog(m1 + 2 * sigma));
      ctx.lineTo(x2, yLog(m2 + 2 * sigma));
      ctx.moveTo(x1, yLog(m1 - 2 * sigma));
      ctx.lineTo(x2, yLog(m2 - 2 * sigma));
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (algo === 'ransac') {
      const tol = 0.004 * Math.max(1, paramK * 0.6);
      let bestI = 0;
      let bestJ = n - 1;
      let bestInliers = -1;
      for (let i = 0; i < n - 12; i += 2) {
        const li = Math.log(slice[i].low);
        for (let j = i + 10; j < n; j += 2) {
          const slope = (Math.log(slice[j].low) - li) / (j - i);
          let inliers = 0;
          let broken = 0;
          for (let k = i; k < n; k++) {
            const lineVal = li + slope * (k - i);
            const diff = Math.log(slice[k].low) - lineVal;
            if (Math.abs(diff) <= tol) inliers++;
            else if (diff < -tol * 2.2) broken++;
          }
          const score = inliers * 3 - broken;
          if (score > bestInliers) {
            bestInliers = score;
            bestI = i;
            bestJ = j;
          }
        }
      }
      const li = Math.log(slice[bestI].low);
      const slope = (Math.log(slice[bestJ].low) - li) / Math.max(1, bestJ - bestI);
      ctx.strokeStyle = pal.down;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(xOf(bestI), yLog(li));
      ctx.lineTo(xOf(n - 1), yLog(li + slope * (n - 1 - bestI)));
      ctx.stroke();
    } else if (algo === 'convex_hull') {
      const upper: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < n; i++) {
        const pt = { x: i, y: Math.log(slice[i].high) };
        while (upper.length >= 2) {
          const a = upper[upper.length - 2];
          const b = upper[upper.length - 1];
          const cross = (b.x - a.x) * (pt.y - a.y) - (b.y - a.y) * (pt.x - a.x);
          if (cross >= 0) upper.pop();
          else break;
        }
        upper.push(pt);
      }
      const lower: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < n; i++) {
        const pt = { x: i, y: Math.log(slice[i].low) };
        while (lower.length >= 2) {
          const a = lower[lower.length - 2];
          const b = lower[lower.length - 1];
          const cross = (b.x - a.x) * (pt.y - a.y) - (b.y - a.y) * (pt.x - a.x);
          if (cross <= 0) lower.pop();
          else break;
        }
        lower.push(pt);
      }
      ctx.strokeStyle = pal.up;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      upper.forEach((p, idx) => (idx === 0 ? ctx.moveTo(xOf(p.x), yLog(p.y)) : ctx.lineTo(xOf(p.x), yLog(p.y))));
      ctx.stroke();

      ctx.strokeStyle = pal.down;
      ctx.beginPath();
      lower.forEach((p, idx) => (idx === 0 ? ctx.moveTo(xOf(p.x), yLog(p.y)) : ctx.lineTo(xOf(p.x), yLog(p.y))));
      ctx.stroke();
    }
    ctx.restore();

    ctx.fillStyle = pal.textMuted;
    ctx.font = '11px monospace';
    ctx.textAlign = 'left';
    for (let t = 0; t <= 4; t++) {
      const lv = maxLog - (t / 4) * (maxLog - minLog);
      ctx.fillText(Math.exp(lv).toFixed(1), padL + plotW + 6, padT + (t / 4) * plotH + 4);
    }

    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < n) {
      const hx = xOf(hoverIdx);
      ctx.strokeStyle = pal.textMuted;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }, [slice, algo, paramK, showLeakComparison, theme, upDownMode, hoverIdx]);

  const activeBar =
    slice[hoverIdx !== null ? Math.max(0, Math.min(slice.length - 1, hoverIdx)) : slice.length - 1];

  return (
    <div>
      {activeBar && (
        <div class="ws-row mono ws-muted" style={{ marginBottom: '6px', fontSize: '11.5px' }}>
          <span>883421 真实日线样本 ({slice.length} 根)</span>
          <span class="tabular-nums">
            {activeBar.date} · 高 {formatPrice(activeBar.high, 'index')} · 低 {formatPrice(activeBar.low, 'index')} · 收{' '}
            {formatPrice(activeBar.close, 'index')}
          </span>
        </div>
      )}
      <canvas
        ref={canvasRef}
        class="ws-canvas-block"
        style={{ height: '310px' }}
        onPointerMove={(e) => {
          if (!slice.length) return;
          const r = e.currentTarget.getBoundingClientRect();
          const plotW = Math.max(80, r.width - 74);
          const idx = Math.floor(((e.clientX - r.left - 10) / plotW) * slice.length);
          setHoverIdx(Math.max(0, Math.min(slice.length - 1, idx)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 05 · Library, Rulebook, Trendline Algorithm Lab & Trade Journal Workspace
// ---------------------------------------------------------------------------

export function LibraryWorkspace({
  route,
  store,
}: {
  route: RouteState;
  store: CockpitState;
}): VNode {
  const videosData = store.videosDigest;
  const { data: marketBundle } = useLazyJson<{ indices?: Record<string, { bars?: RawTupleBar[] }> }>(
    './observatory/data/market_bundle.json',
  );

  const [activeTab, setActiveTab] = useState<LibraryTab>(() => {
    const t = route.query.tab as LibraryTab | undefined;
    if (t === 'rules' || t === 'algorithms' || t === 'journal' || t === 'videos') return t;
    return 'videos';
  });
  const [seriesFilter, setSeriesFilter] = useState<string>(() => route.query.series || 'ALL');
  const [videoQuery, setVideoQuery] = useState<string>(() => route.query.q || '');
  const [selectedBvid, setSelectedBvid] = useState<string>(() => route.query.bvid || route.query.ep || '');
  const [selectedRuleId, setSelectedRuleId] = useState<string>(() => route.query.rule || RULEBOOK_SPECS[0].id);
  const [selectedAlgo, setSelectedAlgo] = useState<AlgoId>('log_pline');
  const [algoParamK, setAlgoParamK] = useState<number>(4);
  const [showLeakComparison, setShowLeakComparison] = useState<boolean>(true);

  // Trade Journal State (powered by src/replay/journal.js)
  const [journalTrades, setJournalTrades] = useState<StoredJournalTrade[]>(loadJournalTrades);
  const [checklistState, setChecklistState] = useState<Record<string, boolean>>(loadChecklistState);
  const [groupDim, setGroupDim] = useState<'tag' | 'symbol' | 'direction' | 'month' | 'holding'>('tag');
  const [jnSymbol, setJnSymbol] = useState('603191');
  const [jnDir, setJnDir] = useState<'long' | 'short'>('long');
  const [jnPnl, setJnPnl] = useState('1250');
  const [jnBars, setJnBars] = useState('4');
  const [jnNote, setJnNote] = useState('');
  const [jnTags, setJnTags] = useState<Record<string, string[]>>({
    setup: ['突破'],
    失误: [],
    情绪: ['冷静'],
    市场环境: ['单边'],
  });
  const [exportToast, setExportToast] = useState('');

  useEffect(() => {
    const t = route.query.tab as LibraryTab | undefined;
    if (t === 'rules' || t === 'algorithms' || t === 'journal' || t === 'videos') {
      setActiveTab(t);
    }
    if (route.query.bvid || route.query.ep) {
      setSelectedBvid(route.query.bvid || route.query.ep);
      setActiveTab('videos');
    }
    if (route.query.rule) {
      setSelectedRuleId(route.query.rule);
      setActiveTab('rules');
    }
    if (route.query.q) {
      setVideoQuery(route.query.q);
    }
  }, [route.query.tab, route.query.bvid, route.query.ep, route.query.rule, route.query.q]);

  // Dynamic live episode count — zero hardcoded 37/44 numbers
  const liveEpisodeCount = useMemo(() => {
    return (
      videosData?.totalCount ||
      videosData?.episodes?.length ||
      store.portalSnapshot?.videoDigests?.totalCount ||
      0
    );
  }, [videosData, store.portalSnapshot]);

  // Full-text 0ms search across all live episodes
  const filteredEpisodes = useMemo<VideoEpisode[]>(() => {
    const all = videosData?.episodes || [];
    const q = videoQuery.trim().toLowerCase();
    return all.filter((ep) => {
      if (seriesFilter !== 'ALL' && ep.series !== seriesFilter) return false;
      if (!q) return true;
      if (
        ep.title.toLowerCase().includes(q) ||
        ep.bvid.toLowerCase().includes(q) ||
        ep.date.includes(q) ||
        ep.summary.toLowerCase().includes(q)
      ) {
        return true;
      }
      if (ep.takeaways?.some((t) => t.toLowerCase().includes(q))) return true;
      if (ep.boardEvidence?.some((t) => t.toLowerCase().includes(q))) return true;
      if (ep.pitfalls?.some((t) => t.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [videosData, seriesFilter, videoQuery]);

  const selectedEpisode = useMemo(() => {
    if (!filteredEpisodes.length) return videosData?.episodes?.[0] || null;
    return filteredEpisodes.find((e) => e.bvid === selectedBvid) || filteredEpisodes[0];
  }, [filteredEpisodes, selectedBvid, videosData]);

  // Related full-depth episodes for sparse auto-indexed episodes (eliminating blank void)
  const relatedDeepEpisodes = useMemo<VideoEpisode[]>(() => {
    if (!selectedEpisode || !videosData?.episodes?.length) return [];
    const sameSeries = videosData.episodes.filter(
      (ep) => ep.bvid !== selectedEpisode.bvid && !isSparseAutoIndexedEpisode(ep) && ep.series === selectedEpisode.series,
    );
    const pool =
      sameSeries.length >= 3
        ? sameSeries
        : videosData.episodes.filter((ep) => ep.bvid !== selectedEpisode.bvid && !isSparseAutoIndexedEpisode(ep));
    return pool.slice(0, 4);
  }, [selectedEpisode, videosData]);

  const selectedRule = useMemo(
    () => RULEBOOK_SPECS.find((r) => r.id === selectedRuleId) || RULEBOOK_SPECS[0],
    [selectedRuleId],
  );

  const selectedAlgoSpec = useMemo(
    () => ALGO_SPECS.find((a) => a.id === selectedAlgo) || ALGO_SPECS[0],
    [selectedAlgo],
  );

  const algoBars = useMemo(() => {
    const tuples =
      marketBundle?.indices?.['883421']?.bars ||
      (store.portalSnapshot?.replayReal?.['883421'] as RawTupleBar[] | undefined) ||
      [];
    return tupleBarsToRecords(tuples);
  }, [marketBundle, store.portalSnapshot]);

  // Journal groupStats + strict accounting reconcile from src/replay/journal.js
  const journalGroups = useMemo(() => groupStats(journalTrades, groupDim), [journalTrades, groupDim]);
  const journalReconcile = useMemo(() => reconcile(journalTrades), [journalTrades]);
  const maxAbsGroupPnl = useMemo(
    () => Math.max(1, ...journalGroups.map((g) => Math.abs(g.pnl))),
    [journalGroups],
  );

  const toggleJournalTag = (group: string, tag: string) => {
    setJnTags((prev) => {
      const cur = prev[group] || [];
      const exists = cur.includes(tag);
      return {
        ...prev,
        [group]: exists ? cur.filter((t) => t !== tag) : [...cur, tag],
      };
    });
  };

  const handleAddJournalEntry = () => {
    const today = store.portalSnapshot?.tradeDate || '2026-12-28';
    const entry = makeEntry(
      {
        id: Date.now(),
        symbol: jnSymbol.trim().toUpperCase() || '603191',
        dir: jnDir,
        entryDate: today,
        exitDate: today,
        netPnL: Number(jnPnl) || 0,
        holdingBars: Math.max(1, Number(jnBars) || 1),
      },
      {
        symbol: jnSymbol.trim().toUpperCase() || '603191',
        note: jnNote.trim() || '按既定计划执行复盘归因。',
        tags: jnTags,
      },
    ) as StoredJournalTrade;

    const next = [entry, ...journalTrades];
    setJournalTrades(next);
    setJnNote('');
    try {
      localStorage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  };

  const toggleChecklistItem = (id: string) => {
    setChecklistState((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try {
        localStorage.setItem(JOURNAL_CHECKLIST_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const exportJournalJson = () => {
    const payload = JSON.stringify(
      { version: '3.0', exportedAt: new Date().toISOString(), checklist: checklistState, entries: journalTrades },
      null,
      2,
    );
    try {
      if (typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
        const blob = new Blob([payload], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'candle-ledger-journal.json';
        a.click();
        URL.revokeObjectURL(url);
      }
      setExportToast(
        `已导出 ${journalTrades.length} 条复盘记录（对账状态：${journalReconcile.ok ? '100% 吻合' : '异常'}）`,
      );
    } catch {
      setExportToast('已在本地保存复盘记录');
    }
  };

  // 01 Left Pane: Contextual Index
  const leftPane = (
    <div class="ws-flex-col">
      {activeTab === 'videos' && (
        <>
          <div class="ws-filter-bar">
            <input
              type="search"
              class="field-input"
              placeholder="搜索标题、要点或 BVID..."
              value={videoQuery}
              onInput={(e) => setVideoQuery(e.currentTarget.value)}
            />
            <div class="ws-wrap">
              <button
                type="button"
                class={`ws-sm-btn ${seriesFilter === 'ALL' ? 'is-active' : ''}`}
                onClick={() => setSeriesFilter('ALL')}
              >
                全部{liveEpisodeCount > 0 ? ` (${liveEpisodeCount})` : ''}
              </button>
              {(videosData?.seriesOverview || []).map((s) => (
                <button
                  key={s.key}
                  type="button"
                  class={`ws-sm-btn ${seriesFilter === s.key ? 'is-active' : ''}`}
                  onClick={() => setSeriesFilter(s.key)}
                >
                  {s.label} ({s.count})
                </button>
              ))}
            </div>
          </div>

          <VirtualList
            items={filteredEpisodes}
            rowHeight={58}
            selectedKey={selectedEpisode?.id}
            getKey={(ep) => ep.id}
            emptyText="未检索到匹配的视频精读笔记"
            renderRow={(ep) => (
              <button
                type="button"
                class={`data-row ws-row-btn ${ep.bvid === selectedEpisode?.bvid ? 'is-selected' : ''}`}
                style={{ height: '58px' }}
                title={ep.title}
                onClick={() => setSelectedBvid(ep.bvid)}
              >
                <div class="data-row-main">
                  <strong
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: '12.5px',
                      color: 'var(--text-display)',
                    }}
                  >
                    {ep.title}
                  </strong>
                </div>
                <div class="data-row-meta">
                  <span class="badge-pill">{ep.seriesLabel}</span>
                  <span class="mono tabular-nums">{ep.date}</span>
                </div>
              </button>
            )}
          />
        </>
      )}

      {activeTab === 'rules' && (
        <div class="data-list">
          {RULEBOOK_SPECS.map((r) => (
            <button
              key={r.id}
              type="button"
              class={`data-row ws-row-btn ${r.id === selectedRule.id ? 'is-selected' : ''}`}
              onClick={() => setSelectedRuleId(r.id)}
            >
              <div class="data-row-main">
                <strong style={{ color: 'var(--text-display)' }}>{r.name}</strong>
              </div>
              <div class="data-row-meta">
                <span>{r.market}</span>
              </div>
            </button>
          ))}
        </div>
      )}

      {activeTab === 'algorithms' && (
        <div class="data-list">
          {ALGO_SPECS.map((a) => (
            <button
              key={a.id}
              type="button"
              class={`data-row ws-row-btn ${a.id === selectedAlgo ? 'is-selected' : ''}`}
              onClick={() => setSelectedAlgo(a.id)}
            >
              <div class="data-row-main">
                <strong style={{ fontSize: '12.5px', color: 'var(--text-display)' }}>{a.name}</strong>
              </div>
              <div class="data-row-meta">
                <span class="badge-pill">{a.causalBadge}</span>
              </div>
            </button>
          ))}
        </div>
      )}

      {activeTab === 'journal' && (
        <div class="data-list">
          {journalTrades.map((jt) => {
            const pctTone = jt.netPnL >= 0 ? 'up' : 'down';
            return (
              <div key={jt.id} class="data-row">
                <div class="data-row-main">
                  <span>
                    <strong style={{ color: 'var(--text-display)' }}>{jt.symbol}</strong>
                    <span class="ws-code">{jt.dir === 'long' ? '多' : '空'}</span>
                  </span>
                  <span class={`mono tabular-nums ${toneClass(pctTone)}`} style={{ fontWeight: 600 }}>
                    {jt.netPnL >= 0 ? '▲ +' : '▼ '}
                    {jt.netPnL.toFixed(0)}
                  </span>
                </div>
                <div class="data-row-meta">
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {jt.note}
                  </span>
                  <span class="mono tabular-nums">{jt.holdingBars}根</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  // 02 Center Pane: Swiss 62ch Editorial Craft / Rulebook Grid / Algorithm Canvas / Diverging PnL Journal
  const isSparseEp = selectedEpisode ? isSparseAutoIndexedEpisode(selectedEpisode) : false;

  const centerPane = (
    <div class="wb-center-shell" style={{ overflowY: 'auto' }}>
      <div class="tab-strip">
        {(
          [
            ['videos', liveEpisodeCount > 0 ? `视频精读 (${liveEpisodeCount}期)` : '视频精读'],
            ['rules', '六大体系规则书'],
            ['algorithms', '趋势线算法实验'],
            ['journal', '交易归因对账日志'],
          ] as const
        ).map(([tk, label]) => (
          <button
            key={tk}
            type="button"
            class={`tab-btn ${activeTab === tk ? 'is-active' : ''}`}
            onClick={() => setActiveTab(tk)}
          >
            {label}
          </button>
        ))}
      </div>

      <div style={{ padding: 'var(--pane-pad)' }}>
        {activeTab === 'videos' && (
          <div class="reading-prose editorial-article">
            {selectedEpisode ? (
              <article class="editorial-article">
                <h2 style={{ margin: 0 }}>{selectedEpisode.title}</h2>

                <div class="editorial-meta-bar">
                  <span class="badge-pill ws-chip-accent">{selectedEpisode.seriesLabel}</span>
                  <span>{selectedEpisode.date}</span>
                  <span>{selectedEpisode.duration || '全模态精读'}</span>
                  <span>{selectedEpisode.bvid}</span>
                  <StatusStamp
                    kind={isSparseEp ? 'watch' : 'pass'}
                    label={isSparseEp ? '已索引 · 待板书精读' : '已深度精读'}
                  />
                  <a
                    class="ext-link-btn"
                    style={{ marginLeft: 'auto', minHeight: '26px' }}
                    href={`https://www.bilibili.com/video/${selectedEpisode.bvid}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>B 站原视频</span>
                    <Icon name="arrowUpRight" size={12} />
                  </a>
                </div>

                <div class="editorial-summary-rail">
                  <div class="type-engraved" style={{ marginBottom: '4px' }}>核心摘要</div>
                  {selectedEpisode.summary}
                </div>

                {isSparseEp ? (
                  <>
                    {/* Structured Metadata Telemetry & Quick Actions Card for Sparse Latest Episodes */}
                    <div class="an-kpi-strip">
                      <KpiMetricCell label="发布日期" value={selectedEpisode.date} />
                      <KpiMetricCell label="视频时长" value={selectedEpisode.duration || '—'} />
                      <KpiMetricCell label="所属系列" value={selectedEpisode.seriesLabel} />
                      <KpiMetricCell label="BVID 编号" value={selectedEpisode.bvid} />
                    </div>

                    <div class="editorial-callout">
                      <div class="ws-row" style={{ flexWrap: 'wrap', gap: '8px' }}>
                        <span>
                          本期视频已由巡检流水线自动入库并绑定原链，待后续逐帧提取板书与盘面点位。
                        </span>
                        <div class="ws-wrap">
                          <a
                            class="ws-sm-btn is-primary"
                            href={`https://www.bilibili.com/video/${selectedEpisode.bvid}`}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            <span>前往 B 站观看原视频</span>
                            <Icon name="arrowUpRight" size={12} />
                          </a>
                          <button
                            type="button"
                            class="ws-sm-btn"
                            onClick={() => navigateTo('today')}
                          >
                            查看当日大盘总阀门
                          </button>
                        </div>
                      </div>
                    </div>

                    {relatedDeepEpisodes.length > 0 && (
                      <div>
                        <SectionHeader
                          index="01"
                          title="同系列近期深度精读"
                          subtitle="直接切换阅读完整板书、盘面点位与误区警示"
                        />
                        <div class="editorial-rule-grid">
                          {relatedDeepEpisodes.map((rel) => (
                            <button
                              key={rel.bvid}
                              type="button"
                              class="editorial-rule-block ws-row-btn"
                              onClick={() => setSelectedBvid(rel.bvid)}
                            >
                              <div class="ws-row" style={{ marginBottom: '4px' }}>
                                <strong style={{ fontSize: '12.5px', color: 'var(--text-display)' }}>
                                  {rel.title}
                                </strong>
                              </div>
                              <div class="mono ws-muted" style={{ fontSize: '10.5px', marginBottom: '5px' }}>
                                {rel.date} · {rel.duration || '精读'} · {rel.takeaways?.length || 0} 条铁律
                              </div>
                              <div class="ws-sub">{rel.summary.slice(0, 88)}...</div>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {selectedEpisode.takeaways?.length ? (
                      <div class="ws-section" style={{ paddingTop: 0 }}>
                        <SectionHeader index="01" title="核心实战铁律" />
                        <ul>
                          {selectedEpisode.takeaways.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {selectedEpisode.boardEvidence?.length ? (
                      <div class="ws-section">
                        <SectionHeader index="02" title="盘面 K 线案例与板书证据" />
                        <ul>
                          {selectedEpisode.boardEvidence.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {selectedEpisode.pitfalls?.length ? (
                      <div class="ws-section">
                        <SectionHeader index="03" title="高频亏损误区警示" />
                        <div class="ws-col-scroll" style={{ gap: '8px' }}>
                          {selectedEpisode.pitfalls.map((item, idx) => (
                            <div key={idx} class="editorial-callout editorial-callout-veto">
                              {item}
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
              </article>
            ) : (
              <div class="ws-muted">
                载入{liveEpisodeCount > 0 ? ` ${liveEpisodeCount} 期` : ''}视频精读档案...
              </div>
            )}
          </div>
        )}

        {activeTab === 'rules' && (
          <div class="reading-prose editorial-article">
            <article class="editorial-article">
              <div class="editorial-meta-bar">
                <span class="badge-pill ws-chip-accent">{selectedRule.market}</span>
                <span>代表标的 {selectedRule.defaultSymbol}</span>
                <button
                  type="button"
                  class="ws-sm-btn is-primary"
                  style={{ marginLeft: 'auto' }}
                  onClick={() =>
                    navigateTo('workbench', {
                      market: selectedRule.targetMarket,
                      query: { symbol: selectedRule.defaultSymbol },
                    })
                  }
                >
                  <span>带规则在复盘台推演 ({selectedRule.defaultSymbol})</span>
                  <Icon name="chevronRight" size={13} />
                </button>
              </div>
              <h2 style={{ margin: 0 }}>{selectedRule.name}</h2>

              <div class="editorial-rule-grid">
                {(
                  [
                    ['01', '入场信号与前置过滤', selectedRule.entry],
                    ['02', '仓位公式与总阀门约束', selectedRule.sizing],
                    ['03', '初始止损位与跟踪规则', selectedRule.stopAndTrail],
                    ['04', '机械离场与止盈纪律', selectedRule.exit],
                  ] as const
                ).map(([idxCode, title, body]) => (
                  <div key={idxCode} class="editorial-rule-block">
                    <div class="ws-wrap" style={{ marginBottom: '6px' }}>
                      <span class="mono tone-accent" style={{ fontSize: '10.5px', fontWeight: 600 }}>
                        {idxCode}
                      </span>
                      <strong style={{ fontSize: '12.5px', color: 'var(--text-display)' }}>{title}</strong>
                    </div>
                    <div class="ws-sub">{body}</div>
                  </div>
                ))}
              </div>

              <div class="ws-section">
                <SectionHeader index="05" title="全体系规则对照矩阵" />
                <div class="ws-table-wrap">
                  <table class="ws-table">
                    <thead>
                      <tr>
                        <th>规则体系</th>
                        <th>适用市场</th>
                        <th>代表标的</th>
                      </tr>
                    </thead>
                    <tbody>
                      {RULEBOOK_SPECS.map((r) => (
                        <tr
                          key={r.id}
                          onClick={() => setSelectedRuleId(r.id)}
                          style={{ cursor: 'pointer' }}
                        >
                          <td><strong>{r.name}</strong></td>
                          <td>{r.market}</td>
                          <td class="mono">{r.defaultSymbol}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </article>
          </div>
        )}

        {activeTab === 'algorithms' && (
          <div class="ws-col-scroll">
            <div class="reading-prose editorial-article">
              <h2 style={{ margin: 0 }}>{selectedAlgoSpec.name}</h2>
              <p class="ws-sub" style={{ margin: 0 }}>{selectedAlgoSpec.desc}</p>
              <div class="ws-formula">{selectedAlgoSpec.formula}</div>
            </div>

            <div class="ws-stage-card">
              <div class="ws-head">
                <div class="ws-wrap">
                  <span class="badge-pill ws-chip-accent">{selectedAlgoSpec.causalBadge}</span>
                  {selectedAlgo === 'causal_pivots' && (
                    <button
                      type="button"
                      class={`ws-sm-btn ${showLeakComparison ? 'is-active' : ''}`}
                      onClick={() => setShowLeakComparison((v) => !v)}
                    >
                      右确认延迟线 {showLeakComparison ? '显示' : '隐藏'}
                    </button>
                  )}
                </div>
                <label class="ws-wrap" style={{ fontSize: '12px' }}>
                  <span>灵敏度窗口 k</span>
                  <input
                    type="range"
                    min="2"
                    max="8"
                    step="1"
                    value={algoParamK}
                    onInput={(e) => setAlgoParamK(Number(e.currentTarget.value))}
                  />
                  <strong class="mono tabular-nums">{algoParamK}</strong>
                </label>
              </div>

              <TrendlineAlgorithmCanvas
                bars={algoBars}
                algo={selectedAlgo}
                paramK={algoParamK}
                showLeakComparison={showLeakComparison}
                theme={store.theme}
                upDownMode={store.upDownMode}
              />
            </div>
          </div>
        )}

        {activeTab === 'journal' && (
          <div class="ws-col-scroll">
            {/* Strict Accounting Reconcile Banner */}
            <div class="an-audit-banner">
              <div class="ws-wrap">
                <strong style={{ fontSize: '13px', color: 'var(--text-display)' }}>
                  交易归因对账账本
                </strong>
                <StatusStamp
                  kind={journalReconcile.ok ? 'pass' : 'veto'}
                  label={journalReconcile.ok ? '明细与分组 100% 吻合' : '对账差异告警'}
                />
              </div>
              <span class="mono tabular-nums" style={{ fontWeight: 600 }}>
                累计净盈亏：{journalReconcile.total >= 0 ? '▲ +' : '▼ '}
                {journalReconcile.total.toFixed(2)} ({journalReconcile.trades} 笔)
              </span>
            </div>

            {/* Attribution Dimension Table with Diverging PnL Bars */}
            <div>
              <div class="ws-head">
                <div class="ws-wrap">
                  {(
                    [
                      ['tag', '按行为标签'],
                      ['symbol', '按品种'],
                      ['direction', '按方向'],
                      ['holding', '按持仓根数'],
                      ['month', '按月份'],
                    ] as const
                  ).map(([dk, label]) => (
                    <button
                      key={dk}
                      type="button"
                      class={`ws-sm-btn ${groupDim === dk ? 'is-active' : ''}`}
                      onClick={() => setGroupDim(dk)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button type="button" class="ws-sm-btn" onClick={exportJournalJson}>
                  <Icon name="download" size={13} />
                  <span>导出 JSON</span>
                </button>
              </div>

              {exportToast && <div class="wb-toast" style={{ marginBottom: '8px' }}>{exportToast}</div>}

              <div class="ws-table-wrap">
                <table class="ws-table">
                  <thead>
                    <tr>
                      <th>归因分组</th>
                      <th>笔数</th>
                      <th>胜率</th>
                      <th>组总盈亏</th>
                      <th>盈亏贡献分布</th>
                      <th>单笔均额</th>
                      <th class="l2-only">盈亏比</th>
                    </tr>
                  </thead>
                  <tbody>
                    {journalGroups.map((g) => {
                      const pct = formatSignedPct(g.pnl === 0 ? 0 : g.pnl > 0 ? 1 : -1);
                      const widthPct = Math.min(50, Math.round((Math.abs(g.pnl) / maxAbsGroupPnl) * 50));
                      return (
                        <tr key={g.key}>
                          <td><strong>{g.key}</strong></td>
                          <td class="mono tabular-nums">{g.n}</td>
                          <td class="mono tabular-nums">{(g.winRate * 100).toFixed(1)}%</td>
                          <td
                            class={`mono tabular-nums ${toneClass(pct.dir)}`}
                            style={{ fontWeight: 600, whiteSpace: 'nowrap' }}
                          >
                            {g.pnl >= 0 ? '▲ +' : '▼ '}
                            {g.pnl.toFixed(2)}
                          </td>
                          <td>
                            <div class="pnl-diverge-track" title={`${g.key}: ${g.pnl.toFixed(2)}`}>
                              <span class="pnl-diverge-center" />
                              {widthPct > 0 && (
                                <span
                                  class={`pnl-diverge-bar ${
                                    g.pnl >= 0 ? 'pnl-diverge-pos' : 'pnl-diverge-neg'
                                  }`}
                                  style={{ width: `${widthPct}%` }}
                                />
                              )}
                            </div>
                          </td>
                          <td class="mono tabular-nums">{g.avg.toFixed(2)}</td>
                          <td class="mono tabular-nums l2-only">
                            {g.payoff !== null ? g.payoff.toFixed(2) : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* New Journal Entry Form */}
            <div class="ws-stage-card reading-prose">
              <SectionHeader index="01" title="新增复盘归因记录" />
              <div class="field-grid" style={{ marginBottom: '10px' }}>
                <div>
                  <label class="field-label" for="jn-sym">标的代码</label>
                  <input
                    id="jn-sym"
                    class="field-input mono"
                    value={jnSymbol}
                    onInput={(e) => setJnSymbol(e.currentTarget.value)}
                  />
                </div>
                <div>
                  <label class="field-label" for="jn-dir">方向</label>
                  <select
                    id="jn-dir"
                    class="field-input"
                    value={jnDir}
                    onChange={(e) => setJnDir(e.currentTarget.value as 'long' | 'short')}
                  >
                    <option value="long">做多 (Long)</option>
                    <option value="short">做空 (Short · 期货)</option>
                  </select>
                </div>
                <div>
                  <label class="field-label" for="jn-pnl">净盈亏金额</label>
                  <input
                    id="jn-pnl"
                    type="number"
                    class="field-input"
                    value={jnPnl}
                    onInput={(e) => setJnPnl(e.currentTarget.value)}
                  />
                </div>
                <div>
                  <label class="field-label" for="jn-bars">持仓 K 线根数</label>
                  <input
                    id="jn-bars"
                    type="number"
                    min="1"
                    class="field-input"
                    value={jnBars}
                    onInput={(e) => setJnBars(e.currentTarget.value)}
                  />
                </div>
              </div>

              {TAG_GROUPS.map((grp) => (
                <div key={grp} style={{ marginBottom: '8px' }}>
                  <span class="field-label">{grp}标签</span>
                  <div class="ws-wrap">
                    {(DEFAULT_TAGS[grp] || []).map((tag) => {
                      const active = (jnTags[grp] || []).includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          class={`ws-sm-btn ${active ? 'is-active' : ''}`}
                          onClick={() => toggleJournalTag(grp, tag)}
                        >
                          {tag}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}

              <div style={{ marginBottom: '10px' }}>
                <label class="field-label" for="jn-note">复盘反思（入场位置 / 2N 止损执行 / 情绪）</label>
                <textarea
                  id="jn-note"
                  rows={3}
                  class="field-input"
                  placeholder="记录本笔交易是否遵守关键位入场与 2N 止损纪律..."
                  value={jnNote}
                  onInput={(e) => setJnNote(e.currentTarget.value)}
                />
              </div>

              <button type="button" class="action-btn action-btn-primary" onClick={handleAddJournalEntry}>
                记入本地复盘归因账本
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  // 03 Right Pane: Single Item External Link + Contextual Ticker Drill-Down + 7-Item Checklist
  const rightPane = (
    <div>
      {activeTab === 'videos' && selectedEpisode && (
        <div class="ws-section">
          <div class="ws-hair-panel">
            <div class="ws-row" style={{ marginBottom: '6px' }}>
              <strong style={{ fontSize: '12.5px', color: 'var(--text-display)' }}>原视频绑定</strong>
              <a
                class="ext-link-btn"
                href={`https://www.bilibili.com/video/${selectedEpisode.bvid}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>B 站原链</span>
                <Icon name="arrowUpRight" size={12} />
              </a>
            </div>
            <div class="mono ws-muted" style={{ fontSize: '11.5px' }}>
              {selectedEpisode.bvid} · {selectedEpisode.date}
            </div>
          </div>
        </div>
      )}

      <div class="ws-section">
        <SectionHeader index="01" title="关联标的复盘直达" subtitle="带参跳至复盘台" />
        <div class="ws-wrap">
          {[
            { code: '883421', label: '同花顺全A 883421', market: 'ashare' as MarketKind },
            { code: '510300', label: '沪深300ETF 510300', market: 'ashare' as MarketKind },
            { code: '588000', label: '科创50ETF 588000', market: 'ashare' as MarketKind },
            { code: '603191', label: '望变电气 603191', market: 'ashare' as MarketKind },
            { code: 'RB0', label: '螺纹钢连续 RB0', market: 'futures' as MarketKind },
            { code: 'AU0', label: '沪金连续 AU0', market: 'futures' as MarketKind },
          ].map((item) => (
            <button
              key={item.code}
              type="button"
              class="ws-sm-btn"
              onClick={() => navigateTo('workbench', { market: item.market, query: { symbol: item.code } })}
            >
              <span>{item.label}</span>
              <Icon name="chevronRight" size={12} />
            </button>
          ))}
        </div>
      </div>

      <div class="ws-section">
        <SectionHeader
          index="02"
          title="开平仓 7 项纪律清单"
          right={
            <span class="badge-pill mono tabular-nums">
              {CHECKLIST.filter((c) => checklistState[c.id]).length} / {CHECKLIST.length}
            </span>
          }
        />
        <div class="ws-hair-panel">
          {CHECKLIST.map((item) => {
            const done = Boolean(checklistState[item.id]);
            return (
              <label key={item.id} class="ws-check-row">
                <input
                  type="checkbox"
                  checked={done}
                  onChange={() => toggleChecklistItem(item.id)}
                />
                <span style={{ opacity: done ? 0.65 : 1 }}>{item.text}</span>
              </label>
            );
          })}
        </div>
      </div>
    </div>
  );

  return (
    <ThreePaneShell
      route={route}
      workspaceCode="05"
      showRibbon
      title="研究与日志"
      subtitle="视频精读与规则书 · 算法画布 · 复盘日志"
      leftTitle={
        activeTab === 'videos'
          ? '视频精读检索索引'
          : activeTab === 'rules'
            ? '策略规则书目录'
            : activeTab === 'algorithms'
              ? '划线算法目录'
              : '历史归因记录'
      }
      leftMeta={
        activeTab === 'videos'
          ? `${filteredEpisodes.length} 期`
          : activeTab === 'journal'
            ? `${journalTrades.length} 笔`
            : undefined
      }
      rightTitle="关联直达 · 纪律清单"
      rightMeta={activeTab === 'videos' && selectedEpisode ? selectedEpisode.bvid : '62ch'}
      leftPane={leftPane}
      centerPane={centerPane}
      rightPane={rightPane}
    />
  );
}
