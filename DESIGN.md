# 烛台簿 · Swiss Typographic Dispatch 设计系统 (`DESIGN.md`)

> 本文件记录 `index.html`（中枢门户 PWA）、`genggui.html`（耿鬼趋势观测台 PWA）与配套清单文件的视觉与交互规范。

---

## 1. 视觉世界与结构原则

- **设计隐喻**：瑞士精密签派单与交易台账表（Swiss Typographic Dispatch & Timetable Sheet）。
- **克制原则**：
  - 全站取消英文装饰性小眉标（eyebrow / kicker）、单侧色条装饰、纯展示玻璃拟态以及卡片嵌套卡片。
  - 首屏信息通过顶栏深色指令条与「今日发车单（`#dispatchStrip`）」直接对齐日期、风控状态、全A位置、仓位门槛与行业信号数量，先于图谱与卡片给出当天结论。
  - 文本叙述（三代系统今日评估、晚间复盘提炼、视频精读正文）采用 `13.5px`–`14px`、`line-height: 1.65–1.72` 与 `62ch` 阅读栏宽限制。

---

## 2. 语义色彩体系（Light & Dark Tokens）

### 浅色日间（Mineral Warm Stone Paper）
| Token | Hex | 用途 |
| :--- | :--- | :--- |
| `--bg` | `#F3F1EC` | 暖矿石纸底色 |
| `--surface-0` | `#FCFBF8` | 主纸面面板 / 卡片 |
| `--surface-1` | `#EAE7DF` | 次级网格、规则列表、工具栏底色 |
| `--text-primary` | `#15181C` | 主标题与正文墨色 |
| `--text-muted` / `--text-faint` | `#52565F` / `#555963` | 辅助标签与脚注（满足 AA ≥ 4.5:1 对比度） |
| `--border-subtle` / `--border-strong` | `#DDD9CE` / `#C4BFB2` | 精密台账分隔线 |
| `--cmd-bg` / `--cmd-surface` | `#15181C` / `#22262D` | 顶部固定深墨色指令条 |
| `--accent` | `#0E5A4C` | 深冷杉绿主强调与激活态 |
| `--up` / `--down` / `--warn` | `#C22E24` / `#0F6A56` / `#9D5308` | A 股红涨、绿跌/风控防御、临界警示 |

### 深色夜间（Warm Obsidian Terminal）
| Token | Hex | 用途 |
| :--- | :--- | :--- |
| `--bg` | `#101215` | 暖黑曜石画布 |
| `--surface-0` | `#171A1F` | 主面板表面 |
| `--surface-1` | `#1E2229` | 次级表层 |
| `--text-primary` | `#F0EEE9` | 高对比度象牙白文字 |
| `--text-muted` / `--text-faint` | `#9BA1AD` / `#8F96A3` | 次级说明文字 |
| `--border-subtle` / `--border-strong` | `#272B33` / `#373D48` | 深色台账分隔线 |
| `--cmd-bg` | `#0B0D10` | 顶栏锚定底色 |
| `--accent` | `#2EC4A6` | 亮松石绿主强调 |
| `--up` / `--down` / `--warn` | `#F16359` / `#34C7A9` / `#E8A63C` | 深色主题高可辨涨跌与预警语义 |

---

## 3. 排版与刻度层级

- **字体栈**：系统中文黑体 + `"PingFang SC"` / `"Hiragino Sans GB"` / `"Microsoft YaHei"`；行情价格、止损位、手数与日期强制启用 `"JetBrains Mono"` + `font-variant-numeric: tabular-nums`。
- **标题层级**：`h1 (20px)` > `h2 (16px)` > `h3 (14px)`，正文默认 `14px`–`15px`，所有功能标签（含虚拟盘 AI/规则/纪律来源徽章）严格 `>= 11px`。
- **移动端输入防缩放**：所有 `<input>`、`<select>`、`<textarea>` 统一 `>= 16px`（iOS Safari 不触发自动放大）。

---

## 4. 关键界面分区

1. **顶部深色指令栏**：页面标题、主视图切换（`今日盘面` / `Skill 对决` / `策略规则书` / `历史台账`；中枢为 `今日中枢` / `仓位计算` / `撮合沙盘` / `手册与托管`）、同步日期胶囊与主题/PWA 安装/手动同步控件；移动/iPad 端配备底部安全区导航或横向单行条。
2. **今日发车单（`#dispatchStrip`）**：5 列高密度定性摘要带，对齐交易日与晚评状态、全A收盘与高压线/MA60、2.0 总仓位阀门与九宫格位次、行业与 B/Pre-B/S 信号分布以及视频精读库计数。
3. **每日视频精读库（`#sectionVideoDigest` & `#portalVideoDigestList`）**：在「每日」看板下方提供按系列切换（每日复盘 / 1.0 从零构建 / 2.0 轮回化势诀 / 3.0 Avalon / 5 期实战盲训）与全文检索的双栏精读器，中枢首页同步展示最新 4 条直达卡片。
4. **策略规则书（`#viewSkills`）**：以中文完整写清六大 Skill 与 M1/M2 战略层的触发条件、单笔/总仓位计算公式、止损加仓规则及品种对比矩阵，并将实时 JSON 检查器折叠至 `<details>` 供开发者使用。

---

## 5. PWA 与离线一致性

- `manifest.webmanifest` 与 `genggui.webmanifest` 的 `theme_color`（`#15181C`）与 `background_color`（`#101215`）严格对齐顶栏与深色画布。
- `sw-genggui.js`（`genggui-pwa-v6`）将 `videos_digest.json`、`portal_snapshot.json`、`portal_bundle.json`、`sectors_bundle.json`、`arena_bundle.json` 纳入预缓存与 Network-First 热更新清单。
