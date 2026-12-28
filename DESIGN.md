# 烛台簿 v3.0 · Optical Instrument Precision 设计系统 (`DESIGN.md`)

> 本文件定义 **Candle Ledger v3.0（烛台簿）** 全站统一视觉规范、双主题 × 双极性 Token、金融排版精度、物理微动效、零 Emoji 图标体系、渐进披露与十条反 AI Slop 硬护栏。  
> 权威实现文件：[tokens.css](file:///C:/金融学习/trend-trading-backtest/web/styles/tokens.css) · [cockpit.css](file:///C:/金融学习/trend-trading-backtest/web/styles/cockpit.css) · [replayPro.css](file:///C:/金融学习/trend-trading-backtest/web/styles/replayPro.css)

---

## 1. 设计世界与核心原则

- **核心隐喻**：**Optical Instrument Precision（瑞士精密排版 × Leica / Braun / DJI 专业影像硬件工艺 × 机构级量化交易工作站）**。
- **双端 100% 视觉统一**：主驾驶舱（`index.html`）与独立回放终端（`replay.html`）共同引入唯一真源 `web/styles/tokens.css`，并在 HTML `<head>` 内置零闪烁反 FOUC 脚本同步 `data-theme` 与 `data-updown`。
- **双维可切换光学主题**：
  1. **Obsidian Studio Dark（默认旗舰深色，`[data-theme="dark"]`）**：阳极氧化黑曜石底盘 `#090A0D` 与仪器主平面 `#101217`，配单一光学信号蓝 `#2F81F7`、校准琥珀 `#E5930B`、低视觉疲劳朱砂红 `#F04E54` 与翡翠青绿 `#18B87A`。
  2. **Alabaster Precision Light（瑞士精密浅色，`[data-theme="light"]`）**：一键切换档案石白底盘 `#F5F5F2` 与纯白主平面 `#FFFFFF`，配精密钴蓝 `#0052CC`。
  3. **市场涨跌极性（`[data-updown="intl"]`）**：默认 **CN 红涨绿跌**；开启 `[data-updown="intl"]` 后在深浅双主题下无损互换 `--up`/`--up-bg`、`--down`/`--down-bg` 与热力图正负色阶，硬件链路状态色（`--live`/`--warn`/`--veto`）永不互换。
- **全出血 100dvh 精密框架**：
  - 彻底移除外层 `8px` 浮岛灰边与卡片套卡片（Card Soup）；所有区域仅以 `1px solid var(--border-hair)` CNC 切割线和 `L-1 / L0 / L1 / L2 / L3` 明度阶梯分界。
  - `--shadow-shell` 仅允许用于命令面板（`.cmd-modal`）、系统抽屉（`.sys-drawer`）、悬浮走带胶囊（`.tv-replay-dock`）与移动端滑入侧栏。
  - **全站零紫色**：彻底清除所有旧版 AI/SaaS 紫蓝主色与装饰渐变。

---

## 2. 统一色彩 Token 表（Obsidian Dark 默认 × Alabaster Light × INTL）

### 2.1 表面、边框、文字与状态 Token

| 语义 Token | Obsidian Studio Dark（默认深色） | Alabaster Precision Light（浅色） | 物理材质与用途 |
|---|---|---|---|
| `--bg-well` | `#050608` / `oklch(0.120 0.008 260)` | `#EAEAE5` / `oklch(0.935 0.006 95)` | `L-1` 最深凹槽（输入底槽、仪表槽） |
| `--bg-canvas` | `#090A0D` / `oklch(0.145 0.009 260)` | `#F5F5F2` / `oklch(0.968 0.004 95)` | `L0` 阳极氧化底盘（52px Rail、顶栏、侧栏基底） |
| `--bg-surface` | `#101217` / `oklch(0.185 0.011 260)` | `#FFFFFF` / `oklch(1.000 0.000 0)` | `L1` 主仪器平面（中央 K 线舞台、表格主体） |
| `--bg-panel` | `#161921` / `oklch(0.222 0.014 260)` | `#EFEFEB` / `oklch(0.948 0.005 95)` | `L2` 机加工面板（栏头、工具条、Hover 行） |
| `--bg-elevated` | `#1D212B` / `oklch(0.258 0.016 260)` | `#E5E5DF` / `oklch(0.918 0.007 95)` | `L3` 激活分段器、浮起控件、选中态 |
| `--border-hair` | `rgba(255, 255, 255, 0.075)` | `rgba(17, 19, 24, 0.085)` | `1px` 主分栏与水平表格切割线 |
| `--border-strong` | `rgba(255, 255, 255, 0.14)` | `rgba(17, 19, 24, 0.16)` | 焦点输入边框、浮层外框、强分隔线 |
| `--text-display` | `#F7F8FA` / `oklch(0.975 0.004 260)` | `#0B0C0F` / `oklch(0.155 0.008 260)` | 核心大数字与主标题 |
| `--text-primary` | `#E3E6EC` / `oklch(0.922 0.008 260)` | `#181A1F` / `oklch(0.215 0.010 260)` | 正文、表体、常规控件 |
| `--text-secondary` | `#969EAE` / `oklch(0.700 0.018 260)` | `#525660` / `oklch(0.455 0.015 260)` | 次级说明、未激活 Tab |
| `--text-muted` | `#636B7A` / `oklch(0.525 0.018 260)` | `#7B808C` / `oklch(0.595 0.015 260)` | 坐标刻度、时间戳、等宽铭文 |
| `--accent` | `#2F81F7` / `oklch(0.618 0.188 256)` | `#0052CC` / `oklch(0.472 0.188 258)` | 唯一光学操作蓝（主 CTA、左导轨指示条、焦点环） |
| `--warn` | `#E5930B` / `oklch(0.735 0.168 72)` | `#B45309` / `oklch(0.560 0.155 58)` | 光学校准琥珀（止损逼近、延迟、强平线） |
| `--live` | `#1FB87A` / `oklch(0.695 0.150 158)` | `#0F7A4D` / `oklch(0.520 0.130 156)` | 实时链路绿 LED（与涨跌极性解耦） |
| `--veto` | `#E5484D` / `oklch(0.625 0.205 22)` | `#C81E28` / `oklch(0.505 0.195 24)` | 一票否决 / 滞后告警 / 故障红 |

### 2.2 市场涨跌极性（CN 默认 vs INTL）

| 语义 Token | Dark + CN（默认） | Light + CN | Dark + INTL | Light + INTL |
|---|---|---|---|---|
| `--up` / `--up-bg` | `#F04E54` / `rgba(240,78,84,0.14)` | `#C41E28` / `rgba(196,30,40,0.09)` | `#18B87A` / `rgba(24,184,122,0.14)` | `#0E7B4E` / `rgba(14,123,78,0.09)` |
| `--down` / `--down-bg` | `#18B87A` / `rgba(24,184,122,0.14)` | `#0E7B4E` / `rgba(14,123,78,0.09)` | `#F04E54` / `rgba(240,78,84,0.14)` | `#C41E28` / `rgba(196,30,40,0.09)` |

### 2.3 机构级多序列与热力图色阶

- **6 色色盲安全策略序列**：`--series-1` `#2F81F7` · `--series-2` `#E5930B` · `--series-3` `#06B6D4` · `--series-4` `#F04E54` · `--series-5` `#18B87A` · `--series-6` `#94A3B8`。
- **水下回撤面积**：`--uw-line` (`#E5484D`) + 线性渐变 `--uw-fill-top` → `--uw-fill-bot`。
- **蒙特卡洛扇形置信锥**：`P5–P95` (`--mc-outer`)、`P25–P75` (`--mc-inner`)、`P50` (`--mc-median`)、实盘路径 (`--mc-actual`)。
- **双极性月度收益热力图**：`--hm-pos-hi` / `--hm-pos-lo` / `--hm-zero` / `--hm-neg-lo` / `--hm-neg-hi` 随 `[data-updown="intl"]` 自动翻转。

---

## 3. 光学排版、金融精度与机械结构

### 3.1 非阻塞字体栈与等宽数字
- **`--font-sans`**：`"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif`（非阻塞异步加载，离线 0ms 回退系统高清字体）。
- **`--font-mono`**：`"JetBrains Mono", ui-monospace, SFMono-Regular, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace`。
- **全局强制等宽对齐（`.tabular-nums`）**：所有价格、涨跌幅、净值、回撤、ATR、手数与热力图单元格启用 `font-variant-numeric: tabular-nums`。
- **光学字阶**：`.type-telemetry-xl` (`28px / -0.035em`)、`.type-kpi` (`18px / -0.025em`)、`.type-engraved` (`10.5px / +0.07em / uppercase mono`)、`.reading-prose` (`14.5px / 1.72 / max-width: 62ch`)。

### 3.2 动态小数精度与方向双编码
- 场内 ETF **3 位小数**（`3.948`）；A 股个股与贵金属 **2 位小数**（`1,628.40`）；原油 **1 位小数**（`541.6`）；整数商品期货 **0 位小数**（`3,412`）。
- 所有涨跌与多空方向必须同时携带 `▲` / `▼` 与 `+` / `-` 符号，严禁纯色编码。

### 3.3 精密结构尺寸、圆角纪律与动效物理
- **框架尺规**：`--rail-w: 52px`、`--topbar-h: 44px`、`--ribbon-h: 28px`（L1/L2 实时遥测脉搏带）、默认 `--left-w: 272px`、`--right-w: 312px`（宽裕容纳完整中文标的名称）。
- **圆角上限**：结构外壳 `0px`，微标/键帽 `2px`，按钮/输入框 `4px`，浮层抽屉/命令面板/悬浮走带 `6px`。
- **Emil Kowalski / Rauno Freiberg 动效规范**：
  - `--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1)`（抽屉/浮层 `190ms`）、`--ease-out-quart`（过渡 `140ms`）、`--dur-instant: 75ms` 按钮微动开关阻尼 `scale(0.985)`；
  - 严禁超过 `260ms` 的慢动效；高频数据刷新与十字准星保持 `0ms`；完整支持 `prefers-reduced-motion: reduce`。

### 3.4 零 Emoji 线性图标与硬件状态 LED
- UI Chrome 彻底禁用系统彩色 Emoji 与圆圈数字；统一采用 `web/components/Icons.tsx` 的 `1.5px` 描边线性 SVG 与 `6px` 圆形硬件状态 LED（`<HardwareLed />` / `.status-led`）。
- 数据新鲜度状态链（`.fresh-badge`）：`LIVE · XXms`（`--live`）、`DELAYED`（`--warn`）、`STALE`（`--veto`）。

### 3.5 移动端与平板底线（`390×844`）
- 底部固定 6 槽触控停靠栏（`今日 / 复盘 / 行业 / 赛场 / 精读 / 回放`），每槽触控高度 `>= 46px`（高于 `36px` / `44px` 触控底线），顶栏右侧收纳移动检索与系统抽屉入口。
- `< 1024px` 强制所有 `input, select, textarea` 使用 **`font-size: 16px`** 防止 iOS/iPadOS 自动放大；双端侧栏自动转为滑入抽屉，保证 K 线主画布始终完整可用。

---

## 4. 十条反 AI Slop 硬护栏（Hard Guardrails）

1. **零紫色 / 零紫蓝渐变**：禁止一切 SaaS/AI 紫色主色与装饰性紫蓝渐变，全站仅保留单一光学信号蓝（`#2F81F7` / `#0052CC`）。
2. **零卡片套卡片**：主视口内禁止多层圆角阴影卡片嵌套，仅以 `1px` 细线与表面明度区分层级。
3. **零 Emoji 与圆圈序号 Chrome**：全部界面控件仅使用 `1.5px` 线性 SVG、`6px` LED 与双位等宽编号 `01`–`06`。
4. **零装饰性大面积玻璃拟态与霓虹发光**。
5. **零消费级大圆角（> 6px）与外边距浮岛外壳**。
6. **零主站与回放端视觉分裂**：双端共享 `tokens.css` 与主题持久化。
7. **零无 `▲/▼` 的纯色涨跌标注与一刀切 `.toFixed(2)`**。
8. **零跨市场表单与撮合混用**：A 股 (`T+1`) 与期货 (`T+0`) 物理隔离锁。
9. **零 407 KB 运行时 Tailwind Play JIT 与重型图表依赖**：首屏核心 JS+CSS 严格控制 `< 45 KB gzipped`。
10. **零 AI 腔营销文案**：全站锁定唯一术语表，禁用同构多连副标题与口语破折号铺垫。
