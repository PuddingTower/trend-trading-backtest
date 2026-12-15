import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';
import { evaluateRuleOnDatasets } from '../tools/incubate_rule.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(DIR, '..');

function makeTrendBars(count = 260, seedBias = 0) {
  const bars = [];
  let price = 100;
  const baseDate = new Date('2024-01-02T00:00:00Z');
  for (let i = 0; i < count; i++) {
    const d = new Date(baseDate.getTime() + i * 86400_000);
    const bucket = Math.floor(i / 45) % 3;
    const phase = bucket === 0 ? 0.005 : (bucket === 1 ? -0.0045 : (i % 7 < 3 ? 0.015 : -0.016));
    const wave = Math.sin((i + seedBias) * 0.25) * 0.012;
    const ret = phase + wave;
    const open = price;
    const close = Math.max(10, open * (1 + ret));
    const high = Math.max(open, close) * 1.012;
    const low = Math.min(open, close) * 0.988;
    bars.push({
      date: d.toISOString().slice(0, 10),
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 100000 + (i % 10) * 5000,
    });
    price = close;
  }
  return bars;
}

test('incubate_rule: 非法 schema 规则必须判 INVALID 且附带 schemaErrors', () => {
  const bad = { schemaVersion: 1, kind: 'rules', id: 'bad_rule', name: '坏规则' };
  const res = evaluateRuleOnDatasets(bad, [{ symbol: 'RB0', name: '螺纹', market: 'futures', bars: makeTrendBars() }]);
  assert.eq(res.ok, false);
  assert.eq(res.verdict, 'INVALID');
  assert.ok(res.schemaErrors.length > 0, '必须列出具体 schema 校验错误');
});

test('incubate_rule: 60m 规则在日线孵化引擎必须拒跑并提示走 1h 口径', () => {
  const rule60 = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'examples/strategies/intraday_ema_band_both.rule.json'), 'utf8')
  );
  const res = evaluateRuleOnDatasets(rule60, [{ symbol: 'RB0', name: '螺纹', market: 'futures', bars: makeTrendBars() }]);
  assert.eq(res.ok, false);
  assert.eq(res.verdict, 'INVALID');
  assert.ok(res.verdictReason.includes('60m'));
});

test('incubate_rule: 合法海龟 S2 规则可在合成测试集上稳定输出 IS/OOS、滑点压测与确定性 ruleHash', () => {
  const s2 = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'examples/strategies/daily_donchian_turtle_s2.rule.json'), 'utf8')
  );
  const ds = [
    { symbol: 'RB0', name: '螺纹测试', market: 'futures', bars: makeTrendBars(280, 0) },
    { symbol: '600519', name: '主板测试', market: 'ashare', bars: makeTrendBars(280, 5) },
  ];
  const r1 = evaluateRuleOnDatasets(s2, ds, { mcRuns: 60 });
  const r2 = evaluateRuleOnDatasets(s2, ds, { mcRuns: 60 });
  assert.eq(r1.ok, true);
  assert.eq(r1.ruleHash, r2.ruleHash);
  assert.eq(r1.verdict, r2.verdict);
  assert.eq(r1.symbols.length, 2);
  assert.ok(r1.summary.symbolCount === 2);
  assert.ok(r1.summary.fullAvgMaxDDPct >= 0 && r1.symbols.some((s) => s.fullMaxDDPct > 0), '最大回撤必须非零真实计算');
  assert.ok(['PASS', 'WATCH', 'OVERFIT', 'COST_KILLED', 'INSUFFICIENT_TRADES'].includes(r1.verdict));
});

function makeChopBars(count = 420) {
  const bars = [];
  const baseDate = new Date('2024-01-02T00:00:00Z');
  for (let i = 0; i < count; i++) {
    const d = new Date(baseDate.getTime() + i * 86400_000);
    const prev = 100 + Math.sin((i - 1) * 0.28) * 14 + Math.cos((i - 1) * 0.11) * 5;
    const close = 100 + Math.sin(i * 0.28) * 14 + Math.cos(i * 0.11) * 5;
    const open = prev;
    const high = Math.max(open, close) * 1.012;
    const low = Math.min(open, close) * 0.988;
    bars.push({
      date: d.toISOString().slice(0, 10),
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 100000,
    });
  }
  return bars;
}

test('incubate_rule: 多笔成交时蒙特卡洛 P95 回撤与 trades 必须真实非零', () => {
  const ma = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'examples/strategies/ma_cross_json.rule.json'), 'utf8')
  );
  const ds = [
    { symbol: 'RB0', name: '螺纹测试', market: 'futures', bars: makeTrendBars(420, 0) },
    { symbol: 'HC0', name: '热卷测试', market: 'futures', bars: makeChopBars(420) },
  ];
  const r = evaluateRuleOnDatasets(ma, ds, { mcRuns: 80 });
  assert.eq(r.ok, true);
  assert.ok(r.summary.totalTrades >= 8, `应产生 >=8 笔成交，实际 ${r.summary.totalTrades}`);
  assert.ok(r.monteCarlo && r.monteCarlo.p95MaxDDPct > 0, `蒙特卡洛 P95 回撤应大于 0，实际 ${JSON.stringify(r.monteCarlo)}`);
});

test('incubate_rule: 无任何数据集时必须诚实抛错（严禁伪造 K 线）', () => {
  const s2 = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'examples/strategies/daily_donchian_turtle_s2.rule.json'), 'utf8')
  );
  assert.throws(() => evaluateRuleOnDatasets(s2, []), 'NO_REAL_DATASETS');
});
