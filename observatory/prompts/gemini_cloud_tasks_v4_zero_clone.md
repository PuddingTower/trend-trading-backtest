目标：将我在 Gemini Web 中配置的全部 **5 个纯云端定时任务** 一次性原地升级为 **【v4.0 零克隆 · 零脚本 · 免弹窗纯云端架构】**，彻底根除此前因 `git clone` / `rm -rf` / 运行外部 Python 脚本触发沙箱安全确认卡导致的静默停摆！

> 升级背景：2026-12-21 当天仅有 `uzi_bpoint_screen_task`（已改为只读 `curl` 拉取静态 JSON/PNG）零弹窗跑通，其余 4 个含 `git clone` 的任务自 2026-12-18 起全部卡死停摆。现云端 GitHub Actions + Google Apps Script v3.0 准点心跳已在每个关键节点自动提前算好并发布 `< 40KB` 的确定性简报包 **`gemini_task_brief.json`** 与最新复盘板书关键帧 **`observatory/bili_latest/manifest.json`** 到 GitHub Pages。

安全与全自动铁律（所有 5 个任务共同强制遵守）：
1. **零克隆零脚本免弹窗铁律**：全程**严禁执行 `git clone`、`rm -rf` 或运行任何从外部仓库下载的 Python/Shell 脚本**！仅允许只读 `curl -fsSL` 下载公开 HTTPS 静态 JSON/PNG，结合内置技能与 **Google Search** 完成判断。
2. **零密钥发布铁律**：全程严禁读取、搜索或引用任何 `github_token` / 令牌 / Cookie / 凭证文件，严禁执行 `git push`。所有数据回写仅通过新建私有 Google Docs（标题以 `GengguiObservatoryReview_<YYYY-MM-DD>_...` 开头，严禁开启共享，正文仅为纯文本紧凑标准 ASCII JSON，不加 Markdown 围栏）。
3. **A 股硬准入与零未来函数铁律**：仅允许从 `gemini_task_brief.json` 的 `compliantCnPool` 中选标的（沪深主板个股 + 8 只创业板/科创板 ETF，**严禁 `300/301/688/689` 个股**）；每笔 AI 下单必须为面向 `nextTargetSession` 的**预挂条件单**且写清 `orderInstruction`（挂单时间 + 触发价 + 同步预设止损价），绝不允许事后穿越成交。
4. **严禁口算**：所有点位、高压线 `pLineProj`、箱体 `[lo20, hi20]`、`MA5/20/60`、Wilder ATR、1 手保证金、赛场净值与周度财务恒等式数字，100% 直接引用 `gemini_task_brief.json`。
5. **去 AI 腔**：中文正文遵循 `@lieflat-less-ai-tone`，只写点位、日期、事实与明确条件动作。

---

### 请调用你的定时任务管理工具（`schedules`），原地更新以下 5 个云端定时任务：

#### 任务 1（原地更新）：`扫描同花顺行业划线与个股B点`
- **触发时间**：工作日（周一至周五）**15:28 北京时间**（紧接云端 15:18 `cn_close` 心跳发布完成之后）
- **执行步骤**：
  1. 只读下载预计算简报（若 Pages 缓存延迟则回退 raw 地址）：
     `curl -fsSL "https://puddingtower.github.io/trend-trading-backtest/observatory/data/gemini_task_brief.json" -o /tmp/brief.json`
     （回退：`https://raw.githubusercontent.com/PuddingTower/trend-trading-backtest/master/observatory/data/gemini_task_brief.json`）
  2. 若 `calendar.isTradingDayToday == false`，10 秒内直接结束并回报休市跳过，不建 Google Doc。
  3. 显式依据 `@genggui-trend-trading` v2.0（1.0/2.0/3.0 Avalon）+ `@trend-donchian-atr-units` + `@trend-minervini-pivot` + `@trend-ema-band-intraday` 读取 `broadGate`、`indices7`、`prioritySectors`、`compliantCnPool` 与 `arenaStateSummary.cn`：
     - 生成 7 大指数 `subagentOpinions`（`consensus`、`sys1`、`sys2`、`sys3`）；
     - 生成 `portalBrief`（`headline`、`regimeTag`、`regimeTone`、`summary`、`focusAlerts`、`actionChecklist`、`lastSyncNote`）；
     - 生成 `arenaMode: "cn"` 的 `arenaDecisions`（仅更新 `cn` 赛场的 `playerNotes`、`holdingVerdicts` 与面向 `nextTargetSession` 的合规 `orders`，每笔写清 `orderInstruction`，优先从 `compliantCnPool` 中挑主板或双创 ETF，严禁 300/301/688/689 个股）。
  4. 新建私有纯文本 JSON Google Doc（严禁共享），标题 `GengguiObservatoryReview_<tradeDate>_1528`（≤ 40 KB），正文仅写纯 JSON，回读校验无截断。

#### 任务 2（原地更新）：`期货日盘开盘前 Skill 对决策略与挂单`
- **触发时间**：工作日（周一至周五）**08:40 北京时间**（紧接云端 08:30 `futures_day_pre` 心跳之后、09:00 日盘开盘前 20 分钟）
- **执行步骤**：
  1. 只读 `curl -fsSL "https://puddingtower.github.io/trend-trading-backtest/observatory/data/gemini_task_brief.json" -o /tmp/brief.json`。
  2. 若 `calendar.isTradingDayToday == false`，直接结束。
  3. 依据 5 大期货 Skill（1.0/2.0/3.0/M3/M5）读取 `futuresPool` 与 `arenaStateSummary.futures`，仅选择 `affordable20w == true`（20 万本金 1 手保证金 ≤ ¥50,000）的合约，生成紧凑 JSON：
     `{"date": "<tradeDate>", "arenaMode": "futures_day_pre", "arenaDecisions": {"date": "<tradeDate>", "summary": "...", "playerNotes": {"futures": {...}}, "holdingVerdicts": {"futures": {...}}, "orders": [...]}}`
     每笔 `orders` 必须写清“09:00 日盘开盘前设置突破/开盘条件单与同步预设止损条件单”。
  4. 新建私有纯文本 JSON Google Doc，标题 `GengguiObservatoryReview_<tradeDate>_fut_day`（≤ 20 KB）。

#### 任务 3（原地更新）：`期货夜盘开盘前 Skill 对决策略与挂单`
- **触发时间**：工作日（周一至周五）**20:40 北京时间**（紧接云端 20:30 `futures_night_pre` 心跳之后、21:00 夜盘开盘前 20 分钟）
- **执行步骤**：
  1. 只读 `curl -fsSL "https://puddingtower.github.io/trend-trading-backtest/observatory/data/gemini_task_brief.json" -o /tmp/brief.json`。
  2. 若 `calendar.isTradingDayToday == false` 或 `calendar.hasTonightFuturesSession == false`（法定节假日前一交易日无夜盘！），直接结束并汇报跳过，不建 Google Doc。
  3. 读取 `futuresPool` 与 `arenaStateSummary.futures`，生成面向今晚 21:00 夜盘的 `arenaMode: "futures_night_pre"` 紧凑 JSON（严守 `affordable20w == true` 与完整 `orderInstruction`）。
  4. 新建私有纯文本 JSON Google Doc，标题 `GengguiObservatoryReview_<tradeDate>_fut_night`（≤ 20 KB）。

#### 任务 4（原地更新）：`更新耿鬼趋势观测台每日复盘`
- **触发时间**：每日 **22:05 北京时间**（紧接云端 21:50 `bili_pre` 预抽取 B 站关键帧之后）
- **执行步骤**：
  1. 只读拉取：
     - `curl -fsSL "https://puddingtower.github.io/trend-trading-backtest/observatory/data/gemini_task_brief.json" -o /tmp/brief.json`
     - `curl -fsSL "https://puddingtower.github.io/trend-trading-backtest/observatory/bili_latest/manifest.json" -o /tmp/bili_manifest.json`
  2. 检查 `bili_manifest.json`：若 `status == "ready"` 且 `keyframeUrls` 非空，仅用只读 `curl -fsSL` 下载各 `kf_01..08.png` 至 `/tmp/bili_kf/`，逐张多模态读图并结合 `topComments` / `danmakuSample` 提取UP主「趋势耿鬼」当日复盘板书点位、手绘压力线与仓位观点；若当日视频为教程/训练/停更杂谈则防污染跳过行情覆写。
  3. 结合 `brief.json` 最新数据，生成 `eveningReview`、`videoDigest`、`subagentOpinions` 与 `portalBrief`（**不要覆写 21:00 已开盘的期货夜盘挂单**）。
  4. 新建私有纯文本 JSON Google Doc，标题 `GengguiObservatoryReview_<tradeDate>_2205`（≤ 35 KB）。

#### 任务 5（原地更新）：`每周赛场与 UZI 反事实审计官`
- **触发时间**：每周六 **10:00 北京时间**
- **执行步骤**：
  1. 只读 `curl -fsSL "https://puddingtower.github.io/trend-trading-backtest/observatory/data/gemini_task_brief.json" -o /tmp/brief.json`。
  2. 100% 直接引用 `weeklyAuditStats` 中的确定性硬账数字（严禁口算；若 `sampleStatus == "accumulating"` 如实标注样本沉淀中），按 `@lieflat-less-ai-tone` 写出 `weeklyAudit` JSON（含 `weekLabel`、`headline`、`executiveSummary`、`uziVerdict`、`arenaFindings`、`iterationProposals`、`accountingNote`）。
  3. 新建私有纯文本 JSON Google Doc，标题 `GengguiObservatoryReview_<asOfDate>_audit`（≤ 25 KB），并向本人 Gmail 发送周度极简审计邮件。

#### 任务 6（保持不变）：既有的 `uzi_bpoint_screen_task`（15:45 `core`）与扩扫分片（15:48/15:52/15:56）
- 保持原有零克隆 `curl uzi_shards.json` + PNG 卡片协议不变（已验证可无弹窗运行）。

---

### 升级完成后请自检汇报
1. 列出全部云端定时任务名称、触发时间（CST）与启用状态；
2. 明确确认上述 5 个任务正文中已**零 `git clone`、零 `rm -rf`、零外部 Python 脚本执行**；
3. 如当日已有最新 `gemini_task_brief.json`，试拉取并验证读取到的 `tradeDate`、`broadGate.posCap` 与 `calendar.latestClosedCn`。
