import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { test, assert } from './harness.js';

function callMcp(requests) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['tools/mcp_server.js'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: proc.stdout });
    const out = [];
    rl.on('line', (line) => {
      if (line.trim()) out.push(JSON.parse(line));
      if (out.length === requests.length) {
        proc.stdin.end();
        resolve(out);
      }
    });
    proc.on('error', reject);
    for (const r of requests) proc.stdin.write(`${JSON.stringify(r)}\n`);
  });
}

test('candle-ledger-mcp responds to initialize, tools/list & validate_rule_json', async () => {
  const res = await callMcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'validate_rule_json',
        arguments: {
          rule: { schemaVersion: 1, kind: 'builtin', id: 'donchianBreak', name: 'D', revision: 1, params: { entry: 20, exit: 10, stopAtr: 2 } },
        },
      },
    },
  ]);
  assert.eq(res[0].id, 1);
  assert.eq(res[0].result.serverInfo.name, 'candle-ledger-mcp');
  const toolNames = res[1].result.tools.map((t) => t.name);
  assert.ok(toolNames.includes('run_backtest'));
  assert.ok(toolNames.includes('run_leak_probe'));
  assert.ok(toolNames.includes('run_overfit_audit'));
  assert.ok(toolNames.includes('run_stress_suite'));
  const payload = JSON.parse(res[2].result.content[0].text);
  assert.eq(payload.valid, true);
});
