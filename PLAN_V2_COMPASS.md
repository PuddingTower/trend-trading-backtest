# 烛台簿 · Candle Ledger v2.0 全面重构罗盘 (`PLAN_V2_COMPASS.md`)

> **文档定位**：本文件是 `trend-trading-backtest` 从零重构为 **「世界领先的 Stripe Light × 三栏多窗金融驾驶舱（v2.0）」** 的唯一权威执行罗盘。任何全新上下文会话启动后，只需先通读本文件并核对下方进度表，即可直接接手开发与验收，无需重新梳理历史背景。

---

## 0. 执行进度追踪表（Progress Tracker）

> **会话交接铁律**：每个新上下文完成一个 Phase 并跑通对应验收门禁后，**必须更新本表状态、勾选 Checklist 并提交 commit**，确保下一段上下文零摩擦续接。

| 阶段 | 名称 | 状态 | 对应 Branch / Commit | 核心验收门禁 |
|---|---|---|---|---|
| **Phase 0** | 工程脚手架、数据瘦身拆包与性能基线 | `[x] 已完成` | `feat/v2-stripe-cockpit` (`1806475`) | `npm test` (454+ 绿)、`tools/bench_v2.js` 基线生成、`sectors_index.json` < 20 KB |
| **Phase 1** | 新 `DESIGN.md`/`LAYOUT.md`、统一 SPA 外壳、56px Rail、`⌘K` 与旧链接兼容壳 | `[x] 已完成` | `feat/v2-stripe-cockpit` (`2fcfe7d`) | 首屏 JS+CSS < 45 KB gzip、5 大工作区/三栏可拖拽/红绿与夜间模式热切、旧 `.html` < 1 KB |
| **Phase 2** | 120fps 三层 Canvas 金融图表引擎、2N 止损走廊拖拽联动、Worker 池与「② 复盘与回测」 | `[x] 已完成` | `feat/v2-stripe-cockpit` (`c19faaa`) | 十字准星 < 0.1ms/帧、5000 根缩放 < 2ms/帧、1000 次寻优提速 >= 50×、A股/期货隔离全通 |
| **Phase 3** | 收编「① 今日中枢」「③ 行业与排雷」「④ 赛场与孵化」「⑤ 规则与精读」4 大工作区 | `[x] 已完成` | `feat/v2-stripe-cockpit` (`543b25c`) | 90 行业虚拟列表 < 1ms、UZI 可开关图层、视频精读秒搜、全站零孤岛页面 |
| **Phase 4** | CI/CD 与 GitHub Pages 升级、全量性能验收报告、多断点视觉巡检与上线合并 | `[x] 已完成` | `feat/v2-stripe-cockpit` (HEAD) | `stage_pages_site.py` 全绿、`npm run bench` 对比达标、1440/1280/iPad/390px 截图零瑕疵 |

---

## 1. 罗盘定位与项目基线（Context Snapshot）

- **仓库地址**：`https://github.com/PuddingTower/trend-trading-backtest`（本地工作目录：`C:\金融学习\trend-trading-backtest`）
- **当前基线**：分支 `master`，HEAD `e4691f1`
- **隔离开发规则**：所有重构工作必须在独立分支 `feat/v2-stripe-cockpit` 上推进，**严禁在验收完成前直接改坏现网 `master` 与小时级自动发布流**。
- **核心 test 基线**：`npm test`（`node tests/run.js`）当前实测 **454 passed, 0 failed, 5 skipped**（必须全程保持 100% 通过）。

### 实测四大病灶清单
1. **9 个割裂 HTML 入口（无统一壳，整页白屏跳转）**：
   - `observatory/index.html`（1,471,440 B / ~1.47 MB）与 `genggui.html`（1,471,427 B / ~1.47 MB）为几乎完全重复的巨型副本；
   - `uzi.html`（179 KB）、`index.html`（164 KB）、`trendline_algorithms.html`（63 KB）、`incubator.html`（42 KB）、`ashare.html`（2 KB）、`futures.html`（2 KB）、`futures_replay_trader.html`（1 KB）。
   - 7 个核心壳与样式文件累计 **16,006 行**（`replayApp.js` 3,708 行、`app_shell.html` 4,970 行、`portal_shell.html` 2,510 行、`theme.css` 2,158 行、`uzi_shell.html` 1,202 行、`shell.html` 804 行、`incubator_shell.html` 654 行）。
2. **超链接迷宫**：`portal_shell.html` 首页堆积 15+ 个散落跳转与锚点链接；进入 `genggui.html` 只能点「返回烛台簿」，无法直达 `uzi.html` / `incubator.html` / 复盘台；进入 `ashare.html` 无法直达观测台与 UZI。
3. **视觉精神分裂**：门户/观测台用 Swiss Warm Stone，复盘台 (`assets/theme.css`) 用 Material Design 3 深蓝暗色，算法页又是一套独立样式。
4. **性能四重灾难**：
   - **巨石 HTML 内联**：[daily_update.py:1163-1179](observatory/scripts/daily_update.py#L1163-L1179) 把 882 KB `sectors_bundle.json` 等 5 份 JSON 直接替换写死进双份 HTML，每次 CI 提交重复产生 ~3 MB 巨石文件；
   - **运行时 JIT 编译 CSS**：[app_shell.html:32](observatory/scripts/app_shell.html#L32) 直接引入 **407 KB `assets/vendor/tailwindcss-3.4.17.js`** Play JIT，每次打开主线程扫描 DOM 现编译样式；
   - **单层 Canvas 暴力全量重绘**：[replayApp.js:1146-1260](src/app/replayApp.js#L1146-L1260) 鼠标每移动 1px 触发十字准星重绘时全屏 `clearRect`，逐根 K 线 `ctx.beginPath()`，且每根多次调用 `Math.log()` / `Math.exp()`；
   - **全量 DOM 销毁与单核寻优**：大量 `innerHTML = list.map(...).join('')` 引发全量 Reflow；网格寻优与全池扫描在单线程对象数组上重复计算指标。

### 必须完整继承的核心护城河（绝不推倒重写）
- **撮合与风控内核**：`src/core/backtestEngine.js`、`orders.js`、`portfolio*.js`、`sizing.js`、`impact.js`（手动作战与策略回测共用同一成交/成本/逐日盯市强平/A股 T+1/涨跌停规则引擎）。
- **无后端三级行情降级链**：`src/data/sources.js`（东财直连 → `rc=100` 自动降级腾讯 ifzq / 新浪 JSONP，配 IndexedDB 本地缓存，GitHub Pages 零 `/api/health` 404）。
- **严谨统计与过拟合防线**：`src/validation/cscv.js`、`leakProbe.js`、`statTests.js`、`src/report/*`。
- **自动化数据流**：`.github/workflows/genggui-publish.yml` 每日/每小时自动更新 `observatory/data/*.json`。

---

## 2. 已锁定的 3 项核心架构决策（Immutable Decisions）

| 决策项 | 锁定方案 | 约束细则 |
|---|---|---|
| **1. 前端技术栈** | **Vite + TypeScript + Preact (3 KB) + 自研三层 Canvas 金融图表引擎 + 多核 Web Worker 池** | 产物输出为纯静态 `dist/`（零后端可部署 GitHub Pages）；直接挂载复用现有 `src/core/*`、`src/data/*`、`src/markets/*`、`src/strategy/*` ES Modules；彻底删除 407 KB 运行时 Tailwind Play JIT。 |
| **2. 默认首屏入口** | **默认进入 `① 今日中枢` (`#/today`)** | 一眼看全A阀门、大盘三系统结论、P0/P1 异常预警与关键指数/期货走势；左侧固定 `56px` 一级主导航 Rail 1 秒直达 `② 复盘与回测` / `③ 行业与排雷` / `④ 赛场与孵化` / `⑤ 规则与精读`。 |
| **3. 视觉与排版风格** | **默认强制 `Stripe Light` × `三栏多窗驾驶舱（宽松密度 × L2 全量层）`（A股红涨绿跌）** | 浅灰画布 `#F8F9FB` + 纯白三栏 `#FFFFFF` + `#635BFF` 主强调 + `1px` 细线分栏；左下角「系统与链接」抽屉保留**一键切深色夜间模式**（供期货夜盘使用）、国际绿涨红跌切换及 `L0/L1/L2` 与密度热键。 |

---

## 3. 全局信息架构、路由表与超链接治理规范

将 9 个孤岛页面收编为 **1 个统一 SPA 驾驶舱**，切模块 **< 16ms 零白屏**：

```mermaid
flowchart LR
    Rail["左侧 56px 固定主导航 Rail\n(全站唯一真相入口)"] --> Today["① 今日中枢 #/today\n(默认首屏 · 大盘阀门 + 发车单)"]
    Rail --> WB["② 复盘与回测 #/workbench\n(A股 T+1 / 期货 T+0 显式切换)"]
    Rail --> Radar["③ 行业与排雷 #/radar\n(90行业 + UZI 右侧可开关图层)"]
    Rail --> Arena["④ 赛场与孵化 #/arena\n(Skill对决 + 周度审计 + 打假车间)"]
    Rail --> Lib["⑤ 规则与精读 #/library\n(视频精读 + 规则书 + 算法画布 + 日志)"]
    Rail -.-> Cmd["底部常驻：⌘K 全局命令面板\n+ 左下角「系统/外链/夜间模式」抽屉"]
```

### 3.1 5 大工作区 × 三栏空间矩阵
默认三栏比例：**`① 左观察池 (240px 可拖拽) | ② 中主图与核心舞台 (1fr) | ③ 右风控/触发/上下文面板 (296px 可拖拽)`**（移动端/竖屏 iPad 自动收敛为「中主舞台 + 底部单行导航 + 左/右栏滑出抽屉」）：

| 工作区 | ① 左栏（选择与过滤） | ② 中栏（核心主视口 · `1fr`） | ③ 右栏（风控 / 触发 / 决策上下文） |
|---|---|---|---|
| **① 今日中枢** `#/today` | 7 大指数 + 十大商品期货观察池（含 L2 权重、涨跌幅与止损缓冲条） | 全A指数主图（三系统高压线 / MA60）+ 今日发车结论横条（BLUF 结论先行） | P0/P1/P2 异常待办队列 + 2.0 总仓位/九宫格阀门 + 晚间复盘提炼摘要 |
| **② 复盘与回测** `#/workbench/ashare` 或 `futures` | 自选池 & 市场预设池（顶栏显式 `A股 T+1` / `期货 T+0` 账户隔离锁，禁止混用） | **120fps 三层 Canvas 主图**（价格/EMA带/2N止损走廊/55日高点/交易连线）+ 底部可拉伸绩效与成交明细抽屉 | 市场专属下单表单 + **交互式 2N 仓位反算器** + 条件单队列与历史回测触发流 |
| **③ 行业与排雷** `#/radar` | 90 二级行业 & UZI 30+ 候选股虚拟列表（按九宫格/B点/红黄绿灯极速筛选） | 行业/个股交互式三系统划线 K 线 + VisualCritic 形态标注（告别静态 PNG） | 三系统综合判词 + **UZI 买前排雷可开关图层**（关闭即保持 100% 纯趋势视图） |
| **④ 赛场与孵化** `#/arena` | 虚拟盘参赛选手列表 + 策略孵化规则候选列表 | 多策略净值 & 回撤同步对比主图 + CSCV 过拟合检视 / 参数热力图 | 反事实九宫格胜率账本 + 周度审计判词 + 策略打假车间详情 |
| **⑤ 规则与精读** `#/library` | 视频精读系列（5 大系列）/ 策略规则书目录 / 算法实验索引 / 交易日志 | `<=62ch` 舒适阅读正文 + 可交互趋势线算法实验画布 | 关联标的快照（点击直接带参跳 `②`）+ B站原视频外链 `↗` + 导出工具 |

### 3.2 全站「超链接」4 条铁律（彻底终结乱塞链接）
1. **一级工作区跳转**：100% 锁死在左侧 `56px` 主导航 Rail，正文卡片与顶栏禁止重复堆砌全站页面链接。
2. **跨模块上下文下钻**：业务内部跳转必须带参数直达（如在「③ 行业与排雷」点某只 `B1` 标的 `复盘验证 →`，直接导航 `#/workbench/ashare?symbol=600519&date=2026-12-15` 自动加载该标的与止损线）。
3. **外部超链接收纳**：
   - 与单条内容绑定的外链（如单期 B 站视频原链）只放在该条详情右上角的轻量图标按钮 `↗`；
   - GitHub 仓库、数据源码（东财/新浪/腾讯）状态探针、PWA 安装引导、旧入口列表全部收敛到左下角 **「系统与链接」抽屉**。
4. **`⌘K` 全局命令面板**（快捷键 `⌘K` / `Ctrl+K` / `/`）：0.5 秒模糊检索全站任意股票/期货代码、90 行业、策略规则、视频精读期数或工作区，彻底替代页面上到处找按钮。

### 3.3 历史 HTML URL 100% 向下兼容映射
保留原文件名作为 **`< 1 KB` 极简路由跳转壳**（带 `location.replace` 保留 query/hash），确保 GitHub Pages 探测（`.github/workflows/pages.yml`）、旧书签与 PWA 快捷方式零断裂：
- `index.html` → 统一 SPA 主入口（默认 `#/today`）
- `observatory/index.html`、`genggui.html` → 跳转 `./index.html#/today`（或 `#/radar` 若带旧锚点）
- `uzi.html` → 跳转 `./index.html#/radar?layer=uzi`
- `incubator.html` → 跳转 `./index.html#/arena?tab=incubator`
- `ashare.html` → 跳转 `./index.html#/workbench/ashare`
- `futures.html`、`futures_replay_trader.html` → 跳转 `./index.html#/workbench/futures`
- `trendline_algorithms.html` → 跳转 `./index.html#/library?tab=algorithms`

---

## 4. 融合规范明细：`DESIGN.md`（Stripe Light）× `LAYOUT.md`（三栏宽松 L2）

> **Phase 1 需同步重写仓库根目录的 `DESIGN.md` 并新建 `LAYOUT.md`**，核心 Token 与约束如下：

### 4.1 视觉 Token（Light 默认 + 夜间深色模式切换）

| 语义 Token | Stripe Light（默认强制） | Night Dark（左下角夜间开关，期货夜盘用） | 用途 |
|---|---|---|---|
| `--bg-canvas` | `#F8F9FB` | `#0E1116` | 最外层工作区画布与 Rail 底色 |
| `--bg-surface` | `#FFFFFF` | `#161A22` | 三栏主容器表面（零嵌套卡片） |
| `--bg-panel` | `#F2F3F7` | `#1E232E` | 左栏筛选条、Hover 底、内嵌细节条 |
| `--border-hair` | `rgba(15, 23, 42, 0.08)` | `rgba(255, 255, 255, 0.09)` | 三栏 `1px` 分割线与表格行线 |
| `--shadow-shell` | `0 1px 2px rgba(15,23,42,0.04), 0 4px 12px rgba(15,23,42,0.03)` | `none` | 仅作用于最外层三栏壳与浮层 |
| `--text-primary` | `#141416` | `#F0F2F5` | 主数字、标题、正文 |
| `--text-secondary` | `#505058` | `#A4AEBE` | 次级标签与说明 |
| `--text-muted` | `#8C8C96` | `#6F7A8C` | 坐标轴、时间戳、表头 |
| `--accent` | `#635BFF` | `#7C74FF` | 选中左导轨 `2px`、主按钮、激活 Tab |
| `--up` / `--up-bg` | `#C81E28` / `rgba(200,30,40,0.08)` | `#F16359` / `rgba(241,99,89,0.14)` | A股红涨 / 多头 / 正收益（必配 `▲`） |
| `--down` / `--down-bg` | `#167A40` / `rgba(22,122,64,0.08)` | `#22C55E` / `rgba(34,197,94,0.14)` | A股绿跌 / 空头 / 回撤（必配 `▼`） |
| `--warn` / `--warn-bg` | `#B45309` / `rgba(217,119,6,0.10)` | `#F59E0B` / `rgba(245,158,11,0.16)` | 止损逼近 / UZI 黄灯临界警示 |

### 4.2 金融排版、密度与渐进披露铁律
- **数字对齐**：全局金额、价格、涨跌幅、指标强制 `font-variant-numeric: tabular-nums`；Mono 仅用于代码、ID、时间戳与止损线标签（主行情价格用 Sans + `tabular-nums` 以提升可读性）。
- **动态小数精度**（禁止一刀切 `.toFixed(2)`）：场内 ETF 3 位 (`3.948`)、A股个股/贵金属 2 位 (`628.40`)、整数跳价商品期货 0 位 (`3,412`)、高价指数/加密资产按最小变动单位格式化。
- **密度与 `L0 / L1 / L2` 开关**：
  - 默认 **宽松密度**（表格行高 `36–40px`，卡片/分栏内边距 `16px`，`1px` 细线分割无重框）+ **L2 全量层**（选中项直接露出入场价、2N 止损位、ATR(20)、目标权重、止损缓冲进度条与精度规则）；
  - 顶栏/快捷键 `1 / 2 / 3` 可一键切至 `L0 极简` / `L1 扫描` / `L2 全量` 及 `高 / 标 / 宽` 三档密度；
  - 严格保留 iOS/iPad 输入框 `font-size >= 16px`、触控热区 `>= 36px` 与数据新鲜度状态链（`● LIVE · 24ms` → `◐ DELAYED` → `○ STALE` 变淡防误判）。

---

## 5. 100× 性能重构与超越 TradingView 的引擎设计

### 5.1 量化性能重构矩阵（写死为验收硬门禁）

| 性能维 | 当前实测瓶颈 | v2.0 架构爆破点 | 验收指标（Target） |
|---|---|---|---|
| **首屏包体积 & CSS** | 1.47 MB HTML + 407 KB Tailwind JIT = **~1.88 MB** | Vite + TypeScript 预编译静态产物 + 手写轻量 CSS Tokens；`sectors_bundle.json` (882 KB) 拆为 **< 20 KB 索引** + 按需懒加载分片 | 首屏核心 JS+CSS **< 45 KB gzipped**（缩减 **~40×**），CSS 运行时编译 **0ms**，冷启动 TTI **< 150ms** |
| **Canvas 交互帧率** | 单层 Canvas 十字准星移动即全屏重绘 + 逐根 `beginPath` + 每根 `Math.log` | **三层分层 Canvas 引擎**：<br>· `Layer 0` 底图层（网格/K线/成交量/均线/叠加指标，仅视口或数据变化重绘）<br>· `Layer 1` 交互层（画线/2N止损走廊/成本线）<br>· `Layer 2` 准星层（十字线/浮窗，仅重绘 2 条线）<br>+ **按涨跌色 Path Batching**（Draw Calls `4N → 4`）+ **`Float64Array` 对数预缓存** | 十字准星移动 **< 0.1ms/帧**（**~100×**）；5,000 根 K 线缩放/逐根单步稳锁 **120fps（< 2ms/帧）** |
| **回测 / 寻优 / 扫描** | 单线程 JS 对象数组循环 + 重复算指标 | **列式 `Float64Array`（`ts/o/h/l/c/v`）回测桥接 + 指标 LRU 缓存 + 多核 Web Worker 池**（`navigator.hardwareConcurrency` 分片 + Transferable `ArrayBuffer` 零拷贝） | 1,000 组参数寻优 / 90 行业全池扫描 / 蒙特卡洛提速 **50×–150×**，主线程 **0ms 卡顿** |
| **大列表与 DOM 刷新** | `innerHTML` 全量重建触发 Reflow | **虚拟滚动列表（Virtualizer）+ 细粒度状态差分** + `rAF` 渲染合批 | 90 行业 / 5,000 标的过滤排序 **< 1ms** |

### 5.2 在「趋势交易 & 回测研究」全面超越 TradingView 的 5 大杀手级特性
1. **画线即风控（交互式 2N 止损走廊）**：在主图直接上下拖拽 `2N 止损线` 或 `目标进场位`，右侧仓位器与线上浮标 **0ms 同步反算**「单笔风险金额 / 建议手数（严格遵守 A股 100 股整手或期货合约乘数）/ 盈亏比 R 倍数」。
2. **手动复盘 × 策略信号同轨因果对照**：同一 K 线画布并排标注「你的手动买卖连线」与「规则引擎进出连线」，并一键跑通 `leakProbe`（未来函数探针）+ `CSCV`（组合对称交叉验证过拟合概率），绝不自欺。
3. **中国市场规则原生高保真**：A 股 T+1 锁仓、涨跌停板成交阻断、100 股整手、印花税与前后复权切换；期货保证金、双向持仓、逐日盯市强平与主连换月处理——零 PineScript 开箱精确。
4. **宏观 → 90 行业 → 个股 → UZI 排雷毫秒级钻取**：左栏九宫格/信号筛选联动中栏真交互 K 线（三系统划线原生绘制在 Canvas），右侧一键叠开 UZI 排雷打分与 VisualCritic 形态评估。
5. **零延迟盲复盘训练场 + 0 后端全球静态秒开**：随机遮蔽品种与日期逐根推演打分；GitHub Pages 纯静态无后端秒开（东财→腾讯→新浪三级降级 + IndexedDB 持久化），本地 `start.py` 自动激活代理与 RapidOCR。

---

## 6. 现有数据契约、本地服务与 CI 边界（防踩坑清单）

### 6.1 `observatory/data/` 现有 12 个 JSON 契约（必须完整兼容或平滑拆片）
- **`sectors_bundle.json` (882 KB)**：`{ tradeDate, updatedAt, broadGate, summary, signalMeta, sectors[90], stockPool[38], sectorBars[90], stockBars[38] }`
  - **Phase 0 瘦身改造**：`daily_update.py` 在保留该文件（兼容现有 python 脚本）的同时，额外产出 **`sectors_index.json`（< 20 KB，不含 K 线明细）** + **`sectors_bars/{code}.json`**（或紧凑分片包），SPA 首屏只拉轻量索引，点中行业/个股再按需缓存加载。
- **`portal_snapshot.json` (39 KB)**：`{ version, tradeDate, updatedAt, syncSchedule, portal[13], indices[7], futuresSnap[6], replayReal[2], gate[7], sectors[4], arena[7], videoDigests[5], uzi[10], weeklyAudit[11] }` —— **今日中枢首屏核心数据源**。
- **`market_bundle.json` (63 KB)**：`{ indices[7], futuresSnap[6], updatedAt }`
- **`arena_bundle.json` (105 KB)** & **`arena_state.json` (135 KB)** & **`arena_etf_bars.json` (39 KB)** —— **赛场对决与虚拟盘账本数据源**。
- **`uzi_overlay.json` (122 KB)** & **`uzi_shadow_log.csv` (16 KB)** —— **UZI 临界 B 点排雷与 30 股 VisualCritic 数据源**。
- **`videos_digest.json` (105 KB)**：`{ totalCount, seriesOverview[5], episodes[37] }` —— **5 大系列 37 期视频精读库**。
- **`reviews_bundle.json` (35 KB)**：`{ milestoneDates[5], lastSyncLogs[8], subagentOpinions[2], eveningReviews[6], auditLedger[11] }`
- **`weekly_audit.json` (13 KB)** & **`strategy_incubator.json` (474 B)** & **`portal_bundle.json` (3 KB)**。

### 6.2 本地开发代理与线上回归守卫
- **本地服务 `run_local_server.py`**：默认端口 `8080` (`TREND_PORT`)，提供 `/api/kline`、`/api/resolve`、`/api/ocr`、`/api/health`；Vite 开发配置 (`vite.config.ts`) 需配置 `server.proxy['/api'] -> http://127.0.0.1:8080`。
- **必须保留的线上契约 (`tests/onlinePages.test.js`)**：
  1. 东财返回 `rc=100, data:null` 时必须抛错降级腾讯/新浪，不留空白图；
  2. 降级分钟线后不重复打 `backfillIntraday`；
  3. GitHub Pages 域名下 `backendHasOcr()` 返回 `false`，绝不打 `/api/health` 造 404；
  4. 全站 HTML 无 `http://` 混合内容或根目录硬编码绝对路径；
  5. `observatory/scripts/stage_pages_site.py` 强制全站路径 **ASCII-only**，且所有 `REQUIRED_NON_EMPTY` 文件非空（`pages.yml` 部署后还会做 gzip/identity 双编码 HTTP 探针验收）。
- **CI 环境已就绪**：`.github/workflows/genggui-publish.yml` 已内置 **Python 3.11 + Node.js 20**；`.github/workflows/pages.yml` 在 Phase 4 接入 `npm run build` 即可直接发布 `dist/`。

---

## 7. 目标代码目录结构蓝图

```text
trend-trading-backtest/
├── PLAN_V2_COMPASS.md               # 本重构罗盘（随进度实时更新）
├── DESIGN.md                        # v2.0 Stripe Light (+ Night Dark) 视觉规范
├── LAYOUT.md                        # v2.0 三栏多窗驾驶舱（宽松密度 × L2）规范
├── vite.config.ts                   # Vite + Preact + TS 配置（含 /api 代理与静态拷贝）
├── tsconfig.json
├── package.json                     # 保留 "type": "module"，扩展 dev / build / test / bench
├── web/                             # v2.0 统一 SPA 前端源码
│   ├── index.html                   # 极简 SPA 入口壳（零内联大 JSON，零运行时 Tailwind JIT）
│   ├── styles/
│   │   ├── tokens.css               # Stripe Light 默认 + Night Dark 变量体系
│   │   └── cockpit.css              # 56px Rail + 三栏可拖拽布局 + 宽松/标准/高密度变量
│   ├── router/                      # Hash 路由 (#/today, #/workbench/:market, #/radar, #/arena, #/library)
│   ├── store/                       # Preact Signals 全局状态 + IndexedDB 分片缓存 + 新鲜度链
│   ├── engine/
│   │   ├── chart/                   # 自研三层 Canvas 金融图表引擎
│   │   │   ├── ChartEngine.ts       # Layer0 底图 / Layer1 交互走廊 / Layer2 十字准星 + rAF 调度
│   │   │   ├── Scales.ts            # Float64Array 对数刻度缓存 & 视口裁切
│   │   │   ├── CandleBatcher.ts     # Path Batching (4 Draw Calls) + OHLC/Volume/MA/三系统划线
│   │   │   └── RiskCorridor.ts      # 交互式 2N 止损走廊拖拽 & 手数/R倍数实时反算
│   │   ├── bridge/
│   │   │   └── columnarBars.ts      # K线对象 <-> Float64Array 列式结构双向零拷贝桥接
│   │   └── workers/
│   │       ├── workerPool.ts        # 多核 Web Worker 调度池 (Transferable ArrayBuffer)
│   │       └── backtestWorker.ts    # 网格寻优 / 90行业扫描 / 蒙特卡洛 Worker 入口
│   ├── components/                  # AppRail, ThreePaneLayout, CommandPalette(⌘K), SystemDrawer, VirtualList
│   └── workspaces/
│       ├── today/                   # ① 今日中枢
│       ├── workbench/               # ② 复盘与回测 (A股 T+1 / 期货 T+0 严格隔离)
│       ├── radar/                   # ③ 行业与排雷 (90行业 + UZI 可开关图层)
│       ├── arena/                   # ④ 赛场与孵化 (对决曲线 + 周度审计 + 打假)
│       └── library/                 # ⑤ 规则与精读 (视频精读 + 规则书 + 算法画布 + 日志)
├── src/                             # 【完整保留并直接复用】撮合内核 / 市场规则 / 策略 / 数据源 / 验证
├── observatory/scripts/             # daily_update.py 等数据采集与拆分脚本（停止往 HTML 内联大 JSON）
├── tools/
│   └── bench_v2.js                  # 自动化性能基准脚本（包体积 / Canvas 帧耗时 / 1000次寻优耗时）
└── tests/                           # 保留 454 既有单测 + 新增 v2 引擎/契约/UI接线测试
```

---

## 8. 分阶段执行 Checklist（Phase 0 → Phase 4）

### Phase 0：分支建基、脚手架、数据瘦身与性能基线
- [x] 从 `master` (`e4691f1`) 新建分支 `git checkout -b feat/v2-stripe-cockpit`。
- [x] 安装最小构建与视图依赖（严格保持轻量）：`vite`, `preact`, `@preact/preset-vite`, `typescript`（以及测试/类型所需最小 devDependencies）；配置 `tsconfig.json` 与 `vite.config.ts`（将 `/api` 代理至 `127.0.0.1:8080`，保留 `assets/`、`observatory/data/` 与原有静态路径可用）。
- [x] 在 `observatory/scripts/daily_update.py` / `sectors_scanner.py` 中新增**轻量数据拆包导出**（保持原 JSON 完整兼容的前提下，生成 `< 20 KB` 的 `observatory/data/sectors_index.json` 与按代码拆分的 `observatory/data/bars_chunks/*.json` 并立即生成一次验证路径纯 ASCII）。
- [x] 编写并运行性能基准脚本 `tools/bench_v2.js`：记录重构前基线（原 HTML/Tailwind 体积、单层 Canvas 基准模拟耗时、主线程 1,000 次回测寻优耗时、90 行业渲染耗时），写入控制台报告与 JSON 快照。
- [x] **Phase 0 验收**：`npm test`（454 passed, 0 failed）、`npm run build` 成功输出精简 `dist/`、`node tools/bench_v2.js --baseline` 跑通；更新进度表并 commit。

### Phase 1：新 `DESIGN.md`/`LAYOUT.md`、统一外壳、56px Rail 与 `⌘K` 面板
- [x] 重写仓库根目录 `DESIGN.md`（Stripe Light 默认 + Night Dark 切换 Token、A股红涨绿跌）并新建 `LAYOUT.md`（三栏多窗驾驶舱 × 宽松密度 × L2 全量层 + 4 条超链接治理规范）。
- [x] 构建 `web/styles/tokens.css` & `cockpit.css`：完整实现 `#F8F9FB` 画布、`#FFFFFF` 三栏、`1px` 细线分栏、`tabular-nums`、移动端输入 `>= 16px`、宽松/标准/高密度 CSS 变量以及 `L0/L1/L2` 渐进披露控制。
- [x] 构建核心外壳组件：`AppRail.tsx`（56px 左栏 5 大工作区图标 + 底部触发 `⌘K` 与系统抽屉）、`ThreePaneShell.tsx`（支持左/右栏宽拖拽与记忆、移动端底部单行导航+滑出抽屉）、`CommandPalette.tsx`（`⌘K` 秒搜标的/行业/策略/视频/工作区）、`SystemDrawer.tsx`（Night Dark 夜间开关、国际绿涨红跌切换、`L0/L1/L2` 与密度热键、外部链接与数据源新鲜度探针）。
- [x] 实现哈希路由 `web/router/` 及 7 个旧 HTML 文件的 `< 1 KB` 向下兼容跳转壳（或统一由构建产物同步生成，确保 `tests/onlinePages.test.js` 通过）。
- [x] **Phase 1 验收**：`npm run build` 产出的核心 JS+CSS 首屏加载 `< 45 KB gzipped`；无头浏览器或 `html_preview`/Vite 本地服务验证 5 大工作区秒切零白屏、夜间模式与 `L0/L1/L2` 热切正常；更新进度表并 commit。

### Phase 2：120fps 三层 Canvas 引擎、Worker 池与「② 复盘与回测」工作区
- [x] 实现列式数据结构桥接 `web/engine/bridge/columnarBars.ts`（将 `bars` 对象数组转为 `Float64Array` 列式存储）与指标结果 LRU 缓存，提速回测与渲染数据访问。
- [x] 实现多核 Web Worker 池 `web/engine/workers/workerPool.ts` & `backtestWorker.ts`（基于 Transferable `ArrayBuffer` 零拷贝分发网格寻优、90 行业批扫与蒙特卡洛任务）。
- [x] 实现自研三层 Canvas 金融图表引擎 `web/engine/chart/`：
  - `Layer 0` 底图层：按涨跌色合并 Path Batching（`4` 次 Draw Call 完成全部实体与影线）、`Float64Array` 对数刻度预缓存、成交量柱、MA/EMA 趋势带、VP 剖面/Supertrend/Pivot/三系统划线等叠加层。
  - `Layer 1` 交互层：画线工具（水平线/线段/射线/测量尺/盈亏比）、磁吸吸附、交易开平连线，以及**交互式 2N 止损走廊拖拽**（拖动线上止损手柄实时同步计算手数与 R 倍数）。
  - `Layer 2` 准星层：仅重绘十字准星两根正交线与浮窗气泡（`< 0.1ms/帧`）。
- [x] 完整落地「② 复盘与回测」三栏工作区：
  - 顶栏显式 `A股 (T+1 · 100股 · 涨跌停 · 印花税)` / `期货 (T+0 · 保证金 · 逐日盯市)` 隔离切换；
  - 完整移植回测控制条（单步/自动播放/居中锚定/自定义区间/盲复盘随机遮蔽）、手动下单面板（联动 2N 止损走廊拖拽）、绩效与成交归因底部可拉伸抽屉（L2 全量展示 Sharpe/Calmar/MaxDD/CSCV 过拟合概率/`leakProbe` 探针）。
- [x] **Phase 2 验收**：`npm test` 全绿（新增 Worker 寻优、列式桥接与对数刻度单测）；`tools/bench_v2.js` 验证十字准星 `< 0.1ms`、5000 根 K 线缩放 `< 2ms`、1000 次寻优提速 `>= 50×`；A股与期货复盘完整跑通；更新进度表并 commit。

### Phase 3：收编其余 4 大工作区（彻底消灭全部碎片页面）
- [x] **① 今日中枢 (`#/today`)**：消费 `portal_snapshot.json` + `market_bundle.json` + `reviews_bundle.json`；左栏 7 指数 + 十大期货观察池（含 L2 缓冲条）；中栏全A主图 + 今日发车结论横条（BLUF）；右栏 P0/P1/P2 异常待办队列 + 2.0 仓位/九宫格阀门 + 晚间复盘提炼。
- [x] **③ 行业与排雷 (`#/radar`)**：消费 `sectors_index.json` + 按需懒加载分片 + `uzi_overlay.json`；左栏 90 行业 & UZI 候选虚拟滚动列表（`< 1ms` 过滤）；中栏接入 **ChartEngine 真交互式三系统划线 K 线**（点击标的直接点 `复盘验证 →` 跳转至 `②`）；右栏三系统判词 + UZI 买前排雷可开关图层。
- [x] **④ 赛场与孵化 (`#/arena`)**：消费 `arena_bundle.json` + `weekly_audit.json` + `strategy_incubator.json`；左栏选手与孵化列表；中栏多策略同步净值/回撤对比曲线图（支持高亮联动）；右栏反事实九宫格账本、周度审计判词与打假结果。
- [x] **⑤ 规则与精读 (`#/library`)**：消费 `videos_digest.json` + 规则书 + 原 `trendline_algorithms.html` 可交互算法画布 + 本地交易复盘日志（`localStorage`/IndexedDB 读写兼容原有导出）；支持全集全文瞬时检索、单条详情右上角外链 `↗` 与关联标的直接跳 `②`。
- [x] **Phase 3 验收**：5 大工作区功能 100% 覆盖原有 9 个页面全部能力且零孤岛页面；更新进度表并 commit。

### Phase 4：CI/CD 升级、全量性能实测与多端视觉验收
- [x] 升级 `observatory/scripts/daily_update.py`（停止生成 1.47 MB 巨石 HTML 内联副本，仅专注数据流同步与轻量索引分片更新）与 `observatory/scripts/stage_pages_site.py`（改为拷贝 Vite 构建产物 `dist/` + 兼容跳转壳 + `observatory/data/`，保留 ASCII-only 与非零字节门禁）。
- [x] 更新 `.github/workflows/pages.yml`（接入 `npm ci && npm run build` 后执行 `stage_pages_site.py` 与更新后的 live smoke probes）与 `.github/workflows/genggui-publish.yml`；同步更新 `tests/onlinePages.test.js`、`tests/stylewiring.test.js` 与 PWA `sw-genggui.js` 缓存清单。
- [x] 运行全量验收门禁：
  - `npm test` 全部通过（含新增 v2 架构/性能/回归单测）；
  - `node tools/bench_v2.js --compare` 输出完整的重构前后实测对比表（体积、TTI、Canvas 帧耗时、1000 次寻优耗时、90 行业渲染耗时）；
  - 在桌面 `1440px`、`1280px`、iPad 横竖屏与手机 `390px` 下检查 5 大工作区截图及 Night Dark 模式，确认零文字截断、零横向溢出、零控制台报错。
- [x] 更新本罗盘进度表至全部完成并准备合并说明。

---

## 9. 不可违背的红线（Non-Negotiable Invariants）

1. **市场账户严格隔离**：A 股（T+1、仅做多、100 股整手、涨跌停、佣金+印花税）与期货（T+0、保证金杠杆、多空双向、逐日盯市强平）绝不允许共用一套下单表单或结算口径。
2. **手动与自动同核**：手动复盘成交与自动策略回测必须调用同一个撮合/条件单/成本内核（`src/core/orders.js` + `backtestEngine.js`），严禁分叉两套计算逻辑。
3. **既有单测零退化**：`npm test` 既有 454 个测试用例必须在每一个 Phase 结束时 100% 保持通过。
4. **纯静态 GitHub Pages 零后端可用**：不能依赖 Python 后端才能启动页面；线上直连东财失败时必须无缝降级腾讯/新浪，且在 GitHub Pages 域下绝不发 `/api/health` 造成控制台 404；部署产物全部路径必须纯 ASCII。
5. **彻底根除旧架构反模式**：禁止重新引入 407 KB 运行时 Tailwind Play JIT、禁止往 `.html` 里内联数百 KB JSON、禁止在三栏主视口内搞「卡片套卡片」或重度阴影装饰。
6. **数据精确度与无障碍底线**：所有数字启用 `tabular-nums`；按品种动态小数位，严禁一刀切 `toFixed(2)`；涨跌色必配 `▲/▼`；移动端表单字体 `>= 16px`。
7. **不破坏自动发布流水线**：`observatory/data/*.json` 的现有顶级字段契约保持向后兼容，保障 `genggui-publish.yml` 每小时定时任务稳定运行。
8. **真数据与真基准**：性能提速必须由 `tools/bench_v2.js` 在真实代码与真实历史 K 线上实测得出，严禁口头估算或造假基准。

---

## 10. 全新上下文启动指令模板（Kickoff Prompts）

切换到全新对话上下文后，直接复制下面任意一段话即可启动操刀：

### 模板 A：稳健单阶段推进（推荐：每完成一个 Phase 向你汇报验收）
> 请阅读 [PLAN_V2_COMPASS.md](file:///C:/金融学习/trend-trading-backtest/PLAN_V2_COMPASS.md)，严格遵循里面的架构锁定决策、设计/排版规范、红线约束与 Phase Checklist，在独立新分支 `feat/v2-stripe-cockpit` 上从当前未完成的第一个 Phase（Phase 0）开始执行。每完成一个 Phase 后跑通所有对应测试与验收命令，更新 `PLAN_V2_COMPASS.md` 的进度表并提交 commit，然后向我汇报实测结果。

### 模板 B：连续自主推进（配合 `/goal` 一口气干到端到端验收）
> 请阅读 [PLAN_V2_COMPASS.md](file:///C:/金融学习/trend-trading-backtest/PLAN_V2_COMPASS.md)，从 Phase 0 开始严格按罗盘执行至 Phase 4 全部完成。在分支 `feat/v2-stripe-cockpit` 上按阶段推进、每阶段跑通 `npm test` 与 `tools/bench_v2.js` 并实时回写进度表与分阶段 commit；最后输出完整的性能实测对比报告、新架构验证结果与多端预览说明。
