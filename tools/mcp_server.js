#!/usr/bin/env node
/** Zero-dependency stdio JSON-RPC 2.0 MCP server for Candle Ledger backtest & anti-overfit audits. */

import readline from 'node:readline';
import { BacktestEngine } from '../src/core/backtestEngine.js';
import { ASHARE_SPEC } from '../src/markets/instrumentSpec.js';
import { rulesFor } from '../src/markets/marketRules.js';
import { computeMetrics } from '../src/report/metrics.js';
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
];

function handleToolCall(name, args) {
  if (name === 'validate_rule_json') {
    const errors = validateRule(args.rule);
    return { valid: errors.length === 0, errors };
  }
  if (name === 'run_backtest') {
    const spec = args.spec || ASHARE_SPEC;
    const capital = Number(args.capital || 200000);
    const compiled = compileRule(args.rule);
    const sigs = compiled.signals(args.bars, compiled.params || {});
    const eng = new BacktestEngine(args.bars, spec, { capital, allowShort: spec.market !== 'ashare', rules: rulesFor(spec) });
    const out = eng.run(sigs);
    const m = computeMetrics({ equityCurve: out.equityCurve, trades: out.trades, capital, bars: args.bars });
    return { metrics: m, tradeCount: out.trades.length, rejectCount: (out.rejects || []).length };
  }
  if (name === 'run_leak_probe') {
    const compiled = compileRule(args.rule);
    return signalPrefixProbe(compiled, args.bars, compiled.params || {}, { count: 24 });
  }
  if (name === 'run_overfit_audit') {
    const pbo = cscvPbo(args.returnMatrix, { blocks: 8, minBlockLen: 12, purgeBars: args.purgeBars || 2, embargoBars: args.embargoBars || 5 });
    const dsr = Array.isArray(args.trials) ? deflatedSharpe(args.trials, { nTrials: args.effectiveTrials || args.trials.length }) : null;
    const best = Array.isArray(args.trials) && args.trials.length
      ? args.trials.reduce((a, b) => (b.sr > a.sr ? b : a), args.trials[0])
      : null;
    const minTrl = best ? minBacktestLength({ sr: best.sr, skew: best.skew || 0, kurt: best.kurt || 3, alpha: 0.95 }) : null;
    return { pbo, dsr, minTrl };
  }
  if (name === 'run_stress_suite') {
    const spec = args.spec || ASHARE_SPEC;
    const compiled = compileRule(args.rule);
    return runStressSuite({ bars: args.bars, spec, strategy: compiled, params: compiled.params || {}, market: args.market || (spec.market === 'ashare' ? 'aShare' : 'futures') });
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
      const payload = handleToolCall(params.name, params.arguments || {});
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload).slice(0, 7800) }] },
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
