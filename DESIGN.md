# 烛台簿 v2.0 · Stripe Light 金融驾驶舱设计系统 (`DESIGN.md`)

> 本文件定义 **Candle Ledger v2.0（烛台簿 v2.0）** 统一 SPA 驾驶舱的视觉 Token、色彩语义、金融排版精度、渐进披露规范与禁用反模式。

---

## 1. 设计世界与核心原则

- **核心隐喻**：**Stripe Light × 三栏多窗金融驾驶舱（宽松密度 × L2 全量层）**。
- **默认强制浅色（Stripe Light）**：以冷调浅灰画布 `#F8F9FB` 托起纯白三栏表面 `#FFFFFF`，配合 `#635BFF` 主强调色与 `1px solid var(--border-hair)` 细线分栏；在满足高信息密度的同时保持呼吸感。
- **双维可切换主题能力**：
  1. **Night Dark 夜间深色模式（`[data-theme="dark"]`）**：收敛在左下角「系统与链接」抽屉（`.sys-drawer`）一键切换，专供商品期货夜盘盯盘与暗光复盘使用。
  2. **国际绿涨红跌切换（`[data-updown="intl"]`）**：默认采用 **A 股红涨绿跌**；开启 `[data-updown="intl"]` 后在浅色与深色模式下无损对调 `--up`/`--up-bg` 与 `--down`/`--down-bg`。
- **结构克制**：
  - 三栏主视口内部**严禁卡片套卡片**，所有区块通过 `1px` 细线（`var(--border-hair)`）与 `var(--bg-panel)` 背景条划分边界。
  - `--shadow-shell` 仅用于最外层三栏壳（`.three-pane-grid`）及模态浮层（`.cmd-modal`、`.sys-drawer`）；Night Dark 下完全关闭阴影（`none`）。
  - 彻底取消装饰性小眉标（eyebrow / kicker）、单侧色条装饰与纯视觉玻璃拟态。

---

## 2. 语义色彩 Token 表（Light 默认 × Night Dark × 国际涨跌）

> 实现文件：[tokens.css](file:///C:/金融学习/trend-trading-backtest/web/styles/tokens.css)

### 2.1 基础表面、文字与语义 Token

| 语义 Token | Stripe Light（`:root` / `[data-theme="light"]`） | Night Dark（`[data-theme="dark"]`，期货夜盘） | 用途 |
|---|---|---|---|
| `--bg-canvas` | `#F8F9FB` | `#0E1116` | 最外层工作区画布与左侧 `56px` Rail 底色 |
| `--bg-surface` | `#FFFFFF` | `#161A22` | 三栏主容器与弹窗表面（零嵌套卡片） |
| `--bg-panel` | `#F2F3F7` | `#1E232E` | 栏头、筛选条、Hover 底色、BLUF 横条、内嵌条 |
| `--border-hair` | `rgba(15, 23, 42, 0.08)` | `rgba(255, 255, 255, 0.09)` | 三栏 `1px` 分割线、行线与表单描边 |
| `--shadow-shell` | `0 1px 2px rgba(15,23,42,0.04), 0 4px 12px rgba(15,23,42,0.03)` | `none` | 仅作用于最外层三栏壳与模态浮层 |
| `--text-primary` | `#141416` | `#F0F2F5` | 主数字、标题、正文 |
| `--text-secondary` | `#505058` | `#A4AEBE` | 次级标签、说明与面板标题 |
| `--text-muted` | `#8C8C96` | `#6F7A8C` | 坐标轴刻度、时间戳、表头、静音标签 |
| `--accent` | `#635BFF` | `#7C74FF` | 选中左导轨 `2px` 指示条、主按钮、激活 Tab |
| `--up` | `#C81E28` | `#F16359` | A 股红涨 / 多头 / 正收益（必配 `▲`） |
| `--up-bg` | `rgba(200,30,40,0.08)` | `rgba(241,99,89,0.14)` | 上涨语义徽章与浅底 |
| `--down` | `#167A40` | `#22C55E` | A 股绿跌 / 空头 / 回撤（必配 `▼`） |
| `--down-bg` | `rgba(22,122,64,0.08)` | `rgba(34,197,94,0.14)` | 下跌语义徽章与浅底 |
| `--warn` | `#B45309` | `#F59E0B` | 止损逼近、数据延迟、UZI 黄灯临界警示 |
| `--warn-bg` | `rgba(217,119,6,0.10)` | `rgba(245,158,11,0.16)` | 警示态徽章底色 |

### 2.2 国际绿涨红跌模式（`[data-updown="intl"]`）

开启 `[data-updown="intl"]` 时，仅互换涨跌语义 Token，其余表面、强调与警示 Token 保持不变：

| 语义 Token | Light + `[data-updown="intl"]` | Dark + `[data-updown="intl"]` |
|---|---|---|
| `--up` / `--up-bg` | `#167A40` / `rgba(22,122,64,0.08)` | `#22C55E` / `rgba(34,197,94,0.14)` |
| `--down` / `--down-bg` | `#C81E28` / `rgba(200,30,40,0.08)` | `#F16359` / `rgba(241,99,89,0.14)` |

### 2.3 通用语义类

- `.tone-up` / `.tone-down` / `.tone-warn` / `.tone-flat`：直接绑定 `--up`、`--down`、`--warn`、`--text-secondary`。
- `.badge-pill`：圆角胶囊状态徽章；可叠加 `.tone-up`、`.tone-down`、`.tone-warn` 自动套用对应 `--*-bg` 语义底色。

---

## 3. 金融排版、精度与可读性铁律

### 3.1 字体栈与数字对齐
- **`--font-sans`（主界面与行情价格）**：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Microsoft YaHei", sans-serif`。**主行情报价优先使用 Sans + `tabular-nums`**，兼顾高速扫读与对齐精度。
- **`--font-mono`（结构化标识符专属）**：`ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace`。仅用于 `.mono` 类承载的 **证券/合约代码、内部 ID、时间戳与图上止损线标签**。
- **全局等宽数字（`.tabular-nums`）**：所有价格、涨跌幅、金额、持仓手数、ATR、净值、回撤与表格列强制启用 `font-variant-numeric: tabular-nums`。

### 3.2 动态小数精度（严禁一刀切 `.toFixed(2)`）
行情与风控输出必须严格按品种最小变动单位（`tickSize`）动态格式化：

| 品种类别 | 小数位 | 示例 |
|---|---|---|
| 场内 ETF | **3 位小数** | `3.948` |
| A 股个股 / 贵金属 | **2 位小数** | `628.40` |
| 整数跳价商品期货 | **0 位小数**（千分位分隔） | `3,412` |
| 高价指数 / 加密资产 | 按品种 `tickSize` 精确格式化 | `3,386.4` / `98,420` |

### 3.3 强制方向符号（`▲` / `▼`）
- 所有正负涨跌幅、净值变化、方向标签**必须**同时搭配 `▲`（涨/多）或 `▼`（跌/空）文字图形符号，严禁仅靠红绿颜色区分方向，保障色觉障碍可读性与 A 股/国际模式切换零歧义。

### 3.4 数据新鲜度状态链（`.fresh-badge`）
所有行情与观测台快照必须明确暴露数据新鲜度：
1. **`.fresh-live`**：`● LIVE · 24ms` — 实时直连正常，绿色常亮（独立于涨跌色切换）。
2. **`.fresh-delayed`**：`◐ DELAYED` — 降级通道或分钟级延迟快照，使用 `--warn` / `--warn-bg`。
3. **`.fresh-stale`**：`○ STALE` — 离线缓存或过期交易日快照，使用 `--text-muted` 并降低透明度以防止实盘误判。

### 3.5 移动端输入与触控底线
- **防 iOS/iPadOS 自动缩放**：全局 `input, select, textarea` 强制 `font-size >= 16px`。
- **最小触控热区**：所有按钮、Rail 导航、分段控制器（移动端）、Tab 按钮与列表行（默认 `38px`）保持触控热区 **`>= 36px`**。
- **长文阅读行宽**：视频精读、策略规则书与日志正文区（`.reading-prose`）严格限制 **`max-width: 62ch`**、`line-height: 1.68`。

---

## 4. 禁止的反模式（Hard Guardrails）

1. **禁止引入 407 KB 运行时 Tailwind Play JIT**：所有样式必须由预编译轻量 CSS Token 与 `cockpit.css` 承载（未压缩合计 ~6–10 KB，gzipped ~2 KB，运行时编译耗时 `0ms`）。
2. **禁止「卡片套卡片」与重度装饰阴影**：三栏内禁止在容器里再套一层带阴影/圆角框的卡片；分界仅使用 `1px solid var(--border-hair)` 或浅灰底栏 `--bg-panel`。
3. **禁止往 `.html` 内联数百 KB JSON**：页面外壳与数据严格分离，按轻量索引（`sectors_index.json` < 20 KB）与分片按需懒加载。
4. **禁止跨市场混用表单或撮合口径**：`A股 (T+1 · 100股 · 涨跌停 · 印花税)` 与 `期货 (T+0 · 保证金 · 双向 · 逐日盯市)` 必须通过顶栏 `.market-lock-bar` 显式隔离。
5. **禁止一刀切 `.toFixed(2)` 或无 `▲/▼` 的纯色涨跌标注**。
