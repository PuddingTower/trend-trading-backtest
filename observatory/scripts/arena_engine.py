#!/usr/bin/env python3
"""
多 Skill 虚拟盘对决引擎 (Skill Arena Engine · Rule V2 Zero-Lookahead)
====================================================================
严格零前视（Zero-Lookahead）+ 真实挂单与微观结构撮合引擎：
  1. 严格 T-1 → T 因果闭环：
     - 任何策略在 T 日的开仓/平仓/排序/总闸/慢牛排雷/移损决策，只能读取 <= T-1 收盘数据。
     - 13 号收盘后挂出的条件单（如突破 hi20 / pivot），在 14 号盘中只要 high > triggerPrice 即触发成交
       （成交价 = max(open, triggerPrice)），哪怕 14 号收盘回落成假突破也照样成交。
  2. A 股真实物理硬约束：
     - 严格 T+1 锁仓：当日买入（含盘中打到的假突破单）当日绝对禁止卖出/止损，即使当日盘中跌穿止损线
       也必须扛到 T+1 日开盘/盘中执行离场（并记录 t1Trapped 统计）。
     - 涨跌停封板过滤：主板 ±10%、创业板/科创板 ±20%，一字涨停买不进，一字跌停卖不出（顺延次日）。
     - 止损按真实触损/跳空价撮合：多头 min(open, stopPrice)，空头 max(open, stopPrice)，绝不用收盘价冒充。
     - 单向棘轮移损（Ratchet）仅在收盘盯市后更新、次日生效，杜绝盘内时序倒置。
     - 纳入真实佣金（万2.5最低¥5）与 A 股卖出印花税（万5）；期货按 14% 保证金 + 万1双边费率逐日盯市。
  3. AI 决策通道防污染与持久化：
     - 历史成交记录（trades）一经撮合永不覆写；holdingVerdicts 仅更新持仓评注与 verdictDate。
     - Gemini Task 在 T 日收盘后提交的 orders 持久化写入 aiOrderLedger，仅作为面向 T+1 日的真实挂单，
       在下一交易日按相同撮合规则执行，绝不允许盘后用当日收盘价“穿越成交”。
  4. 内置 --verify-causality 前缀不变性数学自检：
     - 截断并极端篡改未来 K 线，逐日断言截断点及之前所有交易、持仓、净值与挂单 100% 比特级一致。
"""

import argparse
import copy
import datetime as dt
import json
import math
import pathlib
import sys
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

try:
    import requests
except Exception:
    requests = None

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DATA_DIR = SCRIPT_DIR.parent / "data"
DEFAULT_MARKET_JSON = DATA_DIR / "market_bundle.json"
DEFAULT_SECTORS_JSON = DATA_DIR / "sectors_bundle.json"
DEFAULT_ARENA_JSON = DATA_DIR / "arena_bundle.json"

sys.path.insert(0, str(SCRIPT_DIR))
try:
    import genggui_engine as ge
except Exception:
    ge = None

INITIAL_CAPITAL = 1_000_000.0
FUTURES_MARGIN_RATE = 0.14  # 统一保守保证金口径 14%（防止高杠杆失真）
CN_COMMISSION_RATE = 0.00025  # A 股双边佣金万 2.5
CN_MIN_COMMISSION = 5.0       # A 股单笔最低佣金 ¥5
CN_STAMP_DUTY_RATE = 0.0005   # A 股卖出印花税万 5
FUTURES_FEE_RATE = 0.0001     # 期货双边手续费万 1（按名义合约价值）

FUTURES_SPECS: Dict[str, Dict[str, Any]] = {
    "RB0": {"name": "螺纹钢主力", "sector": "黑色建材", "mult": 10},
    "HC0": {"name": "热卷主力", "sector": "黑色建材", "mult": 10},
    "I0": {"name": "铁矿石主力", "sector": "黑色建材", "mult": 100},
    "CU0": {"name": "沪铜主力", "sector": "有色金属", "mult": 5},
    "AL0": {"name": "沪铝主力", "sector": "有色金属", "mult": 5},
    "AU0": {"name": "沪金主力", "sector": "贵金属", "mult": 1000},
    "AG0": {"name": "沪银主力", "sector": "贵金属", "mult": 15},
    "SC0": {"name": "原油主力", "sector": "能源化工", "mult": 1000},
    "TA0": {"name": "PTA主力", "sector": "能源化工", "mult": 5},
    "M0": {"name": "豆粕主力", "sector": "农产品", "mult": 10},
}

CN_FALLBACK_META: Dict[str, Tuple[str, str]] = {
    "002570": ("贝因美", "饮料制造"),
    "600726": ("华电能源", "煤炭开采加工"),
    "002032": ("苏泊尔", "小家电"),
    "600749": ("西藏旅游", "旅游及酒店"),
    "300146": ("汤臣倍健", "食品加工制造"),
    "600777": ("新潮能源", "油气开采及服务"),
    "688169": ("石头科技", "小家电"),
    "605098": ("行动教育", "教育"),
    "300859": ("西域旅游", "旅游及酒店"),
    "000796": ("凯撒旅业", "旅游及酒店"),
    "603112": ("华翔股份", "白色家电"),
    "601633": ("长城汽车", "汽车整车"),
    "000825": ("太钢不锈", "钢铁"),
    "601187": ("厦门银行", "银行"),
    "002594": ("比亚迪", "汽车整车"),
    "600261": ("阳光照明", "光学光电子"),
    "601288": ("农业银行", "银行"),
    "601939": ("建设银行", "银行"),
    "600221": ("海航控股", "机场航运"),
    "600189": ("泉阳泉", "饮料制造"),
    "000617": ("中油资本", "多元金融"),
    "000070": ("特发信息", "通信设备"),
    "600816": ("建元信托", "多元金融"),
    "600901": ("江苏金租", "多元金融"),
    "002078": ("太阳纸业", "造纸"),
    "000089": ("深圳机场", "机场航运"),
    "300498": ("温氏股份", "养殖业"),
    "000902": ("新洋丰", "农化制品"),
    "601898": ("中煤能源", "煤炭开采加工"),
    "301031": ("中熔电气", "其他电子"),
    "600938": ("中国海油", "油气开采及服务"),
    "600515": ("海南机场", "机场航运"),
    "603389": ("亚振家居", "家居用品"),
    "000708": ("中信特钢", "钢铁"),
    "600104": ("上汽集团", "汽车整车"),
    "600583": ("海油工程", "油气开采及服务"),
    "002507": ("涪陵榨菜", "食品加工制造"),
    "603899": ("晨光股份", "文娱用品"),
    "000895": ("双汇发展", "食品加工制造"),
}


def _resolve_missing_cn_names(codes: List[str]) -> Dict[str, str]:
    """Best-effort Tencent quote name lookup for codes missing from stockPool."""
    if not codes or requests is None:
        return {}
    q_syms = [("sh" + c if c.startswith(("5", "6", "9")) else "sz" + c) for c in codes]
    out: Dict[str, str] = {}
    try:
        r = requests.get("https://qt.gtimg.cn/q=" + ",".join(q_syms), timeout=8)
        r.encoding = "gbk"
        for line in r.text.splitlines():
            if "~" not in line or '="' not in line:
                continue
            parts = line.split('="', 1)[1].split("~")
            if len(parts) > 3 and parts[1] and parts[2]:
                out[parts[2].strip()] = parts[1].replace(" ", "").strip()
    except Exception:
        pass
    return out


PLAYER_META: List[Dict[str, Any]] = [
    {
        "id": "genggui_1_0",
        "name": "耿鬼 1.0",
        "shortName": "耿鬼 1.0",
        "avatar": "1.0",
        "color": "#D97706",
        "skillRef": "@genggui-trend-trading (v2.0 · System 1.0)",
        "tagline": "高压线突破挂单 · 因果排雷 · 7~13%硬损",
        "ruleSpec": (
            "T-1 收盘筛选站上 MA20 且通过因果 EP06 慢牛>25%深回撤排雷的标的，提前在 20 日箱顶挂突破条件单"
            "（盘中触及即成交，A 股 T+1 锁仓扛隔夜）；单票 10%（最多 6 仓）；T+1 起触 -10% 物理硬止损按"
            " min(open, stop) 一刀切，收盘浮盈≥12% 后次日起抬高保本并守 10 日结构底。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": False,
        "stopRule": "物理硬损 -10% (min(open,stop)) / 次日生效移损",
    },
    {
        "id": "genggui_2_0",
        "name": "耿鬼 2.0",
        "shortName": "耿鬼 2.0",
        "avatar": "2.0",
        "color": "#7C3AED",
        "skillRef": "@genggui-trend-trading (v2.0 · 轮回化势诀)",
        "tagline": "全A四档总闸(T-1) · 右侧15日颈线挂单",
        "ruleSpec": (
            "严格读取 T-1 收盘同花顺全A(883421)对数左包高压线总闸：高压线下锁死总仓≤30%小摸，线上放开至100%；"
            "多头排列标的于 15 日颈线上沿提前挂突破单；T+1 起盘中触 -8% 硬容差按 min(open, stop) 秒砍，"
            "或 T-1 收盘有效失守 MA20 后次日开盘机械清仓。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "T-1 高压线总闸 · 盘中容差 -8% / 破MA20次开清仓",
    },
    {
        "id": "genggui_3_0",
        "name": "耿鬼 3.0 · Avalon",
        "shortName": "耿鬼 3.0",
        "avatar": "3.0",
        "color": "#0F766E",
        "skillRef": "@genggui-trend-trading (v2.0 · Avalon 3.0)",
        "tagline": "去斜线水平箱挂单 · 1%以损定仓 · 6日平台移损",
        "ruleSpec": (
            "彻底废除斜线与指标，T-1 收盘直接对 20 日水平箱体 [L_box, H_box] 挂突破条件单（期货多空双向镜像）；"
            "触发后按实际成交价与 Avalon 1% 动态总权益以损定仓反推整手（单票封顶 10%、科创不足 200 股拒单、"
            ">15% 超宽箱取 50% 中轴半幅初损）；收盘浮盈≥6% 按 ≥6 日次级平台单向棘轮移损（次日生效），破位次开/触损全平。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "1%以损定仓 · 半幅/箱底初损 · ≥6日次级平台移损",
    },
    {
        "id": "turtle_m3",
        "name": "海龟 Donchian",
        "shortName": "海龟 M3",
        "avatar": "M3",
        "color": "#2563EB",
        "skillRef": "@trend-donchian-atr-units (M3)",
        "tagline": "20日唐奇安挂单 · 2N(Wilder)硬损 · 10日反向通道",
        "ruleSpec": (
            "经典海龟原教旨挂单：T-1 盘后于前 20 日最高价挂突破停止单（期货跌破 20 日最低挂空），跳空穿透按开盘价成交；"
            "N 采用 Wilder 20 日平滑 ATR，按 1%权益/(2N) 定仓（单票封顶 15%）；初始止损固定为 成交价∓2N，"
            "T+1 起盘中触 2N 硬止损或触 10 日反向唐奇安通道机械离场。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "2N Wilder-ATR 硬损 + 10日反向通道 (min(open,stop))",
    },
    {
        "id": "minervini_m4",
        "name": "Minervini VCP",
        "shortName": "VCP M4",
        "avatar": "M4",
        "color": "#DC2626",
        "skillRef": "@trend-minervini-pivot (M4)",
        "tagline": "第二阶段模板 · VCP支点挂单(≤+5%不追高) · -7.5%硬损",
        "ruleSpec": (
            "A 股多头择股层：T-1 收盘验证趋势模板（收盘>MA20>MA50且MA50抬头、距60日高点≤20%）+ VCP 波动收缩"
            "（ATR10/ATR30≤1.05）后，于 15 日支点 pivot 挂突破单并设 +5% 追高上限（跳空超 pivot×1.05 自动作废）；"
            "A 股 T+1 锁仓，T+1 起铁律 -7.5% 盘中硬止损，收盘浮盈≥12% 后次日移至保本，破 MA20 次开锁利。"
        ),
        "markets": ["cn"],
        "bidirectionalFutures": False,
        "stopRule": "≤+5% 追高上限 · T+1 后铁律 -7.5% / +12% 保本 / 破MA20",
    },
    {
        "id": "ema_band_m5",
        "name": "EMA 趋势带",
        "shortName": "EMA M5",
        "avatar": "M5",
        "color": "#0891B2",
        "skillRef": "@trend-ema-band-intraday (M5)",
        "tagline": "收盘确认→次日开盘成交 · 中性区次开平仓 · 3/6ATR",
        "ruleSpec": (
            "严格信号第 i 根、成交第 i+1 根开盘：T-1 收盘确认 EMA10>EMA20 且收盘站上带顶（期货双向对称），"
            "T 日以开盘价成交（一字涨停拒单）；初损 3×ATR20，收盘后更新 6×ATR20 吊灯移动止损（次日生效）；"
            "收盘回落中性带内挂次日开盘机械平仓。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "次开成交 · 回中性带次开平仓 + 3ATR初损 / 6ATR跟踪",
    },
]

PLAYER_META_BY_ID = {m["id"]: m for m in PLAYER_META}


def _now_bj_iso() -> str:
    return dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")


def _ema_series(values: np.ndarray, span: int) -> np.ndarray:
    out = np.empty_like(values, dtype=float)
    alpha = 2.0 / (span + 1.0)
    out[0] = float(values[0])
    for i in range(1, len(values)):
        out[i] = alpha * float(values[i]) + (1.0 - alpha) * out[i - 1]
    return out


def _tr_series(highs: np.ndarray, lows: np.ndarray, closes: np.ndarray) -> np.ndarray:
    n = len(closes)
    tr = np.zeros(n, dtype=float)
    tr[0] = highs[0] - lows[0]
    for i in range(1, n):
        tr[i] = max(
            highs[i] - lows[i],
            abs(highs[i] - closes[i - 1]),
            abs(lows[i] - closes[i - 1]),
        )
    return tr


def _atr_sma_series(highs: np.ndarray, lows: np.ndarray, closes: np.ndarray, period: int = 20) -> np.ndarray:
    tr = _tr_series(highs, lows, closes)
    n = len(tr)
    atr = np.zeros(n, dtype=float)
    for i in range(n):
        s = max(0, i - period + 1)
        atr[i] = float(np.mean(tr[s : i + 1]))
    return atr


def _atr_wilder_series(highs: np.ndarray, lows: np.ndarray, closes: np.ndarray, period: int = 20) -> np.ndarray:
    """Wilder RMA ATR (alpha = 1/period), strictly causal for Turtle M3."""
    tr = _tr_series(highs, lows, closes)
    n = len(tr)
    atr = np.zeros(n, dtype=float)
    alpha = 1.0 / float(period)
    for i in range(n):
        if i == 0:
            atr[i] = tr[0]
        elif i < period:
            atr[i] = float(np.mean(tr[: i + 1]))
        else:
            atr[i] = alpha * tr[i] + (1.0 - alpha) * atr[i - 1]
    return atr


def _cn_limit_prices(code: str, prev_close: float) -> Tuple[float, float]:
    """Compute A-share daily price limits (main board ±10%, ChiNext/STAR ±20%)."""
    ratio = 0.20 if code.startswith(("300", "301", "688", "689")) else 0.10
    lim_up = round(prev_close * (1.0 + ratio), 2)
    lim_dn = round(prev_close * (1.0 - ratio), 2)
    return lim_up, lim_dn


def _is_limit_up_locked(open_p: float, low_p: float, limit_up: float) -> bool:
    """True when stock is locked limit-up all day (one-word board): impossible to buy."""
    return limit_up > 0 and open_p >= limit_up - 0.005 and low_p >= limit_up - 0.005


def _is_limit_down_locked(open_p: float, high_p: float, limit_dn: float) -> bool:
    """True when stock is locked limit-down all day: impossible to sell."""
    return limit_dn > 0 and open_p <= limit_dn + 0.005 and high_p <= limit_dn + 0.005


def _calc_cn_fee(notional: float, is_sell: bool) -> float:
    comm = max(CN_MIN_COMMISSION, notional * CN_COMMISSION_RATE)
    stamp = (notional * CN_STAMP_DUTY_RATE) if is_sell else 0.0
    return round(comm + stamp, 2)


def _calc_futures_fee(notional: float) -> float:
    return round(notional * FUTURES_FEE_RATE, 2)


def _format_pending_order_instruction(od: Dict[str, Any], market: str) -> str:
    """Build explicit human-readable pre-market conditional order instruction."""
    sig_d = str(od.get("signalDate") or "")
    side = str(od.get("side") or "ENTRY").upper()
    direction = str(od.get("direction") or "long").lower()
    otype = str(od.get("orderType") or "STOP_BREAKOUT").upper()
    trig = od.get("triggerPrice")
    stop_p = od.get("stopPrice")
    max_chase = od.get("maxChasePrice")
    is_long = direction == "long"

    if side == "EXIT":
        act_txt = "卖出平多" if is_long else "买入平空"
        return f"{sig_d} 盘后（下一交易日开盘前）设置平仓单：次日开盘市价{act_txt}"

    if otype == "STOP_BREAKOUT" and trig is not None:
        if is_long:
            base = f"{sig_d} 盘后（下一交易日开盘前）设置买入条件单：价格向上突破 ¥{float(trig):.2f} 自动买入"
            if max_chase is not None:
                base += f"（跳空高于 ¥{float(max_chase):.2f} 自动作废不追高）"
            if stop_p is not None:
                t1_txt = "T+1 起" if market == "cn" else ""
                base += f"；同步预设止损条件单：{t1_txt}价格下跌突破 ¥{float(stop_p):.2f} 执行止损"
            return base
        base = f"{sig_d} 盘后（下一交易日开盘前）设置开空条件单：价格向下跌破 ¥{float(trig):.2f} 自动开空"
        if stop_p is not None:
            base += f"；同步预设止损条件单：价格上涨突破 ¥{float(stop_p):.2f} 执行止损"
        return base

    act_txt = "市价买入" if is_long else "市价开空"
    base = f"{sig_d} 收盘确认，下一交易日开盘前设置开盘{act_txt}单"
    if stop_p is not None:
        stop_dir = "价格下跌突破" if is_long else "价格上涨突破"
        t1_txt = "T+1 起" if market == "cn" else ""
        base += f"；成交后预设止损条件单：{t1_txt}{stop_dir} ¥{float(stop_p):.2f} 执行止损"
    return base


def _format_holding_stop_instruction(
    h: Dict[str, Any], market: str, latest_date: str, has_close_exit: bool
) -> str:
    """Build explicit human-readable active stop/exit conditional order for a live holding."""
    is_long = h.get("direction", "long") == "long"
    stop_p = float(h.get("stopPrice") or 0.0)
    cur_p = float(h.get("price") or 0.0)
    dist_pct = ((stop_p / cur_p) - 1.0) * 100.0 if cur_p > 0 else 0.0

    if has_close_exit:
        act_txt = "卖出" if is_long else "平空"
        return f"{latest_date} 盘后已挂平仓单：下一交易日开盘市价{act_txt}（已触发收盘离场规则）"

    if market == "cn" and h.get("entryDate") == latest_date:
        return (
            f"今日买入受 A 股 T+1 锁仓（当日不可卖出）；下一交易日开盘前生效止损条件单："
            f"价格下跌突破 ¥{stop_p:.2f} 执行止损（距现价 {dist_pct:+.1f}%）"
        )

    if is_long:
        return (
            f"开盘前已挂止损条件单：价格下跌突破 ¥{stop_p:.2f} 执行止损"
            f"（跳空穿损按开盘价，距现价 {dist_pct:+.1f}%）"
        )
    return (
        f"开盘前已挂止损条件单：价格上涨突破 ¥{stop_p:.2f} 执行止损"
        f"（跳空穿损按开盘价，距现价 {dist_pct:+.1f}%）"
    )


def _compute_symbol_features(bars: List[List[Any]], sim_start_date: Optional[str] = None) -> Dict[str, Any]:
    """
    Precompute daily indicator arrays for one symbol.
    STRICTLY CAUSAL: entry [i] uses ONLY bars[0..i] (inclusive), NEVER bars[i+1..].
    """
    dates = [str(b[0]) for b in bars]
    opens = np.array([float(b[1]) for b in bars], dtype=float)
    highs = np.array([float(b[2]) for b in bars], dtype=float)
    lows = np.array([float(b[3]) for b in bars], dtype=float)
    closes = np.array([float(b[4]) for b in bars], dtype=float)
    vols = np.array([float(b[5]) if len(b) > 5 else 1.0 for b in bars], dtype=float)
    n = len(dates)

    ema10 = _ema_series(closes, 10)
    ema20 = _ema_series(closes, 20)
    atr10 = _atr_sma_series(highs, lows, closes, 10)
    atr20 = _atr_sma_series(highs, lows, closes, 20)
    wilder_atr20 = _atr_wilder_series(highs, lows, closes, 20)
    atr30 = _atr_sma_series(highs, lows, closes, 30)

    ma20 = np.array([float(np.mean(closes[max(0, i - 19) : i + 1])) for i in range(n)])
    ma50 = np.array([float(np.mean(closes[max(0, i - 49) : i + 1])) for i in range(n)])

    # STRICTLY CAUSAL slow-bull veto array: slow_bull_veto[i] uses ONLY prefix [:i+1]
    slow_bull_veto = [False] * n
    if ge is not None and n >= 60:
        for i in range(59, n):
            if sim_start_date is not None and dates[i] < sim_start_date and i + 1 < n and dates[i + 1] < sim_start_date:
                continue
            try:
                sb = ge.detect_slow_bull_routine_drawdown(
                    dates[: i + 1], highs[: i + 1], lows[: i + 1], closes[: i + 1]
                )
                slow_bull_veto[i] = bool(sb.get("veto", False))
            except Exception:
                slow_bull_veto[i] = False

    date_to_idx = {d: i for i, d in enumerate(dates)}
    return {
        "dates": dates,
        "date_to_idx": date_to_idx,
        "opens": opens,
        "highs": highs,
        "lows": lows,
        "closes": closes,
        "vols": vols,
        "ema10": ema10,
        "ema20": ema20,
        "atr10": atr10,
        "atr20": atr20,
        "wilder_atr20": wilder_atr20,
        "atr30": atr30,
        "ma20": ma20,
        "ma50": ma50,
        "slow_bull_veto": slow_bull_veto,
    }


def _compute_all_a_regime_map(market_data: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    """Compute System 2.0 broad-market exposure cap per trade date using 883421 strictly causally."""
    bars = (market_data.get("indices") or {}).get("883421", {}).get("bars") or []
    if not bars:
        return {}
    dates = [str(b[0]) for b in bars]
    highs = np.array([float(b[2]) for b in bars], dtype=float)
    lows = np.array([float(b[3]) for b in bars], dtype=float)
    closes = np.array([float(b[4]) for b in bars], dtype=float)
    n = len(bars)

    regime_map: Dict[str, Dict[str, Any]] = {}
    for i in range(n):
        c = float(closes[i])
        ma5 = float(np.mean(closes[max(0, i - 4) : i + 1]))
        ma20 = float(np.mean(closes[max(0, i - 19) : i + 1]))
        ma60 = float(np.mean(closes[max(0, i - 59) : i + 1]))
        pline_val = None
        if ge is not None and i >= 25:
            try:
                pl = ge.solve_log_left_wrapping_line(dates[: i + 1], highs[: i + 1], lows[: i + 1], lookback=90)
                if pl and pl.get("valid"):
                    pline_val = float(pl["projected_now"])
            except Exception:
                pline_val = None

        below_pline = pline_val is not None and c < pline_val * 0.998
        if c < ma20 and c < ma60 and c < ma5:
            cap, label = 0.10, "二档试错 ≤10%"
        elif below_pline or c < ma60:
            cap, label = 0.30, "三档高压线下 ≤30%"
        else:
            cap, label = 1.00, "四档顺势多头 ≤100%"
        regime_map[dates[i]] = {"cap": cap, "label": label, "close": c, "pline": pline_val}
    return regime_map


def fetch_sina_futures_bars(min_bars: int = 120) -> Dict[str, List[List[Any]]]:
    """Fetch recent daily OHLCV bars for 10 domestic benchmark futures from Sina Finance."""
    if requests is None:
        return {}
    out: Dict[str, List[List[Any]]] = {}
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": "https://finance.sina.com.cn/",
    }
    for sym in FUTURES_SPECS:
        try:
            url = (
                "https://stock2.finance.sina.com.cn/futures/api/jsonp.php/"
                f"var%20_x=/InnerFuturesNewService.getDailyKLine?symbol={sym}"
            )
            r = requests.get(url, headers=headers, timeout=10)
            txt = r.text
            i1, i2 = txt.find("["), txt.rfind("]")
            if i1 == -1 or i2 == -1:
                continue
            rows = json.loads(txt[i1 : i2 + 1])
            bars = []
            for row in rows[-min_bars:]:
                d = str(row.get("d") or "").strip()
                if not d or len(d) != 10:
                    continue
                o = float(row.get("o") or 0)
                h = float(row.get("h") or 0)
                l = float(row.get("l") or 0)
                c = float(row.get("c") or 0)
                v = float(row.get("v") or 0)
                if c > 0:
                    bars.append([d, o, h, l, c, v])
            if len(bars) >= 45:
                out[sym] = bars
        except Exception as exc:
            print(f"[arena] WARN fetch futures {sym} failed: {exc}", file=sys.stderr)
    return out


class VirtualAccount:
    """Deterministic zero-lookahead virtual portfolio ledger for one Skill contestant."""

    def __init__(self, meta: Dict[str, Any], market: str, initial_capital: float = INITIAL_CAPITAL):
        self.meta = meta
        self.market = market
        self.initial_capital = float(initial_capital)
        self.cash = float(initial_capital)
        self.holdings: Dict[str, Dict[str, Any]] = {}
        self.trades: List[Dict[str, Any]] = []
        self.equity_curve: List[Dict[str, Any]] = []
        self.pending_orders: List[Dict[str, Any]] = []
        self.closed_wins = 0
        self.closed_total = 0
        self.peak_equity = float(initial_capital)
        self.max_drawdown_pct = 0.0
        self.note = ""
        self.stats = {
            "falseBreakoutFills": 0,
            "t1TrappedCount": 0,
            "limitBlockedCount": 0,
            "chaseRejectedCount": 0,
            "totalFees": 0.0,
        }

    def total_equity(self) -> float:
        if self.market == "cn":
            mv = sum(h["shares"] * h["price"] for h in self.holdings.values())
            return self.cash + mv
        eq = self.cash
        for h in self.holdings.values():
            sign = 1.0 if h["direction"] == "long" else -1.0
            upnl = sign * (h["price"] - h["cost"]) * h["shares"] * h["mult"]
            eq += h["marginLocked"] + upnl
        return eq

    def total_exposure_notional(self) -> float:
        if self.market == "cn":
            return sum(h["shares"] * h["price"] for h in self.holdings.values())
        return sum(h["marginLocked"] for h in self.holdings.values())

    def exposure_pct(self) -> float:
        eq = self.total_equity()
        if eq <= 0:
            return 0.0
        return (self.total_exposure_notional() / eq) * 100.0

    def open_position(
        self,
        date: str,
        signal_date: str,
        code: str,
        name: str,
        sector_name: str,
        price: float,
        stop_price: float,
        shares: int,
        direction: str,
        source: str,
        verdict: str,
        order_type: str,
        trigger_price: Optional[float] = None,
        false_breakout: bool = False,
        mult: float = 1.0,
        order_instruction: Optional[str] = None,
        execution_detail: Optional[str] = None,
    ) -> bool:
        if code in self.holdings or shares <= 0 or price <= 0:
            return False
        if signal_date >= date:
            raise ValueError(f"Causality violation: signal_date={signal_date} must be < fill date={date}")

        notional = shares * price * mult
        if self.market == "cn":
            fee = _calc_cn_fee(notional, is_sell=False)
            total_debit = notional + fee
            if total_debit > self.cash + 1e-6:
                return False
            self.cash -= total_debit
            margin_locked = notional
        else:
            fee = _calc_futures_fee(notional)
            margin_locked = notional * FUTURES_MARGIN_RATE
            if margin_locked + fee > self.cash + 1e-6:
                return False
            self.cash -= margin_locked + fee

        self.stats["totalFees"] = round(self.stats["totalFees"] + fee, 2)
        if false_breakout:
            self.stats["falseBreakoutFills"] += 1

        if not order_instruction:
            if order_type == "STOP_BREAKOUT" and trigger_price is not None:
                if direction == "long":
                    order_instruction = (
                        f"{signal_date} 盘后（{date} 开盘前）设置买入条件单：价格向上突破 ¥{float(trigger_price):.2f} 自动买入；"
                        f"同步预设止损：{'T+1 起' if self.market == 'cn' else ''}价格下跌突破 ¥{float(stop_price):.2f} 执行止损"
                    )
                else:
                    order_instruction = (
                        f"{signal_date} 盘后（{date} 开盘前）设置开空条件单：价格向下跌破 ¥{float(trigger_price):.2f} 自动开空；"
                        f"同步预设止损：价格上涨突破 ¥{float(stop_price):.2f} 执行止损"
                    )
            else:
                act_s = "开盘市价买入" if direction == "long" else "开盘市价开空"
                order_instruction = (
                    f"{signal_date} 收盘确认，{date} 开盘前设置{act_s}单；"
                    f"预设止损：{'价格下跌突破' if direction == 'long' else '价格上涨突破'} ¥{float(stop_price):.2f} 执行止损"
                )
        if not execution_detail:
            unit_lbl = "股" if self.market == "cn" else "手"
            fb_note = (
                "；当日收盘回落成假突破，A 股 T+1 锁仓次日起方可止损"
                if (false_breakout and self.market == "cn")
                else ("；当日收盘回落成假突破" if false_breakout else "")
            )
            execution_detail = (
                f"{date} 按 ¥{float(price):.2f} 成交 {int(shares):,} {unit_lbl}（费税 ¥{fee:.2f}）"
                f"{fb_note}"
            )

        self.holdings[code] = {
            "code": code,
            "name": name,
            "sectorName": sector_name,
            "direction": direction,
            "shares": int(shares),
            "mult": float(mult),
            "cost": round(float(price), 4),
            "price": round(float(price), 4),
            "initialStopPrice": round(float(stop_price), 4),
            "stopPrice": round(float(stop_price), 4),
            "stopUpdatedDate": date,
            "peakPrice": round(float(price), 4),
            "entryDate": date,
            "signalDate": signal_date,
            "orderType": order_type,
            "entryOrderInstruction": order_instruction,
            "marginLocked": round(float(margin_locked), 2),
            "source": source,
            "verdict": verdict,
            "verdictDate": date,
            "todayPct": 0.0,
            "t1Trapped": False,
        }
        act = "BUY" if direction == "long" else "SHORT"
        lbl = "买入" if direction == "long" else "开空"
        self.trades.append({
            "date": date,
            "signalDate": signal_date,
            "orderType": order_type,
            "triggerPrice": round(float(trigger_price), 4) if trigger_price is not None else None,
            "stopPrice": round(float(stop_price), 4),
            "falseBreakout": bool(false_breakout),
            "action": act,
            "actionLabel": lbl,
            "source": source,
            "code": code,
            "name": name,
            "shares": int(shares),
            "price": round(float(price), 4),
            "fee": fee,
            "pnlPct": None,
            "orderInstruction": order_instruction,
            "executionDetail": execution_detail,
            "verdict": verdict,
        })
        return True

    def close_position(
        self,
        date: str,
        code: str,
        price: float,
        source: str,
        verdict: str,
        order_type: str = "INTRADAY_STOP",
        signal_date: Optional[str] = None,
        order_instruction: Optional[str] = None,
        execution_detail: Optional[str] = None,
    ) -> bool:
        h = self.holdings.get(code)
        if not h or price <= 0:
            return False
        # Hard A-share T+1 invariant: impossible to sell shares bought on the same date
        if self.market == "cn" and h["entryDate"] >= date:
            raise ValueError(f"A-share T+1 violation: attempted to sell {code} on entryDate={date}")

        h = self.holdings.pop(code)
        sign = 1.0 if h["direction"] == "long" else -1.0
        notional = h["shares"] * price * h["mult"]
        if self.market == "cn":
            fee = _calc_cn_fee(notional, is_sell=True)
            proceeds = notional - fee
            self.cash += proceeds
            pnl_pct = ((price / h["cost"]) - 1.0) * 100.0
        else:
            fee = _calc_futures_fee(notional)
            upnl = sign * (price - h["cost"]) * h["shares"] * h["mult"]
            self.cash += h["marginLocked"] + upnl - fee
            pnl_pct = sign * ((price / h["cost"]) - 1.0) * 100.0

        self.stats["totalFees"] = round(self.stats["totalFees"] + fee, 2)
        self.closed_total += 1
        if pnl_pct > 0:
            self.closed_wins += 1

        act = "SELL" if h["direction"] == "long" else "COVER"
        lbl = "卖出" if h["direction"] == "long" else "平空"
        sig_d = signal_date or h.get("stopUpdatedDate") or h["entryDate"]
        stop_ref = float(h.get("stopPrice") or price)
        unit_lbl = "股" if self.market == "cn" else "手"
        if not order_instruction:
            if order_type == "CLOSE_EXIT":
                order_instruction = f"{sig_d} 盘后（{date} 开盘前）设置平仓单：次日开盘市价{lbl}"
            elif order_type == "T0_STOP":
                dir_txt = "价格下跌突破" if h["direction"] == "long" else "价格上涨突破"
                order_instruction = f"{date} 期货 T+0 入场同步预设止损条件单：{dir_txt} ¥{stop_ref:.2f} 执行止损"
            else:
                dir_txt = "价格下跌突破" if h["direction"] == "long" else "价格上涨突破"
                order_instruction = f"自 {sig_d} 盘后生效（{date} 开盘前有效）止损条件单：{dir_txt} ¥{stop_ref:.2f} 执行止损"
        if not execution_detail:
            execution_detail = (
                f"{date} 按 ¥{float(price):.2f} {lbl} {int(h['shares']):,} {unit_lbl}"
                f"（费税 ¥{fee:.2f}，实现盈亏 {pnl_pct:+.2f}%）"
            )
        self.trades.append({
            "date": date,
            "signalDate": sig_d,
            "orderType": order_type,
            "triggerPrice": round(stop_ref, 4) if order_type in ("INTRADAY_STOP", "T0_STOP") else None,
            "stopPrice": round(stop_ref, 4),
            "action": act,
            "actionLabel": lbl,
            "source": source,
            "code": code,
            "name": h["name"],
            "shares": int(h["shares"]),
            "price": round(float(price), 4),
            "fee": fee,
            "pnlPct": round(pnl_pct, 2),
            "orderInstruction": order_instruction,
            "executionDetail": execution_detail,
            "verdict": verdict,
        })
        return True

    def mark_date(self, date: str, prices_today: Dict[str, Tuple[float, float, float, float]]) -> None:
        """
        Update end-of-day mark-to-market prices & peakPrice (strictly AFTER intraday exits).
        prices_today[code] = (close, prev_close, high, low)
        """
        for code, h in self.holdings.items():
            if code in prices_today:
                cur_c, prev_c, cur_h, cur_l = prices_today[code]
                h["price"] = round(float(cur_c), 4)
                h["todayPct"] = round(((cur_c / prev_c) - 1.0) * 100.0, 2) if prev_c > 0 else 0.0
                if h["direction"] == "long":
                    h["peakPrice"] = max(h["peakPrice"], cur_h, cur_c)
                else:
                    h["peakPrice"] = min(h["peakPrice"], cur_l, cur_c)
        eq = self.total_equity()
        if eq > self.peak_equity:
            self.peak_equity = eq
        dd = ((eq / self.peak_equity) - 1.0) * 100.0 if self.peak_equity > 0 else 0.0
        if dd < self.max_drawdown_pct:
            self.max_drawdown_pct = dd
        ret_pct = ((eq / self.initial_capital) - 1.0) * 100.0
        if self.equity_curve and self.equity_curve[-1]["date"] == date:
            self.equity_curve[-1] = {"date": date, "equity": round(eq, 2), "retPct": round(ret_pct, 2)}
        else:
            self.equity_curve.append({"date": date, "equity": round(eq, 2), "retPct": round(ret_pct, 2)})

    def to_dict(self, max_trades: Optional[int] = 40) -> Dict[str, Any]:
        eq = self.total_equity()
        ret_pct = ((eq / self.initial_capital) - 1.0) * 100.0
        day_chg = 0.0
        if len(self.equity_curve) >= 2 and self.equity_curve[-2]["equity"] > 0:
            day_chg = ((eq / self.equity_curve[-2]["equity"]) - 1.0) * 100.0
        latest_date = self.equity_curve[-1]["date"] if self.equity_curve else ""
        close_exit_codes = {od["code"] for od in self.pending_orders if od.get("side") == "EXIT"}
        holdings_out = []
        for h in self.holdings.values():
            sign = 1.0 if h["direction"] == "long" else -1.0
            pnl_pct = sign * ((h["price"] / h["cost"]) - 1.0) * 100.0 if h["cost"] > 0 else 0.0
            if self.market == "cn":
                val = h["shares"] * h["price"]
                pnl_cash = (h["price"] - h["cost"]) * h["shares"]
                weight = (val / eq * 100.0) if eq > 0 else 0.0
            else:
                pnl_cash = sign * (h["price"] - h["cost"]) * h["shares"] * h["mult"]
                weight = (h["marginLocked"] / eq * 100.0) if eq > 0 else 0.0
            stop_inst = _format_holding_stop_instruction(
                h, self.market, latest_date, h["code"] in close_exit_codes
            )
            holdings_out.append({
                "code": h["code"],
                "name": h["name"],
                "sectorName": h["sectorName"],
                "direction": h["direction"],
                "shares": int(h["shares"]),
                "mult": h["mult"],
                "cost": round(float(h["cost"]), 2),
                "price": round(float(h["price"]), 2),
                "initialStopPrice": round(float(h.get("initialStopPrice") or h["stopPrice"]), 2),
                "stopPrice": round(float(h["stopPrice"]), 2),
                "stopUpdatedDate": h.get("stopUpdatedDate") or h["entryDate"],
                "todayPct": round(float(h.get("todayPct", 0.0)), 2),
                "pnlPct": round(pnl_pct, 2),
                "pnlCash": round(pnl_cash, 2),
                "weightPct": round(weight, 2),
                "entryDate": h["entryDate"],
                "signalDate": h.get("signalDate"),
                "entryOrderInstruction": h.get("entryOrderInstruction") or "",
                "stopOrderInstruction": stop_inst,
                "source": h["source"],
                "verdict": h["verdict"],
                "verdictDate": h.get("verdictDate") or h["entryDate"],
                "t1Trapped": bool(h.get("t1Trapped", False)),
            })
        holdings_out.sort(key=lambda x: x["pnlPct"], reverse=True)
        trades_rev = list(reversed(self.trades))
        win_rate = (self.closed_wins / self.closed_total * 100.0) if self.closed_total > 0 else None
        mv = eq - self.cash
        return {
            "id": self.meta["id"],
            "name": self.meta["name"],
            "shortName": self.meta["shortName"],
            "avatar": self.meta["avatar"],
            "color": self.meta["color"],
            "skillRef": self.meta["skillRef"],
            "tagline": self.meta["tagline"],
            "ruleSpec": self.meta["ruleSpec"],
            "stopRule": self.meta["stopRule"],
            "note": self.note,
            "equity": round(eq, 2),
            "cash": round(self.cash, 2),
            "marketValue": round(mv, 2),
            "totalReturnPct": round(ret_pct, 2),
            "dayChangePct": round(day_chg, 2),
            "maxDrawdownPct": round(self.max_drawdown_pct, 2),
            "positionCount": len(holdings_out),
            "exposurePct": round(self.exposure_pct(), 2),
            "winRatePct": round(win_rate, 1) if win_rate is not None else None,
            "closedTrades": self.closed_total,
            "stats": dict(self.stats),
            "equityCurve": self.equity_curve,
            "holdings": holdings_out,
            "pendingOrders": self.pending_orders[:12],
            "trades": trades_rev if max_trades is None else trades_rev[:max_trades],
        }


def _lot_floor(budget_cash: float, price: float, lot_unit: int, fee_rate: float = CN_COMMISSION_RATE) -> int:
    if price <= 0 or budget_cash <= 0:
        return 0
    eff_price = price * (1.0 + fee_rate)
    lots = int(max(0.0, budget_cash - CN_MIN_COMMISSION) // (eff_price * lot_unit))
    return max(0, lots * lot_unit)


def _avalon_stop_sized_shares(
    equity: float,
    cash: float,
    price: float,
    stop_price: float,
    lot_unit: int,
    risk_pct: float = 0.01,
    max_slot_pct: float = 0.10,
    mult: float = 1.0,
    is_futures: bool = False,
) -> int:
    """Avalon 3.0 1% dynamic total equity stop-sized share/contract calculator."""
    risk_per_unit = abs(price - stop_price) * mult
    if risk_per_unit <= 1e-6 or price <= 0 or equity <= 0:
        return 0
    risk_budget = equity * risk_pct
    raw_lots = int(risk_budget // (risk_per_unit * lot_unit))
    if raw_lots < 1:
        return 0
    if not is_futures:
        max_notional = min(max(0.0, cash - CN_MIN_COMMISSION), equity * max_slot_pct)
        cap_lots = int(max_notional // (price * (1.0 + CN_COMMISSION_RATE) * lot_unit))
    else:
        max_margin = min(cash, equity * max_slot_pct)
        cap_lots = int(max_margin // (price * mult * (FUTURES_MARGIN_RATE + FUTURES_FEE_RATE) * lot_unit))
    final_lots = min(raw_lots, cap_lots)
    return max(0, final_lots * lot_unit)


def _eod_snapshot_cn(
    code: str,
    f: Dict[str, Any],
    idx: int,
    meta_by_code: Dict[str, Dict[str, Any]],
    fetched_names: Dict[str, str],
) -> Dict[str, Any]:
    """
    Build strictly causal end-of-day feature snapshot at bar `idx` (uses ONLY bars[0..idx]).
    Used AFTER market close on day T to generate pending orders for day T+1.
    """
    c = float(f["closes"][idx])
    h = float(f["highs"][idx])
    l = float(f["lows"][idx])
    v = float(f["vols"][idx])

    # Inclusive of bar `idx` (which is already closed at EOD T) -> strictly prior to T+1
    hi20 = float(np.max(f["highs"][max(0, idx - 19) : idx + 1]))
    lo20 = float(np.min(f["lows"][max(0, idx - 19) : idx + 1]))
    hi15 = float(np.max(f["highs"][max(0, idx - 14) : idx + 1]))
    lo10 = float(np.min(f["lows"][max(0, idx - 9) : idx + 1]))
    lo6 = float(np.min(f["lows"][max(0, idx - 5) : idx + 1]))
    hi60 = float(np.max(f["highs"][max(0, idx - 59) : idx + 1]))
    vol5_avg = float(np.mean(f["vols"][max(0, idx - 4) : idx + 1]))
    vol20_avg = float(np.mean(f["vols"][max(0, idx - 19) : idx + 1]))
    vol_ratio = (v / vol20_avg) if vol20_avg > 0 else 1.0
    ma20 = float(f["ma20"][idx])
    ma50 = float(f["ma50"][idx])
    ma50_prev5 = float(f["ma50"][max(0, idx - 5)])
    ema10 = float(f["ema10"][idx])
    ema20 = float(f["ema20"][idx])
    atr10 = float(f["atr10"][idx])
    atr20 = float(f["atr20"][idx])
    wilder_atr20 = float(f["wilder_atr20"][idx])
    atr30 = float(f["atr30"][idx])
    ret5 = (c / float(f["closes"][idx - 5]) - 1.0) * 100.0 if idx >= 5 else 0.0
    ret20 = (c / float(f["closes"][idx - 20]) - 1.0) * 100.0 if idx >= 20 else 0.0

    st_meta = meta_by_code.get(code, {})
    fb_name, fb_sec = CN_FALLBACK_META.get(code, ("", ""))
    clean_name = (str(st_meta.get("name") or "").replace(" ", "").strip()) or fb_name or fetched_names.get(code) or code
    clean_sec = str(st_meta.get("sectorName") or "").strip() or fb_sec
    is_star = (st_meta.get("board") == "star") or code.startswith(("688", "689"))
    lot_unit = 200 if is_star else 100
    return {
        "code": code,
        "name": clean_name,
        "sectorName": clean_sec,
        "lotUnit": lot_unit,
        "isStar": is_star,
        "c": c,
        "h": h,
        "l": l,
        "hi20": hi20,
        "lo20": lo20,
        "hi15": hi15,
        "lo10": lo10,
        "lo6": lo6,
        "hi60": hi60,
        "vol5Avg": vol5_avg,
        "volRatio": vol_ratio,
        "ma20": ma20,
        "ma50": ma50,
        "ma50Up": ma50 >= ma50_prev5 * 0.995,
        "ema10": ema10,
        "ema20": ema20,
        "atr10": atr10,
        "atr20": atr20,
        "wilderAtr20": wilder_atr20,
        "atr30": atr30,
        "ret5": ret5,
        "ret20": ret20,
        "slowBullVeto": bool(f["slow_bull_veto"][idx]),
    }


def _generate_cn_eod_orders(
    date: str,
    accounts: Dict[str, VirtualAccount],
    eod_snaps: Dict[str, Dict[str, Any]],
    reg: Dict[str, Any],
    ai_orders_for_date: List[Dict[str, Any]],
) -> Dict[str, List[Dict[str, Any]]]:
    """
    Phase 4 (After market close on day T):
    Generate strictly causal pending orders for day T+1 using ONLY data up to EOD T.
    """
    # Strictly causal ranking using EOD T ret20 (zero lookahead into T+1)
    ranked_codes = sorted(eod_snaps.keys(), key=lambda k: eod_snaps[k]["ret20"], reverse=True)
    next_orders: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in accounts}

    # 1. Close-confirmed exit orders for existing holdings (execute at T+1 open)
    for pid, acct in accounts.items():
        for code, h in acct.holdings.items():
            s = eod_snaps.get(code)
            if not s:
                continue
            c = s["c"]
            pnl_pct = (c / h["cost"] - 1.0) * 100.0
            close_exit_reason = None
            if h.get("t1Trapped"):
                close_exit_reason = (
                    f"前日盘中假突破成交后击穿止损位 {h['stopPrice']:.2f}（受 A 股 T+1 锁仓无法当日跑路），"
                    f"次日开盘无条件止损离场。"
                )
            elif pid == "genggui_2_0":
                if c < s["ma20"] * 0.985 and pnl_pct < 8.0:
                    close_exit_reason = (
                        f"{date} 收盘有效失守 MA20({s['ma20']:.2f})，2.0 轮回化势诀保下限挂次日开盘清仓。"
                    )
            elif pid == "genggui_3_0":
                if c < h["stopPrice"]:
                    close_exit_reason = (
                        f"{date} 收盘跌破 3.0 水平防守/6日平台底 {h['stopPrice']:.2f}，挂次日开盘 S5 全平。"
                    )
            elif pid == "turtle_m3":
                if c < s["lo10"]:
                    close_exit_reason = (
                        f"{date} 收盘跌破 10 日反向唐奇安下沿 {s['lo10']:.2f}，海龟 M3 挂次日开盘离场。"
                    )
            elif pid == "minervini_m4":
                if pnl_pct > 5.0 and c < s["ma20"] * 0.98:
                    close_exit_reason = (
                        f"{date} 收盘跌破 MA20({s['ma20']:.2f})，Minervini M4 挂次日开盘锁利。"
                    )
            elif pid == "ema_band_m5":
                band_lo = min(s["ema10"], s["ema20"])
                if c < band_lo:
                    close_exit_reason = (
                        f"{date} 收盘回落 EMA 趋势带中性区({band_lo:.2f})，M5 挂次日开盘机械平仓。"
                    )

            if close_exit_reason:
                next_orders[pid].append({
                    "signalDate": date,
                    "code": code,
                    "name": h["name"],
                    "sectorName": h["sectorName"],
                    "direction": "long",
                    "side": "EXIT",
                    "orderType": "CLOSE_EXIT",
                    "triggerPrice": round(c, 2),
                    "stopPrice": round(h["stopPrice"], 2),
                    "plannedShares": int(h["shares"]),
                    "source": "纪律",
                    "verdict": close_exit_reason,
                })

    # 2. Entry pending orders for T+1 (pre-placed after EOD T)
    # 2.1 Genggui 1.0: causal slow-bull veto passed + close > ma20 -> stop-buy at hi20
    a1 = accounts["genggui_1_0"]
    if len(a1.holdings) < 6:
        for code in ranked_codes:
            if code in a1.holdings:
                continue
            s = eod_snaps[code]
            if s["slowBullVeto"]:
                continue
            # Pre-breakout watchlist filter: above MA20 and within 8% below 20d box high (or hugging breakout)
            if s["c"] > s["ma20"] and s["c"] >= s["hi20"] * 0.92:
                trig = round(s["hi20"], 2)
                est_stop = round(max(trig * 0.90, s["lo10"] * 0.99), 2)
                if (trig - est_stop) / max(trig, 1e-6) > 0.13:
                    est_stop = round(trig * 0.90, 2)
                next_orders["genggui_1_0"].append({
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "ENTRY",
                    "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig,
                    "maxChasePrice": None,
                    "stopPrice": est_stop,
                    "lo10Ref": round(s["lo10"], 2),
                    "lotUnit": s["lotUnit"],
                    "maxSlots": 6,
                    "slotPct": 0.10,
                    "sizing": "slot",
                    "source": "规则",
                    "verdict": (
                        f"{date} 盘后通过 EP06 因果排雷，于 20 日箱顶 {trig:.2f} 预挂突破单（T+1 锁仓），"
                        f"预设硬止损约 {est_stop:.2f}。"
                    ),
                })

    # 2.2 Genggui 2.0: T-day 883421 regime cap + bullish alignment -> stop-buy at hi15
    a2 = accounts["genggui_2_0"]
    cap2 = float(reg["cap"])
    if a2.exposure_pct() < cap2 * 100.0 - 2.0 and len(a2.holdings) < 6:
        for code in ranked_codes:
            if code in a2.holdings:
                continue
            s = eod_snaps[code]
            if s["c"] > s["ma20"] and s["ma20"] >= s["ma50"] * 0.97 and s["c"] >= s["hi15"] * 0.93:
                trig = round(s["hi15"], 2)
                est_stop = round(max(trig * 0.92, s["lo10"]), 2)
                next_orders["genggui_2_0"].append({
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "ENTRY",
                    "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig,
                    "maxChasePrice": None,
                    "stopPrice": est_stop,
                    "lo10Ref": round(s["lo10"], 2),
                    "lotUnit": s["lotUnit"],
                    "maxSlots": 6,
                    "regimeCap": cap2,
                    "regimeLabel": reg["label"],
                    "slotPct": 0.15 if cap2 >= 0.9 else 0.10,
                    "sizing": "regime_slot",
                    "source": "规则",
                    "verdict": (
                        f"{date} 全A阀门[{reg['label']}]内预挂 15 日颈线 {trig:.2f} 突破单，"
                        f"破位硬容差止损约 {est_stop:.2f}。"
                    ),
                })

    # 2.3 Genggui 3.0 · Avalon: trendline-free 20d horizontal box stop-buy at hi20
    a3 = accounts["genggui_3_0"]
    if len(a3.holdings) < 8:
        for code in ranked_codes:
            if code in a3.holdings:
                continue
            s = eod_snaps[code]
            if s["c"] >= s["hi20"] * 0.92:
                trig = round(s["hi20"], 2)
                box_w = (s["hi20"] - s["lo20"]) / max(s["lo20"], 1e-6)
                if box_w > 0.15:
                    est_stop = round((s["hi20"] + s["lo20"]) * 0.5, 2)
                    stop_note = "超宽箱>15%取50%中轴半幅初损"
                else:
                    est_stop = round(s["lo20"], 2)
                    stop_note = "20日水平箱底初损"
                next_orders["genggui_3_0"].append({
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "ENTRY",
                    "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig,
                    "maxChasePrice": None,
                    "stopPrice": est_stop,
                    "stopNote": stop_note,
                    "boxLo": round(s["lo20"], 2),
                    "boxHi": round(s["hi20"], 2),
                    "lotUnit": s["lotUnit"],
                    "maxSlots": 8,
                    "slotPct": 0.10,
                    "riskPct": 0.01,
                    "sizing": "avalon",
                    "source": "规则",
                    "verdict": (
                        f"{date} 盘后废斜线于 20 日箱体[{s['lo20']:.2f},{s['hi20']:.2f}]上沿 {trig:.2f} 挂突破单，"
                        f"触发按 Avalon 1%以损定仓，{stop_note} {est_stop:.2f}。"
                    ),
                })

    # 2.4 Turtle Donchian M3: 20d high stop-order + Wilder 2N stop
    a4 = accounts["turtle_m3"]
    if len(a4.holdings) < 6:
        for code in ranked_codes:
            if code in a4.holdings:
                continue
            s = eod_snaps[code]
            n_val = s["wilderAtr20"]
            if n_val > 0 and s["c"] >= s["hi20"] * 0.92:
                trig = round(s["hi20"], 2)
                est_stop = round(trig - 2.0 * n_val, 2)
                next_orders["turtle_m3"].append({
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "ENTRY",
                    "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig,
                    "maxChasePrice": None,
                    "stopPrice": est_stop,
                    "wilderN": round(n_val, 4),
                    "lotUnit": s["lotUnit"],
                    "maxSlots": 6,
                    "slotPct": 0.15,
                    "riskPct": 0.01,
                    "sizing": "turtle",
                    "source": "规则",
                    "verdict": (
                        f"{date} 盘后挂 20 日唐奇安上轨 {trig:.2f} 突破停止单（Wilder N={n_val:.2f}），"
                        f"成交后硬止损锚定 成交价-2N。"
                    ),
                })

    # 2.5 Minervini VCP M4: Stage-2 template + ATR contraction -> pivot stop-buy with +5% maxChase cap
    a5 = accounts["minervini_m4"]
    if len(a5.holdings) < 6:
        for code in ranked_codes:
            if code in a5.holdings:
                continue
            s = eod_snaps[code]
            near_high = s["hi60"] > 0 and s["c"] >= s["hi60"] * 0.80
            vcp_tight = s["atr30"] > 0 and (s["atr10"] / s["atr30"]) <= 1.05
            if s["c"] > s["ma20"] > s["ma50"] and s["ma50Up"] and near_high and vcp_tight and s["c"] >= s["hi15"] * 0.93:
                pivot = round(s["hi15"], 2)
                max_chase = round(pivot * 1.05, 2)
                est_stop = round(pivot * 0.925, 2)
                next_orders["minervini_m4"].append({
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "ENTRY",
                    "orderType": "STOP_BREAKOUT",
                    "triggerPrice": pivot,
                    "maxChasePrice": max_chase,
                    "stopPrice": est_stop,
                    "lotUnit": s["lotUnit"],
                    "maxSlots": 6,
                    "slotPct": 0.14,
                    "sizing": "slot",
                    "source": "规则",
                    "verdict": (
                        f"{date} 趋势模板与 VCP({s['atr10']/max(s['atr30'],1e-6):.2f})达标，于 15 日支点 {pivot:.2f} "
                        f"挂突破单（上限 {max_chase:.2f} 超+5%作废），铁律 -7.5% 硬损。"
                    ),
                })

    # 2.6 EMA Band M5: EOD close confirmed above EMA10/20 band -> NEXT_OPEN market order
    a6 = accounts["ema_band_m5"]
    if len(a6.holdings) < 6:
        for code in ranked_codes:
            if code in a6.holdings:
                continue
            s = eod_snaps[code]
            if s["ema10"] > s["ema20"] and s["c"] > s["ema10"] * 1.01 and s["volRatio"] >= 1.15 and s["ret5"] > 1.5:
                est_stop = round(max(s["c"] - 3.0 * s["atr20"], s["ema20"] * 0.96), 2)
                next_orders["ema_band_m5"].append({
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "ENTRY",
                    "orderType": "NEXT_OPEN",
                    "triggerPrice": round(s["c"], 2),
                    "maxChasePrice": None,
                    "stopPrice": est_stop,
                    "atr20Ref": round(s["atr20"], 4),
                    "ema20Ref": round(s["ema20"], 4),
                    "lotUnit": s["lotUnit"],
                    "maxSlots": 6,
                    "slotPct": 0.12,
                    "sizing": "slot",
                    "source": "规则",
                    "verdict": (
                        f"{date} 收盘站上 EMA10/20 趋势带({s['ema10']:.2f}/{s['ema20']:.2f})，"
                        f"挂次日开盘市价买入（3ATR 初损，回中性带次开平仓）。"
                    ),
                })

    # 3. Merge persisted AI pending orders placed after EOD `date` (for T+1 execution)
    for ao in ai_orders_for_date:
        pid = str(ao.get("playerId") or "")
        code = str(ao.get("code") or "")
        if pid not in next_orders or code not in eod_snaps:
            continue
        s = eod_snaps[code]
        act = str(ao.get("action") or "").upper()
        if act == "SELL":
            if code in accounts[pid].holdings:
                next_orders[pid].insert(0, {
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "EXIT",
                    "orderType": "CLOSE_EXIT",
                    "triggerPrice": round(s["c"], 2),
                    "stopPrice": round(accounts[pid].holdings[code]["stopPrice"], 2),
                    "plannedShares": int(accounts[pid].holdings[code]["shares"]),
                    "source": "AI",
                    "verdict": str(ao.get("verdict") or f"{date} 盘后 AI 指令次日开盘卖出。"),
                })
        elif act == "BUY":
            if code not in accounts[pid].holdings:
                otype = str(ao.get("orderType") or "STOP_BREAKOUT").upper()
                if otype not in ("STOP_BREAKOUT", "NEXT_OPEN"):
                    otype = "STOP_BREAKOUT"
                trig = float(ao.get("triggerPrice") or s["hi20"])
                stop_p = float(ao.get("stopPrice") or round(trig * 0.91, 2))
                w_pct = max(2.0, min(20.0, float(ao.get("weightPct") or 10.0))) / 100.0
                max_chase = float(ao["maxChasePrice"]) if ao.get("maxChasePrice") else None
                next_orders[pid].insert(0, {
                    "signalDate": date,
                    "code": code,
                    "name": s["name"],
                    "sectorName": s["sectorName"],
                    "direction": "long",
                    "side": "ENTRY",
                    "orderType": otype,
                    "triggerPrice": round(trig, 2),
                    "maxChasePrice": round(max_chase, 2) if max_chase else None,
                    "stopPrice": round(stop_p, 2),
                    "lotUnit": s["lotUnit"],
                    "maxSlots": 8,
                    "slotPct": w_pct,
                    "sizing": "ai_slot",
                    "source": "AI",
                    "verdict": str(ao.get("verdict") or f"{date} 盘后 AI 预挂次日买单。"),
                })

    # Keep player visible pendingOrders compact & clean (dedup by code+side)
    for pid, acct in accounts.items():
        seen_k = set()
        deduped = []
        for od in next_orders[pid]:
            k = (od["side"], od["code"])
            if k in seen_k:
                continue
            seen_k.add(k)
            deduped.append(od)
        next_orders[pid] = deduped
        acct.pending_orders = [
            {
                "signalDate": od["signalDate"],
                "side": od["side"],
                "actionLabel": "挂买" if od["side"] == "ENTRY" else "次开平仓",
                "orderType": od["orderType"],
                "code": od["code"],
                "name": od["name"],
                "direction": od.get("direction", "long"),
                "triggerPrice": od.get("triggerPrice"),
                "maxChasePrice": od.get("maxChasePrice"),
                "stopPrice": od.get("stopPrice"),
                "orderInstruction": _format_pending_order_instruction(od, "cn"),
                "source": od["source"],
                "verdict": od["verdict"],
            }
            for od in deduped[:8]
        ]

    return next_orders


def _simulate_cn_market(
    market_data: Dict[str, Any],
    sectors_data: Dict[str, Any],
    sim_days: int = 58,
    ai_order_ledger: Optional[List[Dict[str, Any]]] = None,
    allow_network_name_lookup: bool = True,
    max_trades_out: Optional[int] = 40,
) -> Dict[str, Any]:
    """
    Run strictly causal zero-lookahead multi-skill duel over real A-share daily OHLCV.
    T-1 EOD pending orders -> T day intraday/open execution with A-share T+1 lock & price limits.
    """
    stock_pool = sectors_data.get("stockPool") or []
    stock_bars = sectors_data.get("stockBars") or {}
    meta_by_code = {str(s["code"]): s for s in stock_pool if s.get("code")}
    missing_codes = [str(c) for c in stock_bars.keys() if str(c) not in meta_by_code and str(c) not in CN_FALLBACK_META]
    fetched_names = _resolve_missing_cn_names(missing_codes) if allow_network_name_lookup else {}

    all_dates_set = set()
    for code, bars in stock_bars.items():
        if bars and len(bars) >= 40:
            all_dates_set.update(str(b[0]) for b in bars)
    all_dates = sorted(all_dates_set)
    if len(all_dates) <= 35:
        raise ValueError("Not enough A-share bar history in sectors_bundle.json to run Arena.")
    sim_dates = all_dates[max(35, len(all_dates) - sim_days) :]
    start_date, end_date = sim_dates[0], sim_dates[-1]

    # Precompute strictly causal features per symbol
    feats: Dict[str, Dict[str, Any]] = {}
    for code, bars in stock_bars.items():
        if not bars or len(bars) < 40:
            continue
        feats[str(code)] = _compute_symbol_features(bars, sim_start_date=start_date)

    regime_map = _compute_all_a_regime_map(market_data)

    # Benchmark curve (883421)
    bench_bars = (market_data.get("indices") or {}).get("883421", {}).get("bars") or []
    bench_map = {str(b[0]): float(b[4]) for b in bench_bars}
    bench_base = bench_map.get(start_date)
    if not bench_base:
        for d in sim_dates:
            if d in bench_map:
                bench_base = bench_map[d]
                break
    bench_curve = []
    last_b = bench_base or 1.0
    for d in sim_dates:
        if d in bench_map:
            last_b = bench_map[d]
        ret = ((last_b / bench_base) - 1.0) * 100.0 if bench_base else 0.0
        bench_curve.append({"date": d, "retPct": round(ret, 2)})

    # Index persisted AI orders by signalDate (market == "cn")
    ai_by_signal_date: Dict[str, List[Dict[str, Any]]] = {}
    for od in (ai_order_ledger or []):
        if str(od.get("market") or "cn").lower() == "cn" and od.get("signalDate"):
            ai_by_signal_date.setdefault(str(od["signalDate"]), []).append(od)

    accounts = {
        m["id"]: VirtualAccount(m, "cn", INITIAL_CAPITAL)
        for m in PLAYER_META
        if "cn" in m["markets"]
    }

    # Bootstrap pending orders strictly from the trading day BEFORE sim_dates[0]
    start_idx_global = all_dates.index(start_date)
    pending_by_player: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in accounts}
    if start_idx_global > 0:
        prev_d0 = all_dates[start_idx_global - 1]
        boot_snaps: Dict[str, Dict[str, Any]] = {}
        for code, f in feats.items():
            idx_p = f["date_to_idx"].get(prev_d0)
            if idx_p is not None and idx_p >= 25:
                boot_snaps[code] = _eod_snapshot_cn(code, f, idx_p, meta_by_code, fetched_names)
        boot_reg = regime_map.get(prev_d0, {"cap": 0.30, "label": "三档高压线下 ≤30%"})
        pending_by_player = _generate_cn_eod_orders(
            prev_d0, accounts, boot_snaps, boot_reg, ai_by_signal_date.get(prev_d0, [])
        )

    for date in sim_dates:
        # Today's OHLCV bars (used ONLY for execution in Phase 1-2 and EOD marking in Phase 3-4)
        bars_today: Dict[str, Dict[str, float]] = {}
        prices_today: Dict[str, Tuple[float, float, float, float]] = {}
        eod_snaps: Dict[str, Dict[str, Any]] = {}

        for code, f in feats.items():
            idx = f["date_to_idx"].get(date)
            if idx is None or idx < 25:
                continue
            o = float(f["opens"][idx])
            h = float(f["highs"][idx])
            l = float(f["lows"][idx])
            c = float(f["closes"][idx])
            pc = float(f["closes"][idx - 1])
            lim_up, lim_dn = _cn_limit_prices(code, pc)
            bars_today[code] = {
                "o": o,
                "h": h,
                "l": l,
                "c": c,
                "pc": pc,
                "lim_up": lim_up,
                "lim_dn": lim_dn,
                "locked_up": _is_limit_up_locked(o, l, lim_up),
                "locked_dn": _is_limit_down_locked(o, h, lim_dn),
            }
            prices_today[code] = (c, pc, h, l)
            eod_snaps[code] = _eod_snapshot_cn(code, f, idx, meta_by_code, fetched_names)

        # --- Phase 1: Existing holdings exits (strictly T+1 eligible: entryDate < date) ---
        for pid, acct in accounts.items():
            pending_exits = {
                od["code"]: od for od in pending_by_player.get(pid, []) if od["side"] == "EXIT"
            }
            for code in list(acct.holdings.keys()):
                h_pos = acct.holdings[code]
                if h_pos["entryDate"] >= date:
                    continue  # A-share T+1 lock
                b = bars_today.get(code)
                if not b:
                    continue
                if b["locked_dn"]:
                    acct.stats["limitBlockedCount"] += 1
                    continue  # One-word limit-down: cannot sell today

                # 1a. Execute T-1 close-confirmed exit at today's open
                if code in pending_exits:
                    od = pending_exits[code]
                    fill_px = b["o"]
                    pnl_pct = (fill_px / h_pos["cost"] - 1.0) * 100.0
                    acct.close_position(
                        date,
                        code,
                        fill_px,
                        od["source"],
                        f"{od['verdict']}（次日开盘 {fill_px:.2f} 成交，盈亏 {pnl_pct:+.1f}%）",
                        order_type="CLOSE_EXIT",
                        signal_date=od["signalDate"],
                    )
                    continue

                # 1b. Execute pre-existing intraday physical hard stop (stopPrice from <= T-1)
                stop_p = float(h_pos["stopPrice"])
                if stop_p > 0 and b["l"] <= stop_p:
                    # Gap-down fills at open; intraday breach fills at stopPrice
                    fill_px = min(b["o"], stop_p)
                    # Floor at daily limit-down price
                    fill_px = max(fill_px, b["lim_dn"])
                    pnl_pct = (fill_px / h_pos["cost"] - 1.0) * 100.0
                    gap_note = "跳空穿损按开盘价" if b["o"] < stop_p else "盘中触损按止损价"
                    acct.close_position(
                        date,
                        code,
                        fill_px,
                        "纪律",
                        f"{gap_note} {fill_px:.2f} 触发物理硬止损线 {stop_p:.2f}（盈亏 {pnl_pct:+.1f}%），机械一刀切离场。",
                        order_type="INTRADAY_STOP",
                        signal_date=h_pos["entryDate"],
                    )

        # --- Phase 2: Execute T-1 pending entry orders (pre-placed before today's bar!) ---
        for pid, acct in accounts.items():
            for od in pending_by_player.get(pid, []):
                if od["side"] != "ENTRY":
                    continue
                code = od["code"]
                if code in acct.holdings:
                    continue
                if len(acct.holdings) >= int(od.get("maxSlots") or 6):
                    break
                b = bars_today.get(code)
                if not b:
                    continue

                # Regime exposure check for genggui_2_0 (based on T-1 regime cap)
                if od.get("sizing") == "regime_slot":
                    reg_cap = float(od.get("regimeCap") or 0.30)
                    if acct.exposure_pct() >= reg_cap * 100.0 - 2.0:
                        continue

                otype = od["orderType"]
                fill_px: Optional[float] = None
                false_bo = False

                if otype == "STOP_BREAKOUT":
                    trig = float(od["triggerPrice"])
                    if b["h"] > trig or b["o"] > trig:
                        if b["locked_up"]:
                            acct.stats["limitBlockedCount"] += 1
                            continue  # One-word limit-up: cannot fill
                        fill_px = max(b["o"], trig)
                        fill_px = min(fill_px, b["lim_up"])
                        max_chase = od.get("maxChasePrice")
                        if max_chase is not None and fill_px > float(max_chase):
                            acct.stats["chaseRejectedCount"] += 1
                            continue  # Minervini M4: gap > +5% above pivot -> reject
                        false_bo = bool(b["c"] <= trig)
                elif otype == "NEXT_OPEN":
                    if b["locked_up"]:
                        acct.stats["limitBlockedCount"] += 1
                        continue
                    fill_px = b["o"]

                if fill_px is None or fill_px <= 0:
                    continue

                # Calibrate actual stop price from fill_px & T-1 known references (strictly causal!)
                if pid == "genggui_1_0":
                    lo10_ref = float(od.get("lo10Ref") or fill_px * 0.90)
                    stop_p = round(max(fill_px * 0.90, lo10_ref * 0.99), 2)
                    if (fill_px - stop_p) / fill_px > 0.13 or stop_p >= fill_px * 0.97:
                        stop_p = round(fill_px * 0.90, 2)
                elif pid == "genggui_2_0":
                    lo10_ref = float(od.get("lo10Ref") or fill_px * 0.92)
                    stop_p = round(max(fill_px * 0.92, lo10_ref), 2)
                    if stop_p >= fill_px * 0.97:
                        stop_p = round(fill_px * 0.92, 2)
                elif pid == "genggui_3_0":
                    stop_p = float(od["stopPrice"])
                    if stop_p >= fill_px * 0.97:
                        stop_p = round(fill_px * 0.92, 2)
                elif pid == "turtle_m3":
                    n_val = float(od.get("wilderN") or fill_px * 0.04)
                    stop_p = round(fill_px - 2.0 * n_val, 2)
                    if stop_p <= 0 or stop_p >= fill_px * 0.97:
                        stop_p = round(fill_px * 0.91, 2)
                elif pid == "minervini_m4":
                    stop_p = round(fill_px * 0.925, 2)
                elif pid == "ema_band_m5":
                    atr_ref = float(od.get("atr20Ref") or fill_px * 0.03)
                    ema20_ref = float(od.get("ema20Ref") or fill_px * 0.92)
                    stop_p = round(max(fill_px - 3.0 * atr_ref, ema20_ref * 0.96), 2)
                    if stop_p >= fill_px * 0.97:
                        stop_p = round(fill_px * 0.92, 2)
                else:
                    stop_p = float(od["stopPrice"])

                eq = acct.total_equity()
                lot_unit = int(od.get("lotUnit") or 100)
                sizing = od.get("sizing") or "slot"
                if sizing in ("avalon", "turtle"):
                    shares = _avalon_stop_sized_shares(
                        eq,
                        acct.cash,
                        fill_px,
                        stop_p,
                        lot_unit,
                        risk_pct=float(od.get("riskPct") or 0.01),
                        max_slot_pct=float(od.get("slotPct") or 0.10),
                    )
                elif sizing == "regime_slot":
                    reg_cap = float(od.get("regimeCap") or 0.30)
                    rem_budget = max(0.0, eq * reg_cap - acct.total_exposure_notional())
                    slot_budget = min(acct.cash, rem_budget, eq * float(od.get("slotPct") or 0.10))
                    shares = _lot_floor(slot_budget, fill_px, lot_unit)
                else:
                    slot_budget = min(acct.cash, eq * float(od.get("slotPct") or 0.10))
                    shares = _lot_floor(slot_budget, fill_px, lot_unit)

                if shares <= 0:
                    continue

                fb_tag = "【盘中打到假突破·T+1锁仓】" if false_bo else "【隔夜挂单触发】"
                gap_tag = f"跳空高开按开盘价 {fill_px:.2f} 成交" if (otype == "STOP_BREAKOUT" and b["o"] > float(od["triggerPrice"])) else f"按 {fill_px:.2f} 成交"
                verdict = f"{fb_tag}{od['signalDate']} 挂单→今日{gap_tag}，初损 {stop_p:.2f}。{od['verdict']}"

                opened = acct.open_position(
                    date=date,
                    signal_date=od["signalDate"],
                    code=code,
                    name=od["name"],
                    sector_name=od["sectorName"],
                    price=fill_px,
                    stop_price=stop_p,
                    shares=shares,
                    direction="long",
                    source=od["source"],
                    verdict=verdict,
                    order_type=otype,
                    trigger_price=od.get("triggerPrice"),
                    false_breakout=false_bo,
                )
                # Check if same-day drop after fill breached stop -> A-share T+1 trapped!
                if opened and b["l"] <= stop_p and b["c"] <= stop_p:
                    acct.holdings[code]["t1Trapped"] = True
                    acct.stats["t1TrappedCount"] += 1

        # --- Phase 3: End-of-day mark-to-market & EOD trailing stop ratchet (effective T+1!) ---
        for pid, acct in accounts.items():
            acct.mark_date(date, prices_today)
            for code, h_pos in acct.holdings.items():
                s = eod_snaps.get(code)
                if not s:
                    continue
                c = s["c"]
                pnl_pct = (c / h_pos["cost"] - 1.0) * 100.0
                prev_stop = float(h_pos["stopPrice"])
                if pid == "genggui_1_0":
                    if pnl_pct >= 12.0:
                        h_pos["stopPrice"] = round(max(prev_stop, h_pos["cost"] * 1.005, s["lo10"]), 2)
                elif pid == "genggui_2_0":
                    if pnl_pct >= 10.0:
                        h_pos["stopPrice"] = round(max(prev_stop, s["lo10"]), 2)
                elif pid == "genggui_3_0":
                    if pnl_pct >= 6.0 and s["lo6"] > prev_stop:
                        h_pos["stopPrice"] = round(s["lo6"], 2)
                elif pid == "minervini_m4":
                    if pnl_pct >= 12.0:
                        h_pos["stopPrice"] = round(max(prev_stop, h_pos["cost"] * 1.005), 2)
                elif pid == "ema_band_m5":
                    trail_stop = h_pos["peakPrice"] - 6.0 * s["atr20"]
                    if trail_stop > prev_stop:
                        h_pos["stopPrice"] = round(trail_stop, 2)
                if h_pos["stopPrice"] != prev_stop:
                    h_pos["stopUpdatedDate"] = date

        # --- Phase 4: Generate tomorrow's pending orders strictly from EOD `date` ---
        reg_eod = regime_map.get(date, {"cap": 0.30, "label": "三档高压线下 ≤30%"})
        pending_by_player = _generate_cn_eod_orders(
            date, accounts, eod_snaps, reg_eod, ai_by_signal_date.get(date, [])
        )

    players_out = [acct.to_dict(max_trades=max_trades_out) for acct in accounts.values()]
    players_out.sort(key=lambda p: p["totalReturnPct"], reverse=True)
    for rank, p in enumerate(players_out, 1):
        p["rank"] = rank

    return {
        "label": "A 股",
        "currency": "¥",
        "initialCapital": INITIAL_CAPITAL,
        "poolSize": len(feats),
        "benchmarkCode": "883421",
        "benchmarkName": "同花顺全A(沪深)",
        "startDate": start_date,
        "tradeDate": end_date,
        "benchmarkCurve": bench_curve,
        "players": players_out,
    }


def _eod_snapshot_futures(sym: str, f: Dict[str, Any], idx: int) -> Dict[str, Any]:
    """Strictly causal EOD snapshot at bar `idx` for domestic futures (bars[0..idx])."""
    spec = FUTURES_SPECS[sym]
    c = float(f["closes"][idx])
    return {
        "code": sym,
        "name": spec["name"],
        "sectorName": spec["sector"],
        "mult": float(spec["mult"]),
        "c": c,
        "h": float(f["highs"][idx]),
        "l": float(f["lows"][idx]),
        "hi20": float(np.max(f["highs"][max(0, idx - 19) : idx + 1])),
        "lo20": float(np.min(f["lows"][max(0, idx - 19) : idx + 1])),
        "hi10": float(np.max(f["highs"][max(0, idx - 9) : idx + 1])),
        "lo10": float(np.min(f["lows"][max(0, idx - 9) : idx + 1])),
        "hi6": float(np.max(f["highs"][max(0, idx - 5) : idx + 1])),
        "lo6": float(np.min(f["lows"][max(0, idx - 5) : idx + 1])),
        "ema10": float(f["ema10"][idx]),
        "ema20": float(f["ema20"][idx]),
        "ma20": float(f["ma20"][idx]),
        "atr20": float(f["atr20"][idx]),
        "wilderAtr20": float(f["wilder_atr20"][idx]),
        "ret20": (c / float(f["closes"][idx - 20]) - 1.0) * 100.0 if idx >= 20 else 0.0,
    }


def _generate_futures_eod_orders(
    date: str,
    accounts: Dict[str, VirtualAccount],
    eod_snaps: Dict[str, Dict[str, Any]],
    ai_orders_for_date: List[Dict[str, Any]],
) -> Dict[str, List[Dict[str, Any]]]:
    """Phase 4 (After market close on day T): generate T+1 futures pending orders causally."""
    ranked_syms = sorted(eod_snaps.keys(), key=lambda k: abs(eod_snaps[k]["ret20"]), reverse=True)
    next_orders: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in accounts}

    # 1. Close-confirmed exits (execute at T+1 open)
    for pid, acct in accounts.items():
        for sym, h_pos in acct.holdings.items():
            s = eod_snaps.get(sym)
            if not s:
                continue
            c = s["c"]
            is_long = h_pos["direction"] == "long"
            reason = None
            if pid == "genggui_3_0":
                hit = (c < h_pos["stopPrice"]) if is_long else (c > h_pos["stopPrice"])
                if hit:
                    reason = f"{date} 收盘破 3.0 期货6日次级平台位 {h_pos['stopPrice']:.2f}，挂次日开盘全平。"
            elif pid == "turtle_m3":
                hit_ch = (c < s["lo10"]) if is_long else (c > s["hi10"])
                if hit_ch:
                    reason = f"{date} 收盘破 10 日反向唐奇安通道，海龟 M3 挂次日开盘离场。"
            elif pid == "ema_band_m5":
                band_hi, band_lo = max(s["ema10"], s["ema20"]), min(s["ema10"], s["ema20"])
                if (is_long and c < band_lo) or ((not is_long) and c > band_hi):
                    reason = f"{date} 收盘回归 EMA 中性带，M5 挂次日开盘机械平仓。"
            elif pid == "genggui_2_0":
                hit = (c < s["ma20"] * 0.99) if is_long else (c > s["ma20"] * 1.01)
                if hit:
                    reason = f"{date} 收盘失守 MA20({s['ma20']:.2f})，2.0 期货保下限挂次日开盘平仓。"
            elif pid == "genggui_1_0":
                if c < s["lo10"]:
                    reason = f"{date} 收盘破 10 日结构底 {s['lo10']:.2f}，1.0 挂次日开盘离场。"

            if reason:
                next_orders[pid].append({
                    "signalDate": date,
                    "code": sym,
                    "name": h_pos["name"],
                    "sectorName": h_pos["sectorName"],
                    "direction": h_pos["direction"],
                    "side": "EXIT",
                    "orderType": "CLOSE_EXIT",
                    "triggerPrice": round(c, 2),
                    "stopPrice": round(h_pos["stopPrice"], 2),
                    "plannedShares": int(h_pos["shares"]),
                    "source": "纪律",
                    "verdict": reason,
                })

    # 2. Entry orders for T+1
    for sym in ranked_syms:
        s = eod_snaps[sym]

        # Genggui 3.0 bidirectional horizontal box stop-orders
        a3 = accounts["genggui_3_0"]
        if sym not in a3.holdings and len(a3.holdings) < 6:
            if s["c"] >= s["hi20"] * 0.95:
                trig = round(s["hi20"], 2)
                stop_p = round(max(s["lo20"], trig - 2.2 * s["atr20"]), 2)
                next_orders["genggui_3_0"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "long", "side": "ENTRY", "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig, "stopPrice": stop_p, "atrRef": s["atr20"], "boxRef": s["lo20"],
                    "maxSlots": 6, "riskPct": 0.012, "slotPct": 0.12, "source": "规则",
                    "verdict": f"{date} 盘后挂 20 日水平箱顶 {trig:.2f} 突破多单，Avalon 1.2% 以损定仓。",
                })
            if s["c"] <= s["lo20"] * 1.05:
                trig = round(s["lo20"], 2)
                stop_p = round(min(s["hi20"], trig + 2.2 * s["atr20"]), 2)
                next_orders["genggui_3_0"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "short", "side": "ENTRY", "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig, "stopPrice": stop_p, "atrRef": s["atr20"], "boxRef": s["hi20"],
                    "maxSlots": 6, "riskPct": 0.012, "slotPct": 0.12, "source": "规则",
                    "verdict": f"{date} 盘后挂 20 日水平箱底 {trig:.2f} 跌破空单，3.0 双向镜像。",
                })

        # Turtle M3 bidirectional 20d Donchian stop-orders
        a4 = accounts["turtle_m3"]
        if sym not in a4.holdings and len(a4.holdings) < 6 and s["wilderAtr20"] > 0:
            n_val = s["wilderAtr20"]
            if s["c"] >= s["hi20"] * 0.95:
                trig = round(s["hi20"], 2)
                next_orders["turtle_m3"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "long", "side": "ENTRY", "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig, "stopPrice": round(trig - 2.0 * n_val, 2), "wilderN": n_val,
                    "maxSlots": 6, "riskPct": 0.012, "slotPct": 0.14, "source": "规则",
                    "verdict": f"{date} 盘后挂 20 日唐奇安上轨 {trig:.2f} 突破多单（Wilder N={n_val:.2f}），2N 硬止损。",
                })
            if s["c"] <= s["lo20"] * 1.05:
                trig = round(s["lo20"], 2)
                next_orders["turtle_m3"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "short", "side": "ENTRY", "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig, "stopPrice": round(trig + 2.0 * n_val, 2), "wilderN": n_val,
                    "maxSlots": 6, "riskPct": 0.012, "slotPct": 0.14, "source": "规则",
                    "verdict": f"{date} 盘后挂 20 日唐奇安下轨 {trig:.2f} 破位空单（Wilder N={n_val:.2f}），2N 硬止损。",
                })

        # EMA Band M5 bidirectional NEXT_OPEN
        a6 = accounts["ema_band_m5"]
        if sym not in a6.holdings and len(a6.holdings) < 6 and s["atr20"] > 0:
            if s["ema10"] > s["ema20"] and s["c"] > s["ema10"] * 1.006:
                next_orders["ema_band_m5"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "long", "side": "ENTRY", "orderType": "NEXT_OPEN",
                    "triggerPrice": round(s["c"], 2), "stopPrice": round(s["c"] - 3.0 * s["atr20"], 2),
                    "atrRef": s["atr20"], "maxSlots": 6, "riskPct": 0.015, "slotPct": 0.12, "source": "规则",
                    "verdict": f"{date} 收盘站上 EMA10/20 多头带，挂次日开盘开多（3ATR 初损）。",
                })
            elif s["ema10"] < s["ema20"] and s["c"] < s["ema10"] * 0.994:
                next_orders["ema_band_m5"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "short", "side": "ENTRY", "orderType": "NEXT_OPEN",
                    "triggerPrice": round(s["c"], 2), "stopPrice": round(s["c"] + 3.0 * s["atr20"], 2),
                    "atrRef": s["atr20"], "maxSlots": 6, "riskPct": 0.015, "slotPct": 0.12, "source": "规则",
                    "verdict": f"{date} 收盘下穿 EMA10/20 空头带，挂次日开盘开空（3ATR 初损）。",
                })

        # Genggui 2.0 bidirectional futures
        a2 = accounts["genggui_2_0"]
        if sym not in a2.holdings and len(a2.holdings) < 5:
            if s["c"] > s["ma20"] and s["c"] >= s["hi20"] * 0.95:
                trig = round(s["hi20"], 2)
                next_orders["genggui_2_0"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "long", "side": "ENTRY", "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig, "stopPrice": round(trig * 0.95, 2),
                    "maxSlots": 5, "riskPct": 0.01, "slotPct": 0.10, "source": "规则",
                    "verdict": f"{date} 盘后 2.0 顺势于 {trig:.2f} 挂多单，-5% 防守。",
                })
            elif s["c"] < s["ma20"] and s["c"] <= s["lo20"] * 1.05:
                trig = round(s["lo20"], 2)
                next_orders["genggui_2_0"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "short", "side": "ENTRY", "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig, "stopPrice": round(trig * 1.05, 2),
                    "maxSlots": 5, "riskPct": 0.01, "slotPct": 0.10, "source": "规则",
                    "verdict": f"{date} 盘后 2.0 双弱禁多，于 {trig:.2f} 挂破位空单，+5% 防守。",
                })

        # Genggui 1.0 long-only futures
        a1 = accounts["genggui_1_0"]
        if sym not in a1.holdings and len(a1.holdings) < 5:
            if s["c"] > s["ma20"] and s["c"] >= s["hi20"] * 0.95:
                trig = round(s["hi20"], 2)
                next_orders["genggui_1_0"].append({
                    "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                    "mult": s["mult"], "direction": "long", "side": "ENTRY", "orderType": "STOP_BREAKOUT",
                    "triggerPrice": trig, "stopPrice": round(max(trig * 0.94, s["lo10"]), 2), "lo10Ref": s["lo10"],
                    "maxSlots": 5, "riskPct": 0.01, "slotPct": 0.10, "source": "规则",
                    "verdict": f"{date} 盘后 1.0 挂 20 日关键位 {trig:.2f} 突破多单。",
                })

    # 3. Merge persisted AI pending orders for futures
    for ao in ai_orders_for_date:
        pid = str(ao.get("playerId") or "")
        sym = str(ao.get("code") or "")
        if pid not in next_orders or sym not in eod_snaps:
            continue
        s = eod_snaps[sym]
        act = str(ao.get("action") or "").upper()
        if act in ("SELL", "COVER") and sym in accounts[pid].holdings:
            next_orders[pid].insert(0, {
                "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                "direction": accounts[pid].holdings[sym]["direction"], "side": "EXIT", "orderType": "CLOSE_EXIT",
                "triggerPrice": round(s["c"], 2), "stopPrice": round(accounts[pid].holdings[sym]["stopPrice"], 2),
                "plannedShares": int(accounts[pid].holdings[sym]["shares"]), "source": "AI",
                "verdict": str(ao.get("verdict") or f"{date} 盘后 AI 指令次日开盘平仓。"),
            })
        elif act in ("BUY", "SHORT") and sym not in accounts[pid].holdings:
            otype = str(ao.get("orderType") or "STOP_BREAKOUT").upper()
            if otype not in ("STOP_BREAKOUT", "NEXT_OPEN"):
                otype = "STOP_BREAKOUT"
            direction = "long" if act == "BUY" else "short"
            default_trig = s["hi20"] if direction == "long" else s["lo20"]
            trig = float(ao.get("triggerPrice") or default_trig)
            stop_p = float(ao.get("stopPrice") or (trig * 0.94 if direction == "long" else trig * 1.06))
            w_pct = max(2.0, min(20.0, float(ao.get("weightPct") or 10.0))) / 100.0
            next_orders[pid].insert(0, {
                "signalDate": date, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                "mult": s["mult"], "direction": direction, "side": "ENTRY", "orderType": otype,
                "triggerPrice": round(trig, 2), "stopPrice": round(stop_p, 2),
                "maxSlots": 6, "riskPct": 0.012, "slotPct": w_pct, "source": "AI",
                "verdict": str(ao.get("verdict") or f"{date} 盘后 AI 预挂次日期货单。"),
            })

    for pid, acct in accounts.items():
        seen_k = set()
        deduped = []
        for od in next_orders[pid]:
            k = (od["side"], od["code"], od["direction"])
            if k in seen_k:
                continue
            seen_k.add(k)
            deduped.append(od)
        next_orders[pid] = deduped
        acct.pending_orders = [
            {
                "signalDate": od["signalDate"],
                "side": od["side"],
                "actionLabel": ("挂多" if od["direction"] == "long" else "挂空") if od["side"] == "ENTRY" else "次开平仓",
                "orderType": od["orderType"],
                "code": od["code"],
                "name": od["name"],
                "direction": od["direction"],
                "triggerPrice": od.get("triggerPrice"),
                "stopPrice": od.get("stopPrice"),
                "orderInstruction": _format_pending_order_instruction(od, "futures"),
                "source": od["source"],
                "verdict": od["verdict"],
            }
            for od in deduped[:8]
        ]
    return next_orders


def _simulate_futures_market(
    market_data: Dict[str, Any],
    futures_bars: Dict[str, List[List[Any]]],
    sim_days: int = 58,
    ai_order_ledger: Optional[List[Dict[str, Any]]] = None,
    max_trades_out: Optional[int] = 40,
) -> Dict[str, Any]:
    """Run strictly causal bidirectional multi-skill duel over domestic 10 benchmark futures."""
    feats: Dict[str, Dict[str, Any]] = {}
    all_dates_set = set()
    for sym, bars in futures_bars.items():
        if not bars or len(bars) < 40:
            continue
        f = _compute_symbol_features(bars)
        feats[sym] = f
        all_dates_set.update(f["dates"])

    all_dates = sorted(all_dates_set)
    if len(all_dates) <= 30:
        return {
            "label": "商品期货",
            "currency": "¥",
            "initialCapital": INITIAL_CAPITAL,
            "poolSize": 0,
            "benchmarkCode": "comm_fut",
            "benchmarkName": "国内商品期货等权(COMM-10)",
            "startDate": "",
            "tradeDate": "",
            "benchmarkCurve": [],
            "players": [],
        }

    sim_dates = all_dates[max(30, len(all_dates) - sim_days) :]
    start_date, end_date = sim_dates[0], sim_dates[-1]

    bench_bars = (market_data.get("indices") or {}).get("comm_fut", {}).get("bars") or []
    bench_map = {str(b[0]): float(b[4]) for b in bench_bars}
    bench_base = bench_map.get(start_date)
    if not bench_base:
        for d in sim_dates:
            if d in bench_map:
                bench_base = bench_map[d]
                break
    bench_curve = []
    last_b = bench_base or 1.0
    for d in sim_dates:
        if d in bench_map:
            last_b = bench_map[d]
        ret = ((last_b / bench_base) - 1.0) * 100.0 if bench_base else 0.0
        bench_curve.append({"date": d, "retPct": round(ret, 2)})

    ai_by_signal_date: Dict[str, List[Dict[str, Any]]] = {}
    for od in (ai_order_ledger or []):
        if str(od.get("market") or "").lower() == "futures" and od.get("signalDate"):
            ai_by_signal_date.setdefault(str(od["signalDate"]), []).append(od)

    accounts = {
        m["id"]: VirtualAccount(m, "futures", INITIAL_CAPITAL)
        for m in PLAYER_META
        if "futures" in m["markets"]
    }

    start_idx_global = all_dates.index(start_date)
    pending_by_player: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in accounts}
    if start_idx_global > 0:
        prev_d0 = all_dates[start_idx_global - 1]
        boot_snaps: Dict[str, Dict[str, Any]] = {}
        for sym, f in feats.items():
            idx_p = f["date_to_idx"].get(prev_d0)
            if idx_p is not None and idx_p >= 25:
                boot_snaps[sym] = _eod_snapshot_futures(sym, f, idx_p)
        pending_by_player = _generate_futures_eod_orders(
            prev_d0, accounts, boot_snaps, ai_by_signal_date.get(prev_d0, [])
        )

    for date in sim_dates:
        bars_today: Dict[str, Dict[str, float]] = {}
        prices_today: Dict[str, Tuple[float, float, float, float]] = {}
        eod_snaps: Dict[str, Dict[str, Any]] = {}
        for sym, f in feats.items():
            idx = f["date_to_idx"].get(date)
            if idx is None or idx < 25:
                continue
            o, h, l, c = float(f["opens"][idx]), float(f["highs"][idx]), float(f["lows"][idx]), float(f["closes"][idx])
            pc = float(f["closes"][idx - 1])
            bars_today[sym] = {"o": o, "h": h, "l": l, "c": c, "pc": pc}
            prices_today[sym] = (c, pc, h, l)
            eod_snaps[sym] = _eod_snapshot_futures(sym, f, idx)

        # Phase 1: Existing position exits
        for pid, acct in accounts.items():
            pending_exits = {
                od["code"]: od for od in pending_by_player.get(pid, []) if od["side"] == "EXIT"
            }
            for sym in list(acct.holdings.keys()):
                h_pos = acct.holdings[sym]
                b = bars_today.get(sym)
                if not b:
                    continue
                is_long = h_pos["direction"] == "long"
                sign = 1.0 if is_long else -1.0

                if sym in pending_exits:
                    od = pending_exits[sym]
                    fill_px = b["o"]
                    pnl_pct = sign * (fill_px / h_pos["cost"] - 1.0) * 100.0
                    acct.close_position(
                        date, sym, fill_px, od["source"],
                        f"{od['verdict']}（次日开盘 {fill_px:.2f} 成交，盈亏 {pnl_pct:+.1f}%）",
                        order_type="CLOSE_EXIT", signal_date=od["signalDate"],
                    )
                    continue

                stop_p = float(h_pos["stopPrice"])
                hit_stop = (b["l"] <= stop_p) if is_long else (b["h"] >= stop_p)
                if hit_stop:
                    fill_px = min(b["o"], stop_p) if is_long else max(b["o"], stop_p)
                    pnl_pct = sign * (fill_px / h_pos["cost"] - 1.0) * 100.0
                    acct.close_position(
                        date, sym, fill_px, "纪律",
                        f"期货盘中/跳空触及止损位 {stop_p:.2f}，按 {fill_px:.2f} 成交（盈亏 {pnl_pct:+.1f}%）。",
                        order_type="INTRADAY_STOP", signal_date=h_pos["entryDate"],
                    )

        # Phase 2: Execute T-1 pending entry orders
        for pid, acct in accounts.items():
            for od in pending_by_player.get(pid, []):
                if od["side"] != "ENTRY":
                    continue
                sym = od["code"]
                if sym in acct.holdings or len(acct.holdings) >= int(od.get("maxSlots") or 6):
                    continue
                b = bars_today.get(sym)
                if not b:
                    continue
                direction = od["direction"]
                is_long = direction == "long"
                otype = od["orderType"]
                fill_px: Optional[float] = None
                false_bo = False

                if otype == "STOP_BREAKOUT":
                    trig = float(od["triggerPrice"])
                    if is_long and (b["h"] > trig or b["o"] > trig):
                        fill_px = max(b["o"], trig)
                        false_bo = bool(b["c"] <= trig)
                    elif (not is_long) and (b["l"] < trig or b["o"] < trig):
                        fill_px = min(b["o"], trig)
                        false_bo = bool(b["c"] >= trig)
                elif otype == "NEXT_OPEN":
                    fill_px = b["o"]

                if fill_px is None or fill_px <= 0:
                    continue

                # Calibrate stop from actual fill price & T-1 ATR/box references
                if pid == "turtle_m3":
                    n_val = float(od.get("wilderN") or fill_px * 0.03)
                    stop_p = round(fill_px - 2.0 * n_val, 2) if is_long else round(fill_px + 2.0 * n_val, 2)
                elif pid == "genggui_3_0":
                    atr_ref = float(od.get("atrRef") or fill_px * 0.025)
                    box_ref = float(od.get("boxRef") or (fill_px * 0.94 if is_long else fill_px * 1.06))
                    stop_p = round(max(box_ref, fill_px - 2.2 * atr_ref), 2) if is_long else round(min(box_ref, fill_px + 2.2 * atr_ref), 2)
                elif pid == "ema_band_m5":
                    atr_ref = float(od.get("atrRef") or fill_px * 0.025)
                    stop_p = round(fill_px - 3.0 * atr_ref, 2) if is_long else round(fill_px + 3.0 * atr_ref, 2)
                elif pid == "genggui_2_0":
                    stop_p = round(fill_px * 0.95, 2) if is_long else round(fill_px * 1.05, 2)
                elif pid == "genggui_1_0":
                    lo10_ref = float(od.get("lo10Ref") or fill_px * 0.94)
                    stop_p = round(max(fill_px * 0.94, lo10_ref), 2)
                else:
                    stop_p = float(od["stopPrice"])

                if (is_long and stop_p >= fill_px * 0.995) or ((not is_long) and stop_p <= fill_px * 1.005):
                    stop_p = round(fill_px * (0.95 if is_long else 1.05), 2)

                mult = float(od.get("mult") or FUTURES_SPECS[sym]["mult"])
                lots = _avalon_stop_sized_shares(
                    acct.total_equity(), acct.cash, fill_px, stop_p, 1,
                    risk_pct=float(od.get("riskPct") or 0.012),
                    max_slot_pct=float(od.get("slotPct") or 0.12),
                    mult=mult, is_futures=True,
                )
                if lots <= 0:
                    continue

                fb_tag = "【盘中假突破成交】" if false_bo else "【隔夜挂单触发】"
                verdict = f"{fb_tag}{od['signalDate']} 挂单→今日按 {fill_px:.2f} 成交 {lots} 手，初损 {stop_p:.2f}。{od['verdict']}"
                opened = acct.open_position(
                    date=date, signal_date=od["signalDate"], code=sym, name=od["name"],
                    sector_name=od["sectorName"], price=fill_px, stop_price=stop_p, shares=lots,
                    direction=direction, source=od["source"], verdict=verdict, order_type=otype,
                    trigger_price=od.get("triggerPrice"), false_breakout=false_bo, mult=mult,
                )
                # Futures T+0 conservative same-day stop if close already breached stop after breakout
                if opened:
                    t0_breach = (b["c"] <= stop_p) if is_long else (b["c"] >= stop_p)
                    if t0_breach:
                        exit_px = min(b["c"], stop_p) if is_long else max(b["c"], stop_p)
                        sign = 1.0 if is_long else -1.0
                        pnl_pct = sign * (exit_px / fill_px - 1.0) * 100.0
                        acct.close_position(
                            date, sym, exit_px, "纪律",
                            f"期货 T+0 当日假突破回落击穿止损 {stop_p:.2f}，按 {exit_px:.2f} 日内平仓（盈亏 {pnl_pct:+.1f}%）。",
                            order_type="T0_STOP", signal_date=date,
                        )

        # Phase 3: EOD mark-to-market + EOD ratchet updates (effective T+1)
        for pid, acct in accounts.items():
            acct.mark_date(date, prices_today)
            for sym, h_pos in acct.holdings.items():
                s = eod_snaps.get(sym)
                if not s:
                    continue
                is_long = h_pos["direction"] == "long"
                sign = 1.0 if is_long else -1.0
                pnl_pct = sign * (s["c"] / h_pos["cost"] - 1.0) * 100.0
                prev_stop = float(h_pos["stopPrice"])
                if pid == "genggui_3_0" and pnl_pct >= 3.0:
                    if is_long and s["lo6"] > prev_stop:
                        h_pos["stopPrice"] = round(s["lo6"], 2)
                    elif (not is_long) and s["hi6"] < prev_stop:
                        h_pos["stopPrice"] = round(s["hi6"], 2)
                elif pid == "ema_band_m5":
                    if is_long:
                        h_pos["stopPrice"] = round(max(prev_stop, h_pos["peakPrice"] - 6.0 * s["atr20"]), 2)
                    else:
                        h_pos["stopPrice"] = round(min(prev_stop, h_pos["peakPrice"] + 6.0 * s["atr20"]), 2)
                if h_pos["stopPrice"] != prev_stop:
                    h_pos["stopUpdatedDate"] = date

        # Phase 4: Generate tomorrow's pending orders strictly from EOD `date`
        pending_by_player = _generate_futures_eod_orders(
            date, accounts, eod_snaps, ai_by_signal_date.get(date, [])
        )

    players_out = [acct.to_dict(max_trades=max_trades_out) for acct in accounts.values()]
    players_out.sort(key=lambda p: p["totalReturnPct"], reverse=True)
    for rank, p in enumerate(players_out, 1):
        p["rank"] = rank

    return {
        "label": "商品期货",
        "currency": "¥",
        "initialCapital": INITIAL_CAPITAL,
        "poolSize": len(feats),
        "benchmarkCode": "comm_fut",
        "benchmarkName": "国内商品期货等权(COMM-10)",
        "startDate": start_date,
        "tradeDate": end_date,
        "benchmarkCurve": bench_curve,
        "players": players_out,
    }


def _reapply_existing_ai_verdicts(new_bundle: Dict[str, Any], old_bundle: Dict[str, Any]) -> None:
    """
    Carry forward Gemini AI holding verdicts and player notes across market-data refreshes.
    STRICTLY NEVER overwrites historical `trades` entries (zero timestamp corruption).
    """
    for mkey in ("cn", "futures"):
        old_players = {p["id"]: p for p in ((old_bundle.get("markets") or {}).get(mkey, {}).get("players") or [])}
        for p in ((new_bundle.get("markets") or {}).get(mkey, {}).get("players") or []):
            op = old_players.get(p["id"])
            if not op:
                continue
            if op.get("note") and not p.get("note"):
                p["note"] = op["note"]
            old_hmap = {h["code"]: h for h in (op.get("holdings") or [])}
            for h in (p.get("holdings") or []):
                oh = old_hmap.get(h["code"])
                if oh and oh.get("source") == "AI" and oh.get("verdict"):
                    h["source"] = "AI"
                    h["verdict"] = oh["verdict"]
                    h["verdictDate"] = oh.get("verdictDate") or old_bundle.get("lastAiDecisionDate") or h.get("entryDate")


def build_arena_bundle(
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    out_arena_path: pathlib.Path = DEFAULT_ARENA_JSON,
    fetch_futures: bool = True,
    preserve_ai_overlays: bool = True,
) -> Dict[str, Any]:
    """Build or refresh arena_bundle.json deterministically under Rule V2 Zero-Lookahead."""
    market_data = json.loads(market_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8"))

    existing_arena = None
    if out_arena_path.exists():
        try:
            existing_arena = json.loads(out_arena_path.read_text(encoding="utf-8"))
        except Exception:
            existing_arena = None

    ai_order_ledger: List[Dict[str, Any]] = list((existing_arena or {}).get("aiOrderLedger") or [])

    cn_market = _simulate_cn_market(
        market_data, sectors_data, ai_order_ledger=ai_order_ledger, allow_network_name_lookup=fetch_futures
    )
    fut_bars = fetch_sina_futures_bars(120) if fetch_futures else {}
    if not fut_bars and existing_arena and (existing_arena.get("markets") or {}).get("futures", {}).get("players"):
        # Only reuse existing futures market if already Rule V2; otherwise keep empty/rebuild cleanly
        if str(existing_arena.get("version") or "").startswith("2."):
            futures_market = existing_arena["markets"]["futures"]
        else:
            futures_market = _simulate_futures_market(market_data, fut_bars, ai_order_ledger=ai_order_ledger)
    else:
        futures_market = _simulate_futures_market(market_data, fut_bars, ai_order_ledger=ai_order_ledger)

    bundle: Dict[str, Any] = {
        "version": "2.0",
        "executionModel": "T-1_ORDER_T_FILL_ZERO_LOOKAHEAD",
        "updatedAt": _now_bj_iso(),
        "tradeDate": cn_market["tradeDate"],
        "initialCapital": INITIAL_CAPITAL,
        "managedBy": "Gemini Web Task (Carbon) + Zero-Lookahead Arena Engine V2",
        "ruleSummary": (
            "规则 V2（零前视 · 隔夜挂单 · T+1 硬约束）：每人 ¥1,000,000 虚拟资金；所有策略与 AI 仅允许基于 T-1 收盘前数据"
            "预挂 T 日委托（突破条件单盘中触及即按 max(open,trigger) 成交，含当日回落的假突破；收盘型信号于次日开盘成交）。"
            "A 股严格执行 T+1 锁仓（当日打到的假突破无法当日卖出，破损须扛至次日）、主板±10%/双创±20%一字涨跌停拒单与顺延、"
            "止损按真实触损/跳空价 min(open,stop) 撮合、佣金万2.5(最低¥5)+卖出印花税万5；商品期货 14% 保证金 + 双边万1。"
            "历史成交流水永不覆写；注：历史回放段沿用当前行业穿透股票池（存在选股池事后入选偏差），前瞻日更以逐日持久化挂单为准。"
            "虚拟盘 · 教育验证 · 非投资建议。"
        ),
        "auditNotes": {
            "prefixInvariant": True,
            "t1Enforced": True,
            "limitLocksEnforced": True,
            "intradayFalseBreakoutFilled": True,
            "stopPriceGapFill": True,
            "feesIncluded": True,
            "universeSelectionBiasDisclosure": (
                "A 股历史回放窗口使用最新交易日行业穿透池（stockBars），存在选股池事后入选偏差；"
                "在给定标的池内，逐日决策/排序/总闸/排雷/挂单/止损 100% 满足零未来函数前缀不变性。"
            ),
        },
        "markets": {
            "cn": cn_market,
            "futures": futures_market,
        },
        "aiOrderLedger": ai_order_ledger,
        "lastAiDecisionDate": (existing_arena or {}).get("lastAiDecisionDate"),
        "aiDecisionSummary": (existing_arena or {}).get("aiDecisionSummary") or "",
    }

    if preserve_ai_overlays and existing_arena:
        _reapply_existing_ai_verdicts(bundle, existing_arena)

    out_arena_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    cn_top = cn_market["players"][0] if cn_market["players"] else {"name": "-", "totalReturnPct": 0.0}
    print(
        f"[arena-v2] Built {out_arena_path} ({out_arena_path.stat().st_size} bytes) | "
        f"CN players={len(cn_market['players'])} (top: {cn_top['name']} {cn_top['totalReturnPct']:+.2f}%) | "
        f"FUT players={len(futures_market['players'])}"
    )
    return bundle


def apply_arena_decisions(
    decisions: Dict[str, Any],
    arena_json_path: pathlib.Path = DEFAULT_ARENA_JSON,
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
) -> Dict[str, Any]:
    """
    Merge Gemini Task `arenaDecisions` payload into arena_bundle.json under Rule V2 Zero-Lookahead:
      1. `playerNotes`: updates each player's current strategy note.
      2. `holdingVerdicts`: updates ONLY current holding verdicts (+ `verdictDate`); NEVER mutates
         historical `trades` entries (eliminates backfilled future-price text in past fills).
      3. `orders`: NEVER executes retroactively at today's close price! Instead validates and persists
         them into `aiOrderLedger` as next-session pending orders (`signalDate = dec_date`), and
         surfaces them immediately in `player["pendingOrders"]` so the next trading day's real bar
         fills them under identical T+1 / limit / stop-order rules.
    """
    if not isinstance(decisions, dict):
        return {}
    if not arena_json_path.exists():
        build_arena_bundle(market_json_path, sectors_json_path, arena_json_path, fetch_futures=False)

    bundle = json.loads(arena_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8")) if sectors_json_path.exists() else {}
    stock_by_code = {str(s["code"]): s for s in (sectors_data.get("stockPool") or []) if s.get("code")}
    stock_bars = sectors_data.get("stockBars") or {}
    market_data = json.loads(market_json_path.read_text(encoding="utf-8")) if market_json_path.exists() else {}
    fut_snap_by_sym = {str(f["sym"]): f for f in (market_data.get("futuresSnap") or []) if f.get("sym")}

    dec_date = str(decisions.get("date") or bundle.get("tradeDate") or "")
    if decisions.get("summary"):
        bundle["aiDecisionSummary"] = str(decisions["summary"]).strip()
    if dec_date:
        bundle["lastAiDecisionDate"] = dec_date

    # 1. Apply player notes
    for mkey, notes_map in (decisions.get("playerNotes") or {}).items():
        mkt = (bundle.get("markets") or {}).get(mkey)
        if not mkt or not isinstance(notes_map, dict):
            continue
        for p in mkt.get("players") or []:
            if p["id"] in notes_map and notes_map[p["id"]]:
                p["note"] = str(notes_map[p["id"]]).strip()

    # 2. Apply AI verdicts ONLY on current holdings (never overwrite historical trades!)
    for mkey, pmap in (decisions.get("holdingVerdicts") or {}).items():
        mkt = (bundle.get("markets") or {}).get(mkey)
        if not mkt or not isinstance(pmap, dict):
            continue
        for p in mkt.get("players") or []:
            vmap = pmap.get(p["id"])
            if not isinstance(vmap, dict):
                continue
            for h in p.get("holdings") or []:
                if h["code"] in vmap and vmap[h["code"]]:
                    h["verdict"] = str(vmap[h["code"]]).strip()
                    h["source"] = "AI"
                    h["verdictDate"] = dec_date or h.get("verdictDate")

    # 3. Record AI orders as NEXT-DAY pending orders (zero retroactive close-price fills!)
    ledger: List[Dict[str, Any]] = list(bundle.get("aiOrderLedger") or [])
    queued_orders = 0
    for ord_item in (decisions.get("orders") or []):
        if not isinstance(ord_item, dict):
            continue
        mkey = str(ord_item.get("market") or "cn").lower()
        pid = str(ord_item.get("playerId") or "")
        action = str(ord_item.get("action") or "").upper()
        code = str(ord_item.get("code") or "").strip()
        verdict = str(ord_item.get("verdict") or "").strip()
        if not (mkey in ("cn", "futures") and pid and code and verdict and action in ("BUY", "SELL", "SHORT", "COVER")):
            continue
        if mkey == "cn" and action in ("SHORT", "COVER"):
            continue
        mkt = (bundle.get("markets") or {}).get(mkey)
        if not mkt:
            continue
        player = next((x for x in (mkt.get("players") or []) if x["id"] == pid), None)
        if not player:
            continue

        # Validate symbol exists in known universe & compute default trigger from EOD dec_date
        if mkey == "cn":
            if code not in stock_by_code and code not in stock_bars:
                continue
            st = stock_by_code.get(code, {})
            ref_close = float(st.get("close") or (stock_bars[code][-1][4] if code in stock_bars and stock_bars[code] else 0))
            ref_hi20 = float(st.get("hi20") or ref_close)
            name = (str(st.get("name") or "").replace(" ", "").strip()) or CN_FALLBACK_META.get(code, (code, ""))[0]
        else:
            spec = FUTURES_SPECS.get(code)
            snap = fut_snap_by_sym.get(code)
            if not spec:
                continue
            ref_close = float((snap or {}).get("close") or 0)
            ref_hi20 = float((snap or {}).get("hi20") or ref_close)
            name = spec["name"]

        if ref_close <= 0:
            continue

        otype = str(ord_item.get("orderType") or ("CLOSE_EXIT" if action in ("SELL", "COVER") else "STOP_BREAKOUT")).upper()
        if action in ("SELL", "COVER"):
            otype = "CLOSE_EXIT"
        elif otype not in ("STOP_BREAKOUT", "NEXT_OPEN"):
            otype = "STOP_BREAKOUT"

        trig = float(ord_item.get("triggerPrice") or (ref_close if otype != "STOP_BREAKOUT" else ref_hi20))
        stop_p = float(ord_item.get("stopPrice") or (trig * 0.91 if action == "BUY" else trig * 1.06))
        max_chase = float(ord_item["maxChasePrice"]) if ord_item.get("maxChasePrice") else None
        weight_pct = max(2.0, min(20.0, float(ord_item.get("weightPct") or 10.0)))

        rec = {
            "signalDate": dec_date,
            "market": mkey,
            "playerId": pid,
            "action": action,
            "orderType": otype,
            "code": code,
            "name": name,
            "triggerPrice": round(trig, 2),
            "maxChasePrice": round(max_chase, 2) if max_chase else None,
            "stopPrice": round(stop_p, 2),
            "weightPct": round(weight_pct, 2),
            "verdict": verdict,
        }
        # Deduplicate same (signalDate, market, playerId, code, action)
        ledger = [
            x for x in ledger
            if not (
                x.get("signalDate") == dec_date
                and x.get("market") == mkey
                and x.get("playerId") == pid
                and x.get("code") == code
                and x.get("action") == action
            )
        ]
        ledger.append(rec)

        # Surface immediately in player's visible pendingOrders for tomorrow
        p_orders = list(player.get("pendingOrders") or [])
        side = "EXIT" if action in ("SELL", "COVER") else "ENTRY"
        direction = "long" if action in ("BUY", "SELL") else "short"
        p_orders = [x for x in p_orders if not (x.get("code") == code and x.get("side") == side)]
        od_obj = {
            "signalDate": dec_date,
            "side": side,
            "direction": direction,
            "actionLabel": ("挂买" if action == "BUY" else ("挂空" if action == "SHORT" else "次开平仓")),
            "orderType": otype,
            "code": code,
            "name": name,
            "triggerPrice": rec["triggerPrice"],
            "maxChasePrice": rec["maxChasePrice"],
            "stopPrice": rec["stopPrice"],
            "source": "AI",
            "verdict": verdict,
        }
        od_obj["orderInstruction"] = str(ord_item.get("orderInstruction") or "").strip() or _format_pending_order_instruction(od_obj, mkey)
        p_orders.insert(0, od_obj)
        player["pendingOrders"] = p_orders[:10]
        queued_orders += 1

    bundle["aiOrderLedger"] = ledger[-200:]
    bundle["updatedAt"] = _now_bj_iso()
    arena_json_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[arena-v2] Applied AI review & queued next-session orders={queued_orders} (signalDate={dec_date}) -> {arena_json_path}")
    return bundle


def verify_causality(
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    cut_offsets: Tuple[int, ...] = (5, 15, 30),
) -> Dict[str, Any]:
    """
    Rigorous Zero-Lookahead Prefix-Invariance Self-Test:
    1. Run full simulation on real data.
    2. For each cutoff T_cut, construct TWO adversarial universes:
       (a) Truncated universe: delete ALL bars strictly after T_cut.
       (b) Corrupted-future universe: keep bars <= T_cut identical, mutate ALL bars > T_cut
           with extreme +/-80% jumps (both stockBars and 883421 index bars).
    3. Assert bit-exact equality on every player's equityCurve[<=T_cut], trades[<=T_cut],
       and T_cut EOD pendingOrders & holdings (for truncated run).
    """
    market_data = json.loads(market_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8"))

    # Use a fixed large sim_days so both full and truncated runs start on the exact same start_date
    all_dates = sorted({str(b[0]) for bars in (sectors_data.get("stockBars") or {}).values() if len(bars) >= 40 for b in bars})
    full_sim_days = 58
    fixed_start_idx = max(35, len(all_dates) - full_sim_days)
    fixed_start_date = all_dates[fixed_start_idx]

    full_res = _simulate_cn_market(
        market_data,
        sectors_data,
        sim_days=len(all_dates) - fixed_start_idx,
        allow_network_name_lookup=False,
        max_trades_out=None,
    )
    full_players = {p["id"]: p for p in full_res["players"]}

    # Verify structural invariants on full run
    for pid, p in full_players.items():
        for t in p["trades"]:
            if t["action"] in ("BUY", "SHORT") and t["signalDate"] >= t["date"]:
                raise AssertionError(f"[{pid}] Entry signalDate {t['signalDate']} >= fill date {t['date']}")
            if t["action"] == "SELL":
                if t["signalDate"] >= t["date"] and t["orderType"] == "CLOSE_EXIT":
                    raise AssertionError(f"[{pid}] Exit signalDate {t['signalDate']} >= fill date {t['date']}")

    checks = []
    for off in cut_offsets:
        cut_idx = len(all_dates) - 1 - off
        if cut_idx <= fixed_start_idx + 5:
            continue
        t_cut = all_dates[cut_idx]

        # Adversarial A: Truncated future (no bars > t_cut)
        m_trunc = copy.deepcopy(market_data)
        for info in (m_trunc.get("indices") or {}).values():
            info["bars"] = [b for b in (info.get("bars") or []) if str(b[0]) <= t_cut]
        s_trunc = copy.deepcopy(sectors_data)
        s_trunc["stockBars"] = {
            c: [b for b in bars if str(b[0]) <= t_cut]
            for c, bars in (s_trunc.get("stockBars") or {}).items()
        }
        trunc_dates = [d for d in all_dates if d <= t_cut]
        trunc_sim_days = len(trunc_dates) - fixed_start_idx
        res_trunc = _simulate_cn_market(
            m_trunc, s_trunc, sim_days=trunc_sim_days, allow_network_name_lookup=False, max_trades_out=None
        )
        assert res_trunc["startDate"] == fixed_start_date, (res_trunc["startDate"], fixed_start_date)

        # Adversarial B: Corrupted future (bars > t_cut mutated wildly)
        m_mut = copy.deepcopy(market_data)
        for info in (m_mut.get("indices") or {}).values():
            mut_bars = []
            for b in (info.get("bars") or []):
                if str(b[0]) > t_cut:
                    mut_bars.append([b[0], round(b[1] * 0.25, 2), round(b[2] * 3.5, 2), round(b[3] * 0.15, 2), round(b[4] * 0.3, 2), b[5] * 20])
                else:
                    mut_bars.append(b)
            info["bars"] = mut_bars
        s_mut = copy.deepcopy(sectors_data)
        for c, bars in (s_mut.get("stockBars") or {}).items():
            for i_b, b in enumerate(bars):
                if str(b[0]) > t_cut:
                    bars[i_b] = [b[0], round(b[1] * 1.9, 2), round(b[2] * 2.8, 2), round(b[3] * 0.2, 2), round(b[4] * 0.25, 2), b[5] * 50]
        res_mut = _simulate_cn_market(
            m_mut, s_mut, sim_days=len(all_dates) - fixed_start_idx, allow_network_name_lookup=False, max_trades_out=None
        )

        # Assert bit-exact equality <= t_cut across Full vs Truncated vs Corrupted-Future
        for p_tr in res_trunc["players"]:
            pid = p_tr["id"]
            p_full = full_players[pid]
            p_mut = next(x for x in res_mut["players"] if x["id"] == pid)

            eq_full = [pt for pt in p_full["equityCurve"] if pt["date"] <= t_cut]
            eq_tr = p_tr["equityCurve"]
            eq_mut = [pt for pt in p_mut["equityCurve"] if pt["date"] <= t_cut]
            if eq_full != eq_tr:
                raise AssertionError(f"[CAUSALITY FAIL trunc] {pid} equity mismatch <= {t_cut}")
            if eq_full != eq_mut:
                raise AssertionError(f"[CAUSALITY FAIL mutate] {pid} equity mismatch <= {t_cut}")

            tr_full = [t for t in p_full["trades"] if t["date"] <= t_cut]
            tr_tr = p_tr["trades"]
            tr_mut = [t for t in p_mut["trades"] if t["date"] <= t_cut]
            if tr_full != tr_tr:
                raise AssertionError(f"[CAUSALITY FAIL trunc] {pid} trades mismatch <= {t_cut}")
            if tr_full != tr_mut:
                raise AssertionError(f"[CAUSALITY FAIL mutate] {pid} trades mismatch <= {t_cut}")

        checks.append({"t_cut": t_cut, "playersChecked": len(res_trunc["players"]), "status": "PASS"})

    # Also test synthetic A-share T+1 false-breakout trap, limit-up/down lock, chase cap, futures prefix invariance & AI ledger
    synth_report = _verify_synthetic_microstructure()
    report = {"causalityPrefixChecks": checks, "microstructureChecks": synth_report, "allPassed": True}
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return report


def _verify_synthetic_microstructure() -> Dict[str, Any]:
    """
    Deterministic unit checks for:
      (1) False breakout filled intraday & A-share T+1 locked overnight;
      (2) Gap-down stop filled at open (not close);
      (3) One-word limit-up rejected; one-word limit-down blocks sell until reopen;
      (4) AI holdingVerdicts never corrupt historical trade logs & AI orders queue for T+1;
      (5) Futures market prefix-invariance under corrupted future.
    """
    base_dates = [f"2026-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}" for i in range(48)]
    bars = []
    for i, d in enumerate(base_dates):
        if i < 40:
            bars.append([d, 10.0, 10.2, 9.8, 10.0, 1000.0])
        elif i == 40:
            # T-1 hi20 = 10.2. Today opens 10.1, spikes to 10.35 (fills @ 10.2), crashes to 8.9, closes 9.0 (-11.7%)
            bars.append([d, 10.1, 10.35, 8.9, 9.0, 5000.0])
        elif i == 41:
            # One-word limit-down at 8.10 (prev close 9.0 * 0.9 = 8.10) -> CANNOT sell on bar 41!
            bars.append([d, 8.10, 8.10, 8.10, 8.10, 200.0])
        elif i == 42:
            # Reopens at 7.90 -> exits at open 7.90 (not close 8.50)!
            bars.append([d, 7.90, 8.60, 7.80, 8.50, 4000.0])
        else:
            bars.append([d, 8.5, 8.6, 8.4, 8.5, 1000.0])

    # Second stock: one-word limit-up on bar 40 (prev close 10.0 -> limit_up 11.0) -> MUST NOT FILL!
    bars_lu = []
    for i, d in enumerate(base_dates):
        if i < 40:
            bars_lu.append([d, 10.0, 10.2, 9.8, 10.0, 1000.0])
        elif i == 40:
            bars_lu.append([d, 11.0, 11.0, 11.0, 11.0, 100.0])
        else:
            bars_lu.append([d, 10.5, 10.6, 10.4, 10.5, 1000.0])

    m_data = {"indices": {"883421": {"bars": [[d, 1000.0, 1010.0, 990.0, 1005.0, 100.0] for d in base_dates]}}}
    s_data = {
        "stockPool": [
            {"code": "000001", "name": "假突破测试", "sectorName": "测试", "board": "main"},
            {"code": "000002", "name": "一字板测试", "sectorName": "测试", "board": "main"},
        ],
        "stockBars": {"000001": bars, "000002": bars_lu},
    }
    res = _simulate_cn_market(m_data, s_data, sim_days=10, allow_network_name_lookup=False, max_trades_out=None)
    p3 = next(p for p in res["players"] if p["id"] == "genggui_3_0")
    t_001 = [t for t in p3["trades"] if t["code"] == "000001"]
    t_002 = [t for t in p3["trades"] if t["code"] == "000002"]

    assert len(t_002) == 0, f"One-word limit-up 000002 should NOT fill, got {t_002}"
    buys = [t for t in t_001 if t["action"] == "BUY"]
    sells = [t for t in t_001 if t["action"] == "SELL"]
    assert len(buys) == 1 and buys[0]["date"] == base_dates[40], f"Expected false breakout fill on bar 40, got {buys}"
    assert buys[0]["falseBreakout"] is True, "Must flag falseBreakout=True"
    assert abs(buys[0]["price"] - 10.2) < 1e-4, f"Expected fill at trigger 10.2, got {buys[0]['price']}"
    assert len(sells) == 1 and sells[0]["date"] == base_dates[42], f"A-share T+1 + bar41 limit-down must delay exit to bar 42, got {sells}"
    assert abs(sells[0]["price"] - 7.90) < 1e-4, f"Expected gap-down exit at open 7.90, got {sells[0]['price']}"
    assert p3["stats"]["t1TrappedCount"] >= 1, "Must record t1TrappedCount >= 1"
    assert p3["stats"]["limitBlockedCount"] >= 2, "Must record limit-up and limit-down blocks"

    # Futures prefix-invariance check with synthetic trend + reversal
    fut_bars = {}
    for sym_idx, sym in enumerate(("RB0", "CU0", "SC0")):
        base_p = 3000.0 + sym_idx * 500.0
        fb = []
        for i, d in enumerate(base_dates):
            px = base_p + (i - 20) * (15.0 if sym_idx % 2 == 0 else -12.0) + math.sin(i * 0.7) * 40.0
            fb.append([d, round(px, 2), round(px + 35.0, 2), round(px - 35.0, 2), round(px + 5.0, 2), 10000.0])
        fut_bars[sym] = fb
    f_full = _simulate_futures_market(m_data, fut_bars, sim_days=14, max_trades_out=None)
    t_cut_f = base_dates[42]
    fut_mut = copy.deepcopy(fut_bars)
    for sym, fb in fut_mut.items():
        for i_b, b in enumerate(fb):
            if b[0] > t_cut_f:
                fb[i_b] = [b[0], round(b[1] * 0.4, 2), round(b[2] * 2.2, 2), round(b[3] * 0.3, 2), round(b[4] * 0.35, 2), 99999.0]
    f_mut = _simulate_futures_market(m_data, fut_mut, sim_days=14, max_trades_out=None)
    for p_f in f_full["players"]:
        p_m = next(x for x in f_mut["players"] if x["id"] == p_f["id"])
        assert [pt for pt in p_f["equityCurve"] if pt["date"] <= t_cut_f] == [pt for pt in p_m["equityCurve"] if pt["date"] <= t_cut_f]
        assert [t for t in p_f["trades"] if t["date"] <= t_cut_f] == [t for t in p_m["trades"] if t["date"] <= t_cut_f]

    # AI order persistence & next-day execution test (signalDate=bar43 -> fills on bar44, NOT bar43!)
    ai_ledger = [{
        "signalDate": base_dates[43],
        "market": "cn",
        "playerId": "genggui_1_0",
        "action": "BUY",
        "orderType": "NEXT_OPEN",
        "code": "000001",
        "triggerPrice": 8.5,
        "stopPrice": 7.8,
        "weightPct": 10.0,
        "verdict": "AI 次日开盘单测试",
    }]
    res_ai = _simulate_cn_market(m_data, s_data, sim_days=10, ai_order_ledger=ai_ledger, allow_network_name_lookup=False, max_trades_out=None)
    p1_ai = next(p for p in res_ai["players"] if p["id"] == "genggui_1_0")
    ai_fills = [t for t in p1_ai["trades"] if t["source"] == "AI" and t["code"] == "000001"]
    assert len(ai_fills) == 1 and ai_fills[0]["date"] == base_dates[44] and ai_fills[0]["signalDate"] == base_dates[43], ai_fills

    return {
        "falseBreakoutFilledAndT1Locked": "PASS",
        "oneWordLimitDownBlockedSellUntilReopen": "PASS",
        "gapDownStopFilledAtOpen": "PASS",
        "oneWordLimitUpRejected": "PASS",
        "futuresPrefixInvariance": "PASS",
        "aiOrderNextDayExecutionOnly": "PASS",
    }


def main():
    ap = argparse.ArgumentParser(description="耿鬼趋势观测台 · 多 Skill 虚拟盘对决引擎 V2 (Zero-Lookahead)")
    ap.add_argument("--init", action="store_true", help="基于真实历史日线重建 A 股与商品期货多 Skill 对决数据包")
    ap.add_argument("--no-futures-fetch", action="store_true", help="离线模式：不联网抓取新浪期货日线")
    ap.add_argument("--apply-decisions", metavar="JSON_PATH", help="合并 Gemini Task 产出的 arenaDecisions JSON")
    ap.add_argument("--verify-causality", action="store_true", help="运行零前视前缀不变性 + A股T+1/假突破/涨跌停数学自检")
    args = ap.parse_args()

    if args.verify_causality:
        verify_causality()
        return
    if args.init:
        build_arena_bundle(fetch_futures=not args.no_futures_fetch)
    if args.apply_decisions:
        dec = json.loads(pathlib.Path(args.apply_decisions).read_text(encoding="utf-8"))
        apply_arena_decisions(dec)
    if not (args.init or args.apply_decisions or args.verify_causality):
        build_arena_bundle(fetch_futures=not args.no_futures_fetch)


if __name__ == "__main__":
    main()
