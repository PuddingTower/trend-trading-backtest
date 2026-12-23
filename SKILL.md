# Candle Ledger MCP Audit Skill (`candle-ledger-mcp`)

零数据库、零新增 npm 依赖的本地 stdio JSON-RPC 2.0 MCP 审计网关。

## 启动命令

```bash
node tools/mcp_server.js
```

## 暴露工具（5 个只读确定性工具）

1. `validate_rule_json`：校验烛台簿 JSON 策略规则（`schemaVersion: 1` 或 `1.1`，禁负 `lag`）并返回 `{ valid, errors }`。
2. `run_leak_probe`：执行 `signalPrefixProbe` 前缀截断一致性因果探针，拦截未来函数。
3. `run_backtest`：使用与人工复盘同轨的 A 股/国内期货规则撮合引擎运行回测（严格执行 T+1/100 股/涨跌停板锁/印花税与保证金盯市）。
4. `run_overfit_audit`：运行带 `purgeBars` / `embargoBars` 的 CSCV PBO、Deflated Sharpe Ratio 与 MinTRL 审计。
5. `run_stress_suite`：在 9 大中国真实黑天鹅历史窗口重放策略并统计跌停锁仓次数。

## 调用顺序约束

1. 先调 `validate_rule_json`，`valid === true` 方可继续。
2. 再调 `run_leak_probe`，确认 `ok === true` 排除未来函数。
3. 最后按需调用 `run_backtest`、`run_overfit_audit` 与 `run_stress_suite`。

## 安全红线

- 只读确定性回测与审计工具，严禁对接任何实盘券商下单接口（QMT/CTP）。
- 严禁合成假 K 线或绕过市场微结构约束。
