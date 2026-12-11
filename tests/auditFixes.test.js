/**
 * 全仓代码审计发现的 8 类回归守卫（A股印花税、空头时间止损、共享池同日时序与吊灯止损、
 * 内置唐奇安空仓开空、海龟 S2 单向平仓规则、压力测试市场过滤与买入持有基线、
 * 零成本压测最低佣金缩放、手动盘双向板锁与 start.py 队列深度）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';
import { BacktestEngine, DIR } from '../src/core/backtestEngine.js';
import { PortfolioEngine } from '../src/core/portfolioEngine.js';
import { resolveTradeSpec } from '../src/markets/instrumentSpec.js';
import { rulesFor } from '../src/markets/marketRules.js';
import { donchianBreak } from '../src/strategy/library.js';
import { DEFAULT_RULES } from '../src/strategy/defaultRules.js';
import { compileRule } from '../src/strategy/ruleStrategy.js';
import { runStressSuite } from '../src/report/stressTest.js';
import { costStress } from '../src/report/monteCarlo.js';
import { TradingEngine } from '../src/app/tradingEngine.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const mk = (date, o, h, l, c, v = 10000) => ({ date, open: o, high: h, low: l, close: c, volume: v });

test('回归 1：BacktestEngine 平多单必须计入 A股卖出印花税（与手动盘、共享池同口径）', () => {
  const spec = resolveTradeSpec('600519').spec;
  const rules = rulesFor(spec);
  const bars = [
    mk('2026-01-05', 100, 101, 99, 100),
    mk('2026-01-06', 100, 101, 99, 100),
    mk('2026-01-07', 100, 101, 99, 100)
  ];
  const res = new BacktestEngine(bars, spec, {
    capital: 100000, sizing: 'fixed', lots: 1, rules, allowShort: false
  }).run([{ dir: DIR.LONG }, { dir: DIR.FLAT }, null]);
  assert.eq(res.trades.length, 1);
  const buyFee = rules.cost(100, 1, { sell: false });   // 5.10（最低佣金 5 + 过户费 0.10）
  const sellFee = rules.cost(100, 1, { sell: true });   // 10.10（最低佣金 5 + 印花税 5 + 过户费 0.10）
  assert.near(res.trades[0].fee, buyFee + sellFee, 1e-6, 'A股平仓必须包含 0.05% 卖出印花税');
  assert.near(res.finalEquity, 100000 - (buyFee + sellFee), 1e-2);
});

test('回归 2：BacktestEngine 时间止损按持仓方向判定浮亏（盈利空单不许被砍，被套空单必须离场）', () => {
  const spec = resolveTradeSpec('RB0').spec;
  const winShortBars = [
    mk('2026-01-05', 4000, 4010, 3990, 4000),
    mk('2026-01-06', 4000, 4005, 3890, 3900),
    mk('2026-01-07', 3900, 3910, 3790, 3800),
    mk('2026-01-08', 3800, 3810, 3690, 3700)
  ];
  const rWin = new BacktestEngine(winShortBars, spec, {
    capital: 100000, sizing: 'fixed', lots: 1, timeStop: { bars: 1, requireLoss: true }
  }).run(winShortBars.map(() => ({ dir: DIR.SHORT })));
  assert.eq(rWin.trades.length, 1);
  assert.eq(rWin.trades[0].exitReason, 'end_of_data', '顺势大赚的空单不得被 requireLoss 时间止损误平');

  const loseShortBars = [
    mk('2026-01-05', 4000, 4010, 3990, 4000),
    mk('2026-01-06', 4000, 4080, 3995, 4060),
    mk('2026-01-07', 4060, 4120, 4050, 4100),
    mk('2026-01-08', 4100, 4150, 4090, 4130)
  ];
  const rLose = new BacktestEngine(loseShortBars, spec, {
    capital: 100000, sizing: 'fixed', lots: 1, timeStop: { bars: 1, requireLoss: true }
  }).run(loseShortBars.map(() => ({ dir: DIR.SHORT })));
  assert.eq(rLose.trades[0].exitReason, 'time_stop', '持续浮亏的空单到期必须在次根开盘离场');
  assert.eq(rLose.trades[0].exitIdx, 3);
});

test('回归 3：PortfolioEngine 同日开盘平仓信号优先于盘中突破加仓，且支持 ATR 移动止损', () => {
  const futSpec = resolveTradeSpec('RB0').spec;
  const bars = Array.from({ length: 26 }, (_, i) =>
    mk(`2026-01-${String(i + 1).padStart(2, '0')}`, 100, 101, 99, 100));
  // 第 21 根出多头信号 → 第 22 根开盘 100 建仓；第 22 根出平仓信号 → 第 23 根开盘 100 就该离场。
  // 第 23 根盘中冲高到 105：开盘已平的仓位绝不能在当天盘中触发 102 加仓后再倒流回 100 平掉。
  bars[23] = mk('2026-01-24', 100, 105, 99, 105);
  const strat = { signals: (bs) => bs.map((_, i) => (i === 21 ? { dir: 1 } : (i === 22 ? { dir: 0 } : null))) };
  const idle = { signals: (bs) => bs.map(() => null) };
  const pe = new PortfolioEngine([
    { symbol: 'RB0', name: '螺纹', bars, spec: futSpec, rules: rulesFor(futSpec), strategy: strat, params: {} },
    { symbol: 'MA0', name: '甲醇', bars, spec: resolveTradeSpec('MA0').spec, rules: rulesFor(resolveTradeSpec('MA0').spec), strategy: idle, params: {} }
  ], { capital: 200000, sizing: 'notional', notionalPct: 0.2, slippageTicks: 0, pyramid: { maxAdds: 1, stepPct: 0.02, decay: 0.5 } });
  const res = pe.run();
  assert.eq(res.adds, 0, '已在开盘平掉的仓位，不得在同一天盘中触发突破加仓');
  assert.eq(res.trades.length, 1);
  assert.eq(res.trades[0].entryPrice, 100);
  assert.eq(res.trades[0].exitPrice, 100);
  assert.eq(res.trades[0].gross, 0);

  // 同时验证共享池内 trailAtr / trail（吊灯止损）生效
  const riseFall = Array.from({ length: 28 }, (_, i) => {
    const p = i < 23 ? 100 + i * 3 : 169 - (i - 23) * 10;
    return mk(`2026-03-${String((i % 28) + 1).padStart(2, '0')}`, p, p + 2, p - 2, p);
  });
  const trailStrat = { signals: (bs) => bs.map((_, i) => (i >= 16 ? { dir: 1, trailAtr: 1.5 } : null)) };
  const resTrail = new PortfolioEngine([
    { symbol: 'RB0', name: '螺纹', bars: riseFall, spec: futSpec, rules: rulesFor(futSpec), strategy: trailStrat, params: {} }
  ], { capital: 300000, sizing: 'notional', notionalPct: 0.2, slippageTicks: 0 }).run();
  assert.ok(resTrail.trades.some(t => t.exitReason === 'stop' || t.exitReason === 'gap_stop'),
    '共享池必须支持策略传入的 trailAtr 移动止损');
});

test('回归 4：内置 donchianBreak 在空仓状态下遇到单边下跌必须能直接开空', () => {
  const crash = Array.from({ length: 40 }, (_, i) =>
    mk(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, 1000 - i * 10, 1005 - i * 10, 990 - i * 10, 992 - i * 10));
  const sigsBoth = donchianBreak.signals(crash, { entry: 20, exit: 10, bothWays: true }).filter(Boolean);
  assert.ok(sigsBoth.length > 0 && sigsBoth.every(s => s.dir === -1), '允许反手/双向时，空仓跌破 N 日低点必须开空');
  const sigsLongOnly = donchianBreak.signals(crash, { entry: 20, exit: 10, bothWays: false }).filter(Boolean);
  assert.eq(sigsLongOnly.length, 0, 'bothWays=false 时下跌不开空');
});

test('回归 5：默认规则 daily_donchian_turtle_s2 持有多单期间顺势突破 20 日高点不得误平多单', () => {
  const doc = DEFAULT_RULES.find(r => r.id === 'daily_donchian_turtle_s2');
  const strat = compileRule(doc);
  const bars = [];
  for (let i = 0; i < 60; i++) bars.push(mk('2026-01-01', 100, 105, 95, 100));
  bars.push(mk('2026-03-01', 105, 120, 104, 115)); // 第 60 根：突破 55 日高点 105 → 多头建仓
  for (let i = 0; i < 21; i++) bars.push(mk('2026-03-02', 112, 114, 110, 112)); // 21 根高位横盘，未跌破 20 日低点
  bars.push(mk('2026-04-01', 113, 117, 113, 116)); // 第 82 根：高于 20 日高点 114、低于 55 日高点 120
  bars.push(mk('2026-04-02', 112, 113, 107, 108)); // 第 83 根：真正跌破 20 日低点 110 → 这时才该平多
  const sigs = strat.signals(bars);
  assert.eq(sigs[60]?.dir, 1, '突破 55 日高点应出多头信号');
  assert.eq(sigs[82], null, '多头趋势中越过 20 日高点绝不能触发 closeShort 平仓');
  assert.eq(sigs[83]?.dir, 0, '跌破 20 日反向通道低点时正常触发 closeLong 平多');
  assert.eq(sigs[83]?.closeDir, 1);
});

test('回归 6：黑天鹅压力测试兼容小写 ashare 市场名，且买入持有基准独立于策略自身收益', () => {
  const spec = resolveTradeSpec('600519').spec;
  const bars = [];
  for (let i = 0; i < 70; i++) {
    bars.push(mk(`2015-03-${String((i % 28) + 1).padStart(2, '0')}`, 100, 101, 99, 100));
  }
  bars.push(mk('2015-06-15', 100, 101, 94, 95));
  bars.push(mk('2015-06-16', 95, 96, 89, 90));
  bars.push(mk('2015-06-17', 90, 91, 84, 85));
  const flatStrat = { signals: (bs) => bs.map(() => null) };
  const suite = runStressSuite({ bars, spec, strategy: flatStrat, market: 'ashare', engineOpts: { lots: 9 } });
  assert.eq(suite.summary.scenarios, 6, '小写 ashare 必须完整匹配 4 个 A股专属场景 + 2 个双市场场景');
  const crash = suite.results.find(r => r.scenario === 'crash2015');
  assert.ok(crash && crash.available, '2015 股灾场景应被命中');
  assert.eq(crash.totalReturn, 0, '空仓策略收益应为 0');
  assert.ok(crash.buyHoldReturn < -0.08, `买入持有在下跌窗口中应为显著负收益，实际 ${crash.buyHoldReturn}`);
  assert.ok(crash.excessVsBuyHold > 0.08, '空仓躲过股灾相对买入持有应有显著正超额');
});

test('回归 7：成本敏感性的零成本场景必须同步清零 A股最低 5 元佣金', () => {
  const spec = resolveTradeSpec('600519').spec;
  const rules = rulesFor(spec);
  const bars = Array.from({ length: 30 }, (_, i) =>
    mk(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, 20, 21, 19, 20));
  const strat = { signals: (bs) => bs.map((_, i) => (i === 3 ? { dir: 1 } : (i === 10 ? { dir: 0 } : null))) };
  const cs = costStress({
    bars, spec, strategy: strat, params: {},
    engineOpts: { capital: 100000, sizing: 'fixed', lots: 1, slippageTicks: 1, rules }
  });
  const zeroRow = cs.rows.find(r => r.feeMult === 0);
  const baseRow = cs.rows.find(r => r.feeMult === 1 && r.slipTicks === 1);
  assert.eq(zeroRow.fees, 0, '零成本场景下最低佣金 min 也必须按 0 倍缩放，费用应严格为 0');
  assert.ok(baseRow.fees >= 10, '基准场景仍正常收取双边最低佣金与印花税');
});

test('回归 8：手动盘两融空头平仓校验涨停买回方向，且 start.py 复用 LocalServer 128 连接队列', () => {
  const e = new TradingEngine({ id: 'ashare' });
  e.useSpec({
    market: 'ashare', name: '两融测试', multiplier: 100, tick: 0.01, marginRate: 1,
    limitPct: 0.10, allowShort: true, fee: { mode: 'rate', value: 0.00025, min: 5 }
  });
  e.reset(100000);
  const d1 = mk('2024-01-02', 10, 10, 10, 10);
  e.setBarContext(d1, null);
  e.openShort('600519', 10, 1, '2024-01-02', 0);
  // 次日涨停 11：空头买回平仓遇涨停应被拦下；次日跌停 9：空头买回有卖盘对手方，应顺利平仓
  e.setBarContext(mk('2024-01-03', 11, 11, 11, 11), d1);
  assert.throws(() => e.closePosition(11, '2024-01-03', 1), '涨停', '空头平仓是买回，涨停封死时买不回');
  e.setBarContext(mk('2024-01-03', 9, 9, 9, 9), d1);
  const closed = e.closePosition(9, '2024-01-03', 1);
  assert.ok(closed.success, '跌停板上空头买回平仓应正常成交');

  const startPy = fs.readFileSync(path.join(ROOT, 'start.py'), 'utf8');
  assert.ok(startPy.includes('server.LocalServer('), 'start.py 必须复用 LocalServer 以保留 request_queue_size=128');
});
