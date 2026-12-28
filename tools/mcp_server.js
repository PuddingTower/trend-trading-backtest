#!/usr/bin/env node
/** Zero-dependency stdio JSON-RPC 2.0 MCP server for Candle Ledger backtest & anti-overfit audits. */

import readline from 'node:readline';
import { BacktestEngine } from '../src/core/backtestEngine.js';
import { ASHARE_SPEC } from '../src/markets/instrumentSpec.js';
import { rulesFor } from '../src/markets/marketRules.js';
import { computeMetrics } from '../src/report/metrics.js';
import { buildInstitutionalAnalyticsBundle } from '../src/report/institutionalAnalytics.js';
import { runStressSuite } from '../src/report/stressTest.js';
import { validateRule } from '../src/strategy/ruleSchema.js';
import { compileRule } from '../src/strategy/ruleStrategy.js';
import { cscvPbo } from '../src/validation/cscv.js';
import { signalPrefixProbe } from '../src/validation/leakProbe.js';
import { deflatedSharpe, minBacktestLength } from '../src/validation/statTests.js';

const TOOLS = [
  {
    name: 'validate_rule_json',
    description: '校验烛台簿 JSON 策略规则 v1/v1.1 结构合法性并返回错误路径。',
    inputSchema: { type: 'object', required: ['rule'], properties: { rule: { type: 'object' } } },
  },
  {
    name: 'run_backtest',
    description: '使用 A 股/期货真实规则撮合引擎运行回测并返回紧凑 KPI。',
    inputSchema: {
      type: 'object',
      required: ['rule', 'bars'],
      properties: {
        rule: { type: 'object' },
        bars: { type: 'array' },
        spec: { type: 'object' },
        capital: { type: 'number' },
      },
    },
  },
  {
    name: 'run_leak_probe',
    description: '对策略规则执行前缀截断一致性因果探针，抓未来函数。',
    inputSchema: { type: 'object', required: ['rule', 'bars'], properties: { rule: { type: 'object' }, bars: { type: 'array' } } },
  },
  {
    name: 'run_overfit_audit',
    description: '运行带 Purge/Embargo 的 CSCV PBO 以及 Deflated Sharpe / MinTRL 审计。',
    inputSchema: {
      type: 'object',
      required: ['returnMatrix'],
      properties: {
        returnMatrix: { type: 'array' },
        trials: { type: 'array' },
        purgeBars: { type: 'number' },
        embargoBars: { type: 'number' },
        effectiveTrials: { type: 'number' },
      },
    },
  },
  {
    name: 'run_stress_suite',
    description: '在 9 大中国真实黑天鹅窗口上重放策略并统计跌停锁仓次数。',
    inputSchema: {
      type: 'object',
      required: ['rule', 'bars'],
      properties: { rule: { type: 'object' }, bars: { type: 'array' }, spec: { type: 'object' }, market: { type: 'string' } },
    },
  },
  {
    name: 'run_institutional_analytics',
    description: '运行机构级量化分析汇总（月度收益矩阵、水下 Top-N 回撤、MAE/MFE 微结构、滚动与市场状态归因、确定性分块自助蒙特卡洛）。',
    inputSchema: {
      type: 'object',
      required: ['rule', 'bars'],
      properties: {
        rule: { type: 'object' },
        bars: { type: 'array' },
        spec: { type: 'object' },
        capital: { type: 'number' },
        mcPaths: { type: 'number' },
        mcSeed: { type: 'number' },
      },
    },
  },
];

function serializeBoundedJson(payload, maxBytes = 7800) {
  const full = JSON.stringify(payload);
  if (full.length <= maxBytes) return full;
  // Compact oversized objects safely so MCP responses are ALWAYS valid JSON (never sliced mid-string)
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const compact = { ...payload, _truncated: true };
    for (const key of Object.keys(compact)) {
      if (Array.isArray(compact[key]) && compact[key].length > 12) {
        compact[key] = compact[key].slice(0, 12);
      }
    }
    const reduced = JSON.stringify(compact);
    if (reduced.length <= maxBytes) return reduced;
    if (compact.summary) return JSON.stringify({ summary: compact.summary, _truncated: true });
    if (compact.metrics) return JSON.stringify({ metrics: compact.metrics, tradeCount: compact.tradeCount, rejectCount: compact.rejectCount, _truncated: true });
  }
  return JSON.stringify({ ok: true, _truncated: true, originalLength: full.length });
}

function handleToolCall(name, args) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  if (name === 'validate_rule_json') {
    const errors = validateRule(safeArgs.rule);
    return { valid: errors.length === 0, errors };
  }
  if (name === 'run_backtest') {
    if (!Array.isArray(safeArgs.bars) || safeArgs.bars.length < 2) {
      throw new Error('bars 必须为长度 >= 2 的 K 线数组');
    }
    const spec = safeArgs.spec || ASHARE_SPEC;
    const rawCap = Number(safeArgs.capital ?? 200000);
    const capital = Number.isFinite(rawCap) && rawCap > 0 ? rawCap : 200000;
    const compiled = compileRule(safeArgs.rule);
    const sigs = compiled.signals(safeArgs.bars, compiled.params || {});
    const eng = new BacktestEngine(safeArgs.bars, spec, { capital, allowShort: spec.market !== 'ashare', rules: rulesFor(spec) });
    const out = eng.run(sigs);
    const m = computeMetrics({ equityCurve: out.equityCurve, trades: out.trades, capital, bars: safeArgs.bars });
    return { metrics: m, tradeCount: out.trades.length, rejectCount: (out.rejects || []).length };
  }
  if (name === 'run_leak_probe') {
    if (!Array.isArray(safeArgs.bars) || safeArgs.bars.length < 5) {
      throw new Error('bars 必须为长度 >= 5 的 K 线数组');
    }
    const compiled = compileRule(safeArgs.rule);
    return signalPrefixProbe(compiled, safeArgs.bars, compiled.params || {}, { count: 24 });
  }
  if (name === 'run_overfit_audit') {
    if (!Array.isArray(safeArgs.returnMatrix) || safeArgs.returnMatrix.length < 2) {
      throw new Error('returnMatrix 必须包含至少 2 组等长收益序列');
    }
    const purgeBars = safeArgs.purgeBars ?? 2;
    const embargoBars = safeArgs.embargoBars ?? 5;
    const pbo = cscvPbo(safeArgs.returnMatrix, { blocks: 8, minBlockLen: 12, purgeBars, embargoBars });
    const dsr = Array.isArray(safeArgs.trials) ? deflatedSharpe(safeArgs.trials, { nTrials: safeArgs.effectiveTrials ?? safeArgs.trials.length }) : null;
    const best = Array.isArray(safeArgs.trials) && safeArgs.trials.length
      ? safeArgs.trials.reduce((a, b) => (b.sr > a.sr ? b : a), safeArgs.trials[0])
      : null;
    const minTrl = best ? minBacktestLength({ sr: best.sr, skew: best.skew ?? 0, kurt: best.kurt ?? 3, alpha: 0.95 }) : null;
    return { pbo, dsr, minTrl };
  }
  if (name === 'run_stress_suite') {
    if (!Array.isArray(safeArgs.bars) || safeArgs.bars.length < 5) {
      throw new Error('bars 必须为长度 >= 5 的 K 线数组');
    }
    const spec = safeArgs.spec || ASHARE_SPEC;
    const compiled = compileRule(safeArgs.rule);
    return runStressSuite({ bars: safeArgs.bars, spec, strategy: compiled, params: compiled.params || {}, market: safeArgs.market || (spec.market === 'ashare' ? 'aShare' : 'futures') });
  }
  if (name === 'run_institutional_analytics') {
    if (!Array.isArray(safeArgs.bars) || safeArgs.bars.length < 10) {
      throw new Error('bars 必须为长度 >= 10 的 K 线数组');
    }
    const spec = safeArgs.spec || ASHARE_SPEC;
    const rawCap = Number(safeArgs.capital ?? 200000);
    const capital = Number.isFinite(rawCap) && rawCap > 0 ? rawCap : 200000;
    const compiled = compileRule(safeArgs.rule);
    const sigs = compiled.signals(safeArgs.bars, compiled.params || {});
    const eng = new BacktestEngine(safeArgs.bars, spec, { capital, allowShort: spec.market !== 'ashare', rules: rulesFor(spec) });
    const out = eng.run(sigs);
    const bundle = buildInstitutionalAnalyticsBundle({
      equityCurve: out.equityCurve,
      trades: out.trades,
      bars: safeArgs.bars,
      capital,
      mcPaths: safeArgs.mcPaths ?? 200,
      mcSeed: safeArgs.mcSeed ?? 20261228,
    });
    return {
      calendarSummary: bundle.calendar.summary,
      underwaterSummary: bundle.underwater.summary,
      topDrawdowns: bundle.underwater.topEpisodes,
      microstructureSummary: bundle.microstructure.summary,
      longShort: bundle.rollingRegime.longShort,
      regimes: bundle.rollingRegime.regimes,
      monteCarlo: {
        usable: bundle.monteCarlo.usable,
        probOfProfit: bundle.monteCarlo.probOfProfit,
        riskOfRuin: bundle.monteCarlo.riskOfRuin,
        p50MaxDrawdown: bundle.monteCarlo.p50MaxDrawdown,
        p95MaxDrawdown: bundle.monteCarlo.p95MaxDrawdown,
        terminalReturn: bundle.monteCarlo.terminalReturn,
      },
    };
  }
  throw new Error(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, method, params } = req;
  try {
    if (method === 'initialize') {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0', id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'candle-ledger-mcp', version: '0.1.0' } },
      })}\n`);
    } else if (method === 'tools/list') {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { tools: TOOLS } })}\n`);
    } else if (method === 'tools/call') {
      const payload = handleToolCall(params?.name, params?.arguments || {});
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: serializeBoundedJson(payload, 7800) }] },
      })}\n`);
    } else if (id !== undefined) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })}\n`);
    }
  } catch (err) {
    if (id !== undefined) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } })}\n`);
    }
  }
});
