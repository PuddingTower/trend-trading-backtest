#!/usr/bin/env python3
"""
多 Skill 虚拟盘对决引擎 (Skill Arena Engine)
================================================
参考 stockgod.xyz/arena 多方法论虚拟盘对决模式，基于本仓库真实 A 股穿透股票池
(sectors_bundle.json) 与国内十大主力商品期货真实日 K 线，运行 6 大真实趋势 Skill
的公平虚拟盘竞技与每日收盘结算。

核心特性：
  1. 100% 真实收盘价撮合，绝不伪造任何一根 K 线或价格。
  2. 严格区分「AI 决策 (Gemini Task 对应 Skill 下发，带 AI 徽章)」与
     「规则 / 纪律兜底 (确定性引擎触发的突破、止损、移损)」。
  3. 双市场赛场：
     - A 股赛场 (cn)：6 大 Skill 同台（耿鬼 1.0 / 耿鬼 2.0 / 耿鬼 3.0·Avalon /
       海龟 Donchian M3 / Minervini VCP M4 / EMA 趋势带 M5），主板 100 股、科创板 200 股整手。
     - 商品期货赛场 (futures)：5 大跨市场/双向 Skill（耿鬼 3.0·Avalon 双向 / 海龟 Donchian 双向 /
       EMA 趋势带 M5 双向 / 耿鬼 2.0 顺势控仓 / 耿鬼 1.0 结构突破），按真实合约乘数与保证金逐日盯市。
  4. 无缝融入 Gemini Task -> 私有 Google Doc -> Apps Script -> GitHub Actions 自动发布链路。
"""

import argparse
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
        "tagline": "高压线突破 · 真量能 · 7~13%硬损",
        "ruleSpec": "筛选近20日放量突破（量比≥1.20）且通过 EP06 慢牛>25%深回撤一票否决；单票上限10%（最多6仓）；触-10%物理硬止损盘中零确认一刀切，浮盈>12%抬高保本并守10日结构底。",
        "markets": ["cn", "futures"],
        "bidirectionalFutures": False,
        "stopRule": "物理硬损 -10% / 破10日结构底",
    },
    {
        "id": "genggui_2_0",
        "name": "耿鬼 2.0",
        "shortName": "耿鬼 2.0",
        "avatar": "2.0",
        "color": "#7C3AED",
        "skillRef": "@genggui-trend-trading (v2.0 · 轮回化势诀)",
        "tagline": "全A四档总闸 · 九宫格 #6/#5/#8 精选",
        "ruleSpec": "先读同花顺全A(883421)对数左包高压线总闸：高压线下锁死总仓≤30%小摸，线上放开至100%；剔除左列弱势格仅做#6/#5/#8/#9共振突破；破位容差-8%秒砍或收盘失守MA20离场。",
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "高压线下≤30%总闸 · 容差 -8% / 破MA20",
    },
    {
        "id": "genggui_3_0",
        "name": "耿鬼 3.0 · Avalon",
        "shortName": "耿鬼 3.0",
        "avatar": "3.0",
        "color": "#0F766E",
        "skillRef": "@genggui-trend-trading (v2.0 · Avalon 3.0)",
        "tagline": "去斜线水平箱 · 1%以损定仓 · 6日平台移损",
        "ruleSpec": "彻底废除斜线与指标，纯20日水平箱体[L_box,H_box]收盘突破挂单；按 Avalon 1%动态总权益以损定仓反推整手（单票封顶10%防g(f)平方波动率税，科创不足200股拒单，>15%超宽箱取50%中轴半幅初损）；持仓按≥6日次级水平平台单向棘轮移损，期货多空双向镜像。",
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "1%以损定仓 · 50%半幅初损 / ≥6日次级平台移损",
    },
    {
        "id": "turtle_m3",
        "name": "海龟 Donchian",
        "shortName": "海龟 M3",
        "avatar": "M3",
        "color": "#2563EB",
        "skillRef": "@trend-donchian-atr-units (M3)",
        "tagline": "20日唐奇安突破 · 2N ATR硬损 · 10日反向出场",
        "ruleSpec": "经典海龟战术层：收盘突破20日最高（期货跌破20日最低做空）入场；按 1%权益/(2×ATR20) 计算单单位仓位（单票封顶15%）；固定2N ATR初始硬止损 + 10日反向唐奇安通道机械出场。",
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "2N ATR 硬止损 + 10日反向通道出场",
    },
    {
        "id": "minervini_m4",
        "name": "Minervini VCP",
        "shortName": "VCP M4",
        "avatar": "M4",
        "color": "#DC2626",
        "skillRef": "@trend-minervini-pivot (M4)",
        "tagline": "第二阶段趋势模板 · VCP收缩支点 · -7.5%硬损",
        "ruleSpec": "股票魔法师 A 股多头择股层：过滤多头趋势模板（收盘>MA20>MA50且MA50抬头、距60日高点<20%）+ VCP波动收缩（ATR10/ATR30<0.98）放量突破15日支点买入；铁律-7.5%硬止损，浮盈≥12%提至保本并跟踪MA20。",
        "markets": ["cn"],
        "bidirectionalFutures": False,
        "stopRule": "铁律 -7.5% 止损 / +12% 保本 / 破MA20",
    },
    {
        "id": "ema_band_m5",
        "name": "EMA 趋势带",
        "shortName": "EMA M5",
        "avatar": "M5",
        "color": "#0891B2",
        "skillRef": "@trend-ema-band-intraday (M5)",
        "tagline": "快慢EMA趋势带 · 中性区平仓 · 3ATR/6ATR跟踪",
        "ruleSpec": "本仓库样本外检验基线：EMA10/EMA20 趋势带开口向上且收盘站上带顶开多（期货跌破带底开空），按12%等权槽位配置；收盘回落中性带内或触 3×ATR 初始损 / 6×ATR 移动跟踪止损离场。",
        "markets": ["cn", "futures"],
        "bidirectionalFutures": True,
        "stopRule": "回中性带平仓 + 3ATR初损 / 6ATR跟踪",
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


def _atr_series(highs: np.ndarray, lows: np.ndarray, closes: np.ndarray, period: int = 20) -> np.ndarray:
    n = len(closes)
    tr = np.zeros(n, dtype=float)
    tr[0] = highs[0] - lows[0]
    for i in range(1, n):
        tr[i] = max(
            highs[i] - lows[i],
            abs(highs[i] - closes[i - 1]),
            abs(lows[i] - closes[i - 1]),
        )
    atr = np.zeros(n, dtype=float)
    for i in range(n):
        s = max(0, i - period + 1)
        atr[i] = float(np.mean(tr[s : i + 1]))
    return atr


def _compute_symbol_features(bars: List[List[Any]]) -> Dict[str, Any]:
    """Precompute daily indicator arrays for one symbol (strictly causal, zero lookahead)."""
    dates = [str(b[0]) for b in bars]
    opens = np.array([float(b[1]) for b in bars], dtype=float)
    highs = np.array([float(b[2]) for b in bars], dtype=float)
    lows = np.array([float(b[3]) for b in bars], dtype=float)
    closes = np.array([float(b[4]) for b in bars], dtype=float)
    vols = np.array([float(b[5]) if len(b) > 5 else 1.0 for b in bars], dtype=float)
    n = len(dates)

    ema10 = _ema_series(closes, 10)
    ema20 = _ema_series(closes, 20)
    atr10 = _atr_series(highs, lows, closes, 10)
    atr20 = _atr_series(highs, lows, closes, 20)
    atr30 = _atr_series(highs, lows, closes, 30)

    ma20 = np.array([float(np.mean(closes[max(0, i - 19) : i + 1])) for i in range(n)])
    ma50 = np.array([float(np.mean(closes[max(0, i - 49) : i + 1])) for i in range(n)])

    # Causal slow-bull veto check using full window up to latest (reusing genggui_engine if available)
    slow_bull_veto = False
    if ge is not None and n >= 60:
        try:
            sb = ge.detect_slow_bull_routine_drawdown(dates, highs, lows, closes)
            slow_bull_veto = bool(sb.get("veto", False))
        except Exception:
            slow_bull_veto = False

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
    """Deterministic virtual portfolio ledger for one Skill contestant."""

    def __init__(self, meta: Dict[str, Any], market: str, initial_capital: float = INITIAL_CAPITAL):
        self.meta = meta
        self.market = market
        self.initial_capital = float(initial_capital)
        self.cash = float(initial_capital)
        # holdings[code] = {code, name, sectorName, direction, shares, mult, cost, price, stopPrice, peakPrice,
        #                   entryDate, marginLocked, source, verdict, todayPct}
        self.holdings: Dict[str, Dict[str, Any]] = {}
        self.trades: List[Dict[str, Any]] = []
        self.equity_curve: List[Dict[str, Any]] = []
        self.closed_wins = 0
        self.closed_total = 0
        self.peak_equity = float(initial_capital)
        self.max_drawdown_pct = 0.0
        self.note = ""

    def total_equity(self) -> float:
        if self.market == "cn":
            mv = sum(h["shares"] * h["price"] for h in self.holdings.values())
            return self.cash + mv
        # Futures: cash holds free cash; each position locks marginLocked + unrealized PnL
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
        code: str,
        name: str,
        sector_name: str,
        price: float,
        stop_price: float,
        shares: int,
        direction: str,
        source: str,
        verdict: str,
        mult: float = 1.0,
    ) -> bool:
        if code in self.holdings or shares <= 0 or price <= 0:
            return False
        if self.market == "cn":
            cost_cash = shares * price
            if cost_cash > self.cash + 1e-6:
                return False
            self.cash -= cost_cash
            margin_locked = cost_cash
        else:
            margin_locked = shares * price * mult * FUTURES_MARGIN_RATE
            if margin_locked > self.cash + 1e-6:
                return False
            self.cash -= margin_locked

        self.holdings[code] = {
            "code": code,
            "name": name,
            "sectorName": sector_name,
            "direction": direction,
            "shares": int(shares),
            "mult": float(mult),
            "cost": round(float(price), 4),
            "price": round(float(price), 4),
            "stopPrice": round(float(stop_price), 4),
            "peakPrice": round(float(price), 4),
            "entryDate": date,
            "marginLocked": round(float(margin_locked), 2),
            "source": source,
            "verdict": verdict,
            "todayPct": 0.0,
        }
        act = "BUY" if direction == "long" else "SHORT"
        lbl = "买入" if direction == "long" else "开空"
        self.trades.append({
            "date": date,
            "action": act,
            "actionLabel": lbl,
            "source": source,
            "code": code,
            "name": name,
            "shares": int(shares),
            "price": round(float(price), 4),
            "pnlPct": None,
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
    ) -> bool:
        h = self.holdings.pop(code, None)
        if not h or price <= 0:
            return False
        sign = 1.0 if h["direction"] == "long" else -1.0
        if self.market == "cn":
            proceeds = h["shares"] * price
            self.cash += proceeds
            pnl_pct = ((price / h["cost"]) - 1.0) * 100.0
        else:
            upnl = sign * (price - h["cost"]) * h["shares"] * h["mult"]
            self.cash += h["marginLocked"] + upnl
            pnl_pct = sign * ((price / h["cost"]) - 1.0) * 100.0

        self.closed_total += 1
        if pnl_pct > 0:
            self.closed_wins += 1

        act = "SELL" if h["direction"] == "long" else "COVER"
        lbl = "卖出" if h["direction"] == "long" else "平空"
        self.trades.append({
            "date": date,
            "action": act,
            "actionLabel": lbl,
            "source": source,
            "code": code,
            "name": h["name"],
            "shares": int(h["shares"]),
            "price": round(float(price), 4),
            "pnlPct": round(pnl_pct, 2),
            "verdict": verdict,
        })
        return True

    def mark_date(self, date: str, prices_today: Dict[str, Tuple[float, float]]) -> None:
        """Update current prices & record daily equity point."""
        for code, h in self.holdings.items():
            if code in prices_today:
                cur_c, prev_c = prices_today[code]
                h["price"] = round(float(cur_c), 4)
                h["todayPct"] = round(((cur_c / prev_c) - 1.0) * 100.0, 2) if prev_c > 0 else 0.0
                if h["direction"] == "long":
                    h["peakPrice"] = max(h["peakPrice"], cur_c)
                else:
                    h["peakPrice"] = min(h["peakPrice"], cur_c)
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

    def to_dict(self) -> Dict[str, Any]:
        eq = self.total_equity()
        ret_pct = ((eq / self.initial_capital) - 1.0) * 100.0
        day_chg = 0.0
        if len(self.equity_curve) >= 2 and self.equity_curve[-2]["equity"] > 0:
            day_chg = ((eq / self.equity_curve[-2]["equity"]) - 1.0) * 100.0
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
            holdings_out.append({
                "code": h["code"],
                "name": h["name"],
                "sectorName": h["sectorName"],
                "direction": h["direction"],
                "shares": int(h["shares"]),
                "mult": h["mult"],
                "cost": round(float(h["cost"]), 2),
                "price": round(float(h["price"]), 2),
                "stopPrice": round(float(h["stopPrice"]), 2),
                "todayPct": round(float(h.get("todayPct", 0.0)), 2),
                "pnlPct": round(pnl_pct, 2),
                "pnlCash": round(pnl_cash, 2),
                "weightPct": round(weight, 2),
                "entryDate": h["entryDate"],
                "source": h["source"],
                "verdict": h["verdict"],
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
            "equityCurve": self.equity_curve,
            "holdings": holdings_out,
            "trades": trades_rev[:30],
        }


def _lot_floor(budget_cash: float, price: float, lot_unit: int) -> int:
    if price <= 0 or budget_cash <= 0:
        return 0
    lots = int(budget_cash // (price * lot_unit))
    return lots * lot_unit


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
        # Avalon insufficient-for-1-lot guard (especially STAR 200-share guard)
        return 0
    if not is_futures:
        max_notional = min(cash, equity * max_slot_pct)
        cap_lots = int(max_notional // (price * lot_unit))
    else:
        max_margin = min(cash, equity * max_slot_pct)
        cap_lots = int(max_margin // (price * mult * FUTURES_MARGIN_RATE * lot_unit))
    final_lots = min(raw_lots, cap_lots)
    return final_lots * lot_unit


def _simulate_cn_market(
    market_data: Dict[str, Any],
    sectors_data: Dict[str, Any],
    sim_days: int = 58,
) -> Dict[str, Any]:
    """Run deterministic causal multi-skill duel over real A-share penetrated stock pool."""
    stock_pool = sectors_data.get("stockPool") or []
    stock_bars = sectors_data.get("stockBars") or {}
    meta_by_code = {str(s["code"]): s for s in stock_pool if s.get("code")}
    missing_codes = [str(c) for c in stock_bars.keys() if str(c) not in meta_by_code and str(c) not in CN_FALLBACK_META]
    fetched_names = _resolve_missing_cn_names(missing_codes)

    feats: Dict[str, Dict[str, Any]] = {}
    all_dates_set = set()
    for code, bars in stock_bars.items():
        if not bars or len(bars) < 40:
            continue
        f = _compute_symbol_features(bars)
        feats[str(code)] = f
        all_dates_set.update(f["dates"])

    all_dates = sorted(all_dates_set)
    if len(all_dates) <= 35:
        raise ValueError("Not enough A-share bar history in sectors_bundle.json to run Arena.")
    sim_dates = all_dates[max(35, len(all_dates) - sim_days) :]
    start_date, end_date = sim_dates[0], sim_dates[-1]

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

    accounts = {
        m["id"]: VirtualAccount(m, "cn", INITIAL_CAPITAL)
        for m in PLAYER_META
        if "cn" in m["markets"]
    }

    for date in sim_dates:
        prices_today: Dict[str, Tuple[float, float]] = {}
        day_snapshots: Dict[str, Dict[str, Any]] = {}

        for code, f in feats.items():
            idx = f["date_to_idx"].get(date)
            if idx is None or idx < 25:
                continue
            c = float(f["closes"][idx])
            prev_c = float(f["closes"][idx - 1])
            h = float(f["highs"][idx])
            l = float(f["lows"][idx])
            v = float(f["vols"][idx])
            prices_today[code] = (c, prev_c)

            hi20_prev = float(np.max(f["highs"][max(0, idx - 20) : idx]))
            lo20_prev = float(np.min(f["lows"][max(0, idx - 20) : idx]))
            hi15_prev = float(np.max(f["highs"][max(0, idx - 15) : idx]))
            lo10_prev = float(np.min(f["lows"][max(0, idx - 10) : idx]))
            lo6_prev = float(np.min(f["lows"][max(0, idx - 6) : idx]))
            hi60_prev = float(np.max(f["highs"][max(0, idx - 60) : idx]))
            vol5_avg = float(np.mean(f["vols"][max(0, idx - 5) : idx]))
            vol_ratio = (v / vol5_avg) if vol5_avg > 0 else 1.0
            ma20 = float(f["ma20"][idx])
            ma50 = float(f["ma50"][idx])
            ma50_prev5 = float(f["ma50"][max(0, idx - 5)])
            ema10 = float(f["ema10"][idx])
            ema20 = float(f["ema20"][idx])
            atr10 = float(f["atr10"][idx])
            atr20 = float(f["atr20"][idx])
            atr30 = float(f["atr30"][idx])
            ret5 = (c / float(f["closes"][idx - 5]) - 1.0) * 100.0 if idx >= 5 else 0.0
            ret20 = (c / float(f["closes"][idx - 20]) - 1.0) * 100.0 if idx >= 20 else 0.0

            st_meta = meta_by_code.get(code, {})
            fb_name, fb_sec = CN_FALLBACK_META.get(code, ("", ""))
            clean_name = (str(st_meta.get("name") or "").replace(" ", "").strip()) or fb_name or fetched_names.get(code) or code
            clean_sec = str(st_meta.get("sectorName") or "").strip() or fb_sec
            is_star = (st_meta.get("board") == "star") or code.startswith("688")
            lot_unit = 200 if is_star else 100
            day_snapshots[code] = {
                "code": code,
                "name": clean_name,
                "sectorName": clean_sec,
                "sectorCellNo": int(st_meta.get("sectorCellNo") or 5),
                "lotUnit": lot_unit,
                "isStar": is_star,
                "c": c,
                "prev_c": prev_c,
                "h": h,
                "l": l,
                "hi20": hi20_prev,
                "lo20": lo20_prev,
                "hi15": hi15_prev,
                "lo10": lo10_prev,
                "lo6": lo6_prev,
                "hi60": hi60_prev,
                "volRatio": vol_ratio,
                "ma20": ma20,
                "ma50": ma50,
                "ma50Up": ma50 >= ma50_prev5 * 0.995,
                "ema10": ema10,
                "ema20": ema20,
                "atr10": atr10,
                "atr20": atr20,
                "atr30": atr30,
                "ret5": ret5,
                "ret20": ret20,
                "slowBullVeto": f["slow_bull_veto"],
            }

        reg = regime_map.get(date, {"cap": 0.30, "label": "三档高压线下 ≤30%"})

        # --- Step 1: Exits & trailing stop updates (strict mechanical discipline) ---
        for pid, acct in accounts.items():
            for code in list(acct.holdings.keys()):
                snap = day_snapshots.get(code)
                if not snap:
                    continue
                h = acct.holdings[code]
                c, l = snap["c"], snap["l"]
                pnl_pct = (c / h["cost"] - 1.0) * 100.0

                # Skill-specific trailing stop ratchet + exit check
                if pid == "genggui_1_0":
                    if pnl_pct >= 12.0:
                        h["stopPrice"] = round(max(h["stopPrice"], h["cost"] * 1.005, snap["lo10"]), 2)
                    if l <= h["stopPrice"] or c < h["stopPrice"]:
                        acct.close_position(
                            date, code, c, "纪律",
                            f"触及 1.0 物理硬止损线 {h['stopPrice']:.2f}（盈亏 {pnl_pct:+.1f}%），盘中零确认一刀切，保留 S→B 重进权。"
                        )
                elif pid == "genggui_2_0":
                    if pnl_pct >= 10.0:
                        h["stopPrice"] = round(max(h["stopPrice"], snap["lo10"]), 2)
                    if c < h["stopPrice"] or (c < snap["ma20"] * 0.985 and pnl_pct < 8.0):
                        reason = (
                            f"触发 2.0 破位硬容差 {h['stopPrice']:.2f}（盈亏 {pnl_pct:+.1f}%）"
                            if c < h["stopPrice"]
                            else f"收盘有效失守 MA20({snap['ma20']:.2f})，2.0 轮回化势诀保下限优先清仓（盈亏 {pnl_pct:+.1f}%）"
                        )
                        acct.close_position(date, code, c, "纪律", reason)
                elif pid == "genggui_3_0":
                    # S4 track A: >=6-day secondary horizontal floor ratchet
                    if pnl_pct >= 6.0 and snap["lo6"] > h["stopPrice"]:
                        h["stopPrice"] = round(snap["lo6"], 2)
                    if c < h["stopPrice"]:
                        acct.close_position(
                            date, code, c, "纪律",
                            f"收盘跌破 3.0 水平防守/6日次级平台底 {h['stopPrice']:.2f}（盈亏 {pnl_pct:+.1f}%），执行 S5 机械全平退空仓。"
                        )
                elif pid == "turtle_m3":
                    if c < h["stopPrice"] or c < snap["lo10"]:
                        why = "2N ATR 硬止损" if c < h["stopPrice"] else f"10日反向唐奇安通道下沿 {snap['lo10']:.2f}"
                        acct.close_position(
                            date, code, c, "纪律",
                            f"触发海龟 M3 {why} 出场（盈亏 {pnl_pct:+.1f}%），严守截断亏损纪律。"
                        )
                elif pid == "minervini_m4":
                    if pnl_pct >= 12.0:
                        h["stopPrice"] = round(max(h["stopPrice"], h["cost"] * 1.005), 2)
                    if l <= h["stopPrice"] or c < h["stopPrice"] or (pnl_pct > 5.0 and c < snap["ma20"] * 0.98):
                        why = f"铁律止损线 {h['stopPrice']:.2f}" if (l <= h["stopPrice"] or c < h["stopPrice"]) else f"跌破 MA20({snap['ma20']:.2f}) 锁利"
                        acct.close_position(
                            date, code, c, "纪律",
                            f"触发 Minervini M4 {why}（盈亏 {pnl_pct:+.1f}%），绝不让盈利单变亏损或扩损超 -7.5%。"
                        )
                elif pid == "ema_band_m5":
                    band_lo = min(snap["ema10"], snap["ema20"])
                    trail_stop = h["peakPrice"] - 6.0 * snap["atr20"]
                    if trail_stop > h["stopPrice"]:
                        h["stopPrice"] = round(trail_stop, 2)
                    if c < band_lo or c < h["stopPrice"]:
                        why = "回落 EMA 趋势带下沿中性区" if c < band_lo else f"触 6ATR 跟踪止损 {h['stopPrice']:.2f}"
                        acct.close_position(
                            date, code, c, "纪律",
                            f"触发 M5 {why}（盈亏 {pnl_pct:+.1f}%），机械平仓退出。"
                        )

        # --- Step 2: Entries (rank candidates deterministically by momentum/breakout strength) ---
        ranked_codes = sorted(day_snapshots.keys(), key=lambda k: day_snapshots[k]["ret20"], reverse=True)

        # 2.1 Genggui 1.0: >=20d breakout + volRatio >= 1.2 + no slow-bull veto, max 6 slots @ 10%
        a1 = accounts["genggui_1_0"]
        for code in ranked_codes:
            if len(a1.holdings) >= 6:
                break
            if code in a1.holdings:
                continue
            s = day_snapshots[code]
            if s["slowBullVeto"]:
                continue
            if s["c"] > s["hi20"] and s["volRatio"] >= 1.20 and s["c"] > s["ma20"]:
                stop_p = round(max(s["c"] * 0.90, s["lo10"] * 0.99), 2)
                if (s["c"] - stop_p) / s["c"] > 0.13:
                    stop_p = round(s["c"] * 0.90, 2)
                eq = a1.total_equity()
                shares = _lot_floor(min(a1.cash, eq * 0.10), s["c"], s["lotUnit"])
                if shares > 0:
                    a1.open_position(
                        date, code, s["name"], s["sectorName"], s["c"], stop_p, shares, "long", "规则",
                        f"放量({s['volRatio']:.2f}x)突破20日箱顶 {s['hi20']:.2f}，通过 EP06 慢牛深回撤排雷，按10%试错并钉死物理硬止损 {stop_p:.2f}。"
                    )

        # 2.2 Genggui 2.0: strict 883421 broad-market cap (<=30% below high-pressure line) + strong grid
        a2 = accounts["genggui_2_0"]
        cap2 = reg["cap"]
        for code in ranked_codes:
            if a2.exposure_pct() >= cap2 * 100.0 - 2.0 or len(a2.holdings) >= 6:
                break
            if code in a2.holdings:
                continue
            s = day_snapshots[code]
            if s["c"] > s["hi15"] and s["c"] > s["ma20"] and s["ma20"] >= s["ma50"] * 0.97 and s["volRatio"] >= 1.10:
                eq = a2.total_equity()
                rem_budget = max(0.0, eq * cap2 - a2.total_exposure_notional())
                slot_budget = min(a2.cash, rem_budget, eq * (0.15 if cap2 >= 0.9 else 0.10))
                shares = _lot_floor(slot_budget, s["c"], s["lotUnit"])
                stop_p = round(max(s["c"] * 0.92, s["lo10"]), 2)
                if shares > 0:
                    a2.open_position(
                        date, code, s["name"], s["sectorName"], s["c"], stop_p, shares, "long", "规则",
                        f"全A阀门[{reg['label']}]内精选右侧突破 {s['hi15']:.2f}（量比{s['volRatio']:.2f}x），2.0 保下限配仓，破位容差止损 {stop_p:.2f}。"
                    )

        # 2.3 Genggui 3.0 · Avalon: trendline-free 20d horizontal box + Avalon 1% stop-sized + >15% half-box stop
        a3 = accounts["genggui_3_0"]
        for code in ranked_codes:
            if len(a3.holdings) >= 8:
                break
            if code in a3.holdings:
                continue
            s = day_snapshots[code]
            if s["c"] > s["hi20"]:
                box_w = (s["hi20"] - s["lo20"]) / max(s["lo20"], 1e-6)
                if box_w > 0.15:
                    stop_p = round((s["hi20"] + s["lo20"]) * 0.5, 2)
                    stop_note = "超宽箱>15%取50%中轴半幅初损"
                else:
                    stop_p = round(s["lo20"], 2)
                    stop_note = "20日水平箱底初损"
                if stop_p >= s["c"] * 0.97:
                    stop_p = round(s["c"] * 0.92, 2)
                eq = a3.total_equity()
                shares = _avalon_stop_sized_shares(eq, a3.cash, s["c"], stop_p, s["lotUnit"], risk_pct=0.01, max_slot_pct=0.10)
                if shares > 0:
                    w_pct = shares * s["c"] / eq * 100.0
                    a3.open_position(
                        date, code, s["name"], s["sectorName"], s["c"], stop_p, shares, "long", "规则",
                        f"废斜线纯水平突破20日箱体[{s['lo20']:.2f},{s['hi20']:.2f}]，Avalon 1%以损定仓配{shares}股(占{w_pct:.1f}%≤10%)，{stop_note} {stop_p:.2f}。"
                    )

        # 2.4 Turtle Donchian M3: 20d high breakout + 1% / (2*ATR20) sizing
        a4 = accounts["turtle_m3"]
        for code in ranked_codes:
            if len(a4.holdings) >= 6:
                break
            if code in a4.holdings:
                continue
            s = day_snapshots[code]
            if s["c"] > s["hi20"] and s["atr20"] > 0:
                stop_p = round(s["c"] - 2.0 * s["atr20"], 2)
                if stop_p <= 0 or stop_p >= s["c"] * 0.97:
                    stop_p = round(s["c"] * 0.91, 2)
                eq = a4.total_equity()
                shares = _avalon_stop_sized_shares(eq, a4.cash, s["c"], stop_p, s["lotUnit"], risk_pct=0.01, max_slot_pct=0.15)
                if shares > 0:
                    a4.open_position(
                        date, code, s["name"], s["sectorName"], s["c"], stop_p, shares, "long", "规则",
                        f"收盘突破20日唐奇安上轨 {s['hi20']:.2f}（N=ATR20={s['atr20']:.2f}），按1%波动率单位配{shares}股，2N硬止损 {stop_p:.2f}。"
                    )

        # 2.5 Minervini VCP M4: Stage-2 template + ATR contraction + 15d pivot + -7.5% hard stop
        a5 = accounts["minervini_m4"]
        for code in ranked_codes:
            if len(a5.holdings) >= 6:
                break
            if code in a5.holdings:
                continue
            s = day_snapshots[code]
            near_high = s["hi60"] > 0 and s["c"] >= s["hi60"] * 0.80
            vcp_tight = s["atr30"] > 0 and (s["atr10"] / s["atr30"]) <= 1.05
            if s["c"] > s["ma20"] > s["ma50"] and s["ma50Up"] and near_high and vcp_tight and s["c"] > s["hi15"] and s["volRatio"] >= 1.15:
                stop_p = round(s["c"] * 0.925, 2)
                eq = a5.total_equity()
                shares = _lot_floor(min(a5.cash, eq * 0.14), s["c"], s["lotUnit"])
                if shares > 0:
                    a5.open_position(
                        date, code, s["name"], s["sectorName"], s["c"], stop_p, shares, "long", "规则",
                        f"第二阶段多头模板达标且 VCP 波动收敛({s['atr10']/max(s['atr30'],1e-6):.2f})，放量({s['volRatio']:.2f}x)破15日支点 {s['hi15']:.2f}，铁律-7.5%止损 {stop_p:.2f}。"
                    )

        # 2.6 EMA Band M5: EMA10 > EMA20 & close > EMA10*1.01 + 3ATR stop
        a6 = accounts["ema_band_m5"]
        for code in ranked_codes:
            if len(a6.holdings) >= 6:
                break
            if code in a6.holdings:
                continue
            s = day_snapshots[code]
            if s["ema10"] > s["ema20"] and s["c"] > s["ema10"] * 1.01 and s["volRatio"] >= 1.15 and s["ret5"] > 1.5:
                stop_p = round(max(s["c"] - 3.0 * s["atr20"], s["ema20"] * 0.96), 2)
                eq = a6.total_equity()
                shares = _lot_floor(min(a6.cash, eq * 0.12), s["c"], s["lotUnit"])
                if shares > 0:
                    a6.open_position(
                        date, code, s["name"], s["sectorName"], s["c"], stop_p, shares, "long", "规则",
                        f"收盘站上 EMA10/20 趋势带上沿({s['ema10']:.2f}/{s['ema20']:.2f})，按12%槽位建仓，初损3ATR={stop_p:.2f}，回中性带机械平仓。"
                    )

        # --- Step 3: Mark-to-market all accounts for `date` ---
        for acct in accounts.values():
            acct.mark_date(date, prices_today)

    players_out = [acct.to_dict() for acct in accounts.values()]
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


def _simulate_futures_market(
    market_data: Dict[str, Any],
    futures_bars: Dict[str, List[List[Any]]],
    sim_days: int = 58,
) -> Dict[str, Any]:
    """Run deterministic bidirectional multi-skill duel over domestic 10 benchmark futures."""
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

    accounts = {
        m["id"]: VirtualAccount(m, "futures", INITIAL_CAPITAL)
        for m in PLAYER_META
        if "futures" in m["markets"]
    }

    for date in sim_dates:
        prices_today: Dict[str, Tuple[float, float]] = {}
        day_snaps: Dict[str, Dict[str, Any]] = {}
        for sym, f in feats.items():
            idx = f["date_to_idx"].get(date)
            if idx is None or idx < 25:
                continue
            c = float(f["closes"][idx])
            prev_c = float(f["closes"][idx - 1])
            prices_today[sym] = (c, prev_c)
            spec = FUTURES_SPECS[sym]
            day_snaps[sym] = {
                "code": sym,
                "name": spec["name"],
                "sectorName": spec["sector"],
                "mult": float(spec["mult"]),
                "c": c,
                "h": float(f["highs"][idx]),
                "l": float(f["lows"][idx]),
                "hi20": float(np.max(f["highs"][max(0, idx - 20) : idx])),
                "lo20": float(np.min(f["lows"][max(0, idx - 20) : idx])),
                "hi10": float(np.max(f["highs"][max(0, idx - 10) : idx])),
                "lo10": float(np.min(f["lows"][max(0, idx - 10) : idx])),
                "hi6": float(np.max(f["highs"][max(0, idx - 6) : idx])),
                "lo6": float(np.min(f["lows"][max(0, idx - 6) : idx])),
                "ema10": float(f["ema10"][idx]),
                "ema20": float(f["ema20"][idx]),
                "ma20": float(f["ma20"][idx]),
                "atr20": float(f["atr20"][idx]),
                "ret20": (c / float(f["closes"][idx - 20]) - 1.0) * 100.0 if idx >= 20 else 0.0,
            }

        # Step 1: Exits
        for pid, acct in accounts.items():
            for sym in list(acct.holdings.keys()):
                s = day_snaps.get(sym)
                if not s:
                    continue
                h = acct.holdings[sym]
                c = s["c"]
                is_long = h["direction"] == "long"
                sign = 1.0 if is_long else -1.0
                pnl_pct = sign * (c / h["cost"] - 1.0) * 100.0

                if pid == "genggui_3_0":
                    if pnl_pct >= 3.0:
                        if is_long and s["lo6"] > h["stopPrice"]:
                            h["stopPrice"] = round(s["lo6"], 2)
                        elif (not is_long) and s["hi6"] < h["stopPrice"]:
                            h["stopPrice"] = round(s["hi6"], 2)
                    hit = (c < h["stopPrice"]) if is_long else (c > h["stopPrice"])
                    if hit:
                        acct.close_position(
                            date, sym, c, "纪律",
                            f"触及 3.0 期货{'多头' if is_long else '空头'}6日次级平台防守位 {h['stopPrice']:.2f}（盈亏 {pnl_pct:+.1f}%），机械全平。"
                        )
                elif pid == "turtle_m3":
                    hit_stop = (c < h["stopPrice"]) if is_long else (c > h["stopPrice"])
                    hit_ch = (c < s["lo10"]) if is_long else (c > s["hi10"])
                    if hit_stop or hit_ch:
                        why = "2N ATR止损" if hit_stop else "10日反向唐奇安通道"
                        acct.close_position(
                            date, sym, c, "纪律",
                            f"海龟 M3 期货触发 {why} 出场（盈亏 {pnl_pct:+.1f}%）。"
                        )
                elif pid == "ema_band_m5":
                    band_hi, band_lo = max(s["ema10"], s["ema20"]), min(s["ema10"], s["ema20"])
                    if is_long:
                        h["stopPrice"] = round(max(h["stopPrice"], h["peakPrice"] - 6.0 * s["atr20"]), 2)
                        hit = c < band_lo or c < h["stopPrice"]
                    else:
                        h["stopPrice"] = round(min(h["stopPrice"], h["peakPrice"] + 6.0 * s["atr20"]), 2)
                        hit = c > band_hi or c > h["stopPrice"]
                    if hit:
                        acct.close_position(
                            date, sym, c, "纪律",
                            f"EMA 趋势带 M5 回归中性带/6ATR跟踪离场（盈亏 {pnl_pct:+.1f}%）。"
                        )
                elif pid == "genggui_2_0":
                    hit = (c < h["stopPrice"] or c < s["ma20"] * 0.99) if is_long else (c > h["stopPrice"] or c > s["ma20"] * 1.01)
                    if hit:
                        acct.close_position(
                            date, sym, c, "纪律",
                            f"2.0 期货顺势波段失守 MA20/止损位 {h['stopPrice']:.2f}（盈亏 {pnl_pct:+.1f}%），保下限平仓。"
                        )
                elif pid == "genggui_1_0":
                    if c < h["stopPrice"] or c < s["lo10"]:
                        acct.close_position(
                            date, sym, c, "纪律",
                            f"1.0 期货多单触及结构止损 {h['stopPrice']:.2f}（盈亏 {pnl_pct:+.1f}%），一刀切离场。"
                        )

        # Step 2: Entries
        ranked_syms = sorted(day_snaps.keys(), key=lambda k: abs(day_snaps[k]["ret20"]), reverse=True)
        for sym in ranked_syms:
            s = day_snaps[sym]
            # 3.0 Avalon bidirectional horizontal box
            a3 = accounts["genggui_3_0"]
            if sym not in a3.holdings and len(a3.holdings) < 6:
                if s["c"] > s["hi20"]:
                    stop_p = round(max(s["lo20"], s["c"] - 2.2 * s["atr20"]), 2)
                    lots = _avalon_stop_sized_shares(a3.total_equity(), a3.cash, s["c"], stop_p, 1, 0.012, 0.12, s["mult"], True)
                    if lots > 0:
                        a3.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "long", "规则",
                            f"突破20日水平箱顶 {s['hi20']:.2f}，Avalon 1.2%以损定仓开多 {lots} 手，初损 {stop_p:.2f}。",
                            mult=s["mult"],
                        )
                elif s["c"] < s["lo20"]:
                    stop_p = round(min(s["hi20"], s["c"] + 2.2 * s["atr20"]), 2)
                    lots = _avalon_stop_sized_shares(a3.total_equity(), a3.cash, s["c"], stop_p, 1, 0.012, 0.12, s["mult"], True)
                    if lots > 0:
                        a3.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "short", "规则",
                            f"跌破20日水平箱底 {s['lo20']:.2f}，3.0 期货双向镜像反手开空 {lots} 手，初损 {stop_p:.2f}。",
                            mult=s["mult"],
                        )

            # Turtle M3 bidirectional 20d Donchian
            a4 = accounts["turtle_m3"]
            if sym not in a4.holdings and len(a4.holdings) < 6 and s["atr20"] > 0:
                if s["c"] > s["hi20"]:
                    stop_p = round(s["c"] - 2.0 * s["atr20"], 2)
                    lots = _avalon_stop_sized_shares(a4.total_equity(), a4.cash, s["c"], stop_p, 1, 0.012, 0.14, s["mult"], True)
                    if lots > 0:
                        a4.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "long", "规则",
                            f"突破20日唐奇安上轨 {s['hi20']:.2f}，按2N ATR={2*s['atr20']:.2f}配多 {lots} 手，硬止损 {stop_p:.2f}。",
                            mult=s["mult"],
                        )
                elif s["c"] < s["lo20"]:
                    stop_p = round(s["c"] + 2.0 * s["atr20"], 2)
                    lots = _avalon_stop_sized_shares(a4.total_equity(), a4.cash, s["c"], stop_p, 1, 0.012, 0.14, s["mult"], True)
                    if lots > 0:
                        a4.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "short", "规则",
                            f"跌破20日唐奇安下轨 {s['lo20']:.2f}，按2N ATR={2*s['atr20']:.2f}开空 {lots} 手，硬止损 {stop_p:.2f}。",
                            mult=s["mult"],
                        )

            # EMA Band M5 bidirectional
            a6 = accounts["ema_band_m5"]
            if sym not in a6.holdings and len(a6.holdings) < 6 and s["atr20"] > 0:
                if s["ema10"] > s["ema20"] and s["c"] > s["ema10"] * 1.006:
                    stop_p = round(s["c"] - 3.0 * s["atr20"], 2)
                    lots = _avalon_stop_sized_shares(a6.total_equity(), a6.cash, s["c"], stop_p, 1, 0.015, 0.12, s["mult"], True)
                    if lots > 0:
                        a6.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "long", "规则",
                            f"站上 EMA10/20 多头趋势带({s['ema10']:.2f}/{s['ema20']:.2f})，开多 {lots} 手，3ATR初损 {stop_p:.2f}。",
                            mult=s["mult"],
                        )
                elif s["ema10"] < s["ema20"] and s["c"] < s["ema10"] * 0.994:
                    stop_p = round(s["c"] + 3.0 * s["atr20"], 2)
                    lots = _avalon_stop_sized_shares(a6.total_equity(), a6.cash, s["c"], stop_p, 1, 0.015, 0.12, s["mult"], True)
                    if lots > 0:
                        a6.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "short", "规则",
                            f"下穿 EMA10/20 空头趋势带({s['ema10']:.2f}/{s['ema20']:.2f})，顺势开空 {lots} 手，3ATR初损 {stop_p:.2f}。",
                            mult=s["mult"],
                        )

            # Genggui 2.0 bidirectional futures (10% slot per symbol)
            a2 = accounts["genggui_2_0"]
            if sym not in a2.holdings and len(a2.holdings) < 5:
                if s["c"] > s["hi20"] and s["c"] > s["ma20"]:
                    stop_p = round(s["c"] * 0.95, 2)
                    lots = _avalon_stop_sized_shares(a2.total_equity(), a2.cash, s["c"], stop_p, 1, 0.01, 0.10, s["mult"], True)
                    if lots > 0:
                        a2.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "long", "规则",
                            f"2.0 期货独立计仓，顺势突破 {s['hi20']:.2f} 按10%上限配多 {lots} 手，防守 {stop_p:.2f}。",
                            mult=s["mult"],
                        )
                elif s["c"] < s["lo20"] and s["c"] < s["ma20"]:
                    stop_p = round(s["c"] * 1.05, 2)
                    lots = _avalon_stop_sized_shares(a2.total_equity(), a2.cash, s["c"], stop_p, 1, 0.01, 0.10, s["mult"], True)
                    if lots > 0:
                        a2.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "short", "规则",
                            f"2.0 期货双弱破位 {s['lo20']:.2f} 禁多顺空，按10%上限配空 {lots} 手，防守 {stop_p:.2f}。",
                            mult=s["mult"],
                        )

            # Genggui 1.0 long-only structure breakout
            a1 = accounts["genggui_1_0"]
            if sym not in a1.holdings and len(a1.holdings) < 5:
                if s["c"] > s["hi20"] and s["c"] > s["ma20"]:
                    stop_p = round(max(s["c"] * 0.94, s["lo10"]), 2)
                    lots = _avalon_stop_sized_shares(a1.total_equity(), a1.cash, s["c"], stop_p, 1, 0.01, 0.10, s["mult"], True)
                    if lots > 0:
                        a1.open_position(
                            date, sym, s["name"], s["sectorName"], s["c"], stop_p, lots, "long", "规则",
                            f"1.0 期货右侧突破20日关键位 {s['hi20']:.2f} 开多 {lots} 手，结构止损 {stop_p:.2f}。",
                            mult=s["mult"],
                        )

        for acct in accounts.values():
            acct.mark_date(date, prices_today)

    players_out = [acct.to_dict() for acct in accounts.values()]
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


def build_arena_bundle(
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
    out_arena_path: pathlib.Path = DEFAULT_ARENA_JSON,
    fetch_futures: bool = True,
    preserve_ai_overlays: bool = True,
) -> Dict[str, Any]:
    """Build or refresh arena_bundle.json deterministically, optionally preserving AI overlays."""
    market_data = json.loads(market_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8"))

    existing_arena = None
    if out_arena_path.exists():
        try:
            existing_arena = json.loads(out_arena_path.read_text(encoding="utf-8"))
        except Exception:
            existing_arena = None

    cn_market = _simulate_cn_market(market_data, sectors_data)
    fut_bars = fetch_sina_futures_bars(120) if fetch_futures else {}
    if not fut_bars and existing_arena and (existing_arena.get("markets") or {}).get("futures", {}).get("players"):
        futures_market = existing_arena["markets"]["futures"]
    else:
        futures_market = _simulate_futures_market(market_data, fut_bars)

    bundle: Dict[str, Any] = {
        "version": "1.0",
        "updatedAt": _now_bj_iso(),
        "tradeDate": cn_market["tradeDate"],
        "initialCapital": INITIAL_CAPITAL,
        "managedBy": "Gemini Web Task (Carbon) + Deterministic Arena Engine",
        "ruleSummary": (
            "规则 V1：每人 ¥1,000,000 虚拟资金；统一股票池 = 同花顺二级行业穿透股票池（主板 100 股 / 科创板 200 股）"
            "与国内十大主力商品期货（14% 保证金逐日盯市）；收盘价撮合、不计滑点息费。"
            "Gemini 每日任务按各 Skill 独立出具调仓与判词（带 AI 徽章）+ 确定性引擎执行机械止损/移损兜底。"
            "虚拟盘 · 教育验证用途 · 非投资建议。"
        ),
        "markets": {
            "cn": cn_market,
            "futures": futures_market,
        },
        "lastAiDecisionDate": (existing_arena or {}).get("lastAiDecisionDate"),
        "aiDecisionSummary": (existing_arena or {}).get("aiDecisionSummary") or "",
    }

    if preserve_ai_overlays and existing_arena:
        _reapply_existing_ai_verdicts(bundle, existing_arena)

    out_arena_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(
        f"[arena] Built {out_arena_path} ({out_arena_path.stat().st_size} bytes) | "
        f"CN players={len(cn_market['players'])} (top: {cn_market['players'][0]['name']} {cn_market['players'][0]['totalReturnPct']:+.2f}%) | "
        f"FUT players={len(futures_market['players'])}"
    )
    return bundle


def _reapply_existing_ai_verdicts(new_bundle: Dict[str, Any], old_bundle: Dict[str, Any]) -> None:
    """Carry forward Gemini AI holding verdicts and player notes across market-data refreshes."""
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


def apply_arena_decisions(
    decisions: Dict[str, Any],
    arena_json_path: pathlib.Path = DEFAULT_ARENA_JSON,
    market_json_path: pathlib.Path = DEFAULT_MARKET_JSON,
    sectors_json_path: pathlib.Path = DEFAULT_SECTORS_JSON,
) -> Dict[str, Any]:
    """
    Merge Gemini Task `arenaDecisions` payload into arena_bundle.json.

    Expected schema (all keys optional):
    {
      "date": "2026-12-11",
      "summary": "v2.0 + 六大 Skill 首轮 AI 评注与调仓总结",
      "playerNotes": { "cn": { "genggui_3_0": "..." }, "futures": { ... } },
      "holdingVerdicts": { "cn": { "genggui_3_0": { "002032": "AI 判词..." } } },
      "orders": [
        { "market": "cn", "playerId": "genggui_2_0", "action": "BUY|SELL|SHORT|COVER",
          "code": "002032", "stopPrice": 51.06, "weightPct": 8.5, "verdict": "..." }
      ]
    }
    """
    if not isinstance(decisions, dict):
        return {}
    if not arena_json_path.exists():
        build_arena_bundle(market_json_path, sectors_json_path, arena_json_path, fetch_futures=False)

    bundle = json.loads(arena_json_path.read_text(encoding="utf-8"))
    sectors_data = json.loads(sectors_json_path.read_text(encoding="utf-8")) if sectors_json_path.exists() else {}
    stock_by_code = {str(s["code"]): s for s in (sectors_data.get("stockPool") or []) if s.get("code")}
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

    # 2. Apply AI verdicts on existing holdings (upgrades badge to AI)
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
                    # Also annotate the matching latest entry trade if same code
                    for t in p.get("trades") or []:
                        if t["code"] == h["code"] and t["action"] in ("BUY", "SHORT"):
                            t["verdict"] = h["verdict"]
                            t["source"] = "AI"
                            break

    # 3. Execute explicit AI orders validated against real market prices & lot rules
    applied_orders = 0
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
        mkt = (bundle.get("markets") or {}).get(mkey)
        if not mkt:
            continue
        player = next((x for x in (mkt.get("players") or []) if x["id"] == pid), None)
        if not player:
            continue

        # Look up authoritative real close price
        if mkey == "cn":
            st = stock_by_code.get(code)
            if not st or not st.get("close"):
                continue
            price = float(st["close"])
            name = st.get("name") or code
            sector_name = st.get("sectorName") or ""
            lot_unit = 200 if (st.get("board") == "star" or code.startswith("688")) else 100
            mult = 1.0
        else:
            spec = FUTURES_SPECS.get(code)
            snap = fut_snap_by_sym.get(code)
            if not spec or not snap or not snap.get("close"):
                continue
            price = float(snap["close"])
            name = spec["name"]
            sector_name = spec["sector"]
            lot_unit = 1
            mult = float(spec["mult"])

        holdings = player.setdefault("holdings", [])
        trades = player.setdefault("trades", [])
        existing = next((h for h in holdings if h["code"] == code), None)

        if action in ("SELL", "COVER") and existing:
            sign = 1.0 if existing.get("direction", "long") == "long" else -1.0
            pnl_pct = sign * ((price / max(existing["cost"], 1e-6)) - 1.0) * 100.0
            if mkey == "cn":
                player["cash"] = round(player["cash"] + existing["shares"] * price, 2)
            else:
                margin_back = existing["shares"] * existing["cost"] * mult * FUTURES_MARGIN_RATE
                upnl = sign * (price - existing["cost"]) * existing["shares"] * mult
                player["cash"] = round(player["cash"] + margin_back + upnl, 2)
            holdings.remove(existing)
            player["closedTrades"] = int(player.get("closedTrades") or 0) + 1
            trades.insert(0, {
                "date": dec_date,
                "action": action,
                "actionLabel": "卖出" if action == "SELL" else "平空",
                "source": "AI",
                "code": code,
                "name": existing["name"],
                "shares": int(existing["shares"]),
                "price": round(price, 2),
                "pnlPct": round(pnl_pct, 2),
                "verdict": verdict,
            })
            applied_orders += 1
        elif action in ("BUY", "SHORT") and not existing:
            if mkey == "cn" and action == "SHORT":
                continue
            weight_pct = max(2.0, min(20.0, float(ord_item.get("weightPct") or 10.0)))
            eq = float(player.get("equity") or INITIAL_CAPITAL)
            stop_p = float(ord_item.get("stopPrice") or (price * 0.91 if action == "BUY" else price * 1.06))
            if mkey == "cn":
                budget = min(float(player["cash"]), eq * (weight_pct / 100.0))
                shares = _lot_floor(budget, price, lot_unit)
                if shares <= 0:
                    continue
                cost_cash = shares * price
                player["cash"] = round(player["cash"] - cost_cash, 2)
            else:
                budget = min(float(player["cash"]), eq * (weight_pct / 100.0))
                shares = int(budget // (price * mult * FUTURES_MARGIN_RATE))
                if shares <= 0:
                    continue
                player["cash"] = round(player["cash"] - shares * price * mult * FUTURES_MARGIN_RATE, 2)
            holdings.append({
                "code": code,
                "name": name,
                "sectorName": sector_name,
                "direction": "long" if action == "BUY" else "short",
                "shares": int(shares),
                "mult": mult,
                "cost": round(price, 2),
                "price": round(price, 2),
                "stopPrice": round(stop_p, 2),
                "todayPct": 0.0,
                "pnlPct": 0.0,
                "pnlCash": 0.0,
                "weightPct": round((shares * price * (1.0 if mkey == "cn" else mult * FUTURES_MARGIN_RATE)) / max(eq, 1.0) * 100.0, 2),
                "entryDate": dec_date,
                "source": "AI",
                "verdict": verdict,
            })
            trades.insert(0, {
                "date": dec_date,
                "action": action,
                "actionLabel": "买入" if action == "BUY" else "开空",
                "source": "AI",
                "code": code,
                "name": name,
                "shares": int(shares),
                "price": round(price, 2),
                "pnlPct": None,
                "verdict": verdict,
            })
            applied_orders += 1

        # Recompute player summary fields
        if mkey == "cn":
            mv = sum(h["shares"] * h["price"] for h in holdings)
            eq_new = player["cash"] + mv
        else:
            mv = 0.0
            for h in holdings:
                s_dir = 1.0 if h.get("direction", "long") == "long" else -1.0
                m_val = h["shares"] * h["cost"] * float(h.get("mult") or 1.0) * FUTURES_MARGIN_RATE
                upnl = s_dir * (h["price"] - h["cost"]) * h["shares"] * float(h.get("mult") or 1.0)
                mv += m_val + upnl
            eq_new = player["cash"] + mv
        player["equity"] = round(eq_new, 2)
        player["marketValue"] = round(mv, 2)
        player["positionCount"] = len(holdings)
        player["exposurePct"] = round((mv / eq_new * 100.0) if eq_new > 0 else 0.0, 2)
        player["totalReturnPct"] = round(((eq_new / INITIAL_CAPITAL) - 1.0) * 100.0, 2)
        player["trades"] = trades[:30]

    # Re-rank each market
    for mkey in ("cn", "futures"):
        ps = (bundle.get("markets") or {}).get(mkey, {}).get("players") or []
        ps.sort(key=lambda x: x["totalReturnPct"], reverse=True)
        for rank, p in enumerate(ps, 1):
            p["rank"] = rank

    bundle["updatedAt"] = _now_bj_iso()
    arena_json_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[arena] Applied AI decisions (orders={applied_orders}, date={dec_date}) -> {arena_json_path}")
    return bundle


def main():
    ap = argparse.ArgumentParser(description="耿鬼趋势观测台 · 多 Skill 虚拟盘对决引擎")
    ap.add_argument("--init", action="store_true", help="基于真实历史日线重建 A 股与商品期货多 Skill 对决数据包")
    ap.add_argument("--no-futures-fetch", action="store_true", help="离线模式：不联网抓取新浪期货日线")
    ap.add_argument("--apply-decisions", metavar="JSON_PATH", help="合并 Gemini Task 产出的 arenaDecisions JSON")
    args = ap.parse_args()

    if args.init:
        build_arena_bundle(fetch_futures=not args.no_futures_fetch)
    if args.apply_decisions:
        dec = json.loads(pathlib.Path(args.apply_decisions).read_text(encoding="utf-8"))
        apply_arena_decisions(dec)
    if not (args.init or args.apply_decisions):
        build_arena_bundle(fetch_futures=not args.no_futures_fetch)


if __name__ == "__main__":
    main()
