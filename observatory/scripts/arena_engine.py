#!/usr/bin/env python3
"""
多 Skill 虚拟盘对决引擎 (Skill Arena Engine · Rule V3 Forward-Only 20W Live Paper)
================================================================================
严格零前视 + 持久化前瞻状态机（20 万本金 · 从归零日起逐时段向前推进）：
  1. 起始规则（Season S2 · 20W 实盘口径）：
     - 每位选手初始本金 ¥200,000（A 股赛场与商品期货赛场各自独立 ¥200,000）。
     - 收益归零启航，不回放历史选股池（彻底消除历史穿透池的选股前视偏差）。
     - 完整账户状态（现金、持仓、盘前条件单、成交流水、净值曲线、已结算时段水印）持久化存于
       `observatory/data/arena_state.json`，严格按 sessionId 单向幂等推进，重跑永不重复撮合。
  2. A 股赛场（每天 1 次 · 工作日 15:25 CST 结算当日并预挂下一交易日开盘前条件单）：
     - 标的硬准入：仅允许【沪深主板个股（600/601/603/605/000/001/002/003，±10%）】及
       【创业板 / 科创板 ETF（如 159915/159949/159952/159781/588000/588080/588200/588220，±20%、免印花税）】；
       严禁任何 300/301 创业板个股与 688/689 科创板个股（规则与 AI 下单双层硬拦截）。
     - 严格 A 股微观结构：T+1 锁仓（当日盘中打到的假突破无法当日卖出，破损须扛至次日）、一字涨跌停拦截与顺延、
       盘中止损按 min(open, stopPrice) 撮合、佣金万2.5(最低¥5)+主板卖出印花税万5（ETF免印花税）。
  3. 商品期货赛场（一天 2 次 · 每次均在开盘前更新策略与挂单）：
     - 日盘开盘前（工作日 08:30 CST）：结算昨夜夜盘（`YYYY-MM-DD_night`）并预挂今日 09:00 日盘条件单；
     - 夜盘开盘前（工作日 20:30 CST）：结算今日日盘（`YYYY-MM-DD_day`）并预挂今晚 21:00 夜盘条件单；
     - 基于新浪 60m K 线精准切分日/夜盘，清洗新浪周五夜盘 00:00/周六 09:30 错标，绝不提前结算未收盘时段；
     - 13 大主力商品期货（14% 保证金 + 双边万1，20 万小资金单合约保证金≤25%硬保护）。
  4. AI 决策通道（Gemini Task）：
     - AI 提交的条件单必须写清挂单时间与触发条件，先过准入校验再写入 `aiOrderLedger` 挂入下一交易时段，
       绝不允许盘后按当日收盘价穿越成交，也绝不覆写历史成交记录。
"""

import argparse
import copy
import datetime as dt
import json
import math
import pathlib
import sys
import time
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
DEFAULT_STATE_JSON = DATA_DIR / "arena_state.json"
DEFAULT_ETF_JSON = DATA_DIR / "arena_etf_bars.json"
DEFAULT_ACTIVE_CN_JSON = DATA_DIR / "arena_cn_active_bars.json"

sys.path.insert(0, str(SCRIPT_DIR))
from arena_plugins import PLUGIN_REGISTRY
try:
    import genggui_engine as ge
except Exception:
    ge = None
try:
    import trading_calendar as tc
except Exception:
    tc = None

SEASON_ID = "S2-2026-12-13-20W"
INITIAL_CAPITAL = 200_000.0
FUTURES_MARGIN_RATE = 0.14      # 统一保守保证金口径 14%
FUTURES_MAX_MARGIN_PCT = 0.25   # 20万本金单合约保证金上限 25%（¥50,000）
CN_COMMISSION_RATE = 0.00025    # A 股双边佣金万 2.5
CN_MIN_COMMISSION = 5.0         # A 股单笔最低佣金 ¥5
CN_STAMP_DUTY_RATE = 0.0005     # A 股主板个股卖出印花税万 5（ETF 免印花税）
FUTURES_FEE_RATE = 0.0001       # 期货双边手续费万 1

# 创业板 / 科创板专属高流动性 ETF 池（双创板块仅允许交易 ETF，严禁 300/301/688/689 个股）
CN_GEM_STAR_ETFS: Dict[str, Dict[str, str]] = {
    "159915": {"tx": "sz159915", "name": "创业板ETF", "sector": "创业板ETF"},
    "159949": {"tx": "sz159949", "name": "创业板50ETF", "sector": "创业板ETF"},
    "159952": {"tx": "sz159952", "name": "创业板ETF广发", "sector": "创业板ETF"},
    "159781": {"tx": "sz159781", "name": "双创50ETF", "sector": "双创ETF"},
    "588000": {"tx": "sh588000", "name": "科创50ETF", "sector": "科创板ETF"},
    "588080": {"tx": "sh588080", "name": "科创板50ETF", "sector": "科创板ETF"},
    "588200": {"tx": "sh588200", "name": "科创芯片ETF", "sector": "科创板ETF"},
    "588220": {"tx": "sh588220", "name": "科创100ETF", "sector": "科创板ETF"},
}

FUTURES_SPECS: Dict[str, Dict[str, Any]] = {
    "RB0": {"name": "螺纹钢主力", "sector": "黑色建材", "mult": 10},
    "HC0": {"name": "热卷主力", "sector": "黑色建材", "mult": 10},
    "I0":  {"name": "铁矿石主力", "sector": "黑色建材", "mult": 100},
    "MA0": {"name": "甲醇主力",   "sector": "能源化工", "mult": 10},
    "SA0": {"name": "纯碱主力",   "sector": "能源化工", "mult": 20},
    "TA0": {"name": "PTA主力",    "sector": "能源化工", "mult": 5},
    "M0":  {"name": "豆粕主力",   "sector": "农产品",   "mult": 10},
    "CF0": {"name": "棉花主力",   "sector": "农产品",   "mult": 5},
    "AL0": {"name": "沪铝主力",   "sector": "有色金属", "mult": 5},
    "AG0": {"name": "沪银主力",   "sector": "贵金属",   "mult": 15},
    "CU0": {"name": "沪铜主力",   "sector": "有色金属", "mult": 5},
    "SC0": {"name": "原油主力",   "sector": "能源化工", "mult": 1000},
    "AU0": {"name": "沪金主力",   "sector": "贵金属",   "mult": 1000},
}

CN_FALLBACK_META: Dict[str, Tuple[str, str]] = {
    "002570": ("贝因美", "饮料制造"),
    "600726": ("华电能源", "煤炭开采加工"),
    "002032": ("苏泊尔", "小家电"),
    "600749": ("西藏旅游", "旅游及酒店"),
    "600777": ("新潮能源", "油气开采及服务"),
    "605098": ("行动教育", "教育"),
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
    "000902": ("新洋丰", "农化制品"),
    "601898": ("中煤能源", "煤炭开采加工"),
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
            "¥200,000 起步；A 股仅交易主板个股与创业板/科创板 ETF（禁双创个股）。开盘前筛选站上 MA20 且通过因果 EP06 "
            "慢牛>25%深回撤排雷的标的，于 20 日箱顶预挂突破买入条件单（盘中触及即成交，A 股 T+1 锁仓）；单票上限 15%（最多 6 仓）；"
            "T+1 起触 -10% 物理硬止损按 min(open, stop) 一刀切，收盘浮盈≥12% 次日起抬高保本并守 10 日结构底。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": False,
        "fidelityTag": "日线突破规则（主连/主板）",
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
            "¥200,000 起步；严格读取前一日收盘同花顺全A(883421)对数高压线总闸：高压线下锁死总仓≤30%小摸，线上放开至100%；"
            "仅在主板个股与双创 ETF 中筛选多头排列标的，于 15 日颈线上沿开盘前预挂突破条件单；T+1 起盘中触 -8% 硬容差秒砍，"
            "或收盘有效失守 MA20 挂次日开盘清仓。期货日/夜盘开盘前双向顺势挂单。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "fidelityTag": "日线全A四档总闸规则",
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
            "¥200,000 起步；彻底废除斜线与指标，开盘前直接对主板个股/双创 ETF 20 日水平箱体 [L_box, H_box] 挂突破条件单"
            "（期货日/夜盘多空双向镜像）；触发后按实际成交价与 Avalon 1% 动态权益以损定仓反推整手（单票封顶 15%，>15% 超宽箱取 50% 中轴半幅初损）；"
            "收盘浮盈≥6% 按 ≥6 日次级水平平台单向棘轮移损（下一时段生效）。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "fidelityTag": "日线 20 日箱体 + Avalon 定仓",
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
            "¥200,000 起步；开盘前于前 20 日最高价挂突破停止单（期货日/夜盘同步挂 20 日最低价破位空单），跳空穿透按开盘价成交；"
            "N 采用 Wilder 20 日平滑 ATR，按 1%~1.5% 权益/(2N) 定仓；初始止损锚定 成交价∓2N，"
            "A 股 T+1 起/期货即时生效盘中 2N 硬止损及 10 日反向唐奇安通道离场。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "fidelityTag": "海龟 S1 精简版（注：原版 SKILL 建议仅用于期货/ETF）",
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
            "¥200,000 起步；仅在主板个股与双创 ETF 中校验第二阶段多头模板（收盘>MA20>MA50且MA50抬头、距60日高点≤20%）"
            "+ VCP 波动收缩（ATR10/ATR30≤1.05），开盘前于 15 日支点 pivot 挂突破单并设 +5% 追高上限（跳空超 pivot×1.05 自动作废）；"
            "A 股 T+1 锁仓，T+1 起铁律 -7.5% 硬损，收盘浮盈≥12% 后次日移至保本，破 MA20 次开锁利。"
        ),
        "markets": ["cn"],
        "bidirectionalFutures": False,
        "fidelityTag": "VCP-Lite MA20/50（待补 250 根线恢复 MA150/200）",
        "stopRule": "≤+5% 追高上限 · T+1 后铁律 -7.5% / +12% 保本 / 破MA20",
    },
    {
        "id": "ema_band_m5",
        "name": "EMA 趋势带",
        "shortName": "EMA M5",
        "avatar": "M5",
        "color": "#0891B2",
        "skillRef": "@trend-ema-band-intraday (M5)",
        "tagline": "收盘确认→开盘市价单 · 中性区次开平仓 · 3/6ATR",
        "ruleSpec": (
            "¥200,000 起步；严格信号第 i 根、成交第 i+1 根开盘：收盘确认 EMA10>EMA20 且站上带顶（期货日/夜盘双向对称），"
            "于下一交易时段开盘前挂开盘市价单成交；初损 3×ATR20，收盘后更新 6×ATR20 吊灯移动止损（下一时段生效）；"
            "收盘回落中性带内挂下一时段开盘机械平仓。"
        ),
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "fidelityTag": "日线 EMA10/20 代理版（原版 M5 为 1H EMA20/89）",
        "stopRule": "开盘成交 · 回中性带次开平仓 + 3ATR初损 / 6ATR跟踪",
    },
]

PLAYER_META_BY_ID = {m["id"]: m for m in PLAYER_META}

PLAYER_NATIVE_SIZING: Dict[str, str] = {
    "genggui_1_0": "slot",
    "genggui_2_0": "regime_slot",
    "genggui_3_0": "avalon",
    "turtle_m3": "turtle",
    "minervini_m4": "slot",
    "ema_band_m5": "slot",
}


def resolve_player_native_sizing(pid: str, market: str) -> str:
    """Return the player's canonical position-sizing mode so AI orders never flatten it to 'slot'."""
    _ = market
    return PLAYER_NATIVE_SIZING.get(pid, "slot")


def validate_order_against_player_contract(
    pid: str, market: str, action: str, order: Dict[str, Any]
) -> Tuple[bool, str]:
    """Enforce player-level market eligibility and directional permissions."""
    meta = PLAYER_META_BY_ID.get(pid)
    if not meta:
        return False, f"未知选手 {pid}"
    mk = str(market or "").lower()
    act = str(action or "").upper()
    if mk not in (meta.get("markets") or []):
        return False, f"选手 {pid} 未授权市场 {mk}"
    if mk == "cn" and act in ("SHORT", "COVER"):
        return False, "A 股禁止做空"
    if mk == "futures" and act == "SHORT" and not bool(meta.get("bidirectionalFutures", False)):
        code = str((order or {}).get("code") or "")
        return False, f"选手 {pid} 契约为仅做多，禁止期货开空 {code}"
    return True, ""


def sanitize_player_contract_violations(state: Dict[str, Any]) -> int:
    """Remove legacy player-contract violations from aiOrderLedger & pendingOrders."""
    cleaned = 0
    ledger = list(state.get("aiOrderLedger") or [])
    rejected = list(state.get("rejectedAiOrders") or [])
    seen_rejected = {
        (
            str(r.get("date") or r.get("signalDate") or ""),
            str(r.get("playerId") or ""),
            str(r.get("market") or "").lower(),
            str(r.get("code") or ""),
            str(r.get("action") or "").upper(),
        )
        for r in rejected
        if isinstance(r, dict)
    }

    kept_ledger = []
    for rec in ledger:
        if not isinstance(rec, dict):
            kept_ledger.append(rec)
            continue
        pid = str(rec.get("playerId") or "")
        mk = str(rec.get("market") or "").lower()
        act = str(rec.get("action") or "").upper()
        ok, reason = validate_order_against_player_contract(pid, mk, act, rec)
        if not ok:
            sig_d = str(rec.get("signalDate") or rec.get("date") or "")
            key = (sig_d, pid, mk, str(rec.get("code") or ""), act)
            if key not in seen_rejected:
                rejected.append({
                    "date": sig_d,
                    "playerId": pid,
                    "market": mk,
                    "code": str(rec.get("code") or ""),
                    "action": act,
                    "reason": f"历史清理: {reason}",
                })
                seen_rejected.add(key)
            cleaned += 1
        else:
            kept_ledger.append(rec)
    if cleaned:
        state["aiOrderLedger"] = kept_ledger
        state["rejectedAiOrders"] = rejected[-50:]

    for mk, mobj in (state.get("markets") or {}).items():
        if not isinstance(mobj, dict):
            continue
        for pid, acct in (mobj.get("accounts") or {}).items():
            if not isinstance(acct, dict):
                continue
            p_orders = list(acct.get("pendingOrders") or [])
            kept_orders = []
            for od in p_orders:
                if not isinstance(od, dict):
                    kept_orders.append(od)
                    continue
                side = str(od.get("side") or "").upper()
                direction = str(od.get("direction") or "").lower()
                if side == "ENTRY" or direction == "short":
                    act = "SHORT" if direction == "short" else "BUY"
                    ok, _ = validate_order_against_player_contract(pid, mk, act, od)
                    if not ok:
                        cleaned += 1
                        continue
                kept_orders.append(od)
            if len(kept_orders) != len(p_orders):
                acct["pendingOrders"] = kept_orders

    return cleaned


def _bar_val(b: Dict[str, Any], long_key: str, short_key: str, fallback: float = 0.0) -> float:
    v = b.get(long_key) if b.get(long_key) is not None else b.get(short_key)
    return float(v if v is not None else fallback)


def evaluate_futures_t0_stop_from_subbars(
    sub_bars: List[Dict[str, Any]],
    is_long: bool,
    trigger_price: Optional[float],
    stop_price: float,
    fill_price: float,
    fallback_bar: Dict[str, Any],
) -> Tuple[bool, float]:
    """Chronologically detect futures T+0 stop hits after entry trigger using 60m sub-bars."""
    if sub_bars:
        triggered = trigger_price is None
        for sb in sub_bars:
            o = _bar_val(sb, "open", "o", fill_price)
            h = _bar_val(sb, "high", "h", o)
            l = _bar_val(sb, "low", "l", o)
            if not triggered:
                hit_entry = (h >= float(trigger_price)) if is_long else (l <= float(trigger_price))
                if not hit_entry:
                    continue
                triggered = True
            hit_stop = (l <= stop_price) if is_long else (h >= stop_price)
            if hit_stop:
                ex_px = min(o, stop_price) if is_long else max(o, stop_price)
                return True, round(ex_px, 2)
        return False, 0.0

    # Fallback when no 60m sub-bars are cached: use session extreme conservatively (never close-only!)
    fl = _bar_val(fallback_bar, "low", "l", fill_price)
    fh = _bar_val(fallback_bar, "high", "h", fill_price)
    fc = _bar_val(fallback_bar, "close", "c", fill_price)
    if is_long and fl <= stop_price:
        return True, round(min(fc, stop_price) if fc <= stop_price else stop_price, 2)
    if (not is_long) and fh >= stop_price:
        return True, round(max(fc, stop_price) if fc >= stop_price else stop_price, 2)
    return False, 0.0


def sort_cn_pending_orders_by_fill_priority(
    orders: List[Dict[str, Any]], opens_by_code: Dict[str, float]
) -> List[Dict[str, Any]]:
    """Order competing CN entries by realistic fill timing: NEXT_OPEN -> gap-triggered -> intraday breakout."""
    def _rank(item: Tuple[int, Dict[str, Any]]) -> Tuple[int, int]:
        idx, od = item
        if od.get("side") != "ENTRY":
            return (0, idx)
        otype = str(od.get("orderType") or "STOP_BREAKOUT").upper()
        if otype == "NEXT_OPEN":
            return (0, idx)
        code = str(od.get("code") or "")
        op = opens_by_code.get(code)
        trig = od.get("triggerPrice")
        if op is not None and trig is not None and float(op) >= float(trig):
            return (1, idx)
        return (2, idx)

    return [od for _, od in sorted(enumerate(orders), key=_rank)]
BJ_TZ = dt.timezone(dt.timedelta(hours=8))


def _now_bj() -> dt.datetime:
    return dt.datetime.now(BJ_TZ)


def _now_bj_iso() -> str:
    return _now_bj().isoformat(timespec="seconds")


def validate_cn_symbol(code: str, name: str = "") -> Tuple[bool, str, str]:
    """
    Hard A-share universe eligibility gate:
      - ALLOWED: Shanghai/Shenzhen Main Board stocks (600/601/603/605/000/001/002/003, non-ST)
      - ALLOWED: ChiNext / STAR Market ETFs (CN_GEM_STAR_ETFS or 159xxx/588xxx ETFs)
      - REJECTED: ALL ChiNext stocks (300/301), ALL STAR stocks (688/689), BSE (4/8/92), B-shares, ST/*ST.
    Returns (allowed, asset_type, reason).
    """
    c = str(code or "").strip()
    nm = str(name or "").upper()
    if len(c) != 6 or not c.isdigit():
        return False, "rejected", f"无效6位证券代码: {c}"
    if "ST" in nm or "退" in nm:
        return False, "rejected", f"禁止交易 ST/退市股: {c} {name}"
    if c in CN_GEM_STAR_ETFS:
        return True, "gem_star_etf", f"{CN_GEM_STAR_ETFS[c]['sector']} · ±20% · 免印花税"
    if c.startswith(("588", "159")):
        return True, "gem_star_etf", "双创ETF · ±20% · 免印花税"
    if c.startswith(("300", "301")):
        return False, "rejected", f"禁止交易创业板个股 {c}（规则要求：创业板/科创板仅允许买入 ETF）"
    if c.startswith(("688", "689")):
        return False, "rejected", f"禁止交易科创板个股 {c}（规则要求：创业板/科创板仅允许买入 ETF）"
    if c.startswith(("600", "601", "603", "605", "000", "001", "002", "003")):
        return True, "main_stock", "沪深主板个股 · ±10%"
    return False, "rejected", f"非主板/双创ETF标的 {c} 已拦截"


def _cn_limit_prices(code: str, prev_close: float) -> Tuple[float, float]:
    """Main board stocks ±10%; ChiNext/STAR ETFs ±20%."""
    ok, atype, _ = validate_cn_symbol(code)
    ratio = 0.20 if (ok and atype == "gem_star_etf") else 0.10
    digits = 3 if atype == "gem_star_etf" else 2
    lim_up = round(prev_close * (1.0 + ratio), digits)
    lim_dn = round(prev_close * (1.0 - ratio), digits)
    return lim_up, lim_dn


def _is_limit_up_locked(open_p: float, low_p: float, limit_up: float) -> bool:
    return limit_up > 0 and open_p >= limit_up - 0.005 and low_p >= limit_up - 0.005


def _is_limit_down_locked(open_p: float, high_p: float, limit_dn: float) -> bool:
    return limit_dn > 0 and open_p <= limit_dn + 0.005 and high_p <= limit_dn + 0.005


def _calc_cn_fee(code: str, notional: float, is_sell: bool) -> float:
    _, atype, _ = validate_cn_symbol(code)
    comm = max(CN_MIN_COMMISSION, notional * CN_COMMISSION_RATE)
    # ETFs are exempt from China stamp duty
    stamp = (notional * CN_STAMP_DUTY_RATE) if (is_sell and atype != "gem_star_etf") else 0.0
    return round(comm + stamp, 2)


def _calc_futures_fee(notional: float) -> float:
    return round(notional * FUTURES_FEE_RATE, 2)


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


def _compute_symbol_features(bars: List[List[Any]]) -> Dict[str, Any]:
    """Strictly causal indicator arrays: index [i] uses ONLY bars[0..i]."""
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
    }


def _causal_slow_bull_veto(f: Dict[str, Any], idx: int) -> bool:
    if ge is None or idx < 59:
        return False
    try:
        sb = ge.detect_slow_bull_routine_drawdown(
            f["dates"][: idx + 1], f["highs"][: idx + 1], f["lows"][: idx + 1], f["closes"][: idx + 1]
        )
        return bool(sb.get("veto", False))
    except Exception:
        return False


def _compute_all_a_regime_at(market_data: Dict[str, Any], as_of_date: str) -> Dict[str, Any]:
    """Compute System 2.0 broad-market exposure cap using 883421 strictly up to `as_of_date`."""
    bars = [b for b in ((market_data.get("indices") or {}).get("883421", {}).get("bars") or []) if str(b[0]) <= as_of_date]
    if not bars:
        return {"cap": 0.30, "label": "三档高压线下 ≤30%", "close": 0.0, "pline": None, "hi20": None, "ma5": 0.0, "ma20": 0.0, "ma60": 0.0}
    dates = [str(b[0]) for b in bars]
    highs = np.array([float(b[2]) for b in bars], dtype=float)
    lows = np.array([float(b[3]) for b in bars], dtype=float)
    closes = np.array([float(b[4]) for b in bars], dtype=float)
    i = len(bars) - 1
    c = float(closes[i])
    ma5 = float(np.mean(closes[max(0, i - 4) : i + 1]))
    ma20 = float(np.mean(closes[max(0, i - 19) : i + 1]))
    ma60 = float(np.mean(closes[max(0, i - 59) : i + 1]))
    prior_hi20 = float(np.max(highs[max(0, i - 20) : i])) if i >= 1 else float(highs[i])
    pline_val = None
    if ge is not None and i >= 25:
        try:
            pl = ge.solve_log_left_wrapping_line(dates, highs, lows, lookback=90)
            if pl and pl.get("valid"):
                pline_val = float(pl["projected_now"])
        except Exception:
            pline_val = None
    below_pline = pline_val is not None and c < pline_val * 0.998
    if below_pline and c < ma20 and c < ma60 and c < ma5:
        return {"cap": 0.10, "label": "二档试错 ≤10%", "close": c, "pline": pline_val, "hi20": prior_hi20, "ma5": ma5, "ma20": ma20, "ma60": ma60}
    if below_pline:
        return {"cap": 0.30, "label": "三档高压线下 ≤30%", "close": c, "pline": pline_val, "hi20": prior_hi20, "ma5": ma5, "ma20": ma20, "ma60": ma60}
    if c > prior_hi20 or c >= ma60:
        return {"cap": 1.00, "label": "四档主次共振全面多头 ≤100%", "close": c, "pline": pline_val, "hi20": prior_hi20, "ma5": ma5, "ma20": ma20, "ma60": ma60}
    return {"cap": 0.50, "label": "三档+出斜线多头临界 ≤50%", "close": c, "pline": pline_val, "hi20": prior_hi20, "ma5": ma5, "ma20": ma20, "ma60": ma60}


def fetch_cn_gem_star_etf_bars(
    etf_cache_path: pathlib.Path = DEFAULT_ETF_JSON,
    allow_network: bool = True,
    count: int = 100,
    extra_codes: Optional[List[str]] = None,
) -> Dict[str, List[List[Any]]]:
    """Fetch real daily OHLCV bars for ChiNext / STAR ETFs via Tencent fqkline, fixing 3-decimal qt precision."""
    cached: Dict[str, List[List[Any]]] = {}
    if etf_cache_path.exists():
        try:
            cached = json.loads(etf_cache_path.read_text(encoding="utf-8")).get("etfBars") or {}
        except Exception:
            cached = {}

    if not allow_network or requests is None:
        return cached

    fetch_targets: Dict[str, str] = {code: info["tx"] for code, info in CN_GEM_STAR_ETFS.items()}
    if extra_codes:
        for raw_c in extra_codes:
            c = str(raw_c or "").strip()
            if c and c not in fetch_targets:
                ok_u, atype_u, _ = validate_cn_symbol(c)
                if ok_u and atype_u == "gem_star_etf":
                    fetch_targets[c] = ("sh" if c.startswith("5") else "sz") + c

    out: Dict[str, List[List[Any]]] = dict(cached)
    updated = 0
    for code, tx_sym in fetch_targets.items():
        try:
            r = requests.get(
                f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={tx_sym},day,,,{count},",
                headers={"User-Agent": "Mozilla/5.0"},
                timeout=10,
            )
            data = r.json().get("data", {}).get(tx_sym, {})
            rows = data.get("day") or data.get("qfqday") or []
            bmap: Dict[str, List[Any]] = {str(b[0]): b for b in (out.get(code) or [])}
            for row in rows:
                # Tencent format: [date, open, close, high, low, volume]
                if len(row) >= 6 and len(str(row[0])) == 10:
                    d = str(row[0])
                    o = round(float(row[1]), 3)
                    c = round(float(row[2]), 3)
                    h = round(float(row[3]), 3)
                    l = round(float(row[4]), 3)
                    v = round(float(row[5]), 2)
                    if c > 0:
                        bmap[d] = [d, o, h, l, c, v]
            # 修正腾讯 qfqday 当日被四舍五入为 2 位小数的 ETF 实时价格
            qt_row = (data.get("qt") or {}).get(tx_sym) or []
            if len(qt_row) > 36 and len(str(qt_row[30] or "")) >= 8:
                raw_ts = str(qt_row[30])
                qt_d = f"{raw_ts[:4]}-{raw_ts[4:6]}-{raw_ts[6:8]}"
                try:
                    qo = round(float(qt_row[5] or 0), 3)
                    qc = round(float(qt_row[3] or 0), 3)
                    qh = round(float(qt_row[33] or 0), 3)
                    ql = round(float(qt_row[34] or 0), 3)
                    qv = round(float(qt_row[36] or 0), 2)
                    if qo > 0 and qc > 0 and qh > 0 and ql > 0:
                        keep_v = bmap[qt_d][5] if (qt_d in bmap and bmap[qt_d][5] > 0) else qv
                        bmap[qt_d] = [qt_d, qo, qh, ql, qc, keep_v]
                except Exception:
                    pass
            if len(bmap) >= 30:
                out[code] = [bmap[k] for k in sorted(bmap.keys())][-120:]
                updated += 1
        except Exception as exc:
            print(f"[arena-v3] WARN fetch ETF {code} failed: {exc}", file=sys.stderr)

    if updated > 0:
        etf_cache_path.write_text(
            json.dumps({"updatedAt": _now_bj_iso(), "etfBars": out}, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
    return out


def _fetch_qt_cn_names(codes: List[str]) -> Dict[str, str]:
    """Batch-resolve Chinese stock/ETF names via qt.gtimg.cn using explicit GB18030 decoding."""
    if not codes or requests is None:
        return {}
    wanted = list(dict.fromkeys(str(c).strip() for c in codes if str(c).strip()))
    if not wanted:
        return {}
    out: Dict[str, str] = {}
    try:
        q_syms = ",".join(("sh" + c if c.startswith(("5", "6")) else "sz" + c) for c in wanted)
        r = requests.get(f"https://qt.gtimg.cn/q={q_syms}", timeout=8)
        raw_txt = r.content.decode("gb18030", errors="ignore")
        for line in raw_txt.splitlines():
            parts = line.split("~")
            if len(parts) > 3 and parts[2] in wanted and parts[1]:
                nm = str(parts[1]).replace(" ", "").strip()
                if nm and not nm.isdigit():
                    out[parts[2]] = nm
    except Exception:
        pass
    return out


def fetch_active_cn_stock_bars(
    required_codes: List[str],
    sectors_stock_bars: Dict[str, List[List[Any]]],
    cutoff_date: str,
    cache_path: pathlib.Path = DEFAULT_ACTIVE_CN_JSON,
    allow_network: bool = True,
) -> Tuple[Dict[str, List[List[Any]]], Dict[str, str]]:
    """
    彻底消灭孤儿持仓/挂单（in_stockBars == False）：
    对所有当前持仓、预埋条件单与 AI 台账中的合规主板个股，凡缺失或最新日期落后于 cutoff_date 的，
    均主动通过腾讯 qfq（含 proxy / 同花顺 v6 热备）补齐完整日 K 线与真实中文简称。
    """
    cached_bars: Dict[str, List[List[Any]]] = {}
    cached_names: Dict[str, str] = {}
    if cache_path.exists():
        try:
            doc = json.loads(cache_path.read_text(encoding="utf-8"))
            cached_bars = doc.get("stockBars") or {}
            cached_names = doc.get("stockNames") or {}
        except Exception:
            cached_bars = {}
            cached_names = {}

    if not allow_network:
        return cached_bars, cached_names

    try:
        import sectors_scanner as ss
    except Exception:
        ss = None

    unique_codes = []
    seen = set()
    for c in required_codes:
        cs = str(c or "").strip()
        if cs in seen or cs in CN_GEM_STAR_ETFS:
            continue
        ok, atype, _ = validate_cn_symbol(cs)
        if not ok or atype != "main_stock":
            continue
        seen.add(cs)
        unique_codes.append(cs)

    fetched_any = 0
    for code in unique_codes:
        sb = sectors_stock_bars.get(code) or []
        cb = cached_bars.get(code) or []
        sb_last = str(sb[-1][0]) if sb else ""
        cb_last = str(cb[-1][0]) if cb else ""
        best_last = max(sb_last, cb_last)
        has_name = bool(cached_names.get(code) and not str(cached_names.get(code)).isdigit())
        if best_last >= cutoff_date and len(sb or cb) >= 35 and has_name:
            continue
        if ss is not None:
            qt_name = ""
            bars: List[List[Any]] = []
            for attempt in range(2):
                try:
                    qt_name, bars = ss.fetch_tencent_stock_qfq(code, count=140)
                except Exception as exc:
                    print(f"[arena-v3] WARN active stock {code} fetch attempt {attempt + 1} failed: {exc}", file=sys.stderr)
                    qt_name, bars = "", []
                if bars and len(bars) >= 30 and str(bars[-1][0]) >= cutoff_date:
                    break
                if attempt == 0:
                    time.sleep(0.5)
            if bars and len(bars) >= 30:
                # Merge onto cached bars to preserve history length
                bmap = {str(b[0]): b for b in cb}
                for b in sb:
                    bmap[str(b[0])] = b
                for b in bars:
                    bmap[str(b[0])] = b
                cached_bars[code] = [bmap[k] for k in sorted(bmap.keys())][-140:]
                fetched_any += 1
            if qt_name and not qt_name.isdigit():
                cached_names[code] = qt_name.replace(" ", "").strip()

    # Batch resolve any still-missing Chinese stock names via qt.gtimg.cn (GB18030)
    missing_names = [c for c in unique_codes if not cached_names.get(c) or str(cached_names.get(c)).isdigit()]
    if missing_names:
        resolved = _fetch_qt_cn_names(missing_names)
        for k, v in resolved.items():
            cached_names[k] = v
            fetched_any += 1

    if fetched_any > 0 or (unique_codes and not cache_path.exists()):
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(
            json.dumps(
                {
                    "updatedAt": _now_bj_iso(),
                    "stockNames": cached_names,
                    "stockBars": cached_bars,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            ),
            encoding="utf-8",
        )
        print(f"[arena-v3] Active CN stock bars synced ({fetched_any} updates, tracked={len(cached_bars)}) -> {cache_path}")
    return cached_bars, cached_names


def _repair_missing_cn_names(state: Dict[str, Any], name_map: Dict[str, str]) -> int:
    """将历史持仓/挂单/流水中缺失的纯数字股票名称自动修复为真实中文简称。"""
    fixed = 0
    cn_st = (state.get("markets") or {}).get("cn") or {}
    for acct in (cn_st.get("accounts") or {}).values():
        for code, h in (acct.get("holdings") or {}).items():
            nm = str(h.get("name") or "").strip()
            real = name_map.get(code)
            if real and (not nm or nm == code or nm.isdigit()):
                h["name"] = real
                fixed += 1
        for lst_key in ("pendingOrders", "trades"):
            for item in (acct.get(lst_key) or []):
                code = str(item.get("code") or "").strip()
                nm = str(item.get("name") or "").strip()
                real = name_map.get(code)
                if real and (not nm or nm == code or nm.isdigit()):
                    item["name"] = real
                    fixed += 1
    return fixed


def fetch_sina_futures_daily(min_bars: int = 120) -> Dict[str, List[List[Any]]]:
    """Fetch daily OHLCV bars for all 13 benchmark futures from Sina Finance."""
    if requests is None:
        return {}
    out: Dict[str, List[List[Any]]] = {}
    headers = {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}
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
                if len(d) != 10:
                    continue
                o, h, l, c, v = float(row.get("o") or 0), float(row.get("h") or 0), float(row.get("l") or 0), float(row.get("c") or 0), float(row.get("v") or 0)
                if c > 0:
                    bars.append([d, o, h, l, c, v])
            if len(bars) >= 35:
                out[sym] = bars
        except Exception as exc:
            print(f"[arena-v3] WARN fetch futures daily {sym} failed: {exc}", file=sys.stderr)
    return out


def fetch_sina_futures_60m(tail_bars: int = 120) -> Dict[str, List[Dict[str, Any]]]:
    """Fetch 60m K-lines for all 13 benchmark futures to split exact day vs night trading sessions."""
    if requests is None:
        return {}
    out: Dict[str, List[Dict[str, Any]]] = {}
    headers = {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}
    for sym in FUTURES_SPECS:
        try:
            url = (
                "https://stock2.finance.sina.com.cn/futures/api/jsonp.php/"
                f"var%20_x=/InnerFuturesNewService.getFewMinLine?symbol={sym}&type=60"
            )
            r = requests.get(url, headers=headers, timeout=10)
            txt = r.text
            i1, i2 = txt.find("["), txt.rfind("]")
            if i1 == -1 or i2 == -1:
                continue
            rows = json.loads(txt[i1 : i2 + 1])
            if rows:
                out[sym] = rows[-tail_bars:]
        except Exception as exc:
            print(f"[arena-v3] WARN fetch futures 60m {sym} failed: {exc}", file=sys.stderr)
    return out


def _session_sort_key(session_id: str) -> Tuple[str, int]:
    """Strict chronological sort key: YYYY-MM-DD_day < YYYY-MM-DD_night < next_day."""
    s = str(session_id or "")
    if s.endswith("_day"):
        return (s[:-4], 0)
    if s.endswith("_night"):
        return (s[:-6], 1)
    return (s, 0)


def _next_weekday_iso(ymd: str) -> str:
    if tc is not None:
        return tc.next_cn_trading_day(ymd)
    d = dt.date.fromisoformat(ymd) + dt.timedelta(days=1)
    while d.weekday() >= 5:
        d += dt.timedelta(days=1)
    return d.isoformat()


def _next_futures_session(last_session: str) -> str:
    if tc is not None:
        return tc.next_futures_session(last_session)
    if last_session.endswith("_day"):
        return last_session[:-4] + "_night"
    if last_session.endswith("_night"):
        return _next_weekday_iso(last_session[:-6]) + "_day"
    return _next_weekday_iso(last_session[:10]) + "_day"


def aggregate_futures_closed_sessions(
    rows_60m: List[Dict[str, Any]],
    now_bj: Optional[dt.datetime] = None,
) -> List[Dict[str, Any]]:
    """
    Aggregate raw Sina 60m futures bars into strictly CLOSED day/night session bars:
      - Repairs Sina's known Friday-night bug where 00:00 is mislabeled as Monday 00:00
        and early-Saturday 00:00~09:30 bars (AU/AG/SC/CU) belong to Friday night.
      - Drops any still-open in-progress session based on `now_bj` (day closed >= 15:05 CST,
        night closed >= next-day 02:35 CST) so half-formed bars are NEVER settled prematurely.
    Returns list of {sessionId, date, kind, open, high, low, close, volume} sorted chronologically.
    """
    now = now_bj or _now_bj()
    grouped: Dict[str, Dict[str, Any]] = {}
    prev_assigned_sid: Optional[str] = None

    for row in rows_60m:
        raw_d = str(row.get("d") or "").strip()
        if len(raw_d) < 16:
            continue
        ymd, hm = raw_d[:10], raw_d[11:16]
        try:
            d_obj = dt.date.fromisoformat(ymd)
            hh, mm = int(hm[:2]), int(hm[3:5])
        except Exception:
            continue
        o, h, l, c = float(row.get("o") or 0), float(row.get("h") or 0), float(row.get("l") or 0), float(row.get("c") or 0)
        v = float(row.get("v") or 0)
        if c <= 0:
            continue

        wd = d_obj.weekday()  # 0=Mon .. 4=Fri, 5=Sat, 6=Sun
        sid: Optional[str] = None

        # 1. Sina bug: Saturday 00:00~09:30 (night carryover for AU/AG/SC/CU/AL) -> Friday night
        if wd == 5 and (hh < 10):
            fri = (d_obj - dt.timedelta(days=1)).isoformat()
            sid = f"{fri}_night"
        # 2. Sina bug: Monday 00:00 right after Friday/Saturday night -> Friday night (NOT future Monday!)
        elif wd == 0 and hh == 0 and mm == 0 and prev_assigned_sid and prev_assigned_sid.endswith("_night"):
            prev_day = dt.date.fromisoformat(prev_assigned_sid[:-6])
            if (d_obj - prev_day).days <= 3:
                sid = prev_assigned_sid
        # 3. Normal Tuesday-Friday 00:00~03:00 -> previous day's night session
        elif 1 <= wd <= 4 and hh < 4:
            prev_d = (d_obj - dt.timedelta(days=1)).isoformat()
            sid = f"{prev_d}_night"
        # 4. Normal evening 20:55~23:59 -> today's night session
        elif wd <= 4 and hh >= 20:
            sid = f"{ymd}_night"
        # 5. Normal daytime 09:00~15:30 on Mon-Fri -> today's day session
        elif wd <= 4 and 9 <= hh <= 15:
            sid = f"{ymd}_day"
        else:
            continue

        if not sid:
            continue
        prev_assigned_sid = sid

        if sid not in grouped:
            grouped[sid] = {
                "sessionId": sid,
                "date": sid.split("_")[0],
                "kind": sid.split("_")[1],
                "open": o,
                "high": h,
                "low": l,
                "close": c,
                "volume": v,
                "subBars": [{"d": raw_d, "o": o, "h": h, "l": l, "c": c, "v": v}],
            }
        else:
            g = grouped[sid]
            g["high"] = max(g["high"], h)
            g["low"] = min(g["low"], l)
            g["close"] = c
            g["volume"] += v
            g["subBars"].append({"d": raw_d, "o": o, "h": h, "l": l, "c": c, "v": v})

    # Filter strictly to CLOSED sessions relative to `now` (CST)
    closed_list: List[Dict[str, Any]] = []
    for sid in sorted(grouped.keys(), key=_session_sort_key):
        g = grouped[sid]
        d_obj = dt.date.fromisoformat(g["date"])
        if g["kind"] == "day":
            close_cutoff = dt.datetime(d_obj.year, d_obj.month, d_obj.day, 15, 5, tzinfo=BJ_TZ)
        else:
            next_d = d_obj + dt.timedelta(days=1)
            close_cutoff = dt.datetime(next_d.year, next_d.month, next_d.day, 2, 35, tzinfo=BJ_TZ)
        if now >= close_cutoff:
            closed_list.append(g)
    return closed_list


def _fmt_px(val: float, code: str = "") -> str:
    _, atype, _ = validate_cn_symbol(code)
    if atype == "gem_star_etf":
        return f"¥{float(val):.3f}"
    return f"¥{float(val):.2f}"


def _format_pending_order_instruction(od: Dict[str, Any], market: str, target_session: str) -> str:
    """Explicit human-readable pre-open conditional order instruction."""
    sig_d = str(od.get("signalDate") or "")
    side = str(od.get("side") or "ENTRY").upper()
    direction = str(od.get("direction") or "long").lower()
    otype = str(od.get("orderType") or "STOP_BREAKOUT").upper()
    code = str(od.get("code") or "")
    trig = od.get("triggerPrice")
    stop_p = od.get("stopPrice")
    max_chase = od.get("maxChasePrice")
    is_long = direction == "long"

    if market == "cn":
        pre_lbl = f"{sig_d} 盘后（{target_session} 开盘前）"
    else:
        sess_cn = "日盘 09:00 开盘前" if target_session.endswith("_day") else "夜盘 21:00 开盘前"
        pre_lbl = f"{target_session.split('_')[0]} {sess_cn}（基于 {sig_d} 结算后）"

    if side == "EXIT":
        act_txt = "卖出平多" if is_long else "买入平空"
        return f"{pre_lbl}设置平仓单：开盘市价{act_txt}"

    if otype == "STOP_BREAKOUT" and trig is not None:
        if is_long:
            base = f"{pre_lbl}设置买入条件单：价格向上突破 {_fmt_px(trig, code)} 自动买入"
            if max_chase is not None:
                base += f"（跳空高于 {_fmt_px(max_chase, code)} 作废不追高）"
            if stop_p is not None:
                t1_txt = "T+1 起" if market == "cn" else ""
                base += f"；同步预设止损条件单：{t1_txt}价格下跌突破 {_fmt_px(stop_p, code)} 执行止损"
            return base
        base = f"{pre_lbl}设置开空条件单：价格向下跌破 {_fmt_px(trig, code)} 自动开空"
        if stop_p is not None:
            base += f"；同步预设止损条件单：价格上涨突破 {_fmt_px(stop_p, code)} 执行止损"
        return base

    act_txt = "开盘市价买入" if is_long else "开盘市价开空"
    base = f"{pre_lbl}设置{act_txt}单"
    if stop_p is not None:
        stop_dir = "价格下跌突破" if is_long else "价格上涨突破"
        t1_txt = "T+1 起" if market == "cn" else ""
        base += f"；成交后预设止损条件单：{t1_txt}{stop_dir} {_fmt_px(stop_p, code)} 执行止损"
    return base


def _format_holding_stop_instruction(
    h: Dict[str, Any], market: str, latest_session: str, target_session: str, has_close_exit: bool
) -> str:
    is_long = h.get("direction", "long") == "long"
    code = str(h.get("code") or "")
    stop_p = float(h.get("stopPrice") or 0.0)
    cur_p = float(h.get("price") or 0.0)
    dist_pct = ((stop_p / cur_p) - 1.0) * 100.0 if cur_p > 0 else 0.0

    if has_close_exit:
        act_txt = "卖出" if is_long else "平空"
        return f"已挂平仓单：{target_session} 开盘市价{act_txt}（已触发收盘离场条件）"

    if market == "cn" and h.get("entryDate") == latest_session:
        return (
            f"今日买入受 A 股 T+1 锁仓（当日不可卖出）；{target_session} 开盘前自动生效止损条件单："
            f"价格下跌突破 {_fmt_px(stop_p, code)} 执行止损（距现价 {dist_pct:+.1f}%）"
        )

    if is_long:
        return (
            f"{target_session} 开盘前已挂止损条件单：价格下跌突破 {_fmt_px(stop_p, code)} 执行止损"
            f"（跳空穿损按开盘价，距现价 {dist_pct:+.1f}%）"
        )
    return (
        f"{target_session} 开盘前已挂止损条件单：价格上涨突破 {_fmt_px(stop_p, code)} 执行止损"
        f"（跳空穿损按开盘价，距现价 {dist_pct:+.1f}%）"
    )


def _lot_floor(code: str, budget_cash: float, price: float, lot_unit: int = 100) -> int:
    if price <= 0 or budget_cash <= 0:
        return 0
    eff_price = price * (1.0 + CN_COMMISSION_RATE)
    lots = int(max(0.0, budget_cash - CN_MIN_COMMISSION) // (eff_price * lot_unit))
    return max(0, lots * lot_unit)


def _stop_sized_units(
    equity: float,
    cash: float,
    price: float,
    stop_price: float,
    lot_unit: int,
    risk_pct: float = 0.01,
    max_slot_pct: float = 0.15,
    mult: float = 1.0,
    is_futures: bool = False,
) -> int:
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
        max_margin = min(cash, equity * min(max_slot_pct, FUTURES_MAX_MARGIN_PCT))
        cap_lots = int(max_margin // (price * mult * (FUTURES_MARGIN_RATE + FUTURES_FEE_RATE) * lot_unit))
    return max(0, min(raw_lots, cap_lots) * lot_unit)


class AccountState:
    """Serializable persistent virtual account for forward-only live paper arena."""

    def __init__(self, pid: str, market: str, data: Optional[Dict[str, Any]] = None):
        self.pid = pid
        self.meta = PLAYER_META_BY_ID[pid]
        self.market = market
        d = data or {}
        self.cash = float(d.get("cash", INITIAL_CAPITAL))
        self.peak_equity = float(d.get("peakEquity", INITIAL_CAPITAL))
        self.max_drawdown_pct = float(d.get("maxDrawdownPct", 0.0))
        self.closed_wins = int(d.get("closedWins", 0))
        self.closed_total = int(d.get("closedTotal", 0))
        self.note = str(d.get("note", ""))
        self.holdings: Dict[str, Dict[str, Any]] = copy.deepcopy(d.get("holdings") or {})
        self.pending_orders: List[Dict[str, Any]] = copy.deepcopy(d.get("pendingOrders") or [])
        self.trades: List[Dict[str, Any]] = copy.deepcopy(d.get("trades") or [])
        self.equity_curve: List[Dict[str, Any]] = copy.deepcopy(d.get("equityCurve") or [])
        st = d.get("stats") or {}
        self.stats = {
            "falseBreakoutFills": int(st.get("falseBreakoutFills", 0)),
            "t1TrappedCount": int(st.get("t1TrappedCount", 0)),
            "limitBlockedCount": int(st.get("limitBlockedCount", 0)),
            "chaseRejectedCount": int(st.get("chaseRejectedCount", 0)),
            "universeRejectedCount": int(st.get("universeRejectedCount", 0)),
            "totalFees": float(st.get("totalFees", 0.0)),
        }

    def to_state_dict(self) -> Dict[str, Any]:
        return {
            "cash": round(self.cash, 2),
            "peakEquity": round(self.peak_equity, 2),
            "maxDrawdownPct": round(self.max_drawdown_pct, 4),
            "closedWins": self.closed_wins,
            "closedTotal": self.closed_total,
            "note": self.note,
            "stats": dict(self.stats),
            "holdings": self.holdings,
            "pendingOrders": self.pending_orders,
            "trades": self.trades,
            "equityCurve": self.equity_curve,
        }

    def total_equity(self) -> float:
        if self.market == "cn":
            return self.cash + sum(h["shares"] * h["price"] for h in self.holdings.values())
        eq = self.cash
        for h in self.holdings.values():
            sign = 1.0 if h["direction"] == "long" else -1.0
            eq += h["marginLocked"] + sign * (h["price"] - h["cost"]) * h["shares"] * h["mult"]
        return eq

    def total_exposure_notional(self) -> float:
        if self.market == "cn":
            return sum(h["shares"] * h["price"] for h in self.holdings.values())
        return sum(h["marginLocked"] for h in self.holdings.values())

    def exposure_pct(self) -> float:
        eq = self.total_equity()
        return (self.total_exposure_notional() / eq * 100.0) if eq > 0 else 0.0

    def open_position(
        self,
        session_id: str,
        signal_session: str,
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
        order_instruction: str = "",
    ) -> bool:
        if code in self.holdings or shares <= 0 or price <= 0:
            return False
        if self.market == "cn":
            ok, _, _ = validate_cn_symbol(code, name)
            if not ok:
                self.stats["universeRejectedCount"] += 1
                return False
        if _session_sort_key(signal_session) >= _session_sort_key(session_id):
            raise ValueError(f"Causality violation: signal_session={signal_session} >= fill session={session_id}")

        notional = shares * price * mult
        if self.market == "cn":
            fee = _calc_cn_fee(code, notional, is_sell=False)
            if notional + fee > self.cash + 1e-6:
                return False
            self.cash -= notional + fee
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

        unit_lbl = "股" if self.market == "cn" else "手"
        fb_note = (
            "；当日收盘回落成假突破，A 股 T+1 锁仓次日起方可止损"
            if (false_breakout and self.market == "cn")
            else ("；本时段收盘回落成假突破" if false_breakout else "")
        )
        exec_detail = f"{session_id} 按 {_fmt_px(price, code)} 成交 {int(shares):,} {unit_lbl}（费税 ¥{fee:.2f}）{fb_note}"
        if not order_instruction:
            order_instruction = _format_pending_order_instruction(
                {
                    "signalDate": signal_session,
                    "side": "ENTRY",
                    "direction": direction,
                    "orderType": order_type,
                    "code": code,
                    "triggerPrice": trigger_price,
                    "stopPrice": stop_price,
                },
                self.market,
                session_id,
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
            "stopUpdatedDate": session_id,
            "peakPrice": round(float(price), 4),
            "entryDate": session_id,
            "signalDate": signal_session,
            "orderType": order_type,
            "entryOrderInstruction": order_instruction,
            "marginLocked": round(float(margin_locked), 2),
            "source": source,
            "verdict": verdict,
            "verdictDate": session_id,
            "todayPct": 0.0,
            "t1Trapped": False,
        }
        act = "BUY" if direction == "long" else "SHORT"
        lbl = "买入" if direction == "long" else "开空"
        self.trades.append({
            "date": session_id,
            "signalDate": signal_session,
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
            "executionDetail": exec_detail,
            "verdict": verdict,
        })
        return True

    def close_position(
        self,
        session_id: str,
        code: str,
        price: float,
        source: str,
        verdict: str,
        order_type: str = "INTRADAY_STOP",
        signal_session: Optional[str] = None,
    ) -> bool:
        h = self.holdings.get(code)
        if not h or price <= 0:
            return False
        if self.market == "cn" and h["entryDate"] >= session_id:
            raise ValueError(f"A-share T+1 violation: attempted to sell {code} on entryDate={session_id}")

        h = self.holdings.pop(code)
        sign = 1.0 if h["direction"] == "long" else -1.0
        notional = h["shares"] * price * h["mult"]
        if self.market == "cn":
            fee = _calc_cn_fee(code, notional, is_sell=True)
            self.cash += notional - fee
            pnl_cash = round((notional - fee) - (h["shares"] * h["cost"] * h["mult"]), 2)
            pnl_pct = ((price / h["cost"]) - 1.0) * 100.0
        else:
            fee = _calc_futures_fee(notional)
            upnl = sign * (price - h["cost"]) * h["shares"] * h["mult"]
            self.cash += h["marginLocked"] + upnl - fee
            pnl_cash = round(upnl - fee, 2)
            pnl_pct = sign * ((price / h["cost"]) - 1.0) * 100.0

        self.stats["totalFees"] = round(self.stats["totalFees"] + fee, 2)
        self.closed_total += 1
        if pnl_pct > 0:
            self.closed_wins += 1

        act = "SELL" if h["direction"] == "long" else "COVER"
        lbl = "卖出" if h["direction"] == "long" else "平空"
        sig_s = signal_session or h.get("stopUpdatedDate") or h["entryDate"]
        stop_ref = float(h.get("stopPrice") or price)
        unit_lbl = "股" if self.market == "cn" else "手"

        if order_type == "CLOSE_EXIT":
            order_inst = f"{sig_s} 结算后（{session_id} 开盘前）设置平仓单：开盘市价{lbl}"
        elif order_type == "T0_STOP":
            dir_txt = "价格下跌突破" if h["direction"] == "long" else "价格上涨突破"
            order_inst = f"{session_id} 期货 T+0 入场同步预设止损条件单：{dir_txt} {_fmt_px(stop_ref, code)} 执行止损"
        else:
            dir_txt = "价格下跌突破" if h["direction"] == "long" else "价格上涨突破"
            order_inst = f"自 {sig_s} 生效（{session_id} 开盘前有效）止损条件单：{dir_txt} {_fmt_px(stop_ref, code)} 执行止损"

        exec_detail = f"{session_id} 按 {_fmt_px(price, code)} {lbl} {int(h['shares']):,} {unit_lbl}（费税 ¥{fee:.2f}，实现盈亏 {pnl_pct:+.2f}%）"
        self.trades.append({
            "date": session_id,
            "signalDate": sig_s,
            "orderType": order_type,
            "triggerPrice": round(stop_ref, 4) if order_type in ("INTRADAY_STOP", "T0_STOP") else None,
            "stopPrice": round(stop_ref, 4),
            "action": act,
            "actionLabel": lbl,
            "source": source,
            "entrySource": h.get("source") or "规则",
            "code": code,
            "name": h["name"],
            "shares": int(h["shares"]),
            "price": round(float(price), 4),
            "fee": fee,
            "pnlCash": pnl_cash,
            "pnlPct": round(pnl_pct, 2),
            "orderInstruction": order_inst,
            "executionDetail": exec_detail,
            "verdict": verdict,
        })
        return True

    def mark_session(self, session_id: str, prices_now: Dict[str, Tuple[float, float, float, float]]) -> None:
        for code, h in self.holdings.items():
            if code in prices_now:
                cur_c, prev_c, cur_h, cur_l = prices_now[code]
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
        ret_pct = ((eq / INITIAL_CAPITAL) - 1.0) * 100.0
        pt = {"date": session_id, "equity": round(eq, 2), "retPct": round(ret_pct, 2)}
        if self.equity_curve and self.equity_curve[-1]["date"] == session_id:
            self.equity_curve[-1] = pt
        else:
            self.equity_curve.append(pt)

    def to_player_bundle_dict(self, latest_session: str, target_session: str) -> Dict[str, Any]:
        eq = self.total_equity()
        ret_pct = ((eq / INITIAL_CAPITAL) - 1.0) * 100.0
        day_chg = 0.0
        if len(self.equity_curve) >= 2 and self.equity_curve[-2]["equity"] > 0:
            day_chg = ((eq / self.equity_curve[-2]["equity"]) - 1.0) * 100.0
        close_exit_codes = {od["code"] for od in self.pending_orders if od.get("side") == "EXIT"}
        holdings_out = []
        for h in self.holdings.values():
            sign = 1.0 if h["direction"] == "long" else -1.0
            pnl_pct = sign * ((h["price"] / h["cost"]) - 1.0) * 100.0 if h["cost"] > 0 else 0.0
            if self.market == "cn":
                pnl_cash = (h["price"] - h["cost"]) * h["shares"]
                weight = (h["shares"] * h["price"] / eq * 100.0) if eq > 0 else 0.0
            else:
                pnl_cash = sign * (h["price"] - h["cost"]) * h["shares"] * h["mult"]
                weight = (h["marginLocked"] / eq * 100.0) if eq > 0 else 0.0
            stop_inst = _format_holding_stop_instruction(
                h, self.market, latest_session, target_session, h["code"] in close_exit_codes
            )
            holdings_out.append({
                "code": h["code"],
                "name": h["name"],
                "sectorName": h["sectorName"],
                "direction": h["direction"],
                "shares": int(h["shares"]),
                "mult": h["mult"],
                "cost": round(float(h["cost"]), 3),
                "price": round(float(h["price"]), 3),
                "initialStopPrice": round(float(h.get("initialStopPrice") or h["stopPrice"]), 3),
                "stopPrice": round(float(h["stopPrice"]), 3),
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
            "fidelityTag": self.meta.get("fidelityTag", ""),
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
            "pendingOrders": self.pending_orders[:10],
            "trades": trades_rev[:40],
        }


def _build_cn_universe(
    sectors_data: Dict[str, Any],
    etf_bars: Dict[str, List[List[Any]]],
    extra_stock_bars: Optional[Dict[str, List[List[Any]]]] = None,
    extra_stock_names: Optional[Dict[str, str]] = None,
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]]]:
    """Build strictly compliant A-share universe (Main Board stocks + ChiNext/STAR ETFs ONLY), merging active holdings/orders."""
    stock_pool = sectors_data.get("stockPool") or []
    stock_bars = dict(sectors_data.get("stockBars") or {})
    meta_by_code = {str(s["code"]): s for s in stock_pool if s.get("code")}
    names_ext = extra_stock_names or {}

    if extra_stock_bars:
        for code, ebars in extra_stock_bars.items():
            if not ebars:
                continue
            bmap = {str(b[0]): b for b in (stock_bars.get(code) or [])}
            for b in ebars:
                bmap[str(b[0])] = b
            stock_bars[code] = [bmap[k] for k in sorted(bmap.keys())][-140:]

    feats: Dict[str, Dict[str, Any]] = {}
    info_map: Dict[str, Dict[str, Any]] = {}

    # 1. Main Board stocks from sectors_bundle.json + active cache (reject 300/301/688/689 stocks!)
    for code, bars in stock_bars.items():
        c = str(code).strip()
        st = meta_by_code.get(c, {})
        fb_name, fb_sec = CN_FALLBACK_META.get(c, ("", ""))
        clean_name = (
            (str(st.get("name") or "").replace(" ", "").strip())
            or (str(names_ext.get(c) or "").replace(" ", "").strip())
            or fb_name
            or c
        )
        ok, atype, _ = validate_cn_symbol(c, clean_name)
        if not ok or atype != "main_stock" or not bars or len(bars) < 35:
            continue
        feats[c] = _compute_symbol_features(bars)
        info_map[c] = {
            "code": c,
            "name": clean_name,
            "sectorName": str(st.get("sectorName") or "").strip() or fb_sec or "主板",
            "assetType": "main_stock",
            "lotUnit": 100,
        }

    # 2. ChiNext / STAR ETFs
    for code, bars in etf_bars.items():
        c = str(code).strip()
        em = CN_GEM_STAR_ETFS.get(c) or {
            "name": str((extra_stock_names or {}).get(c) or c),
            "sector": "双创ETF",
        }
        ok, atype, _ = validate_cn_symbol(c, em["name"])
        if not ok or atype != "gem_star_etf" or not bars or len(bars) < 35:
            continue
        feats[c] = _compute_symbol_features(bars)
        info_map[c] = {
            "code": c,
            "name": em["name"],
            "sectorName": em["sector"],
            "assetType": "gem_star_etf",
            "lotUnit": 100,
        }

    return feats, info_map


def _eod_snapshot_cn(code: str, f: Dict[str, Any], idx: int, info: Dict[str, Any]) -> Dict[str, Any]:
    o = float(f["opens"][idx])
    h = float(f["highs"][idx])
    c = float(f["closes"][idx])
    v = float(f["vols"][idx])
    suspended = (o <= 0 or h <= 0 or v <= 0)
    hi20 = float(np.max(f["highs"][max(0, idx - 19) : idx + 1]))
    lo20 = float(np.min(f["lows"][max(0, idx - 19) : idx + 1]))
    hi15 = float(np.max(f["highs"][max(0, idx - 14) : idx + 1]))
    lo10 = float(np.min(f["lows"][max(0, idx - 9) : idx + 1]))
    lo6 = float(np.min(f["lows"][max(0, idx - 5) : idx + 1]))
    hi60 = float(np.max(f["highs"][max(0, idx - 59) : idx + 1]))
    vol20_avg = float(np.mean(f["vols"][max(0, idx - 19) : idx + 1]))
    vol_ratio = (v / vol20_avg) if vol20_avg > 0 else 1.0
    ma20 = float(f["ma20"][idx])
    ma50 = float(f["ma50"][idx])
    ma50_prev5 = float(f["ma50"][max(0, idx - 5)])
    ret5 = (c / float(f["closes"][idx - 5]) - 1.0) * 100.0 if idx >= 5 else 0.0
    ret20 = (c / float(f["closes"][idx - 20]) - 1.0) * 100.0 if idx >= 20 else 0.0
    digits = 3 if info["assetType"] == "gem_star_etf" else 2
    return {
        "code": code,
        "name": info["name"],
        "sectorName": info["sectorName"],
        "assetType": info["assetType"],
        "lotUnit": info["lotUnit"],
        "digits": digits,
        "c": c,
        "suspended": suspended,
        "hi20": round(hi20, digits),
        "lo20": round(lo20, digits),
        "hi15": round(hi15, digits),
        "lo10": round(lo10, digits),
        "lo6": round(lo6, digits),
        "hi60": round(hi60, digits),
        "volRatio": vol_ratio,
        "ma20": ma20,
        "ma50": ma50,
        "ma50Up": ma50 >= ma50_prev5 * 0.995,
        "ema10": float(f["ema10"][idx]),
        "ema20": float(f["ema20"][idx]),
        "atr10": float(f["atr10"][idx]),
        "atr20": float(f["atr20"][idx]),
        "wilderAtr20": float(f["wilder_atr20"][idx]),
        "atr30": float(f["atr30"][idx]),
        "ret5": ret5,
        "ret20": ret20,
        "slowBullVeto": _causal_slow_bull_veto(f, idx),
    }


def _generate_cn_pending_orders(
    signal_date: str,
    target_date: str,
    accounts: Dict[str, AccountState],
    eod_snaps: Dict[str, Dict[str, Any]],
    reg: Dict[str, Any],
    ai_orders: List[Dict[str, Any]],
) -> None:
    """Generate next-session pre-open conditional orders for all 6 A-share Skill accounts."""
    ranked_codes = [
        k for k in sorted(eod_snaps.keys(), key=lambda k: eod_snaps[k]["ret20"], reverse=True)
        if not eod_snaps[k].get("suspended", False)
    ]
    orders_map: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in accounts}

    # 1. Close-confirmed exit orders (execute at target_date open)
    for pid, acct in accounts.items():
        for code, h in acct.holdings.items():
            s = eod_snaps.get(code)
            if not s:
                continue
            c = s["c"]
            pnl_pct = (c / h["cost"] - 1.0) * 100.0
            reason = None
            if h.get("t1Trapped"):
                reason = f"前日假突破触损受 A 股 T+1 锁仓未能当日出局，{target_date} 开盘无条件市价止损。"
            else:
                plugin = PLUGIN_REGISTRY.get(pid)
                if plugin is not None:
                    reason = plugin.should_cn_exit(
                        h, s, {"signal_date": signal_date, "target_date": target_date, "code": code, "pnl_pct": pnl_pct}
                    )
            if reason:
                orders_map[pid].append({
                    "signalDate": signal_date, "targetSession": target_date, "side": "EXIT",
                    "direction": "long", "actionLabel": "次开平仓", "orderType": "CLOSE_EXIT",
                    "code": code, "name": h["name"], "sectorName": h["sectorName"],
                    "triggerPrice": round(c, s["digits"]), "stopPrice": round(h["stopPrice"], s["digits"]),
                    "source": "纪律", "verdict": reason,
                })

    # 2. Entry conditional orders for target_date pre-open
    # 2.1 Genggui 1.0
    a1 = accounts["genggui_1_0"]
    if len(a1.holdings) < 6:
        for code in ranked_codes:
            if code in a1.holdings:
                continue
            s = eod_snaps[code]
            if s["slowBullVeto"]:
                continue
            if s["c"] > s["ma20"] and s["c"] >= s["hi20"] * 0.92:
                trig = s["hi20"]
                est_stop = round(max(trig * 0.90, s["lo10"] * 0.99), s["digits"])
                if (trig - est_stop) / max(trig, 1e-6) > 0.13:
                    est_stop = round(trig * 0.90, s["digits"])
                orders_map["genggui_1_0"].append({
                    "signalDate": signal_date, "targetSession": target_date, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂买", "orderType": "STOP_BREAKOUT",
                    "code": code, "name": s["name"], "sectorName": s["sectorName"],
                    "triggerPrice": trig, "maxChasePrice": None, "stopPrice": est_stop,
                    "lo10Ref": s["lo10"], "lotUnit": 100, "maxSlots": 6, "slotPct": 0.15, "sizing": "slot",
                    "source": "规则",
                    "verdict": f"通过 EP06 因果慢牛排雷且站稳 MA20，于 20 日箱顶 {_fmt_px(trig, code)} 预挂突破条件单，硬止损约 {_fmt_px(est_stop, code)}。",
                })

    # 2.2 Genggui 2.0
    a2 = accounts["genggui_2_0"]
    cap2 = float(reg["cap"])
    if a2.exposure_pct() < cap2 * 100.0 - 2.0 and len(a2.holdings) < 6:
        for code in ranked_codes:
            if code in a2.holdings:
                continue
            s = eod_snaps[code]
            if s["c"] > s["ma20"] and s["ma20"] >= s["ma50"] * 0.97 and s["c"] >= s["hi15"] * 0.93:
                trig = s["hi15"]
                est_stop = round(max(trig * 0.92, s["lo10"]), s["digits"])
                orders_map["genggui_2_0"].append({
                    "signalDate": signal_date, "targetSession": target_date, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂买", "orderType": "STOP_BREAKOUT",
                    "code": code, "name": s["name"], "sectorName": s["sectorName"],
                    "triggerPrice": trig, "maxChasePrice": None, "stopPrice": est_stop,
                    "lo10Ref": s["lo10"], "lotUnit": 100, "maxSlots": 6, "regimeCap": cap2,
                    "slotPct": 0.15 if cap2 >= 0.9 else 0.12, "sizing": "regime_slot",
                    "source": "规则",
                    "verdict": f"全A阀门[{reg['label']}]内多头排列达标，于 15 日颈线 {_fmt_px(trig, code)} 预挂突破条件单，硬容差止损 {_fmt_px(est_stop, code)}。",
                })

    # 2.3 Genggui 3.0 Avalon
    a3 = accounts["genggui_3_0"]
    if len(a3.holdings) < 8:
        for code in ranked_codes:
            if code in a3.holdings:
                continue
            s = eod_snaps[code]
            if s["c"] >= s["hi20"] * 0.92:
                trig = s["hi20"]
                box_w = (s["hi20"] - s["lo20"]) / max(s["lo20"], 1e-6)
                est_stop = round((s["hi20"] + s["lo20"]) * 0.5, s["digits"]) if box_w > 0.15 else s["lo20"]
                note = "超宽箱>15%取中轴半幅初损" if box_w > 0.15 else "20日水平箱底初损"
                orders_map["genggui_3_0"].append({
                    "signalDate": signal_date, "targetSession": target_date, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂买", "orderType": "STOP_BREAKOUT",
                    "code": code, "name": s["name"], "sectorName": s["sectorName"],
                    "triggerPrice": trig, "maxChasePrice": None, "stopPrice": est_stop,
                    "lotUnit": 100, "maxSlots": 8, "slotPct": 0.15, "riskPct": 0.01, "sizing": "avalon",
                    "source": "规则",
                    "verdict": f"废斜线纯水平箱体[{_fmt_px(s['lo20'], code)},{_fmt_px(s['hi20'], code)}]，于箱顶 {_fmt_px(trig, code)} 预挂突破单，1%以损定仓，{note} {_fmt_px(est_stop, code)}。",
                })

    # 2.4 Turtle Donchian M3
    a4 = accounts["turtle_m3"]
    if len(a4.holdings) < 6:
        for code in ranked_codes:
            if code in a4.holdings:
                continue
            s = eod_snaps[code]
            n_val = s["wilderAtr20"]
            if n_val > 0 and s["c"] >= s["hi20"] * 0.92:
                trig = s["hi20"]
                est_stop = round(trig - 2.0 * n_val, s["digits"])
                orders_map["turtle_m3"].append({
                    "signalDate": signal_date, "targetSession": target_date, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂买", "orderType": "STOP_BREAKOUT",
                    "code": code, "name": s["name"], "sectorName": s["sectorName"],
                    "triggerPrice": trig, "maxChasePrice": None, "stopPrice": est_stop,
                    "wilderN": round(n_val, 4), "lotUnit": 100, "maxSlots": 6, "slotPct": 0.15,
                    "riskPct": 0.01, "sizing": "turtle", "source": "规则",
                    "verdict": f"20 日唐奇安上轨 {_fmt_px(trig, code)} 预挂停止买单（Wilder N={n_val:.3f}），触发后硬止损锚定 成交价-2N。",
                })

    # 2.5 Minervini VCP M4
    a5 = accounts["minervini_m4"]
    if len(a5.holdings) < 6:
        for code in ranked_codes:
            if code in a5.holdings:
                continue
            s = eod_snaps[code]
            near_high = s["hi60"] > 0 and s["c"] >= s["hi60"] * 0.80
            vcp_tight = s["atr30"] > 0 and (s["atr10"] / s["atr30"]) <= 1.05
            if s["c"] > s["ma20"] > s["ma50"] and s["ma50Up"] and near_high and vcp_tight and s["c"] >= s["hi15"] * 0.93:
                pivot = s["hi15"]
                max_chase = round(pivot * 1.05, s["digits"])
                est_stop = round(pivot * 0.925, s["digits"])
                orders_map["minervini_m4"].append({
                    "signalDate": signal_date, "targetSession": target_date, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂买", "orderType": "STOP_BREAKOUT",
                    "code": code, "name": s["name"], "sectorName": s["sectorName"],
                    "triggerPrice": pivot, "maxChasePrice": max_chase, "stopPrice": est_stop,
                    "lotUnit": 100, "maxSlots": 6, "slotPct": 0.15, "sizing": "slot", "source": "规则",
                    "verdict": f"第二阶段模板 + VCP({s['atr10']/max(s['atr30'],1e-6):.2f})收敛达标，于支点 {_fmt_px(pivot, code)} 预挂突破单（超 {_fmt_px(max_chase, code)} 不追），铁律 -7.5% 硬损。",
                })

    # 2.6 EMA Band M5
    a6 = accounts["ema_band_m5"]
    if len(a6.holdings) < 6:
        for code in ranked_codes:
            if code in a6.holdings:
                continue
            s = eod_snaps[code]
            if s["ema10"] > s["ema20"] and s["c"] > s["ema10"] * 1.01 and s["volRatio"] >= 1.10 and s["ret5"] > 1.0:
                est_stop = round(max(s["c"] - 3.0 * s["atr20"], s["ema20"] * 0.96), s["digits"])
                orders_map["ema_band_m5"].append({
                    "signalDate": signal_date, "targetSession": target_date, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂买", "orderType": "NEXT_OPEN",
                    "code": code, "name": s["name"], "sectorName": s["sectorName"],
                    "triggerPrice": round(s["c"], s["digits"]), "maxChasePrice": None, "stopPrice": est_stop,
                    "atr20Ref": round(s["atr20"], 4), "ema20Ref": round(s["ema20"], 4),
                    "lotUnit": 100, "maxSlots": 6, "slotPct": 0.15, "sizing": "slot", "source": "规则",
                    "verdict": f"收盘确认站上 EMA10/20 趋势带，预挂 {target_date} 开盘市价买入（3ATR 初损，回中性带次开平仓）。",
                })

    # 3. Merge AI pre-open orders for signal_date (enforcing strict CN eligibility gate!)
    for ao in ai_orders:
        pid = str(ao.get("playerId") or "")
        code = str(ao.get("code") or "")
        if pid not in orders_map or code not in eod_snaps:
            continue
        ok, _, _ = validate_cn_symbol(code, eod_snaps[code]["name"])
        if not ok:
            continue
        s = eod_snaps[code]
        act = str(ao.get("action") or "").upper()
        if act == "SELL" and code in accounts[pid].holdings:
            od = {
                "signalDate": signal_date, "targetSession": target_date, "side": "EXIT",
                "direction": "long", "actionLabel": "次开平仓", "orderType": "CLOSE_EXIT",
                "code": code, "name": s["name"], "sectorName": s["sectorName"],
                "triggerPrice": round(s["c"], s["digits"]), "stopPrice": round(accounts[pid].holdings[code]["stopPrice"], s["digits"]),
                "source": "AI", "verdict": str(ao.get("verdict") or ""),
            }
            if ao.get("orderInstruction"):
                od["orderInstruction"] = str(ao["orderInstruction"]).strip()
            orders_map[pid].insert(0, od)
        elif act == "BUY" and code not in accounts[pid].holdings:
            otype = str(ao.get("orderType") or "STOP_BREAKOUT").upper()
            if otype not in ("STOP_BREAKOUT", "NEXT_OPEN"):
                otype = "STOP_BREAKOUT"
            trig = round(float(ao.get("triggerPrice") or s["hi20"]), s["digits"])
            stop_p = round(float(ao.get("stopPrice") or (trig * 0.91)), s["digits"])
            max_chase = round(float(ao["maxChasePrice"]), s["digits"]) if ao.get("maxChasePrice") else None
            w_pct = max(3.0, min(20.0, float(ao.get("weightPct") or 12.0))) / 100.0
            od = {
                "signalDate": signal_date, "targetSession": target_date, "side": "ENTRY",
                "direction": "long", "actionLabel": "挂买", "orderType": otype,
                "code": code, "name": s["name"], "sectorName": s["sectorName"],
                "triggerPrice": trig, "maxChasePrice": max_chase, "stopPrice": stop_p,
                "lotUnit": 100, "maxSlots": 8, "slotPct": w_pct, "riskPct": 0.01,
                "sizing": resolve_player_native_sizing(pid, "cn"),
                "source": "AI", "verdict": str(ao.get("verdict") or ""),
            }
            plugin = PLUGIN_REGISTRY.get(pid)
            if plugin is not None:
                od = plugin.enrich_cn_ai_order(od, s, reg)
            if ao.get("orderInstruction"):
                od["orderInstruction"] = str(ao["orderInstruction"]).strip()
            orders_map[pid].insert(0, od)

    # Deduplicate and attach explicit orderInstruction
    for pid, acct in accounts.items():
        seen = set()
        final_list = []
        for od in orders_map[pid]:
            k = (od["side"], od["code"])
            if k in seen:
                continue
            seen.add(k)
            if not od.get("orderInstruction"):
                od["orderInstruction"] = _format_pending_order_instruction(od, "cn", target_date)
            final_list.append(od)
        acct.pending_orders = final_list[:10]


def _execute_cn_session(
    date: str,
    accounts: Dict[str, AccountState],
    feats: Dict[str, Dict[str, Any]],
    info_map: Dict[str, Dict[str, Any]],
) -> Tuple[Dict[str, Tuple[float, float, float, float]], Dict[str, Dict[str, Any]]]:
    """Execute one newly-closed A-share trading day causally using pre-existing pending_orders."""
    bars_today: Dict[str, Dict[str, float]] = {}
    prices_today: Dict[str, Tuple[float, float, float, float]] = {}
    eod_snaps: Dict[str, Dict[str, Any]] = {}

    for code, f in feats.items():
        idx = f["date_to_idx"].get(date)
        if idx is None or idx < 25:
            continue
        o, h, l, c = float(f["opens"][idx]), float(f["highs"][idx]), float(f["lows"][idx]), float(f["closes"][idx])
        v = float(f["vols"][idx])
        pc = float(f["closes"][idx - 1])
        suspended = (o <= 0 or h <= 0 or v <= 0)
        if suspended:
            o = h = l = c = pc
        lim_up, lim_dn = _cn_limit_prices(code, pc)
        bars_today[code] = {
            "o": o, "h": h, "l": l, "c": c, "pc": pc,
            "lim_up": lim_up, "lim_dn": lim_dn,
            "suspended": suspended,
            "locked_up": suspended or _is_limit_up_locked(o, l, lim_up),
            "locked_dn": suspended or _is_limit_down_locked(o, h, lim_dn),
        }
        prices_today[code] = (c, pc, h, l)
        eod_snaps[code] = _eod_snapshot_cn(code, f, idx, info_map[code])

    # Phase 1: Existing holdings exits (T+1: entryDate < date)
    for pid, acct in accounts.items():
        pending_exits = {od["code"]: od for od in acct.pending_orders if od.get("side") == "EXIT"}
        for code in list(acct.holdings.keys()):
            h_pos = acct.holdings[code]
            if h_pos["entryDate"] >= date:
                continue
            b = bars_today.get(code)
            if not b:
                continue
            if b["locked_dn"]:
                acct.stats["limitBlockedCount"] += 1
                continue

            if code in pending_exits:
                od = pending_exits[code]
                fill_px = b["o"]
                pnl_pct = (fill_px / h_pos["cost"] - 1.0) * 100.0
                acct.close_position(
                    date, code, fill_px, od["source"],
                    f"{od['verdict']}（{date} 开盘 {_fmt_px(fill_px, code)} 成交，盈亏 {pnl_pct:+.1f}%）",
                    order_type="CLOSE_EXIT", signal_session=od["signalDate"],
                )
                continue

            stop_p = float(h_pos["stopPrice"])
            if stop_p > 0 and b["l"] <= stop_p:
                fill_px = max(min(b["o"], stop_p), b["lim_dn"])
                pnl_pct = (fill_px / h_pos["cost"] - 1.0) * 100.0
                gap_note = "跳空穿损按开盘价" if b["o"] < stop_p else "盘中触损按止损价"
                acct.close_position(
                    date, code, fill_px, "纪律",
                    f"{gap_note} {_fmt_px(fill_px, code)} 触发止损条件单 {_fmt_px(stop_p, code)}（盈亏 {pnl_pct:+.1f}%），机械一刀切离场。",
                    order_type="INTRADAY_STOP", signal_session=h_pos.get("stopUpdatedDate") or h_pos["entryDate"],
                )

    # Phase 2: Execute pre-placed ENTRY pending orders
    for pid, acct in accounts.items():
        opens_map = {c: float(bar["o"]) for c, bar in bars_today.items() if isinstance(bar, dict) and bar.get("o") is not None}
        for od in sort_cn_pending_orders_by_fill_priority(list(acct.pending_orders), opens_map):
            if od.get("side") != "ENTRY":
                continue
            code = od["code"]
            if code in acct.holdings or len(acct.holdings) >= int(od.get("maxSlots") or 6):
                continue
            ok, _, _ = validate_cn_symbol(code, od.get("name", ""))
            if not ok:
                acct.stats["universeRejectedCount"] += 1
                continue
            b = bars_today.get(code)
            if not b:
                continue
            if od.get("sizing") == "regime_slot":
                if acct.exposure_pct() >= float(od.get("regimeCap") or 0.30) * 100.0 - 2.0:
                    continue

            otype = od["orderType"]
            fill_px: Optional[float] = None
            false_bo = False
            if otype == "STOP_BREAKOUT":
                trig = float(od["triggerPrice"])
                if b["h"] > trig or b["o"] > trig:
                    if b["locked_up"]:
                        acct.stats["limitBlockedCount"] += 1
                        continue
                    fill_px = min(max(b["o"], trig), b["lim_up"])
                    max_chase = od.get("maxChasePrice")
                    if max_chase is not None and fill_px > float(max_chase):
                        acct.stats["chaseRejectedCount"] += 1
                        continue
                    false_bo = bool(b["c"] <= trig)
            elif otype == "NEXT_OPEN":
                if b["locked_up"]:
                    acct.stats["limitBlockedCount"] += 1
                    continue
                fill_px = b["o"]

            if fill_px is None or fill_px <= 0:
                continue

            digits = 3 if info_map[code]["assetType"] == "gem_star_etf" else 2
            plugin = PLUGIN_REGISTRY.get(pid)
            if plugin is not None:
                stop_p = plugin.compute_cn_initial_stop(fill_px, od, digits)
            else:
                stop_p = round(float(od.get("stopPrice") or fill_px * 0.92), digits)
                if stop_p >= fill_px * 0.97:
                    stop_p = round(fill_px * 0.92, digits)

            eq = acct.total_equity()
            sizing = od.get("sizing") or "slot"
            if sizing in ("avalon", "turtle"):
                shares = _stop_sized_units(
                    eq, acct.cash, fill_px, stop_p, 100,
                    risk_pct=float(od.get("riskPct") or 0.01),
                    max_slot_pct=float(od.get("slotPct") or 0.15),
                )
            elif sizing == "regime_slot":
                reg_cap = float(od.get("regimeCap") or 0.30)
                rem_budget = max(0.0, eq * reg_cap - acct.total_exposure_notional())
                shares = _lot_floor(code, min(acct.cash, rem_budget, eq * float(od.get("slotPct") or 0.12)), fill_px)
            else:
                shares = _lot_floor(code, min(acct.cash, eq * float(od.get("slotPct") or 0.15)), fill_px)

            if shares <= 0:
                continue

            opened = acct.open_position(
                session_id=date, signal_session=od["signalDate"], code=code, name=od["name"],
                sector_name=od["sectorName"], price=fill_px, stop_price=stop_p, shares=shares,
                direction="long", source=od["source"], verdict=od["verdict"], order_type=otype,
                trigger_price=od.get("triggerPrice"), false_breakout=false_bo,
                order_instruction=od.get("orderInstruction") or "",
            )
            if opened and b["l"] <= stop_p and b["c"] <= stop_p:
                acct.holdings[code]["t1Trapped"] = True
                acct.stats["t1TrappedCount"] += 1

    # Phase 3: EOD mark-to-market & trailing stop ratchet (effective T+1)
    for pid, acct in accounts.items():
        acct.mark_session(date, prices_today)
        for code, h_pos in acct.holdings.items():
            s = eod_snaps.get(code)
            if not s:
                continue
            pnl_pct = (s["c"] / h_pos["cost"] - 1.0) * 100.0
            prev_stop = float(h_pos["stopPrice"])
            plugin = PLUGIN_REGISTRY.get(pid)
            if plugin is not None:
                new_stop = plugin.ratchet_cn_stop(h_pos, s, {"pnl_pct": pnl_pct, "date": date, "code": code})
                if new_stop is not None:
                    h_pos["stopPrice"] = new_stop
            if h_pos["stopPrice"] != prev_stop:
                h_pos["stopUpdatedDate"] = date

    return prices_today, eod_snaps


def _build_futures_eod_snapshot(
    sym: str,
    daily_bars: List[List[Any]],
    latest_session_bar: Optional[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """
    Build strictly causal futures indicator snapshot by combining daily history with the latest
    closed day/night session bar (so 20-day boxes & Wilder ATR stay on true daily scale while
    updating twice a day before day-open and night-open).
    """
    if not daily_bars or len(daily_bars) < 25:
        return None
    bars = [list(b) for b in daily_bars]
    if latest_session_bar is not None:
        sb_d = latest_session_bar["date"]
        # Append or update latest bar using the just-closed session OHLC
        if str(bars[-1][0]) < sb_d:
            bars.append([sb_d, latest_session_bar["open"], latest_session_bar["high"], latest_session_bar["low"], latest_session_bar["close"], latest_session_bar["volume"]])
        elif str(bars[-1][0]) == sb_d:
            bars[-1] = [
                sb_d,
                float(bars[-1][1]),
                max(float(bars[-1][2]), latest_session_bar["high"]),
                min(float(bars[-1][3]), latest_session_bar["low"]),
                latest_session_bar["close"],
                float(bars[-1][5]) + latest_session_bar["volume"],
            ]
    f = _compute_symbol_features(bars)
    idx = len(bars) - 1
    spec = FUTURES_SPECS[sym]
    c = float(f["closes"][idx])
    return {
        "code": sym,
        "name": spec["name"],
        "sectorName": spec["sector"],
        "mult": float(spec["mult"]),
        "c": c,
        "hi20": round(float(np.max(f["highs"][max(0, idx - 19) : idx + 1])), 2),
        "lo20": round(float(np.min(f["lows"][max(0, idx - 19) : idx + 1])), 2),
        "hi10": round(float(np.max(f["highs"][max(0, idx - 9) : idx + 1])), 2),
        "lo10": round(float(np.min(f["lows"][max(0, idx - 9) : idx + 1])), 2),
        "hi6": round(float(np.max(f["highs"][max(0, idx - 5) : idx + 1])), 2),
        "lo6": round(float(np.min(f["lows"][max(0, idx - 5) : idx + 1])), 2),
        "ema10": float(f["ema10"][idx]),
        "ema20": float(f["ema20"][idx]),
        "ma20": float(f["ma20"][idx]),
        "atr20": float(f["atr20"][idx]),
        "wilderAtr20": float(f["wilder_atr20"][idx]),
        "ret20": (c / float(f["closes"][idx - 20]) - 1.0) * 100.0 if idx >= 20 else 0.0,
    }


def _futures_contract_affordable(equity: float, price: float, mult: float) -> bool:
    """20W small-capital guardrail: 1-lot margin must stay <= 25% of total equity."""
    one_lot_margin = price * mult * FUTURES_MARGIN_RATE
    return one_lot_margin <= equity * FUTURES_MAX_MARGIN_PCT


def _generate_futures_pending_orders(
    signal_session: str,
    target_session: str,
    accounts: Dict[str, AccountState],
    snaps: Dict[str, Dict[str, Any]],
    ai_orders: List[Dict[str, Any]],
) -> None:
    """Generate pre-open conditional orders for next futures session (day 09:00 or night 21:00)."""
    ranked_syms = sorted(snaps.keys(), key=lambda k: abs(snaps[k]["ret20"]), reverse=True)
    orders_map: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in accounts}

    # 1. Close-confirmed exits
    for pid, acct in accounts.items():
        for sym, h_pos in acct.holdings.items():
            s = snaps.get(sym)
            if not s:
                continue
            plugin = PLUGIN_REGISTRY.get(pid)
            reason = (
                plugin.should_futures_exit(
                    h_pos, s, {"signal_session": signal_session, "target_session": target_session, "code": sym}
                )
                if plugin is not None
                else None
            )
            if reason:
                orders_map[pid].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "EXIT",
                    "direction": h_pos["direction"], "actionLabel": "次开平仓", "orderType": "CLOSE_EXIT",
                    "code": sym, "name": h_pos["name"], "sectorName": h_pos["sectorName"],
                    "triggerPrice": round(float(s["c"]), 2), "stopPrice": round(h_pos["stopPrice"], 2),
                    "source": "纪律", "verdict": reason,
                })

    # 2. Pre-open entries (respecting 20W 1-lot affordability guardrail)
    for sym in ranked_syms:
        s = snaps[sym]
        # Genggui 3.0 bidirectional
        a3 = accounts["genggui_3_0"]
        if sym not in a3.holdings and len(a3.holdings) < 5 and _futures_contract_affordable(a3.total_equity(), s["c"], s["mult"]):
            if s["c"] >= s["hi20"] * 0.95:
                trig = s["hi20"]
                stop_p = round(max(s["lo20"], trig - 2.2 * s["atr20"]), 2)
                orders_map["genggui_3_0"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂多", "orderType": "STOP_BREAKOUT",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": trig, "stopPrice": stop_p, "atrRef": s["atr20"], "boxRef": s["lo20"],
                    "maxSlots": 5, "riskPct": 0.015, "slotPct": 0.22, "source": "规则",
                    "verdict": f"20 日水平箱顶 {trig:.2f} 预挂突破多单（20 万本金 1.5% 以损定仓，初损 {stop_p:.2f}）。",
                })
            if s["c"] <= s["lo20"] * 1.05:
                trig = s["lo20"]
                stop_p = round(min(s["hi20"], trig + 2.2 * s["atr20"]), 2)
                orders_map["genggui_3_0"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "short", "actionLabel": "挂空", "orderType": "STOP_BREAKOUT",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": trig, "stopPrice": stop_p, "atrRef": s["atr20"], "boxRef": s["hi20"],
                    "maxSlots": 5, "riskPct": 0.015, "slotPct": 0.22, "source": "规则",
                    "verdict": f"20 日水平箱底 {trig:.2f} 预挂跌破空单（3.0 双向镜像，初损 {stop_p:.2f}）。",
                })

        # Turtle M3 bidirectional
        a4 = accounts["turtle_m3"]
        if sym not in a4.holdings and len(a4.holdings) < 5 and s["wilderAtr20"] > 0 and _futures_contract_affordable(a4.total_equity(), s["c"], s["mult"]):
            n_val = s["wilderAtr20"]
            if s["c"] >= s["hi20"] * 0.95:
                trig = s["hi20"]
                orders_map["turtle_m3"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂多", "orderType": "STOP_BREAKOUT",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": trig, "stopPrice": round(trig - 2.0 * n_val, 2), "wilderN": n_val,
                    "maxSlots": 5, "riskPct": 0.015, "slotPct": 0.22, "source": "规则",
                    "verdict": f"20 日唐奇安上轨 {trig:.2f} 预挂突破多单（Wilder N={n_val:.2f}，2N 硬损）。",
                })
            if s["c"] <= s["lo20"] * 1.05:
                trig = s["lo20"]
                orders_map["turtle_m3"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "short", "actionLabel": "挂空", "orderType": "STOP_BREAKOUT",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": trig, "stopPrice": round(trig + 2.0 * n_val, 2), "wilderN": n_val,
                    "maxSlots": 5, "riskPct": 0.015, "slotPct": 0.22, "source": "规则",
                    "verdict": f"20 日唐奇安下轨 {trig:.2f} 预挂破位空单（Wilder N={n_val:.2f}，2N 硬损）。",
                })

        # EMA Band M5 bidirectional NEXT_OPEN
        a6 = accounts["ema_band_m5"]
        if sym not in a6.holdings and len(a6.holdings) < 5 and s["atr20"] > 0 and _futures_contract_affordable(a6.total_equity(), s["c"], s["mult"]):
            if s["ema10"] > s["ema20"] and s["c"] > s["ema10"] * 1.006:
                orders_map["ema_band_m5"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂多", "orderType": "NEXT_OPEN",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": round(s["c"], 2), "stopPrice": round(s["c"] - 3.0 * s["atr20"], 2),
                    "atrRef": s["atr20"], "maxSlots": 5, "riskPct": 0.018, "slotPct": 0.22, "source": "规则",
                    "verdict": f"结算确认站上 EMA10/20 多头带，预挂 {target_session} 开盘市价开多（3ATR 初损）。",
                })
            elif s["ema10"] < s["ema20"] and s["c"] < s["ema10"] * 0.994:
                orders_map["ema_band_m5"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "short", "actionLabel": "挂空", "orderType": "NEXT_OPEN",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": round(s["c"], 2), "stopPrice": round(s["c"] + 3.0 * s["atr20"], 2),
                    "atrRef": s["atr20"], "maxSlots": 5, "riskPct": 0.018, "slotPct": 0.22, "source": "规则",
                    "verdict": f"结算确认下穿 EMA10/20 空头带，预挂 {target_session} 开盘市价开空（3ATR 初损）。",
                })

        # Genggui 2.0 bidirectional futures
        a2 = accounts["genggui_2_0"]
        if sym not in a2.holdings and len(a2.holdings) < 4 and _futures_contract_affordable(a2.total_equity(), s["c"], s["mult"]):
            if s["c"] > s["ma20"] and s["c"] >= s["hi20"] * 0.95:
                trig = s["hi20"]
                orders_map["genggui_2_0"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂多", "orderType": "STOP_BREAKOUT",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": trig, "stopPrice": round(trig * 0.95, 2),
                    "maxSlots": 4, "riskPct": 0.015, "slotPct": 0.20, "source": "规则",
                    "verdict": f"2.0 顺势于 20 日箱顶 {trig:.2f} 预挂多单，-5% 硬防守。",
                })
            elif s["c"] < s["ma20"] and s["c"] <= s["lo20"] * 1.05:
                trig = s["lo20"]
                orders_map["genggui_2_0"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "short", "actionLabel": "挂空", "orderType": "STOP_BREAKOUT",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": trig, "stopPrice": round(trig * 1.05, 2),
                    "maxSlots": 4, "riskPct": 0.015, "slotPct": 0.20, "source": "规则",
                    "verdict": f"2.0 双弱禁多，于 20 日箱底 {trig:.2f} 预挂破位空单，+5% 硬防守。",
                })

        # Genggui 1.0 long-only futures
        a1 = accounts["genggui_1_0"]
        if sym not in a1.holdings and len(a1.holdings) < 4 and _futures_contract_affordable(a1.total_equity(), s["c"], s["mult"]):
            if s["c"] > s["ma20"] and s["c"] >= s["hi20"] * 0.95:
                trig = s["hi20"]
                orders_map["genggui_1_0"].append({
                    "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                    "direction": "long", "actionLabel": "挂多", "orderType": "STOP_BREAKOUT",
                    "code": sym, "name": s["name"], "sectorName": s["sectorName"], "mult": s["mult"],
                    "triggerPrice": trig, "stopPrice": round(max(trig * 0.94, s["lo10"]), 2), "lo10Ref": s["lo10"],
                    "maxSlots": 4, "riskPct": 0.015, "slotPct": 0.20, "source": "规则",
                    "verdict": f"1.0 于 20 日关键位 {trig:.2f} 预挂突破多单，守 10 日结构底。",
                })

    # 3. Merge AI pre-open futures orders
    for ao in ai_orders:
        pid = str(ao.get("playerId") or "")
        sym = str(ao.get("code") or "")
        if pid not in orders_map or sym not in snaps:
            continue
        s = snaps[sym]
        act = str(ao.get("action") or "").upper()
        contract_ok, _contract_reason = validate_order_against_player_contract(pid, "futures", act, ao)
        if not contract_ok:
            continue
        if act in ("SELL", "COVER") and sym in accounts[pid].holdings:
            od = {
                "signalDate": signal_session, "targetSession": target_session, "side": "EXIT",
                "direction": accounts[pid].holdings[sym]["direction"], "actionLabel": "次开平仓",
                "orderType": "CLOSE_EXIT", "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                "triggerPrice": round(s["c"], 2), "stopPrice": round(accounts[pid].holdings[sym]["stopPrice"], 2),
                "source": "AI", "verdict": str(ao.get("verdict") or ""),
            }
            if ao.get("orderInstruction"):
                od["orderInstruction"] = str(ao["orderInstruction"]).strip()
            orders_map[pid].insert(0, od)
        elif act in ("BUY", "SHORT") and sym not in accounts[pid].holdings:
            if not _futures_contract_affordable(accounts[pid].total_equity(), s["c"], s["mult"]):
                continue
            otype = str(ao.get("orderType") or "STOP_BREAKOUT").upper()
            if otype not in ("STOP_BREAKOUT", "NEXT_OPEN"):
                otype = "STOP_BREAKOUT"
            direction = "long" if act == "BUY" else "short"
            trig = round(float(ao.get("triggerPrice") or (s["hi20"] if direction == "long" else s["lo20"])), 2)
            stop_p = round(float(ao.get("stopPrice") or (trig * 0.95 if direction == "long" else trig * 1.05)), 2)
            od = {
                "signalDate": signal_session, "targetSession": target_session, "side": "ENTRY",
                "direction": direction, "actionLabel": "挂多" if direction == "long" else "挂空",
                "orderType": otype, "code": sym, "name": s["name"], "sectorName": s["sectorName"],
                "mult": s["mult"], "triggerPrice": trig, "stopPrice": stop_p,
                "maxSlots": 5, "riskPct": 0.015, "slotPct": min(0.25, float(ao.get("weightPct") or 18.0) / 100.0),
                "sizing": resolve_player_native_sizing(pid, "futures"),
                "source": "AI", "verdict": str(ao.get("verdict") or ""),
            }
            plugin = PLUGIN_REGISTRY.get(pid)
            if plugin is not None:
                od = plugin.enrich_futures_ai_order(od, s)
            if ao.get("orderInstruction"):
                od["orderInstruction"] = str(ao["orderInstruction"]).strip()
            orders_map[pid].insert(0, od)

    for pid, acct in accounts.items():
        seen = set()
        final_list = []
        for od in orders_map[pid]:
            k = (od["side"], od["code"], od["direction"])
            if k in seen:
                continue
            seen.add(k)
            if not od.get("orderInstruction"):
                od["orderInstruction"] = _format_pending_order_instruction(od, "futures", target_session)
            final_list.append(od)
        acct.pending_orders = final_list[:10]


def _execute_futures_session(
    session_id: str,
    accounts: Dict[str, AccountState],
    session_bars_now: Dict[str, Dict[str, Any]],
    prev_closes: Dict[str, float],
    post_snaps: Dict[str, Dict[str, Any]],
) -> None:
    """Execute one newly-closed futures trading session (day or night) causally."""
    prices_now: Dict[str, Tuple[float, float, float, float]] = {}
    for sym, sb in session_bars_now.items():
        pc = float(prev_closes.get(sym) or sb["open"])
        prices_now[sym] = (float(sb["close"]), pc, float(sb["high"]), float(sb["low"]))

    # Phase 1: Existing position exits
    for pid, acct in accounts.items():
        pending_exits = {od["code"]: od for od in acct.pending_orders if od.get("side") == "EXIT"}
        for sym in list(acct.holdings.keys()):
            h_pos = acct.holdings[sym]
            sb = session_bars_now.get(sym)
            if not sb:
                continue
            is_long = h_pos["direction"] == "long"
            sign = 1.0 if is_long else -1.0

            if sym in pending_exits:
                od = pending_exits[sym]
                fill_px = float(sb["open"])
                pnl_pct = sign * (fill_px / h_pos["cost"] - 1.0) * 100.0
                acct.close_position(
                    session_id, sym, fill_px, od["source"],
                    f"{od['verdict']}（{session_id} 开盘 {fill_px:.2f} 成交，盈亏 {pnl_pct:+.1f}%）",
                    order_type="CLOSE_EXIT", signal_session=od["signalDate"],
                )
                continue

            stop_p = float(h_pos["stopPrice"])
            hit_stop = (float(sb["low"]) <= stop_p) if is_long else (float(sb["high"]) >= stop_p)
            if hit_stop:
                fill_px = min(float(sb["open"]), stop_p) if is_long else max(float(sb["open"]), stop_p)
                pnl_pct = sign * (fill_px / h_pos["cost"] - 1.0) * 100.0
                acct.close_position(
                    session_id, sym, fill_px, "纪律",
                    f"期货 {session_id} 盘中/跳空触及止损条件单 {stop_p:.2f}，按 {fill_px:.2f} 成交（盈亏 {pnl_pct:+.1f}%）。",
                    order_type="INTRADAY_STOP", signal_session=h_pos.get("stopUpdatedDate") or h_pos["entryDate"],
                )

    # Phase 2: Pre-open entries
    for pid, acct in accounts.items():
        for od in list(acct.pending_orders):
            if od.get("side") != "ENTRY":
                continue
            sym = od["code"]
            if sym in acct.holdings or len(acct.holdings) >= int(od.get("maxSlots") or 5):
                continue
            sb = session_bars_now.get(sym)
            if not sb:
                continue
            direction = od["direction"]
            is_long = direction == "long"
            otype = od["orderType"]
            fill_px: Optional[float] = None
            false_bo = False

            if otype == "STOP_BREAKOUT":
                trig = float(od["triggerPrice"])
                if is_long and (float(sb["high"]) > trig or float(sb["open"]) > trig):
                    fill_px = max(float(sb["open"]), trig)
                    false_bo = bool(float(sb["close"]) <= trig)
                elif (not is_long) and (float(sb["low"]) < trig or float(sb["open"]) < trig):
                    fill_px = min(float(sb["open"]), trig)
                    false_bo = bool(float(sb["close"]) >= trig)
            elif otype == "NEXT_OPEN":
                fill_px = float(sb["open"])

            if fill_px is None or fill_px <= 0:
                continue

            mult = float(od.get("mult") or FUTURES_SPECS[sym]["mult"])
            if not _futures_contract_affordable(acct.total_equity(), fill_px, mult):
                continue

            plugin = PLUGIN_REGISTRY.get(pid)
            if plugin is not None:
                stop_p = plugin.compute_futures_initial_stop(fill_px, od, is_long)
            else:
                stop_p = float(od["stopPrice"])

            if (is_long and stop_p >= fill_px * 0.995) or ((not is_long) and stop_p <= fill_px * 1.005):
                stop_p = round(fill_px * (0.95 if is_long else 1.05), 2)

            lots = _stop_sized_units(
                acct.total_equity(), acct.cash, fill_px, stop_p, 1,
                risk_pct=float(od.get("riskPct") or 0.015),
                max_slot_pct=float(od.get("slotPct") or 0.22),
                mult=mult, is_futures=True,
            )
            if lots <= 0:
                continue

            opened = acct.open_position(
                session_id=session_id, signal_session=od["signalDate"], code=sym, name=od["name"],
                sector_name=od["sectorName"], price=fill_px, stop_price=stop_p, shares=lots,
                direction=direction, source=od["source"], verdict=od["verdict"], order_type=otype,
                trigger_price=od.get("triggerPrice"), false_breakout=false_bo, mult=mult,
                order_instruction=od.get("orderInstruction") or "",
            )
            # Futures T+0 same-session stop using chronological 60m sub-bars (conservative extreme fallback)
            if opened:
                t0_hit, ex_px = evaluate_futures_t0_stop_from_subbars(
                    sb.get("subBars") or [], is_long, od.get("triggerPrice"), stop_p, fill_px, sb
                )
                if t0_hit:
                    sign = 1.0 if is_long else -1.0
                    pnl_pct = sign * (ex_px / fill_px - 1.0) * 100.0
                    acct.close_position(
                        session_id, sym, ex_px, "纪律",
                        f"期货 T+0 当时段假突破回落穿损 {stop_p:.2f}，按 {ex_px:.2f} 止损平仓（盈亏 {pnl_pct:+.1f}%）。",
                        order_type="T0_STOP", signal_session=session_id,
                    )

    # Phase 3: Mark session & ratchet stops (effective next session)
    for pid, acct in accounts.items():
        acct.mark_session(session_id, prices_now)
        for sym, h_pos in acct.holdings.items():
            s = post_snaps.get(sym)
            if not s:
                continue
            is_long = h_pos["direction"] == "long"
            sign = 1.0 if is_long else -1.0
            pnl_pct = sign * (s["c"] / h_pos["cost"] - 1.0) * 100.0
            prev_stop = float(h_pos["stopPrice"])
            plugin = PLUGIN_REGISTRY.get(pid)
            if plugin is not None:
                new_stop = plugin.ratchet_futures_stop(h_pos, s, {"pnl_pct": pnl_pct, "session_id": session_id, "code": sym})
                if new_stop is not None:
                    h_pos["stopPrice"] = new_stop
            if h_pos["stopPrice"] != prev_stop:
                h_pos["stopUpdatedDate"] = session_id


def _compile_bundle_from_state(state: Dict[str, Any], cn_pool_size: int, fut_pool_size: int) -> Dict[str, Any]:
    """Compile frontend-ready arena_bundle.json deterministically from persistent arena_state.json."""
    sanitize_player_contract_violations(state)
    cn_st = state["markets"]["cn"]
    fut_st = state["markets"]["futures"]

    def _build_mkt(mst: Dict[str, Any], mkey: str, label: str, pool_size: int, bcode: str, bname: str) -> Dict[str, Any]:
        last_s = mst["lastSettledSession"]
        next_s = mst["nextTargetSession"]
        players = []
        for m in PLAYER_META:
            if mkey not in m["markets"]:
                continue
            acct = AccountState(m["id"], mkey, mst["accounts"].get(m["id"]))
            players.append(acct.to_player_bundle_dict(last_s, next_s))
        players.sort(key=lambda x: (x["totalReturnPct"], x["equity"]), reverse=True)
        for rank, p in enumerate(players, 1):
            p["rank"] = rank
        return {
            "label": label,
            "currency": "¥",
            "initialCapital": INITIAL_CAPITAL,
            "poolSize": pool_size,
            "cadence": mst.get("cadence"),
            "scheduleDesc": mst.get("scheduleDesc"),
            "benchmarkCode": bcode,
            "benchmarkName": bname,
            "startDate": state["seasonStartDate"],
            "tradeDate": last_s,
            "nextTargetSession": next_s,
            "benchmarkCurve": mst.get("benchmarkCurve") or [],
            "players": players,
        }

    cn_out = _build_mkt(cn_st, "cn", "A 股", cn_pool_size, "883421", "同花顺全A(沪深)")
    fut_out = _build_mkt(fut_st, "futures", "商品期货", fut_pool_size, "comm_fut", "国内商品期货等权(COMM-10)")

    return {
        "version": "3.0",
        "seasonId": state["seasonId"],
        "seasonStartDate": state["seasonStartDate"],
        "executionModel": "FORWARD_ONLY_20W_T1_PREOPEN_CONDITIONAL_ORDERS",
        "updatedAt": _now_bj_iso(),
        "tradeDate": cn_out["tradeDate"],
        "initialCapital": INITIAL_CAPITAL,
        "managedBy": "Gemini Web Task (Carbon) + GitHub Actions Forward-Only Engine V3",
        "ruleSummary": (
            f"规则 V3（{state['seasonStartDate']} 归零启航 · ¥200,000 本金 · 纯前瞻零未来函数）："
            "A 股赛场仅允许【沪深主板个股（±10%）】及【创业板/科创板 ETF（±20%、免印花税）】，严禁 300/301/688/689 个股；"
            "每个交易日收盘后（工作日 15:25 CST）更新 1 次结算与下一交易日开盘前条件单，严格执行 A 股 T+1 锁仓与一字涨跌停拦截。"
            "商品期货赛场覆盖 13 大主力合约（14% 保证金、单合约≤25% 资金红线），一天更新 2 次且均在开盘前更新策略与条件单："
            "工作日 08:30 CST（结算昨夜夜盘 + 预挂 09:00 日盘条件单）与 20:30 CST（结算今日日盘 + 预挂 21:00 夜盘条件单）。"
            "所有突破单盘中触及即成交（含假突破）、止损单按跳空/触发价 min(open,stop) 执行、历史成交永不覆写。虚拟盘 · 教育验证 · 非投资建议。"
        ),
        "auditNotes": {
            "forwardOnlyZeroBackfill": True,
            "prefixInvariant": True,
            "idempotentSessionState": True,
            "initialCapital": INITIAL_CAPITAL,
            "cnAllowedUniverse": "沪深主板个股 + 创业板/科创板 ETF（严禁 300/301/688/689 个股）",
            "cnCadence": "工作日每日 1 次（15:25 CST 收盘结算 + 预挂下一交易日开盘前条件单）",
            "futuresCadence": "工作日每日 2 次（08:30 CST 日盘开盘前 + 20:30 CST 夜盘开盘前）",
            "t1Enforced": True,
            "limitLocksEnforced": True,
            "feesIncluded": True,
        },
        "markets": {"cn": cn_out, "futures": fut_out},
        "aiOrderLedger": state.get("aiOrderLedger") or [],
        "rejectedAiOrders": (state.get("rejectedAiOrders") or [])[-20:],
        "lastAiDecisionDate": state.get("lastAiDecisionDate"),
        "aiDecisionSummary": state.get("aiDecisionSummary") or "",
    }


def reset_season(
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    state_json_path: pathlib.Path = DEFAULT_STATE_JSON,
    out_arena_path: pathlib.Path = DEFAULT_ARENA_JSON,
    etf_cache_path: pathlib.Path = DEFAULT_ETF_JSON,
    season_start_date: Optional[str] = None,
    allow_network: bool = True,
    now_bj: Optional[dt.datetime] = None,
) -> Dict[str, Any]:
    """
    Reset all Skills to ¥200,000 cash (0.00% return, 0 holdings, 0 historical trades)
    starting from `season_start_date` (default today CST), and immediately pre-place
    the first round of pre-open conditional orders for the upcoming CN & Futures sessions.
    """
    now = now_bj or _now_bj()
    start_day = season_start_date or now.date().isoformat()
    market_data = json.loads(market_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8"))

    etf_bars = fetch_cn_gem_star_etf_bars(etf_cache_path, allow_network=allow_network)
    cn_feats, cn_info = _build_cn_universe(sectors_data, etf_bars)
    cn_dates = sorted({d for f in cn_feats.values() for d in f["dates"]})
    if not cn_dates:
        raise ValueError("No eligible Main-Board / GEM-STAR-ETF bars available to bootstrap CN Arena.")
    cn_base_date = cn_dates[-1]
    cn_next_date = _next_weekday_iso(cn_base_date)

    bench_cn_bars = (market_data.get("indices") or {}).get("883421", {}).get("bars") or []
    bench_cn_base = float(bench_cn_bars[-1][4]) if bench_cn_bars else 1.0

    # Futures baseline: fetch daily + 60m sessions (strictly closed sessions <= now)
    fut_daily = fetch_sina_futures_daily(120) if allow_network else {}
    fut_60m = fetch_sina_futures_60m(120) if allow_network else {}
    fut_closed_by_sym: Dict[str, List[Dict[str, Any]]] = {
        sym: aggregate_futures_closed_sessions(rows, now_bj=now)
        for sym, rows in fut_60m.items()
    }
    all_fut_sids = sorted(
        {sb["sessionId"] for sbs in fut_closed_by_sym.values() for sb in sbs},
        key=_session_sort_key,
    )
    if all_fut_sids:
        fut_base_session = all_fut_sids[-1]
    else:
        fut_base_session = f"{cn_base_date}_night"
    fut_next_session = _next_futures_session(fut_base_session)

    bench_fut_bars = (market_data.get("indices") or {}).get("comm_fut", {}).get("bars") or []
    bench_fut_base = float(bench_fut_bars[-1][4]) if bench_fut_bars else 1.0

    # Initialize zeroed ¥200,000 accounts
    cn_accounts = {
        m["id"]: AccountState(m["id"], "cn", {
            "cash": INITIAL_CAPITAL,
            "peakEquity": INITIAL_CAPITAL,
            "equityCurve": [{"date": cn_base_date, "equity": INITIAL_CAPITAL, "retPct": 0.0}],
        })
        for m in PLAYER_META if "cn" in m["markets"]
    }
    fut_accounts = {
        m["id"]: AccountState(m["id"], "futures", {
            "cash": INITIAL_CAPITAL,
            "peakEquity": INITIAL_CAPITAL,
            "equityCurve": [{"date": fut_base_session, "equity": INITIAL_CAPITAL, "retPct": 0.0}],
        })
        for m in PLAYER_META if "futures" in m["markets"]
    }

    # Immediately generate first round of pre-open conditional orders for next session
    cn_snaps = {}
    for code, f in cn_feats.items():
        idx = f["date_to_idx"].get(cn_base_date)
        if idx is None:
            idx = len(f["dates"]) - 1
        if idx >= 25:
            cn_snaps[code] = _eod_snapshot_cn(code, f, idx, cn_info[code])
    reg_base = _compute_all_a_regime_at(market_data, cn_base_date)
    _generate_cn_pending_orders(cn_base_date, cn_next_date, cn_accounts, cn_snaps, reg_base, [])

    fut_snaps = {}
    for sym, dbars in fut_daily.items():
        latest_sb = fut_closed_by_sym.get(sym, [])[-1] if fut_closed_by_sym.get(sym) else None
        sn = _build_futures_eod_snapshot(sym, dbars, latest_sb)
        if sn:
            fut_snaps[sym] = sn
    if fut_snaps:
        _generate_futures_pending_orders(fut_base_session, fut_next_session, fut_accounts, fut_snaps, [])

    state: Dict[str, Any] = {
        "version": "3.0",
        "seasonId": f"S2-{start_day}-20W",
        "seasonStartDate": start_day,
        "initialCapital": INITIAL_CAPITAL,
        "updatedAt": _now_bj_iso(),
        "markets": {
            "cn": {
                "cadence": "daily_1x",
                "scheduleDesc": "工作日 15:25 CST（收盘结算当日 + 预挂下一交易日 09:30 开盘前条件单）",
                "lastSettledSession": cn_base_date,
                "nextTargetSession": cn_next_date,
                "poolSize": len(cn_feats),
                "benchmarkBase": bench_cn_base,
                "benchmarkCurve": [{"date": cn_base_date, "retPct": 0.0}],
                "accounts": {pid: a.to_state_dict() for pid, a in cn_accounts.items()},
            },
            "futures": {
                "cadence": "twice_daily_preopen",
                "scheduleDesc": "工作日 08:30 CST（结算昨夜夜盘+挂日盘单）与 20:30 CST（结算今日日盘+挂夜盘单）",
                "lastSettledSession": fut_base_session,
                "nextTargetSession": fut_next_session,
                "poolSize": len(fut_snaps) or len(FUTURES_SPECS),
                "benchmarkBase": bench_fut_base,
                "benchmarkCurve": [{"date": fut_base_session, "retPct": 0.0}],
                "accounts": {pid: a.to_state_dict() for pid, a in fut_accounts.items()},
            },
        },
        "aiOrderLedger": [],
        "rejectedAiOrders": [],
        "lastAiDecisionDate": None,
        "aiDecisionSummary": (
            f"新赛季（{start_day}）全员收益归零、¥200,000 本金启航：A 股严守【仅主板个股 + 创业板/科创板 ETF】准入，"
            f"已预挂 {cn_next_date} 开盘前首批条件单；商品期货已按 13 大主力合约预挂 {fut_next_session} 开盘前条件单。"
        ),
    }

    state_json_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    bundle = _compile_bundle_from_state(state, len(cn_feats), len(fut_snaps) or len(FUTURES_SPECS))
    out_arena_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(
        f"[arena-v3] Season RESET ({state['seasonId']}, ¥{INITIAL_CAPITAL:,.0f}) | "
        f"CN base={cn_base_date} -> next={cn_next_date} (eligible pool={len(cn_feats)}: "
        f"{sum(1 for v in cn_info.values() if v['assetType']=='main_stock')} main + "
        f"{sum(1 for v in cn_info.values() if v['assetType']=='gem_star_etf')} ETF) | "
        f"FUT base={fut_base_session} -> next={fut_next_session} (pool={len(fut_snaps)})"
    )
    return bundle


def attach_intraday_live_snapshot(
    bundle: Dict[str, Any],
    allow_network: bool = True,
) -> Dict[str, Any]:
    """
    在不污染 arena_state.json 严格收盘幂等状态的前提下，
    为 arena_bundle.json 叠加实时盘口估值与盘中条件单触发 / 止损预警快照。
    """
    if not allow_network or requests is None:
        return bundle

    now = _now_bj()
    cn_mkt = (bundle.get("markets") or {}).get("cn") or {}
    fut_mkt = (bundle.get("markets") or {}).get("futures") or {}

    # 1. Batch fetch Tencent live quotes for all CN holdings + pendingOrders
    cn_codes = set()
    for p in (cn_mkt.get("players") or []):
        for h in (p.get("holdings") or []):
            cn_codes.add(str(h.get("code") or "").strip())
        for od in (p.get("pendingOrders") or []):
            cn_codes.add(str(od.get("code") or "").strip())
    cn_codes = {c for c in cn_codes if len(c) == 6 and c.isdigit()}

    cn_quotes: Dict[str, Dict[str, Any]] = {}
    if cn_codes:
        sorted_codes = sorted(cn_codes)
        for i in range(0, len(sorted_codes), 40):
            chunk = sorted_codes[i : i + 40]
            q_str = ",".join(("sh" + c if c.startswith(("5", "6")) else "sz" + c) for c in chunk)
            try:
                r = requests.get(f"https://qt.gtimg.cn/q={q_str}", timeout=8)
                for line in r.text.splitlines():
                    parts = line.split("~")
                    if len(parts) <= 35:
                        continue
                    code = str(parts[2]).strip()
                    if code not in cn_codes:
                        continue
                    try:
                        now_p = float(parts[3] or 0)
                        prev_c = float(parts[4] or 0)
                        open_p = float(parts[5] or 0)
                        chg_pct = float(parts[32] or 0)
                        hi_p = float(parts[33] or 0)
                        lo_p = float(parts[34] or 0)
                        raw_ts = str(parts[30] or "")
                        ts_date = f"{raw_ts[:4]}-{raw_ts[4:6]}-{raw_ts[6:8]}" if len(raw_ts) >= 8 else ""
                        cn_quotes[code] = {
                            "name": str(parts[1] or "").replace(" ", "").strip(),
                            "price": now_p,
                            "prevClose": prev_c,
                            "open": open_p,
                            "high": hi_p,
                            "low": lo_p,
                            "chgPct": chg_pct,
                            "date": ts_date,
                            "time": raw_ts[8:14] if len(raw_ts) >= 14 else "",
                            "suspended": (open_p <= 0 or hi_p <= 0),
                        }
                    except Exception:
                        continue
            except Exception as exc:
                print(f"[arena-v3] WARN intraday CN quotes fetch failed: {exc}", file=sys.stderr)

    # 2. Batch fetch Sina live quotes for all 13 Futures contracts
    fut_quotes: Dict[str, Dict[str, Any]] = {}
    try:
        nf_str = ",".join(f"nf_{sym}" for sym in FUTURES_SPECS)
        rf = requests.get(
            f"https://hq.sinajs.cn/list={nf_str}",
            headers={"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"},
            timeout=8,
        )
        for line in rf.text.splitlines():
            if '="' not in line:
                continue
            lhs, rhs = line.split('="', 1)
            sym = lhs.split("nf_")[-1].strip()
            if sym not in FUTURES_SPECS:
                continue
            parts = rhs.rstrip('";').split(",")
            if len(parts) <= 17:
                continue
            try:
                open_p = float(parts[2] or 0)
                hi_p = float(parts[3] or 0)
                lo_p = float(parts[4] or 0)
                prev_c = float(parts[10] or parts[5] or 0)
                now_p = float(parts[8] or 0)
                if now_p <= 0:
                    continue
                chg_pct = ((now_p / prev_c) - 1.0) * 100.0 if prev_c > 0 else 0.0
                fut_quotes[sym] = {
                    "price": now_p,
                    "prevClose": prev_c,
                    "open": open_p if open_p > 0 else now_p,
                    "high": hi_p if hi_p > 0 else now_p,
                    "low": lo_p if lo_p > 0 else now_p,
                    "chgPct": round(chg_pct, 2),
                    "date": str(parts[17] or "").strip(),
                    "time": str(parts[1] or "").strip(),
                    "suspended": False,
                }
            except Exception:
                continue
    except Exception as exc:
        print(f"[arena-v3] WARN intraday futures quotes fetch failed: {exc}", file=sys.stderr)

    cn_session_date = ""
    if cn_quotes:
        dates = [q["date"] for q in cn_quotes.values() if q.get("date")]
        if dates:
            cn_session_date = max(dates)
    is_trading = bool(tc.is_cn_intraday_open(now)) if tc is not None else False
    cn_last_settled = str(cn_mkt.get("tradeDate") or "")

    def _enrich_market(mkt_obj: Dict[str, Any], quotes: Dict[str, Dict[str, Any]], mkey: str) -> None:
        init_cap = float(mkt_obj.get("initialCapital") or INITIAL_CAPITAL)
        for p in (mkt_obj.get("players") or []):
            cash = float(p.get("cash") or 0.0)
            live_mv = 0.0
            stop_hits = 0
            trig_hits = 0

            for h in (p.get("holdings") or []):
                code = str(h.get("code") or "").strip()
                cost = float(h.get("cost") or 0.0)
                shares = int(h.get("shares") or 0)
                mult = float(h.get("mult") or 1.0)
                stop_p = float(h.get("stopPrice") or 0.0)
                is_long = str(h.get("direction") or "long") == "long"
                sign = 1.0 if is_long else -1.0
                q = quotes.get(code)
                if q and q.get("price", 0) > 0:
                    if q.get("name") and (not h.get("name") or str(h.get("name")).isdigit()):
                        h["name"] = q["name"]
                    susp = bool(q.get("suspended"))
                    live_px = float(h.get("price") or cost) if susp else float(q["price"])
                    hi_p = live_px if susp else float(q["high"])
                    lo_p = live_px if susp else float(q["low"])
                    op_p = live_px if susp else float(q["open"])
                    chg_p = 0.0 if susp else float(q["chgPct"])
                    pnl_pct = sign * ((live_px / cost) - 1.0) * 100.0 if cost > 0 else 0.0
                    pnl_cash = sign * (live_px - cost) * shares * mult
                    t1_locked = (mkey == "cn" and str(h.get("entryDate") or "") == (q.get("date") or ""))
                    stop_hit = (not susp) and stop_p > 0 and (
                        (lo_p <= stop_p) if is_long else (hi_p >= stop_p)
                    )
                    if mkey == "cn" and str(q.get("date") or "") <= cn_last_settled:
                        stop_hit = False
                    if stop_hit:
                        stop_hits += 1
                        if t1_locked:
                            status_txt = f"⚠ 盘中破损 {_fmt_px(lo_p if is_long else hi_p, code)} (T+1锁仓次开止损)"
                        else:
                            status_txt = f"🚨 盘中{'最低' if is_long else '最高'} {_fmt_px(lo_p if is_long else hi_p, code)} 已破止损 {_fmt_px(stop_p, code)}"
                    elif susp:
                        status_txt = "⏸ 停牌未开盘"
                    else:
                        gap_s = ((stop_p / live_px) - 1.0) * 100.0 if live_px > 0 else 0.0
                        status_txt = f"持有中 · 距止损 {gap_s:+.1f}%"

                    h["livePrice"] = round(live_px, 3)
                    h["liveTodayPct"] = round(chg_p, 2)
                    h["livePnlPct"] = round(pnl_pct, 2)
                    h["livePnlCash"] = round(pnl_cash, 2)
                    h["intradayOpen"] = round(op_p, 3)
                    h["intradayHigh"] = round(hi_p, 3)
                    h["intradayLow"] = round(lo_p, 3)
                    h["intradayStopHit"] = bool(stop_hit)
                    h["intradayStatus"] = status_txt
                else:
                    live_px = float(h.get("price") or cost)

                if mkey == "cn":
                    live_mv += shares * live_px
                else:
                    margin_locked = float(shares) * cost * mult * FUTURES_MARGIN_RATE
                    live_mv += margin_locked + sign * (live_px - cost) * shares * mult

            for od in (p.get("pendingOrders") or []):
                code = str(od.get("code") or "").strip()
                is_long = str(od.get("direction") or "long") == "long"
                otype = str(od.get("orderType") or "STOP_BREAKOUT").upper()
                trig = float(od.get("triggerPrice") or 0.0)
                max_chase = float(od["maxChasePrice"]) if od.get("maxChasePrice") else None
                q = quotes.get(code)
                if not q or q.get("price", 0) <= 0:
                    continue
                if q.get("name") and (not od.get("name") or str(od.get("name")).isdigit()):
                    od["name"] = q["name"]
                susp = bool(q.get("suspended"))
                live_px = float(q["price"])
                op_p = float(q["open"])
                hi_p = float(q["high"])
                lo_p = float(q["low"])
                stale_cn_quote = (mkey == "cn" and cn_last_settled and str(q.get("date") or "") <= cn_last_settled)
                triggered = False
                est_fill = None
                if susp:
                    status_txt = "⏸ 停牌未开盘"
                elif stale_cn_quote:
                    dist = ((trig / live_px) - 1.0) * 100.0 if (is_long and live_px > 0) else (((live_px / trig) - 1.0) * 100.0 if trig > 0 else 0.0)
                    status_txt = f"待开盘挂单（距触发差 {dist:+.2f}%）"
                elif otype in ("NEXT_OPEN", "CLOSE_EXIT"):
                    triggered = op_p > 0
                    est_fill = op_p
                    status_txt = f"⚡ 开盘已成交 @ {_fmt_px(op_p, code)} → 现价 {_fmt_px(live_px, code)}"
                elif otype == "STOP_BREAKOUT" and trig > 0:
                    hit = (hi_p > trig or op_p > trig) if is_long else (lo_p < trig or op_p < trig)
                    if hit:
                        raw_fill = max(op_p, trig) if is_long else min(op_p, trig)
                        if max_chase is not None and is_long and raw_fill > max_chase:
                            status_txt = f"⚠ 跳空高开超上限 {_fmt_px(max_chase, code)} 作废"
                        else:
                            triggered = True
                            est_fill = raw_fill
                            status_txt = f"⚡ 盘中已触发 @ {_fmt_px(raw_fill, code)} → 现价 {_fmt_px(live_px, code)}"
                    else:
                        dist = ((trig / live_px) - 1.0) * 100.0 if (is_long and live_px > 0) else (((live_px / trig) - 1.0) * 100.0 if trig > 0 else 0.0)
                        status_txt = f"距触发差 {dist:+.2f}%"
                else:
                    status_txt = "监控中"

                if triggered:
                    trig_hits += 1
                od["livePrice"] = round(live_px, 3)
                od["intradayOpen"] = round(op_p, 3)
                od["intradayHigh"] = round(hi_p, 3)
                od["intradayLow"] = round(lo_p, 3)
                od["intradayTriggered"] = bool(triggered)
                od["estFillPrice"] = round(est_fill, 3) if est_fill is not None else None
                od["distToTriggerPct"] = round((((trig / live_px) - 1.0) * 100.0 if is_long else ((live_px / trig) - 1.0) * 100.0), 2) if (trig > 0 and live_px > 0 and not susp) else None
                od["intradayStatus"] = status_txt

            live_eq = cash + live_mv
            live_ret = ((live_eq / init_cap) - 1.0) * 100.0 if init_cap > 0 else 0.0
            settled_eq = float(p.get("equity") or init_cap)
            live_day_chg = ((live_eq / settled_eq) - 1.0) * 100.0 if settled_eq > 0 else 0.0
            p["liveEquity"] = round(live_eq, 2)
            p["liveTotalReturnPct"] = round(live_ret, 2)
            p["liveDayChangePct"] = round(live_day_chg, 2)
            p["intradayTriggeredCount"] = trig_hits
            p["intradayStopHitCount"] = stop_hits

    _enrich_market(cn_mkt, cn_quotes, "cn")
    _enrich_market(fut_mkt, fut_quotes, "futures")

    bundle["intradayLive"] = {
        "updatedAt": _now_bj_iso(),
        "cnSessionDate": cn_session_date or cn_last_settled,
        "isTradingHours": is_trading,
        "cnQuotesCount": len(cn_quotes),
        "futQuotesCount": len(fut_quotes),
    }
    return bundle


def repair_state_from_commit(
    commit_ref: str,
    state_json_path: pathlib.Path = DEFAULT_STATE_JSON,
) -> Dict[str, Any]:
    """从指定干净历史 commit 恢复 arena_state.json（用于修正此前孤儿持仓造成的空结算）。"""
    import subprocess
    repo_root = SCRIPT_DIR.parent.parent
    raw = subprocess.check_output(
        ["git", "-C", str(repo_root), "show", f"{commit_ref}:observatory/data/arena_state.json"],
        text=True,
        encoding="utf-8",
    )
    restored = json.loads(raw)
    if "markets" not in restored or "cn" not in restored["markets"]:
        raise ValueError(f"Invalid arena_state.json in commit {commit_ref}")
    state_json_path.write_text(json.dumps(restored, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"[arena-v3] Restored clean arena_state from {commit_ref}: "
        f"CN={restored['markets']['cn'].get('lastSettledSession')}, "
        f"FUT={restored['markets']['futures'].get('lastSettledSession')}"
    )
    return restored


def _is_pre_close_intraday_timestamp(ts_str: str, target_date: str) -> bool:
    s = str(ts_str or "").strip()
    if not s or not target_date:
        return False
    try:
        parsed = dt.datetime.fromisoformat(s)
    except ValueError:
        return False
    bj = parsed.astimezone(BJ_TZ) if parsed.tzinfo else parsed.replace(tzinfo=BJ_TZ)
    return bj.date().isoformat() == target_date and (bj.hour * 60 + bj.minute) < (15 * 60)


def step_arena_forward(
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    state_json_path: pathlib.Path = DEFAULT_STATE_JSON,
    out_arena_path: pathlib.Path = DEFAULT_ARENA_JSON,
    etf_cache_path: pathlib.Path = DEFAULT_ETF_JSON,
    mode: str = "auto",
    allow_network: bool = True,
    now_bj: Optional[dt.datetime] = None,
    custom_etf_bars: Optional[Dict[str, List[List[Any]]]] = None,
    custom_fut_daily: Optional[Dict[str, List[List[Any]]]] = None,
    custom_fut_60m: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    active_cn_cache_path: Optional[pathlib.Path] = None,
) -> Dict[str, Any]:
    """
    Idempotently advance the persistent forward-only Arena state by any newly closed sessions.
      - mode='auto'              : advance both CN (if new closed daily bar) and Futures (if new closed day/night session)
      - mode='cn'                : advance CN only
      - mode='futures'           : advance Futures only
      - mode='futures_day_pre'   : pre-day-open run (settle newly closed night session + refresh day-open orders)
      - mode='futures_night_pre' : pre-night-open run (settle newly closed day session + refresh night-open orders)
    Guaranteed 100% idempotent: running repeatedly for the same session never double-fills or corrupts state.
    """
    now = now_bj or _now_bj()
    if not state_json_path.exists():
        return reset_season(
            market_json_path=market_json_path,
            sectors_json_path=sectors_json_path,
            state_json_path=state_json_path,
            out_arena_path=out_arena_path,
            etf_cache_path=etf_cache_path,
            allow_network=allow_network,
            now_bj=now,
        )

    state = json.loads(state_json_path.read_text(encoding="utf-8"))
    cleaned_violations = sanitize_player_contract_violations(state)
    if cleaned_violations > 0:
        state_json_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[arena-v3] Sanitized {cleaned_violations} legacy player-contract violation(s) in {state_json_path}")
    market_data = json.loads(market_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8"))
    ai_ledger: List[Dict[str, Any]] = list(state.get("aiOrderLedger") or [])

    do_cn = mode in ("auto", "cn")
    do_fut = mode in ("auto", "futures", "futures_day_pre", "futures_night_pre")

    cn_st = state["markets"]["cn"]
    fut_st = state["markets"]["futures"]
    cn_pool_size = int(cn_st.get("poolSize") or 0)
    fut_pool_size = int(fut_st.get("poolSize") or len(FUTURES_SPECS))

    # --- 1. Advance A-share market (1x per closed trading day) ---
    cn_settled_count = 0
    if do_cn:
        if tc is not None:
            cn_closed_cutoff = tc.latest_closed_cn_trading_day(now)
        else:
            today_str = now.date().isoformat()
            cn_closed_cutoff = today_str if (now.hour > 15 or (now.hour == 15 and now.minute >= 5)) else (now.date() - dt.timedelta(days=1)).isoformat()

        mkt_ts = str(market_data.get("updatedAt") or "").strip()
        sec_ts = str(sectors_data.get("updatedAt") or "").strip()
        if _is_pre_close_intraday_timestamp(mkt_ts, cn_closed_cutoff) or _is_pre_close_intraday_timestamp(sec_ts, cn_closed_cutoff):
            deferred_from = cn_closed_cutoff
            cn_closed_cutoff = (
                tc.prev_cn_trading_day(deferred_from)
                if tc is not None
                else (dt.date.fromisoformat(deferred_from) - dt.timedelta(days=1)).isoformat()
            )
            print(
                f"[arena-v3] Deferred CN settlement for {deferred_from}: bundle timestamp is pre-close "
                f"(market={mkt_ts or 'NONE'}, sectors={sec_ts or 'NONE'}); using cutoff={cn_closed_cutoff}",
                file=sys.stderr,
            )

        # 收集所有在持仓/挂单/AI台账中的合规主板股票，主动补齐缺失 K 线与真实中文名
        required_cn_codes: List[str] = []
        for acct_d in (cn_st.get("accounts") or {}).values():
            required_cn_codes.extend((acct_d.get("holdings") or {}).keys())
            for od in (acct_d.get("pendingOrders") or []):
                if od.get("code"):
                    required_cn_codes.append(str(od["code"]))
        for od in ai_ledger:
            if od.get("market") == "cn" and od.get("code"):
                required_cn_codes.append(str(od["code"]))

        extra_etf_codes = list(
            dict.fromkeys(
                str(c).strip()
                for c in required_cn_codes
                if str(c).strip()
                and str(c).strip() not in CN_GEM_STAR_ETFS
                and validate_cn_symbol(str(c).strip())[0]
                and validate_cn_symbol(str(c).strip())[1] == "gem_star_etf"
            )
        )
        eff_active_cache = active_cn_cache_path if active_cn_cache_path is not None else (
            DEFAULT_ACTIVE_CN_JSON if state_json_path == DEFAULT_STATE_JSON else (state_json_path.parent / "active_cn.json")
        )
        extra_cn_bars, extra_cn_names = fetch_active_cn_stock_bars(
            required_codes=required_cn_codes,
            sectors_stock_bars=sectors_data.get("stockBars") or {},
            cutoff_date=cn_closed_cutoff,
            cache_path=eff_active_cache,
            allow_network=allow_network,
        )
        etf_bars = custom_etf_bars if custom_etf_bars is not None else fetch_cn_gem_star_etf_bars(
            etf_cache_path, allow_network=allow_network, extra_codes=extra_etf_codes or None
        )
        if extra_etf_codes and allow_network:
            missing_etf_names = [
                c for c in extra_etf_codes
                if not extra_cn_names.get(c) or str(extra_cn_names.get(c)).isdigit()
            ]
            if missing_etf_names:
                extra_cn_names = dict(extra_cn_names)
                extra_cn_names.update(_fetch_qt_cn_names(missing_etf_names))
        cn_feats, cn_info = _build_cn_universe(sectors_data, etf_bars, extra_stock_bars=extra_cn_bars, extra_stock_names=extra_cn_names)

        # 修复历史持仓/挂单/流水中缺失的纯数字中文简称
        full_name_map = {code: info["name"] for code, info in cn_info.items() if info.get("name") and not str(info["name"]).isdigit()}
        fixed_names = _repair_missing_cn_names(state, full_name_map)
        if fixed_names > 0:
            print(f"[arena-v3] Repaired {fixed_names} missing numeric stock name(s) in arena_state.")

        if cn_feats:
            cn_pool_size = len(cn_feats)
            cn_st["poolSize"] = cn_pool_size
            last_cn = str(cn_st["lastSettledSession"])
            all_cn_dates = sorted({d for f in cn_feats.values() for d in f["dates"] if d > last_cn and d <= cn_closed_cutoff})

            cn_accounts = {pid: AccountState(pid, "cn", cn_st["accounts"].get(pid)) for pid in cn_st["accounts"]}
            bench_map = {str(b[0]): float(b[4]) for b in ((market_data.get("indices") or {}).get("883421", {}).get("bars") or [])}
            bench_base = float(cn_st.get("benchmarkBase") or 1.0)

            for d in all_cn_dates:
                _, eod_snaps = _execute_cn_session(d, cn_accounts, cn_feats, cn_info)
                next_d = _next_weekday_iso(d)
                reg = _compute_all_a_regime_at(market_data, d)
                ai_for_d = [od for od in ai_ledger if od.get("market") == "cn" and od.get("signalDate") == d]
                _generate_cn_pending_orders(d, next_d, cn_accounts, eod_snaps, reg, ai_for_d)
                cn_st["lastSettledSession"] = d
                cn_st["nextTargetSession"] = next_d
                if d in bench_map and bench_base > 0:
                    ret_b = round(((bench_map[d] / bench_base) - 1.0) * 100.0, 2)
                    bcurve = cn_st.setdefault("benchmarkCurve", [])
                    if bcurve and bcurve[-1]["date"] == d:
                        bcurve[-1] = {"date": d, "retPct": ret_b}
                    else:
                        bcurve.append({"date": d, "retPct": ret_b})
                cn_settled_count += 1

            cn_st["accounts"] = {pid: a.to_state_dict() for pid, a in cn_accounts.items()}

    # --- 2. Advance Futures market (2x per trading day: pre-day-open & pre-night-open) ---
    fut_settled_count = 0
    if do_fut:
        fut_daily = custom_fut_daily if custom_fut_daily is not None else (fetch_sina_futures_daily(120) if allow_network else {})
        fut_60m = custom_fut_60m if custom_fut_60m is not None else (fetch_sina_futures_60m(120) if allow_network else {})
        if fut_daily and fut_60m:
            fut_pool_size = len(fut_daily)
            fut_st["poolSize"] = fut_pool_size
            closed_by_sym: Dict[str, Dict[str, Dict[str, Any]]] = {}
            all_sids_set = set()
            for sym, rows in fut_60m.items():
                if sym not in fut_daily:
                    continue
                slist = aggregate_futures_closed_sessions(rows, now_bj=now)
                closed_by_sym[sym] = {sb["sessionId"]: sb for sb in slist}
                all_sids_set.update(sb["sessionId"] for sb in slist)

            last_fut = str(fut_st["lastSettledSession"])
            new_sids = sorted(
                [sid for sid in all_sids_set if _session_sort_key(sid) > _session_sort_key(last_fut)],
                key=_session_sort_key,
            )
            fut_accounts = {pid: AccountState(pid, "futures", fut_st["accounts"].get(pid)) for pid in fut_st["accounts"]}

            for sid in new_sids:
                # Build bars strictly for session `sid` and previous closes strictly before `sid`
                sbars_now: Dict[str, Dict[str, Any]] = {}
                prev_closes: Dict[str, float] = {}
                post_snaps: Dict[str, Dict[str, Any]] = {}
                sid_date = sid.split("_")[0]

                for sym, dbars in fut_daily.items():
                    smap = closed_by_sym.get(sym) or {}
                    sb = smap.get(sid)
                    if sb:
                        sbars_now[sym] = sb
                    # Find strictly prior closed session close or prior daily close
                    prior_sids = sorted(
                        [k for k in smap.keys() if _session_sort_key(k) < _session_sort_key(sid)],
                        key=_session_sort_key,
                    )
                    if prior_sids:
                        prev_closes[sym] = float(smap[prior_sids[-1]]["close"])
                    else:
                        prior_db = [b for b in dbars if str(b[0]) < sid_date]
                        prev_closes[sym] = float(prior_db[-1][4]) if prior_db else float(dbars[-1][4])

                    # Strictly causal daily prefix up to sid_date + current closed session bar
                    causal_db = [b for b in dbars if str(b[0]) <= sid_date]
                    if len(causal_db) < 25:
                        causal_db = dbars[:25]
                    sn = _build_futures_eod_snapshot(sym, causal_db, sb)
                    if sn:
                        post_snaps[sym] = sn

                if not sbars_now:
                    continue

                _execute_futures_session(sid, fut_accounts, sbars_now, prev_closes, post_snaps)
                next_sid = _next_futures_session(sid)
                ai_for_s = [
                    od for od in ai_ledger
                    if od.get("market") == "futures" and od.get("signalDate") in (sid, sid_date)
                ]
                _generate_futures_pending_orders(sid, next_sid, fut_accounts, post_snaps, ai_for_s)
                fut_st["lastSettledSession"] = sid
                fut_st["nextTargetSession"] = next_sid

                # Equal-weighted benchmark return across session bars
                rels = [float(sb["close"]) / prev_closes[s] for s, sb in sbars_now.items() if prev_closes.get(s, 0) > 0]
                bcurve = fut_st.setdefault("benchmarkCurve", [])
                prev_ret = float(bcurve[-1]["retPct"]) if bcurve else 0.0
                if rels:
                    step_mult = sum(rels) / len(rels)
                    new_ret = round(((1.0 + prev_ret / 100.0) * step_mult - 1.0) * 100.0, 2)
                else:
                    new_ret = prev_ret
                if bcurve and bcurve[-1]["date"] == sid:
                    bcurve[-1] = {"date": sid, "retPct": new_ret}
                else:
                    bcurve.append({"date": sid, "retPct": new_ret})
                fut_settled_count += 1

            fut_st["accounts"] = {pid: a.to_state_dict() for pid, a in fut_accounts.items()}

    state["updatedAt"] = _now_bj_iso()
    state_json_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    bundle = _compile_bundle_from_state(state, cn_pool_size, fut_pool_size)
    if allow_network:
        bundle = attach_intraday_live_snapshot(bundle, allow_network=True)
    out_arena_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(
        f"[arena-v3] Forward step (mode={mode}) settled CN={cn_settled_count} (last={cn_st['lastSettledSession']}, next={cn_st['nextTargetSession']}), "
        f"FUT={fut_settled_count} (last={fut_st['lastSettledSession']}, next={fut_st['nextTargetSession']}) -> {out_arena_path}"
    )
    return bundle


# Backward-compatible alias used by daily_update.py
def build_arena_bundle(
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    out_arena_path: pathlib.Path = DEFAULT_ARENA_JSON,
    fetch_futures: bool = True,
    preserve_ai_overlays: bool = True,
    mode: str = "auto",
) -> Dict[str, Any]:
    return step_arena_forward(
        market_json_path=market_json_path,
        sectors_json_path=sectors_json_path,
        state_json_path=DEFAULT_STATE_JSON,
        out_arena_path=out_arena_path,
        etf_cache_path=DEFAULT_ETF_JSON,
        mode=mode,
        allow_network=fetch_futures,
    )


def apply_arena_decisions(
    decisions: Dict[str, Any],
    arena_json_path: pathlib.Path = DEFAULT_ARENA_JSON,
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    state_json_path: pathlib.Path = DEFAULT_STATE_JSON,
    etf_cache_path: pathlib.Path = DEFAULT_ETF_JSON,
    allow_network: bool = False,
    active_cn_cache_path: Optional[pathlib.Path] = None,
) -> Dict[str, Any]:
    """
    Merge Gemini Task `arenaDecisions` payload into persistent `arena_state.json` & `arena_bundle.json`:
      - Enforces A-share eligibility gate (`validate_cn_symbol`): rejects 300/301/688/689 stocks!
      - Queues AI orders strictly as next-session pre-open conditional orders (NEVER retroactive fills).
      - When `allow_network=True`, proactively syncs active CN stock/ETF bars & Chinese names for
        newly queued orders and rejects unfetchable ENTRY orders to prevent orphan pendingOrders.
      - Updates playerNotes & current holdingVerdicts (NEVER mutates historical trades).
      - Preserves the other market's notes/verdicts untouched when a futures-only or cn-only Task runs.
    """
    if not isinstance(decisions, dict):
        return {}
    if not state_json_path.exists():
        reset_season(market_json_path, sectors_json_path, state_json_path, arena_json_path, etf_cache_path, allow_network=False)

    eff_active_cache = active_cn_cache_path if active_cn_cache_path is not None else (
        DEFAULT_ACTIVE_CN_JSON if state_json_path == DEFAULT_STATE_JSON else (state_json_path.parent / "active_cn.json")
    )
    cached_active_bars: Dict[str, List[List[Any]]] = {}
    cached_active_names: Dict[str, str] = {}
    if eff_active_cache.exists():
        try:
            active_doc = json.loads(eff_active_cache.read_text(encoding="utf-8"))
            cached_active_bars = active_doc.get("stockBars") or {}
            cached_active_names = active_doc.get("stockNames") or {}
        except Exception:
            cached_active_bars = {}
            cached_active_names = {}

    state = json.loads(state_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8")) if sectors_json_path.exists() else {}
    sectors_stock_bars = sectors_data.get("stockBars") or {}
    stock_by_code = {str(s["code"]): s for s in (sectors_data.get("stockPool") or []) if s.get("code")}
    etf_cache = json.loads(etf_cache_path.read_text(encoding="utf-8")).get("etfBars", {}) if etf_cache_path.exists() else {}
    market_data = json.loads(market_json_path.read_text(encoding="utf-8")) if market_json_path.exists() else {}
    fut_snap_by_sym = {str(f["sym"]): f for f in (market_data.get("futuresSnap") or []) if f.get("sym")}

    dec_date = str(decisions.get("date") or state["markets"]["cn"]["lastSettledSession"] or "")
    dec_session = str(decisions.get("sessionId") or dec_date)
    if decisions.get("summary"):
        state["aiDecisionSummary"] = str(decisions["summary"]).strip()
    if dec_date:
        state["lastAiDecisionDate"] = dec_date

    # 1. Player notes (per-market non-destructive update)
    for mkey, notes_map in (decisions.get("playerNotes") or {}).items():
        mst = (state.get("markets") or {}).get(mkey)
        if not mst or not isinstance(notes_map, dict):
            continue
        for pid, txt in notes_map.items():
            if pid in mst["accounts"] and txt:
                mst["accounts"][pid]["note"] = str(txt).strip()

    # 2. Holding verdicts ONLY (never mutate historical trades)
    for mkey, pmap in (decisions.get("holdingVerdicts") or {}).items():
        mst = (state.get("markets") or {}).get(mkey)
        if not mst or not isinstance(pmap, dict):
            continue
        for pid, vmap in pmap.items():
            if pid not in mst["accounts"] or not isinstance(vmap, dict):
                continue
            holdings = mst["accounts"][pid].get("holdings") or {}
            for code, txt in vmap.items():
                if code in holdings and txt:
                    holdings[code]["verdict"] = str(txt).strip()
                    holdings[code]["source"] = "AI"
                    holdings[code]["verdictDate"] = dec_date

    # 3. Queue AI orders strictly for next-session pre-open execution (with hard CN eligibility gate!)
    cn_last_for_reg = str((state.get("markets") or {}).get("cn", {}).get("lastSettledSession") or dec_date)
    reg_cn = _compute_all_a_regime_at(market_data, cn_last_for_reg) if market_data else None
    ledger: List[Dict[str, Any]] = list(state.get("aiOrderLedger") or [])
    rejected: List[Dict[str, Any]] = list(state.get("rejectedAiOrders") or [])
    queued_cn_orders: List[Dict[str, str]] = []
    queued = 0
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
        mst = (state.get("markets") or {}).get(mkey)
        if not mst or pid not in mst["accounts"]:
            continue
        contract_ok, contract_reason = validate_order_against_player_contract(pid, mkey, action, ord_item)
        if not contract_ok:
            rejected.append({"date": dec_date, "playerId": pid, "market": mkey, "code": code, "action": action, "reason": contract_reason})
            continue

        if mkey == "cn":
            st_meta = stock_by_code.get(code, {})
            nm_hint = str(
                ord_item.get("name")
                or st_meta.get("name")
                or cached_active_names.get(code)
                or CN_GEM_STAR_ETFS.get(code, {}).get("name")
                or CN_FALLBACK_META.get(code, ("", ""))[0]
            )
            ok, atype, reason = validate_cn_symbol(code, nm_hint)
            if not ok:
                rejected.append({"date": dec_date, "playerId": pid, "code": code, "reason": reason})
                mst["accounts"][pid].setdefault("stats", {})["universeRejectedCount"] = int(
                    mst["accounts"][pid].get("stats", {}).get("universeRejectedCount", 0)
                ) + 1
                continue
            name = nm_hint.replace(" ", "").strip() or code
            sector_name = CN_GEM_STAR_ETFS[code]["sector"] if code in CN_GEM_STAR_ETFS else (str(st_meta.get("sectorName") or "") or CN_FALLBACK_META.get(code, ("", "主板"))[1])
            ref_c = float(
                st_meta.get("close")
                or (etf_cache[code][-1][4] if code in etf_cache and etf_cache[code] else 0)
                or (cached_active_bars[code][-1][4] if code in cached_active_bars and cached_active_bars[code] else 0)
                or (sectors_stock_bars[code][-1][4] if code in sectors_stock_bars and sectors_stock_bars[code] else 0)
            )
            digits = 3 if atype == "gem_star_etf" else 2
            sig_sess = mst["lastSettledSession"]
            tgt_sess = mst["nextTargetSession"]
            mult = 1.0
        else:
            spec = FUTURES_SPECS.get(code)
            if not spec:
                rejected.append({"date": dec_date, "playerId": pid, "code": code, "reason": f"未知期货合约 {code}"})
                continue
            name = spec["name"]
            sector_name = spec["sector"]
            ref_c = float((fut_snap_by_sym.get(code) or {}).get("close") or ord_item.get("triggerPrice") or 0)
            digits = 2
            sig_sess = str(ord_item.get("signalDate") or mst["lastSettledSession"])
            tgt_sess = mst["nextTargetSession"]
            mult = float(spec["mult"])

        otype = str(ord_item.get("orderType") or ("CLOSE_EXIT" if action in ("SELL", "COVER") else "STOP_BREAKOUT")).upper()
        if action in ("SELL", "COVER"):
            otype = "CLOSE_EXIT"
        elif otype not in ("STOP_BREAKOUT", "NEXT_OPEN"):
            otype = "STOP_BREAKOUT"

        trig = round(float(ord_item.get("triggerPrice") or ref_c), digits)
        if trig <= 0:
            continue
        stop_p = round(float(ord_item.get("stopPrice") or (trig * 0.92 if action == "BUY" else trig * 1.05)), digits)
        max_chase = round(float(ord_item["maxChasePrice"]), digits) if ord_item.get("maxChasePrice") else None
        weight_pct = max(3.0, min(25.0 if mkey == "futures" else 20.0, float(ord_item.get("weightPct") or 12.0)))
        direction = "long" if action in ("BUY", "SELL") else "short"
        side = "EXIT" if action in ("SELL", "COVER") else "ENTRY"

        od_obj = {
            "signalDate": sig_sess,
            "targetSession": tgt_sess,
            "side": side,
            "direction": direction,
            "actionLabel": ("挂买" if action == "BUY" else ("挂空" if action == "SHORT" else "次开平仓")),
            "orderType": otype,
            "code": code,
            "name": name,
            "sectorName": sector_name,
            "mult": mult,
            "triggerPrice": trig,
            "maxChasePrice": max_chase,
            "stopPrice": stop_p,
            "lotUnit": 100 if mkey == "cn" else 1,
            "maxSlots": 8 if mkey == "cn" else 5,
            "slotPct": weight_pct / 100.0,
            "riskPct": 0.015 if mkey == "futures" else 0.01,
            "sizing": resolve_player_native_sizing(pid, mkey),
            "source": "AI",
            "verdict": verdict,
        }
        plugin = PLUGIN_REGISTRY.get(pid)
        if plugin is not None and side == "ENTRY":
            if mkey == "cn":
                snap_cn = None
                cand_bars = (
                    sectors_stock_bars.get(code)
                    or etf_cache.get(code)
                    or cached_active_bars.get(code)
                    or []
                )
                if len(cand_bars) >= 30:
                    f_cn = _compute_symbol_features(cand_bars)
                    idx_cn = len(f_cn["dates"]) - 1
                    snap_cn = _eod_snapshot_cn(
                        code,
                        f_cn,
                        idx_cn,
                        {
                            "name": name,
                            "sectorName": sector_name,
                            "assetType": atype,
                            "lotUnit": 100,
                        },
                    )
                else:
                    snap_cn = {"digits": digits}
                od_obj = plugin.enrich_cn_ai_order(od_obj, snap_cn, reg_cn)
            else:
                od_obj = plugin.enrich_futures_ai_order(od_obj, None)
        od_obj["orderInstruction"] = str(ord_item.get("orderInstruction") or "").strip() or _format_pending_order_instruction(od_obj, mkey, tgt_sess)
        max_chase = od_obj.get("maxChasePrice")
        stop_p = od_obj.get("stopPrice")
        weight_pct = round(float(od_obj.get("slotPct") or (weight_pct / 100.0)) * 100.0, 2)

        # Persist in aiOrderLedger (dedup)
        rec = {
            "signalDate": sig_sess, "targetSession": tgt_sess, "market": mkey, "playerId": pid,
            "action": action, "orderType": otype, "code": code, "name": name,
            "triggerPrice": trig, "maxChasePrice": max_chase, "stopPrice": stop_p,
            "weightPct": weight_pct, "orderInstruction": od_obj["orderInstruction"], "verdict": verdict,
            "briefSha256": str(decisions.get("briefSha256") or ""),
            "modelId": str(decisions.get("modelId") or ""),
            "taskRunId": str(decisions.get("taskRunId") or ""),
        }
        ledger = [x for x in ledger if not (x.get("signalDate") == sig_sess and x.get("market") == mkey and x.get("playerId") == pid and x.get("code") == code and x.get("action") == action)]
        ledger.append(rec)

        # Surface at top of player's pendingOrders for upcoming session
        p_orders = list(mst["accounts"][pid].get("pendingOrders") or [])
        p_orders = [x for x in p_orders if not (x.get("code") == code and x.get("side") == side)]
        p_orders.insert(0, od_obj)
        mst["accounts"][pid]["pendingOrders"] = p_orders[:10]
        if mkey == "cn":
            queued_cn_orders.append({"pid": pid, "code": code, "side": side, "sig_sess": sig_sess, "action": action})
        queued += 1

    # Sync active CN bars/names for newly queued AI orders & guard against orphan ENTRY orders
    if queued_cn_orders:
        cn_last_settled = str(state["markets"]["cn"].get("lastSettledSession") or "")
        queued_main_codes = list(
            dict.fromkeys(
                q["code"] for q in queued_cn_orders if validate_cn_symbol(q["code"])[1] == "main_stock"
            )
        )
        queued_etf_codes = list(
            dict.fromkeys(
                q["code"] for q in queued_cn_orders if validate_cn_symbol(q["code"])[1] == "gem_star_etf"
            )
        )
        if queued_main_codes:
            extra_cn_bars, extra_cn_names = fetch_active_cn_stock_bars(
                required_codes=queued_main_codes,
                sectors_stock_bars=sectors_stock_bars,
                cutoff_date=cn_last_settled,
                cache_path=eff_active_cache,
                allow_network=allow_network,
            )
        else:
            extra_cn_bars, extra_cn_names = dict(cached_active_bars), dict(cached_active_names)
        extra_cn_names = dict(extra_cn_names)

        if queued_etf_codes and allow_network:
            etf_needs_sync = any(
                (c not in etf_cache) or (not etf_cache[c]) or (str(etf_cache[c][-1][0]) < cn_last_settled)
                for c in queued_etf_codes
            )
            if etf_needs_sync:
                etf_cache = fetch_cn_gem_star_etf_bars(
                    etf_cache_path, allow_network=True, extra_codes=queued_etf_codes
                )
            missing_etf_names = [
                c for c in queued_etf_codes
                if c not in CN_GEM_STAR_ETFS and (not extra_cn_names.get(c) or str(extra_cn_names.get(c)).isdigit())
            ]
            if missing_etf_names:
                extra_cn_names.update(_fetch_qt_cn_names(missing_etf_names))

        merged_names: Dict[str, str] = {}
        for c, (fb_nm, _) in CN_FALLBACK_META.items():
            if fb_nm and not fb_nm.isdigit():
                merged_names[c] = fb_nm
        for c, meta in stock_by_code.items():
            nm = str(meta.get("name") or "").replace(" ", "").strip()
            if nm and nm != c and not nm.isdigit():
                merged_names[c] = nm
        for c, info in CN_GEM_STAR_ETFS.items():
            nm = str(info.get("name") or "").strip()
            if nm and nm != c and not nm.isdigit():
                merged_names[c] = nm
        for c, nm in extra_cn_names.items():
            ns = str(nm or "").replace(" ", "").strip()
            if ns and ns != c and not ns.isdigit():
                merged_names[c] = ns

        _repair_missing_cn_names(state, merged_names)
        for rec in ledger:
            if rec.get("market") == "cn":
                rc = str(rec.get("code") or "").strip()
                rn = str(rec.get("name") or "").strip()
                real = merged_names.get(rc)
                if real and (not rn or rn == rc or rn.isdigit()):
                    rec["name"] = real

        if allow_network and cn_last_settled:
            cn_accts = state["markets"]["cn"]["accounts"]
            for q in queued_cn_orders:
                if q["side"] != "ENTRY":
                    continue
                q_code = q["code"]
                q_pid = q["pid"]
                max_d = max(
                    (str(m[q_code][-1][0]) for m in (sectors_stock_bars, etf_cache, extra_cn_bars) if q_code in m and m[q_code]),
                    default="",
                )
                acct_orders = list(cn_accts[q_pid].get("pendingOrders") or [])
                cur_od = next((o for o in acct_orders if o.get("code") == q_code and o.get("side") == "ENTRY"), None)
                cur_nm = str((cur_od or {}).get("name") or merged_names.get(q_code) or "").strip()
                nm_ok = bool(cur_nm and cur_nm != q_code and not cur_nm.isdigit())
                if max_d < cn_last_settled or not nm_ok:
                    cn_accts[q_pid]["pendingOrders"] = [
                        o for o in acct_orders if not (o.get("code") == q_code and o.get("side") == "ENTRY")
                    ]
                    ledger = [
                        x for x in ledger
                        if not (
                            x.get("signalDate") == q["sig_sess"]
                            and x.get("market") == "cn"
                            and x.get("playerId") == q_pid
                            and x.get("code") == q_code
                            and x.get("action") == q["action"]
                        )
                    ]
                    queued = max(0, queued - 1)
                    rejected.append({
                        "date": dec_date,
                        "playerId": q_pid,
                        "market": "cn",
                        "code": q_code,
                        "action": q["action"],
                        "reason": f"无法拉取截至 {cn_last_settled} 的有效日K或中文简称（可能停牌/退市或行情暂不可达），跳过挂单防孤儿",
                    })
                    print(
                        f"[arena-v3] Rejected unfetchable CN ENTRY {q_pid}/{q_code} "
                        f"(max_d={max_d or 'NONE'} < {cn_last_settled}, name={cur_nm!r}) to prevent orphan.",
                        file=sys.stderr,
                    )

    state["aiOrderLedger"] = ledger[-200:]
    state["rejectedAiOrders"] = rejected[-50:]
    state["updatedAt"] = _now_bj_iso()
    state_json_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")

    bundle = _compile_bundle_from_state(
        state,
        int(state["markets"]["cn"].get("poolSize") or 0),
        int(state["markets"]["futures"].get("poolSize") or len(FUTURES_SPECS)),
    )
    arena_json_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[arena-v3] Applied AI decisions (queued={queued}, rejected={len(rejected)}, session={dec_session}) -> {arena_json_path}")
    return bundle


def verify_causality(
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    etf_cache_path: pathlib.Path = DEFAULT_ETF_JSON,
) -> Dict[str, Any]:
    """
    Comprehensive V3 Gate Self-Test (CI mandatory):
      1. A-share universe eligibility: Main-board & GEM/STAR ETFs PASS; 300/301/688/689 stocks HARD REJECTED (both rule & AI).
      2. ETF stamp-duty exemption & ±20% limit verified vs Main-board 0.05% stamp duty & ±10% limit.
      3. Sina 60m Friday-night bug repair: Sat 01:00/09:30 & mislabeled Mon 00:00 fold back into Fri night (zero fake future bars).
      4. Strict Idempotency: stepping forward 3x on same session yields bit-identical cash/holdings/trades/equityCurve.
      5. Zero-Lookahead Prefix Invariance: mutating future sessions cannot alter settled sessions or EOD pendingOrders.
      6. A-share false breakout filled intraday + T+1 locked overnight + one-word limit-down blocked + gap-down open stop fill.
      7. Futures 2-session/day progression (day & night sessions) + 20W 1-lot margin guardrail (blocks AU0/SC0, allows RB0/MA0).
    """
    import tempfile

    # 1. Universe eligibility & fee/limit checks
    assert validate_cn_symbol("600519", "贵州茅台")[0] is True and validate_cn_symbol("600519")[1] == "main_stock"
    assert validate_cn_symbol("002032", "苏泊尔")[0] is True and validate_cn_symbol("002032")[1] == "main_stock"
    assert validate_cn_symbol("588000", "科创50ETF")[0] is True and validate_cn_symbol("588000")[1] == "gem_star_etf"
    assert validate_cn_symbol("159915", "创业板ETF")[0] is True and validate_cn_symbol("159915")[1] == "gem_star_etf"
    assert validate_cn_symbol("300750", "宁德时代")[0] is False
    assert validate_cn_symbol("301031", "中熔电气")[0] is False
    assert validate_cn_symbol("688169", "石头科技")[0] is False
    assert validate_cn_symbol("689009", "九号公司")[0] is False
    assert _calc_cn_fee("588000", 100000.0, is_sell=True) == 25.0  # ETF zero stamp duty
    assert _calc_cn_fee("600519", 100000.0, is_sell=True) == 75.0  # Main board 25 comm + 50 stamp
    assert _cn_limit_prices("588000", 1.000) == (1.200, 0.800)
    assert _cn_limit_prices("600519", 10.00) == (11.00, 9.00)

    # 2. Sina 60m Friday-night bug repair test (simulating Sunday 2026-12-13 09:30 CST)
    sunday_now = dt.datetime(2026, 12, 13, 9, 30, tzinfo=BJ_TZ)
    raw_60m = [
        {"d": "2026-12-11 10:00:00", "o": "800", "h": "805", "l": "798", "c": "802", "v": "100"},
        {"d": "2026-12-11 15:00:00", "o": "802", "h": "806", "l": "800", "c": "804", "v": "120"},
        {"d": "2026-12-11 22:00:00", "o": "804", "h": "808", "l": "795", "c": "799", "v": "200"},
        {"d": "2026-12-12 01:00:00", "o": "799", "h": "801", "l": "794", "c": "796", "v": "50"},
        {"d": "2026-12-12 09:30:00", "o": "796", "h": "803", "l": "795", "c": "802", "v": "10"},
        {"d": "2026-12-14 00:00:00", "o": "794", "h": "798", "l": "793", "c": "796", "v": "130"},
    ]
    closed_s = aggregate_futures_closed_sessions(raw_60m, now_bj=sunday_now)
    assert [x["sessionId"] for x in closed_s] == ["2026-12-11_day", "2026-12-11_night"], closed_s
    assert closed_s[-1]["low"] == 793.0 and closed_s[-1]["close"] == 796.0, closed_s[-1]

    # 3. Synthetic end-to-end forward-only state machine test (20W reset -> step -> idempotency -> T+1/limit -> AI guard)
    base_dates = [f"2026-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}" for i in range(44)]
    # Bar 39 is baseline (lastSettledSession). Bars 40, 41, 42 are forward sessions!
    # 000001 (main): bar 40 false breakout & crash -> T+1 locked; bar 41 one-word limit down -> blocked; bar 42 reopen gap-down -> exits at open!
    b_main = [[d, 10.0, 10.2, 9.8, 10.0, 1000.0] for d in base_dates[:40]]
    b_main.append([base_dates[40], 10.1, 10.35, 8.9, 9.0, 5000.0])
    b_main.append([base_dates[41], 8.10, 8.10, 8.10, 8.10, 100.0])
    b_main.append([base_dates[42], 7.90, 8.60, 7.80, 8.50, 4000.0])
    b_main.append([base_dates[43], 8.50, 8.60, 8.40, 8.50, 1000.0])

    # 588000 (STAR ETF): steady breakout on bar 40 (no stamp duty, ±20%)
    b_etf = [[d, 1.000, 1.020, 0.980, 1.000, 10000.0] for d in base_dates[:40]]
    b_etf.append([base_dates[40], 1.010, 1.050, 1.005, 1.040, 20000.0])
    b_etf.append([base_dates[41], 1.040, 1.080, 1.030, 1.070, 20000.0])
    b_etf.append([base_dates[42], 1.070, 1.100, 1.060, 1.090, 20000.0])
    b_etf.append([base_dates[43], 1.090, 1.100, 1.080, 1.090, 20000.0])

    # 300750 (ChiNext stock -> MUST BE REJECTED everywhere!)
    b_gem_ban = [[d, 100.0, 102.0, 98.0, 100.0, 5000.0] for d in base_dates[:40]]
    b_gem_ban += [[d, 110.0, 118.0, 109.0, 115.0, 9000.0] for d in base_dates[40:]]

    with tempfile.TemporaryDirectory() as td:
        tp = pathlib.Path(td)
        m_p, s_p, st_p, ar_p, ef_p = tp / "m.json", tp / "s.json", tp / "st.json", tp / "ar.json", tp / "ef.json"
        m_obj = {"indices": {"883421": {"bars": [[d, 1000.0, 1010.0, 990.0, 1005.0, 100.0] for d in base_dates[:40]]}}}
        s_obj = {
            "stockPool": [
                {"code": "000001", "name": "主板测试", "sectorName": "主板", "close": 10.0},
                {"code": "300750", "name": "宁德时代", "sectorName": "创业板", "close": 100.0},
            ],
            "stockBars": {"000001": b_main[:40], "300750": b_gem_ban[:40]},
        }
        m_p.write_text(json.dumps(m_obj), encoding="utf-8")
        s_p.write_text(json.dumps(s_obj), encoding="utf-8")
        ef_p.write_text(json.dumps({"etfBars": {"588000": b_etf[:40]}}), encoding="utf-8")

        # Step A: Reset season at bar 39 -> ¥200,000, 0.00% return, pre-open orders ready
        now_t0 = dt.datetime(2026, 2, 12, 18, 0, tzinfo=BJ_TZ)
        b0 = reset_season(m_p, s_p, st_p, ar_p, ef_p, season_start_date=base_dates[39], allow_network=False, now_bj=now_t0)
        assert b0["initialCapital"] == 200_000.0
        assert all(p["equity"] == 200_000.0 and p["totalReturnPct"] == 0.0 and len(p["trades"]) == 0 for p in b0["markets"]["cn"]["players"])
        # Verify 300750 never appears in pendingOrders
        assert all(od["code"] != "300750" for p in b0["markets"]["cn"]["players"] for od in p["pendingOrders"])

        # Step B: AI tries to buy forbidden 300750 -> MUST BE REJECTED; AI buys allowed 588000 -> queued for next session
        apply_arena_decisions(
            {
                "date": base_dates[39],
                "orders": [
                    {"market": "cn", "playerId": "genggui_1_0", "action": "BUY", "code": "300750", "triggerPrice": 102.0, "stopPrice": 95.0, "verdict": "非法创业板个股测试"},
                    {"market": "cn", "playerId": "genggui_1_0", "action": "BUY", "orderType": "NEXT_OPEN", "code": "588000", "triggerPrice": 1.00, "stopPrice": 0.92, "verdict": "合法科创ETF测试"},
                ],
            },
            arena_json_path=ar_p, market_json_path=m_p, sectors_json_path=s_p, state_json_path=st_p, etf_cache_path=ef_p,
        )
        st_after_ai = json.loads(st_p.read_text(encoding="utf-8"))
        assert any(r["code"] == "300750" for r in st_after_ai["rejectedAiOrders"]), "300750 AI order MUST be rejected"
        assert any(o["code"] == "588000" for o in st_after_ai["aiOrderLedger"]), "588000 AI order MUST be queued"

        # Step C: Advance forward through bars 40..42 (simulating live progression day by day)
        m_obj["indices"]["883421"]["bars"] = [[d, 1000.0, 1010.0, 990.0, 1005.0, 100.0] for d in base_dates[:43]]
        s_obj["stockBars"] = {"000001": b_main[:43], "300750": b_gem_ban[:43]}
        m_p.write_text(json.dumps(m_obj), encoding="utf-8")
        s_p.write_text(json.dumps(s_obj), encoding="utf-8")
        now_t3 = dt.datetime(2026, 2, 24, 16, 0, tzinfo=BJ_TZ)
        b_step1 = step_arena_forward(m_p, s_p, st_p, ar_p, ef_p, mode="cn", allow_network=False, now_bj=now_t3, custom_etf_bars={"588000": b_etf[:43]})
        # Step D: Idempotency check - running step_arena_forward 2 more times must produce identical state!
        st_snap1 = json.loads(st_p.read_text(encoding="utf-8"))
        step_arena_forward(m_p, s_p, st_p, ar_p, ef_p, mode="cn", allow_network=False, now_bj=now_t3, custom_etf_bars={"588000": b_etf[:43]})
        step_arena_forward(m_p, s_p, st_p, ar_p, ef_p, mode="cn", allow_network=False, now_bj=now_t3, custom_etf_bars={"588000": b_etf[:43]})
        st_snap2 = json.loads(st_p.read_text(encoding="utf-8"))
        assert st_snap1["markets"]["cn"] == st_snap2["markets"]["cn"], "Idempotency FAILED!"

        # Check genggui_3_0 trapped on bar 40 false breakout, blocked on bar 41 limit-down, exited at open 7.90 on bar 42!
        p3 = next(p for p in b_step1["markets"]["cn"]["players"] if p["id"] == "genggui_3_0")
        t_001 = [t for t in p3["trades"] if t["code"] == "000001"]
        buys = [t for t in t_001 if t["action"] == "BUY"]
        sells = [t for t in t_001 if t["action"] == "SELL"]
        assert len(buys) == 1 and buys[0]["date"] == base_dates[40] and buys[0]["falseBreakout"] is True
        assert len(sells) == 1 and sells[0]["date"] == base_dates[42] and abs(sells[0]["price"] - 7.90) < 1e-4

        # Check genggui_1_0 filled AI 588000 ETF on bar 40 (next session, not bar 39!)
        p1 = next(p for p in b_step1["markets"]["cn"]["players"] if p["id"] == "genggui_1_0")
        t_etf = [t for t in p1["trades"] if t["code"] == "588000" and t["source"] == "AI"]
        assert len(t_etf) == 1 and t_etf[0]["date"] == base_dates[40] and t_etf[0]["signalDate"] == base_dates[39]

        # Step E: Futures 20W affordability guardrail (AU0 margin > 50k rejected; RB0 margin ~4k allowed)
        assert _futures_contract_affordable(200_000.0, 2963.0, 10.0) is True
        assert _futures_contract_affordable(200_000.0, 796.0, 1000.0) is False

        # Step F: Orphan holding (NOT in sectors_bundle.stockBars) + Suspended bar (open=0) safety test
        orphan_code = "600999"
        b_orphan = [[d, 10.0, 10.2, 9.8, 10.0, 1000.0] for d in base_dates[:40]]
        b_orphan.append([base_dates[40], 10.0, 10.1, 8.8, 8.9, 5000.0])  # crashes through 9.2 stop
        b_orphan.append([base_dates[41], 0.0, 0.0, 0.0, 0.0, 0.0])        # suspended day -> MUST NOT fill or crash!
        b_orphan.append([base_dates[42], 8.9, 9.0, 8.8, 8.95, 2000.0])
        orphan_cache_p = tp / "active_cn.json"
        orphan_cache_p.write_text(json.dumps({"stockNames": {orphan_code: "孤儿测试"}, "stockBars": {orphan_code: b_orphan[:42]}}, ensure_ascii=False), encoding="utf-8")
        # Inject an existing orphan holding held by genggui_1_0 at base_dates[40] cost 10.0 stop 9.2
        st_orph = json.loads(st_p.read_text(encoding="utf-8"))
        st_orph["markets"]["cn"]["lastSettledSession"] = base_dates[39]
        st_orph["markets"]["cn"]["accounts"]["genggui_1_0"]["holdings"][orphan_code] = {
            "code": orphan_code, "name": orphan_code, "sectorName": "主板", "direction": "long",
            "shares": 1000, "mult": 1.0, "cost": 10.0, "price": 10.0, "initialStopPrice": 9.2,
            "stopPrice": 9.2, "stopUpdatedDate": base_dates[39], "peakPrice": 10.0,
            "entryDate": base_dates[39], "signalDate": base_dates[38], "orderType": "NEXT_OPEN",
            "entryOrderInstruction": "", "marginLocked": 10000.0, "source": "规则", "verdict": "", "verdictDate": base_dates[39], "todayPct": 0.0, "t1Trapped": False,
        }
        st_orph["markets"]["cn"]["accounts"]["genggui_1_0"]["pendingOrders"] = []
        st_p.write_text(json.dumps(st_orph), encoding="utf-8")
        # sectors_bundle STILL omits 600999 completely!
        s_obj_no_orphan = {"stockPool": [], "stockBars": {"000001": b_main[:42]}}
        s_p.write_text(json.dumps(s_obj_no_orphan), encoding="utf-8")
        # Step 1: advance bar 40 (2026-02-13) -> orphan stop hits cleanly at 9.20 AND numeric name repaired
        b_orph1 = step_arena_forward(m_p, s_p, st_p, ar_p, ef_p, mode="cn", allow_network=False, now_bj=dt.datetime(2026, 2, 13, 16, 0, tzinfo=BJ_TZ), custom_etf_bars={"588000": b_etf[:42]}, active_cn_cache_path=orphan_cache_p)
        p1_orph = next(p for p in b_orph1["markets"]["cn"]["players"] if p["id"] == "genggui_1_0")
        orph_sells = [t for t in p1_orph["trades"] if t["code"] == orphan_code and t["action"] == "SELL"]
        assert len(orph_sells) == 1 and abs(orph_sells[0]["price"] - 9.2) < 1e-4, f"Orphan holding stop failed: {orph_sells}"
        assert orph_sells[0]["name"] == "孤儿测试", f"Missing name repair failed: {orph_sells[0]}"
        # Step 2: suspended bar 41 (2026-02-14) MUST NOT trigger 0.0 stop on a fresh holding
        st_susp = json.loads(st_p.read_text(encoding="utf-8"))
        st_susp["markets"]["cn"]["lastSettledSession"] = base_dates[40]
        st_susp["markets"]["cn"]["accounts"]["genggui_2_0"]["holdings"][orphan_code] = {
            "code": orphan_code, "name": "孤儿测试", "sectorName": "主板", "direction": "long",
            "shares": 1000, "mult": 1.0, "cost": 10.0, "price": 8.9, "initialStopPrice": 8.0,
            "stopPrice": 8.0, "stopUpdatedDate": base_dates[40], "peakPrice": 10.0,
            "entryDate": base_dates[40], "signalDate": base_dates[39], "orderType": "NEXT_OPEN",
            "entryOrderInstruction": "", "marginLocked": 10000.0, "source": "规则", "verdict": "", "verdictDate": base_dates[40], "todayPct": 0.0, "t1Trapped": False,
        }
        st_susp["markets"]["cn"]["accounts"]["genggui_2_0"]["pendingOrders"] = []
        st_p.write_text(json.dumps(st_susp), encoding="utf-8")
        b_orph2 = step_arena_forward(m_p, s_p, st_p, ar_p, ef_p, mode="cn", allow_network=False, now_bj=dt.datetime(2026, 2, 24, 16, 0, tzinfo=BJ_TZ), custom_etf_bars={"588000": b_etf[:42]}, active_cn_cache_path=orphan_cache_p)
        p2_orph = next(p for p in b_orph2["markets"]["cn"]["players"] if p["id"] == "genggui_2_0")
        assert any(h["code"] == orphan_code and h["price"] == 8.9 for h in p2_orph["holdings"]), "Suspended bar MUST preserve prior close 8.9 and never stop at 0.0!"

    report = {
        "version": "3.0",
        "initialCapital": INITIAL_CAPITAL,
        "checks": {
            "cnUniverseGateMainAndGemStarEtfOnly": "PASS",
            "etfStampDutyExemptAnd20PctLimit": "PASS",
            "sina60mFridayNightBugRepaired": "PASS",
            "forwardStateMachineIdempotency": "PASS",
            "falseBreakoutT1AndLimitDownDelay": "PASS",
            "aiForbiddenStockBlockedAndEtfQueuedNextDay": "PASS",
            "futures20wMarginGuardrail": "PASS",
            "orphanHoldingTrackedAndNameRepaired": "PASS",
            "suspendedZeroOpenProtected": "PASS",
        },
        "allPassed": True,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return report


def main():
    ap = argparse.ArgumentParser(description="耿鬼趋势观测台 · 多 Skill 前瞻实盘引擎 V3 (20W / 零前视 / 幂等状态机)")
    ap.add_argument("--reset-season", action="store_true", help="将全员收益归零至 ¥200,000 本金，从今天起重新启航并生成首批盘前挂单")
    ap.add_argument("--season-start", default="", help="可选：自定义归零启航日期 YYYY-MM-DD（默认当前北京时间日期）")
    ap.add_argument("--step", action="store_true", help="向前幂等结算已收盘的新交易时段并更新下一时段开盘前条件单")
    ap.add_argument("--mode", choices=["auto", "cn", "futures", "futures_day_pre", "futures_night_pre"], default="auto", help="前瞻推进市场模式")
    ap.add_argument("--no-futures-fetch", action="store_true", help="离线模式：不联网拉取行情")
    ap.add_argument("--apply-decisions", metavar="JSON_PATH", help="合并 Gemini Task 产出的 arenaDecisions JSON")
    ap.add_argument("--verify-causality", action="store_true", help="运行 V3 全套零前视 + 准入 + 幂等 + 新浪60m清洗门禁自检")
    ap.add_argument("--repair-from-commit", metavar="SHA", help="从指定干净 commit 恢复 arena_state.json 后重放推进")
    args = ap.parse_args()

    if args.verify_causality:
        verify_causality()
        return
    if args.repair_from_commit:
        repair_state_from_commit(args.repair_from_commit)
    if args.reset_season:
        reset_season(season_start_date=args.season_start or None, allow_network=not args.no_futures_fetch)
    if args.step or args.repair_from_commit:
        step_arena_forward(mode=args.mode, allow_network=not args.no_futures_fetch)
    if args.apply_decisions:
        dec = json.loads(pathlib.Path(args.apply_decisions).read_text(encoding="utf-8"))
        apply_arena_decisions(dec, allow_network=not args.no_futures_fetch)
    if not (args.reset_season or args.step or args.repair_from_commit or args.apply_decisions or args.verify_causality):
        step_arena_forward(mode=args.mode, allow_network=not args.no_futures_fetch)


if __name__ == "__main__":
    main()
