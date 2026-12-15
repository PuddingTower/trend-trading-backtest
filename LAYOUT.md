# 烛台簿 v2.0 · 三栏驾驶舱空间布局与路由治理规范 (`LAYOUT.md`)

> 本文件定义 **Candle Ledger v2.0（烛台簿 v2.0）** 的三栏多窗驾驶舱骨架、密度与 `L0/L1/L2` 渐进披露矩阵、5 大工作区布局、全站超链接 4 条铁律、历史 URL 向下兼容映射及多端响应式断点。

---

## 1. 三栏多窗驾驶舱空间骨架

> 样式实现：[cockpit.css](file:///C:/金融学习/trend-trading-backtest/web/styles/cockpit.css)

```text
+------+-------------------------------------------------------------------+
|      | Topbar (48px): 工作区标题 · 市场锁 / 密度 / L0-L2 / ⌘K            |
| Rail +----------------------+--------------------------+-----------------+
| 56px | ① 左栏 (.pane-left)  | ② 中栏 (.pane-center)    | ③ 右栏 (.pane-right)
| 固定 | 默认 240px           | 1fr (自适应主舞台)       | 默认 296px      |
| 主导 | 可拖拽 180px–380px   | 120fps Canvas / 阅读区   | 可拖拽 220px–440px
| 航   | 可折叠 (.is-collapsed)| 零横向溢出               | 可折叠          |
+------+----------------------+--------------------------+-----------------+
```

### 1.1 关键容器尺寸与拖拽规则
- **`.cockpit-app`**：全视口 `100dvh` 弹性容器，禁止页面级横向溢出。
- **`.app-rail`**：桌面端固定 **`56px`** 左侧主导航 Rail，包含品牌标识（`.rail-brand`）、5 个工作区图标入口（`.rail-nav` / `.rail-btn`，激活态带 `2px` `--accent` 左侧竖条）与底部功能区（`.rail-footer`：`⌘K` 触发按钮与左下角「系统与链接」抽屉开关）。
- **`.cockpit-topbar`**：固定高度 `48px`，左置标题与移动端抽屉按钮（`.topbar-left` / `.topbar-title` / `.mobile-only-btn`），右置分段开关（`.topbar-actions` / `.topbar-seg` / `.topbar-seg-btn`）。
- **`.three-pane-grid`**：外层纯白主壳（`--bg-surface`、`1px solid var(--border-hair)`、`--shadow-shell`），内部由左/中/右三栏（`.pane-surface`）与两个 `4px` 拖拽手柄（`.pane-resizer`）组成：
  - **`.pane-left`**：默认 `240px`，拖拽范围 `180px–380px`，支持 `.is-collapsed` 折叠至 `0px`。
  - **`.pane-center`**：`1fr`（`flex: 1 1 0%; min-width: 0`），作为 K 线画布、多策略对比图或正文核心舞台。
  - **`.pane-right`**：默认 `296px`，拖拽范围 `220px–440px`，支持 `.is-collapsed` 折叠至 `0px`。
  - 拖拽激活态使用 `.pane-resizer.is-dragging` 高亮 `var(--accent)` 指示线。

---

## 2. 密度档位（`[data-density]`）与 `L0 / L1 / L2` 渐进披露

### 2.1 三档密度变量（默认 `spacious` 宽松密度）

| 密度档位 | 属性值 | `--row-h` | `--pane-pad` | `--gap-sm` | `--gap-md` | 适用场景 |
|---|---|---|---|---|---|---|
| **宽松（默认）** | `data-density="spacious"` | `38px`（`36–40px`） | `16px` | `8px` | `12px` | 日常盘后复盘、L2 全量展示 |
| **标准** | `data-density="standard"` | `32px` | `12px` | `6px` | `10px` | 笔记本 `1280px` 多任务并行 |
| **高密度** | `data-density="compact"` | `28px` | `10px` | `4px` | `8px` | 90 行业/5000 股高速扫盘 |

### 2.2 `L0 / L1 / L2` 渐进披露层级（快捷键 `1 / 2 / 3`，默认 `L2`）

| 层级 | 快捷键 | 属性值 | CSS 显隐规则 | 披露信息内容 |
|---|---|---|---|---|
| **L0 极简** | `1` | `data-layer="L0"` | 隐藏 `.l1-only` 与 `.l2-only` | 仅展示标的名称/代码、最新价、涨跌幅与核心主操作 |
| **L1 扫描** | `2` | `data-layer="L1"` | 显示 `.l1-only`，隐藏 `.l2-only` | 补充二元信号标签、状态胶囊与 `.data-row-meta` 摘要行 |
| **L2 全量（默认）** | `3` | `data-layer="L2"` | 全部可见 | 完整露出入场价、`2N` 止损价、`ATR(20)`、目标权重、止损缓冲条（`.stop-buffer-track` / `.stop-buffer-fill`）与动态跳价精度 |

---

## 3. 5 大工作区 × 三栏空间矩阵

| 工作区与路由 | ① 左栏（`.pane-left` · 选择与过滤） | ② 中栏（`.pane-center` · 核心主舞台 `1fr`） | ③ 右栏（`.pane-right` · 风控 / 触发 / 上下文） |
|---|---|---|---|
| **① 今日中枢** `#/today`（默认首屏） | 7 大指数 + 十大商品期货观察池（含 L2 权重、涨跌幅与止损缓冲条） | 全 A 指数主图（三系统高压线 / MA60）+ 今日发车结论横条（`.bluf-strip` / `.bluf-kpi-grid`） | P0/P1/P2 异常待办队列 + 2.0 总仓位/九宫格阀门 + 晚间复盘提炼摘要 |
| **② 复盘与回测** `#/workbench/ashare` 或 `#/workbench/futures` | 自选池 & 市场预设池（顶栏显式 `.market-lock-bar` 隔离 `A股 T+1` / `期货 T+0`） | 120fps 三层 Canvas 主图（`.stage-box`：价格/EMA 带/2N 止损走廊/55 日高点/交易连线）+ 底部可拉伸绩效与成交明细抽屉 | 市场专属下单表单（`.field-grid`）+ 交互式 `2N` 仓位反算器 + 条件单队列与历史回测触发流 |
| **③ 行业与排雷** `#/radar` | 90 二级行业 & UZI 30+ 候选股虚拟列表（按九宫格/B 点/红黄绿灯极速筛选） | 行业/个股交互式三系统划线 K 线 + VisualCritic 形态标注 | 三系统综合判词 + UZI 买前排雷可开关图层（关闭即保持 100% 纯趋势视图） |
| **④ 赛场与孵化** `#/arena` | 虚拟盘参赛选手列表 + 策略孵化规则候选列表 | 多策略净值 & 回撤同步对比主图 + CSCV 过拟合检视 / 参数热力图 | 反事实九宫格胜率账本 + 周度审计判词 + 策略打假车间详情 |
| **⑤ 规则与精读** `#/library` | 视频精读系列（5 大系列）/ 策略规则书目录 / 算法实验索引 / 交易日志 | `<= 62ch`（`.reading-prose`）舒适阅读正文 + 可交互趋势线算法实验画布 | 关联标的快照（点击直接带参跳 `②`）+ B 站原视频外链 `↗`（`.ext-link-btn`）+ 导出工具 |

---

## 4. 全站超链接治理 4 条铁律

1. **一级工作区跳转锁死在 `56px` 主导航 Rail**：全站 5 个一级模块仅通过左侧 `.app-rail`（移动端通过 `.mobile-bottom-nav`）跳转，正文区与顶栏禁止重复堆砌全站导航链接。
2. **跨模块业务下钻必须带参直达**：所有跨工作区流转必须携带上下文参数，例如在「③ 行业与排雷」点击 `B1` 标的的 `复盘验证 →`，直接导航至 `#/workbench/ashare?symbol=600519&date=2026-12-15` 自动加载该标的与止损线。
3. **外部超链接分级收纳**：
   - 与单条内容强绑定的外链（如单期 B 站视频原链）仅放置在该条详情右上角的轻量按钮 `.ext-link-btn`（`↗`）。
   - GitHub 仓库、行情数据源（东财/新浪/腾讯）状态探针、PWA 安装引导、历史兼容页面列表统一收纳至左下角 **「系统与链接」抽屉**（`.sys-drawer` / `.legacy-grid`）。
4. **`⌘K` / `/` 全局命令面板（`.cmd-modal`）**：按下 `⌘K`、`Ctrl+K` 或 `/` 在 `0.5s` 内模糊检索任意股票/期货代码、90 行业、策略规则、视频精读期数或工作区，彻底替代页面上散落跳转按钮。

---

## 5. 历史 HTML URL 100% 向下兼容映射

保留全部旧入口文件名作为 **`< 1 KB` 极简路由跳转壳**（执行 `location.replace` 并保留 query/hash），保障 GitHub Pages 探测、旧书签与 PWA 快捷方式零断裂：

| 历史 HTML 路径 | 目标 SPA 路由 | 说明 |
|---|---|---|
| `index.html` | `#/today` | 统一 SPA 主入口（默认今日中枢） |
| `observatory/index.html` | `./index.html#/today` | 若携带旧版观测台锚点则映射至 `#/radar` |
| `genggui.html` | `./index.html#/today` | 若携带旧版锚点则映射至 `#/radar` |
| `uzi.html` | `./index.html#/radar?layer=uzi` | 直接打开「③ 行业与排雷」并开启 UZI 排雷图层 |
| `incubator.html` | `./index.html#/arena?tab=incubator` | 直接打开「④ 赛场与孵化」孵化页签 |
| `ashare.html` | `./index.html#/workbench/ashare` | 直接锁定 A 股 `T+1` 复盘工作台 |
| `futures.html` | `./index.html#/workbench/futures` | 直接锁定商品期货 `T+0` 复盘工作台 |
| `futures_replay_trader.html` | `./index.html#/workbench/futures` | 兼容原独立期货盲盘/复盘训练入口 |
| `trendline_algorithms.html` | `./index.html#/library?tab=algorithms` | 直接打开「⑤ 规则与精读」趋势线算法画布 |

---

## 6. 多端响应式断点与溢出防护

| 视口断点 | 布局形态 | 交互与防溢出约束 |
|---|---|---|
| **`>= 1440px`（宽屏桌面）** | `56px` Rail + 左栏 `240px` + 中栏 `1fr` + 右栏 `296px` 全开 | `.mobile-bottom-nav` 与 `.mobile-only-btn` 隐藏；三栏均可流畅拖拽 |
| **`1024px – 1280px`（标准笔记本）** | 左栏默认收窄至 `220px`，右栏收窄至 `272px` | 支持单独折叠左/右栏（`.is-collapsed`），保障中栏 K 线区域充裕且零横向溢出 |
| **`< 1024px`（iPad `768px` & 手机 `390px`）** | 隐藏 `.app-rail`，启用底部单行 `.mobile-bottom-nav`（含 `env(safe-area-inset-bottom)`）；中栏占满 `100%`；左/右栏转为滑出抽屉（`.is-drawer-open` + `.drawer-backdrop`） | 顶栏显示 `.mobile-only-btn` 呼出左/右抽屉；表单与操作按钮 `>= 36px`；输入框 `>= 16px`；`390px` 下 `.field-grid` 自动切为单列，严禁任何横向滚动条 |
