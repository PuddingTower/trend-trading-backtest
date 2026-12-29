#!/usr/bin/env python3
"""
耿鬼趋势观测台 · 同花顺二级行业 (881xxx) 三系统扫描与穿透个股信号引擎 (sectors_scanner.py)
=========================================================================================
纯 Python 标准库 + requests 零第三方重依赖实现（兼容 GitHub Actions `pip install requests`）：
  1. 扫描同花顺全部 ~90 个二级行业指数 (881xxx)，合并 last.js / 2026.js + today.js 真实日 K 线；
  2. 对每个二级行业执行三代系统确定性几何评估：
     - 1.0：对数坐标最低点左侧全包裹高压线 (solve_log_left_wrapping_line) + 四大物理关键位 + 空间盈亏比
     - 2.0：轮回化势诀 3x3 九宫格 (#1..#9) + ATR10/60 波动率收敛比 + 全A(883421) 顶层仓位阀门
     - 3.0：零斜线 20 日前瞻无关水平箱体 [lo20, hi20] 突破/破位判定
     - 晚间 B 站复盘对齐 (videoMention)：自动匹配 reviews_bundle.json 最新复盘提及方向
  3. 穿透重点行业成分股（腾讯前复权 qfq 日 K 主源 + proxy.finance.qq.com / 同花顺 hs_*/01 前复权多源热备），
     提炼四大右侧实战高亮信号：
     - B1    (B1 右侧突破, chip-up)
     - B2    (B2 破底翻 S→B, chip-up)
     - PRE_B (Pre-B #5临界, chip-warn)
     - S     (S 破位警示, chip-down)
  4. 支持 CLI：
     - --sync                  : 全量拉取并生成 observatory/data/sectors_bundle.json
     - --align-review          : 基于最新 reviews_bundle.json 重新对齐现有 sectors_bundle.json 的 videoMention
     - --extract-patch PATH    : 导出 <25KB 轻量跨云端补丁 JSON（含各指数/个股最新 2 根 K 线）
     - merge_sectors_patch()   : 供 daily_update.py 在海外 CI 环境合并补丁并水合完整字段
"""

import argparse
import concurrent.futures
import datetime as dt
import json
import math
import pathlib
import re
import statistics
import sys
import threading
import time
import requests

GOOGLE_AGENT_UA = (
    "Mozilla/5.0 (compatible; Google-Agent; "
    "+https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
)
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
OBS_DIR = SCRIPT_DIR.parent
DATA_DIR = OBS_DIR / "data"
MARKET_JSON = DATA_DIR / "market_bundle.json"
REVIEWS_JSON = DATA_DIR / "reviews_bundle.json"
SECTORS_JSON = DATA_DIR / "sectors_bundle.json"
SECTORS_INDEX_JSON = DATA_DIR / "sectors_index.json"
SECTOR_CONSTITUENTS_SEED_JSON = DATA_DIR / "ths_sector_constituents_seed.json"
BARS_CHUNKS_DIR = DATA_DIR / "bars_chunks"

SECRET_RE = re.compile(
    r"(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,})"
)

# 官方同花顺二级行业指数完整兜底字典（90 个 881xxx 行业，确保海外/离线 CI 稳定识别完整列表）
DEFAULT_THS_INDUSTRIES = {
    "881101": "种植业与林业",
    "881102": "养殖业",
    "881103": "农产品加工",
    "881105": "煤炭开采加工",
    "881107": "油气开采及服务",
    "881108": "化学原料",
    "881109": "化学制品",
    "881112": "钢铁",
    "881114": "金属新材料",
    "881115": "建筑材料",
    "881116": "建筑装饰",
    "881117": "通用设备",
    "881118": "专用设备",
    "881121": "半导体",
    "881122": "光学光电子",
    "881123": "其他电子",
    "881124": "消费电子",
    "881125": "汽车整车",
    "881126": "汽车零部件",
    "881128": "汽车服务及其他",
    "881129": "通信设备",
    "881130": "计算机设备",
    "881131": "白色家电",
    "881132": "黑色家电",
    "881133": "饮料制造",
    "881134": "食品加工制造",
    "881135": "纺织制造",
    "881136": "服装家纺",
    "881137": "造纸",
    "881138": "包装印刷",
    "881139": "家居用品",
    "881140": "化学制药",
    "881141": "中药",
    "881142": "生物制品",
    "881143": "医药商业",
    "881144": "医疗器械",
    "881145": "电力",
    "881146": "燃气",
    "881148": "港口航运",
    "881149": "公路铁路运输",
    "881151": "机场航运",
    "881152": "物流",
    "881153": "房地产",
    "881155": "银行",
    "881156": "保险",
    "881157": "证券",
    "881158": "零售",
    "881159": "贸易",
    "881160": "旅游及酒店",
    "881162": "通信服务",
    "881164": "文化传媒",
    "881165": "综合",
    "881166": "军工装备",
    "881167": "非金属材料",
    "881168": "工业金属",
    "881169": "贵金属",
    "881170": "小金属",
    "881171": "自动化设备",
    "881172": "电子化学品",
    "881173": "小家电",
    "881174": "厨卫电器",
    "881175": "医疗服务",
    "881177": "互联网电商",
    "881178": "教育",
    "881179": "其他社会服务",
    "881180": "石油加工贸易",
    "881181": "环境治理",
    "881182": "美容护理",
    "881263": "农化制品",
    "881264": "化学纤维",
    "881265": "塑料制品",
    "881266": "橡胶制品",
    "881267": "能源金属",
    "881268": "工程机械",
    "881269": "轨交设备",
    "881270": "元件",
    "881271": "IT服务",
    "881272": "软件开发",
    "881273": "白酒",
    "881274": "影视院线",
    "881275": "游戏",
    "881276": "军工电子",
    "881277": "电机",
    "881278": "电网设备",
    "881279": "光伏设备",
    "881280": "风电设备",
    "881281": "电池",
    "881282": "其他电源设备",
    "881283": "多元金融",
    "881284": "环保设备",
}

CELL_LABELS = {
    1: "1号 双级别走弱 (略过)",
    2: "2号 大临界·小回调",
    3: "3号 大走强·小回调",
    4: "4号 大走弱·小横盘 (略过)",
    5: "5号 大小级别同时临界",
    6: "6号 大走强·小整理预备",
    7: "7号 弱势反弹 (略过)",
    8: "8号 小级别先行突破",
    9: "9号 双级别放量主升",
}

SIGNAL_META = {
    "B1": {
        "kind": "B1",
        "label": "B1 右侧突破",
        "shortLabel": "B1 突破",
        "chip": "chip-up",
        "desc": "收盘放量站上近20日/15日水平颈线上沿且摆脱对数高压线",
    },
    "B2": {
        "kind": "B2",
        "label": "B2 破底翻 S→B",
        "shortLabel": "B2 破底翻",
        "chip": "chip-up",
        "desc": "近10日内曾跌破前支撑触发S诱空，近1–3日放量阳线重新收复关键支撑",
    },
    "PRE_B": {
        "kind": "PRE_B",
        "label": "Pre-B #5临界",
        "shortLabel": "Pre-B 临界",
        "chip": "chip-warn",
        "desc": "处于九宫格#5/#6双临界窄幅收敛，距水平上沿≤3.2%蓄势待突",
    },
    "S": {
        "kind": "S",
        "label": "S 破位警示",
        "shortLabel": "S 破位",
        "chip": "chip-down",
        "desc": "收盘跌破近20日水平箱体下沿触发 B→S / 3.0 破位离场警示",
    },
}

_TLS = threading.local()
_CIRCUIT_LOCK = threading.Lock()
_IFZQ_CIRCUIT_OPEN = False
_PROXY_QQ_CONSECUTIVE_FAILS = 0
_PROXY_QQ_CIRCUIT_OPEN = False
_PROXY_QQ_FAIL_THRESHOLD = 5
_THS_D_CONSECUTIVE_403 = 0
_THS_D_CIRCUIT_OPEN = False
_THS_D_FAIL_THRESHOLD = 3
_THS_Q_CONSECUTIVE_403 = 0
_THS_Q_CIRCUIT_OPEN = False
_THS_Q_FAIL_THRESHOLD = 3
_THS_Q_PACE_LOCK = threading.Lock()
_THS_Q_LAST_REQ_TS = 0.0
_THS_Q_MIN_INTERVAL_SEC = 0.16
_ACTIVE_CACHED_SECTOR_BARS = {}
_ACTIVE_TARGET_DATE = ""
_THS_Q_CONSTITUENTS_CACHE = {}
_CACHED_STOCK_POOL_BY_SECTOR = {}
_BULK_SNAPSHOT_LOCK = threading.Lock()
_BULK_SNAPSHOT_LOADED = False
_BULK_SECTOR_BARS_CACHE = {}
_BULK_CONSTITUENTS_HAS_LOSERS = False
_THSHY_HTML_PAGES_CACHE = []


def _reset_circuit_breakers() -> None:
    """Reset per-process upstream circuit breakers (primarily for unit tests)."""
    global _IFZQ_CIRCUIT_OPEN, _PROXY_QQ_CONSECUTIVE_FAILS, _PROXY_QQ_CIRCUIT_OPEN
    global _THS_D_CONSECUTIVE_403, _THS_D_CIRCUIT_OPEN, _THS_Q_CONSECUTIVE_403, _THS_Q_CIRCUIT_OPEN
    global _THS_Q_LAST_REQ_TS, _ACTIVE_CACHED_SECTOR_BARS, _ACTIVE_TARGET_DATE
    global _THS_Q_CONSTITUENTS_CACHE, _CACHED_STOCK_POOL_BY_SECTOR
    global _BULK_SNAPSHOT_LOADED, _BULK_SECTOR_BARS_CACHE, _BULK_CONSTITUENTS_HAS_LOSERS, _THSHY_HTML_PAGES_CACHE
    with _CIRCUIT_LOCK:
        _IFZQ_CIRCUIT_OPEN = False
        _PROXY_QQ_CONSECUTIVE_FAILS = 0
        _PROXY_QQ_CIRCUIT_OPEN = False
        _THS_D_CONSECUTIVE_403 = 0
        _THS_D_CIRCUIT_OPEN = False
        _THS_Q_CONSECUTIVE_403 = 0
        _THS_Q_CIRCUIT_OPEN = False
        _ACTIVE_CACHED_SECTOR_BARS = {}
        _ACTIVE_TARGET_DATE = ""
        _THS_Q_CONSTITUENTS_CACHE = {}
        _CACHED_STOCK_POOL_BY_SECTOR = {}
        _BULK_SNAPSHOT_LOADED = False
        _BULK_SECTOR_BARS_CACHE = {}
        _BULK_CONSTITUENTS_HAS_LOSERS = False
        _THSHY_HTML_PAGES_CACHE = []
    with _THS_Q_PACE_LOCK:
        _THS_Q_LAST_REQ_TS = 0.0


def _get_session(referer: str = "https://q.10jqka.com.cn/") -> requests.Session:
    sess = getattr(_TLS, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers.update({"User-Agent": BROWSER_UA})
        _TLS.session = sess
    return sess


def _pace_ths_q_request() -> None:
    global _THS_Q_LAST_REQ_TS
    if _THS_Q_MIN_INTERVAL_SEC <= 0:
        return
    with _THS_Q_PACE_LOCK:
        now_m = time.monotonic()
        wait_s = (_THS_Q_LAST_REQ_TS + _THS_Q_MIN_INTERVAL_SEC) - now_m
        if wait_s > 0:
            time.sleep(wait_s)
        _THS_Q_LAST_REQ_TS = time.monotonic()


def _http_get_text(
    url: str,
    referer: str = "https://q.10jqka.com.cn/",
    encoding: str = "",
    timeout=(5, 8),
    retries: int = 3,
    pace_sec: float = 0.05,
    fresh_session: bool = False,
) -> str:
    global _THS_D_CONSECUTIVE_403, _THS_D_CIRCUIT_OPEN, _THS_Q_CONSECUTIVE_403, _THS_Q_CIRCUIT_OPEN
    is_ths_d = "//d.10jqka.com.cn/" in url
    is_ths_q = "//q.10jqka.com.cn/" in url
    with _CIRCUIT_LOCK:
        if is_ths_d and _THS_D_CIRCUIT_OPEN:
            return ""
        if is_ths_q and _THS_Q_CIRCUIT_OPEN:
            return ""

    # q.10jqka.com.cn returns 401 when tracking cookies accumulate across >13 page views;
    # always use a fresh cookie-less browser session and global pacing for q.10jqka.com.cn.
    use_fresh = fresh_session or is_ths_q
    sess = requests.Session() if use_fresh else _get_session(referer)
    for attempt in range(retries):
        try:
            if is_ths_q:
                _pace_ths_q_request()
            elif pace_sec > 0:
                time.sleep(pace_sec)
            if use_fresh and attempt > 0:
                sess = requests.Session()
            resp = sess.get(url, headers={"Referer": referer, "User-Agent": BROWSER_UA}, timeout=timeout)
            if resp.status_code == 200:
                if is_ths_d or is_ths_q:
                    with _CIRCUIT_LOCK:
                        if is_ths_d:
                            _THS_D_CONSECUTIVE_403 = 0
                        if is_ths_q:
                            _THS_Q_CONSECUTIVE_403 = 0
                if encoding:
                    return resp.content.decode(encoding, errors="ignore")
                return resp.text
            if resp.status_code in (403, 501):
                if is_ths_d or is_ths_q:
                    with _CIRCUIT_LOCK:
                        if is_ths_d:
                            _THS_D_CONSECUTIVE_403 += 1
                            if _THS_D_CONSECUTIVE_403 >= _THS_D_FAIL_THRESHOLD:
                                _THS_D_CIRCUIT_OPEN = True
                        if is_ths_q:
                            _THS_Q_CONSECUTIVE_403 += 1
                            if _THS_Q_CONSECUTIVE_403 >= _THS_Q_FAIL_THRESHOLD:
                                _THS_Q_CIRCUIT_OPEN = True
                return ""
            if resp.status_code == 401 and is_ths_q:
                use_fresh = True
                if attempt >= 1:
                    with _CIRCUIT_LOCK:
                        _THS_Q_CONSECUTIVE_403 += 1
                        if _THS_Q_CONSECUTIVE_403 >= _THS_Q_FAIL_THRESHOLD:
                            _THS_Q_CIRCUIT_OPEN = True
                    return ""
        except Exception:
            pass
        if attempt + 1 < retries:
            time.sleep(0.25 * (attempt + 1))
    return ""


def _assert_no_secrets(text: str, label: str = "payload") -> None:
    if SECRET_RE.search(text or ""):
        raise ValueError(f"[security] Potential secret token detected in {label}; aborting.")


def _sma(vals: list, period: int):
    if len(vals) < period or period <= 0:
        return None
    return sum(vals[-period:]) / float(period)


def _mean(vals: list) -> float:
    return (sum(vals) / float(len(vals))) if vals else 0.0


def _compute_atr_ratio(bars: list) -> tuple:
    if len(bars) < 5:
        return 0.0, 0.0, 1.0
    trs = []
    for i in range(1, len(bars)):
        h = float(bars[i][2])
        l = float(bars[i][3])
        pc = float(bars[i - 1][4])
        tr = max(h - l, abs(h - pc), abs(l - pc))
        trs.append(tr)
    atr10 = _mean(trs[-10:])
    atr60 = _mean(trs[-60:]) if len(trs) >= 60 else _mean(trs)
    ratio = atr10 / max(atr60, 1e-9)
    return round(atr10, 4), round(atr60, 4), round(ratio, 3)


def solve_log_left_wrapping_line(bars: list, lookback: int = 95, min_index: int = 0) -> dict:
    """
    纯 Python 对数坐标最低点左侧全包裹高压线求解器 (System 1.0 Ep 5)：
    1. 在 [start, n-1] 窗口内定位绝对最低点 L_min 及此前起点高点 P0；
    2. 若窗口内先涨后跌（全窗口最低点在主峰 P0 左侧导致 L_min - P0 < 5），
       则以窗口主峰 P0 与峰后回落最低点 L_after 构建阶段下降高压线；
    3. 搜索 (P0, L_trough) 间次高点 P1，使对数连线 100% 包裹 [P0, L_trough] 内全部最高价，
       且在最新一根 K 线处的投射值 proj 最小（最贴合右侧突破点）。
    4. min_index 约束锚点不早于裁剪后保留的 K 线起点，确保前端画布 100% 命中 d1/d2。
    """
    n = len(bars)
    if n < 12:
        return {"valid": False}

    dates = [str(b[0]) for b in bars]
    highs = [max(float(b[2]), 1e-6) for b in bars]
    lows = [max(float(b[3]), 1e-6) for b in bars]
    log_h = [math.log(h) for h in highs]

    start = max(min_index, n - lookback)
    if n - start < 10:
        start = max(0, min_index)

    lo_idx = min(range(start, n), key=lambda idx: lows[idx])
    p0_idx = max(range(start, lo_idx + 1), key=lambda idx: highs[idx]) if lo_idx > start else start

    candidates = []
    if lo_idx - p0_idx >= 5:
        candidates.append((p0_idx, lo_idx))

    if n - 4 > start + 5:
        peak_idx = max(range(start, n - 4), key=lambda idx: highs[idx])
        if peak_idx + 5 < n:
            after_lo_idx = min(range(peak_idx + 4, n), key=lambda idx: lows[idx])
            if after_lo_idx - peak_idx >= 5 and (peak_idx, after_lo_idx) not in candidates:
                candidates.append((peak_idx, after_lo_idx))

    for anc0, trough_idx in candidates:
        best = None
        for j in range(anc0 + 2, trough_idx):
            slope = (log_h[j] - log_h[anc0]) / float(j - anc0)
            if slope >= -1e-6:
                continue
            wrapped = True
            for k in range(anc0, trough_idx + 1):
                line_val = log_h[anc0] + slope * float(k - anc0)
                if log_h[k] > line_val + 1.2e-3:
                    wrapped = False
                    break
            if not wrapped:
                continue
            proj_now = math.exp(log_h[anc0] + slope * float(n - 1 - anc0))
            if best is None or proj_now < best["proj"]:
                c_now = float(bars[-1][4])
                dist_pct = (c_now / proj_now - 1.0) * 100.0
                best = {
                    "valid": True,
                    "d1": dates[anc0],
                    "h1": round(highs[anc0], 2),
                    "d2": dates[j],
                    "h2": round(highs[j], 2),
                    "troughDate": dates[trough_idx],
                    "troughLow": round(lows[trough_idx], 2),
                    "proj": round(proj_now, 2),
                    "distPct": round(dist_pct, 2),
                    "exited": bool(c_now > proj_now),
                    "label": "对数高压线",
                }
        if best is not None:
            return best

    return {"valid": False}


def extract_physical_key_levels(bars: list, lo20: float, hi20: float) -> list:
    """
    提取系统 1.0 四大物理关键位（取最清晰 3–5 条，去重合并相近价位）：
      (a) 120d / 60d 阶段高低点 (阶段前高 / 阶段前低)
      (b) 20d 水平箱体上下沿 (20日上沿 / 20日下沿)
      (c) 近 45 日 >= 1.8x 巨量标杆 K 线极值 (倍量高点 / 倍量支撑)
      (d) 近 60 日未回补日线跳空缺口 (跳空缺口, {type: "gap", price, low, high, label})
    """
    n = len(bars)
    c_now = float(bars[-1][4])
    prior = bars[:-1] if n > 1 else bars

    raw_levels = []

    gap_start = max(1, n - 60)
    unfilled_gaps = []
    for k in range(gap_start, n):
        prev_h = float(bars[k - 1][2])
        prev_l = float(bars[k - 1][3])
        cur_h = float(bars[k][2])
        cur_l = float(bars[k][3])
        dt_lbl = f"{bars[k][0][5:7]}.{bars[k][0][8:10]}"
        if cur_h < prev_l * 0.9985:
            max_after = max(float(bars[m][2]) for m in range(k, n))
            if max_after < prev_l * 0.999:
                g_low = round(max(cur_h, max_after), 2)
                g_high = round(prev_l, 2)
                if g_high > g_low:
                    unfilled_gaps.append({
                        "type": "gap",
                        "price": g_high,
                        "low": g_low,
                        "high": g_high,
                        "dist": abs(g_high - c_now) / max(c_now, 1e-6),
                        "priority": 1,
                        "label": f"{dt_lbl} 向下缺口 {g_low:.2f}-{g_high:.2f}",
                    })
        elif cur_l > prev_h * 1.0015:
            min_after = min(float(bars[m][3]) for m in range(k, n))
            if min_after > prev_h * 1.001:
                g_low = round(prev_h, 2)
                g_high = round(min(cur_l, min_after), 2)
                if g_high > g_low:
                    unfilled_gaps.append({
                        "type": "gap",
                        "price": g_low,
                        "low": g_low,
                        "high": g_high,
                        "dist": abs(g_low - c_now) / max(c_now, 1e-6),
                        "priority": 1,
                        "label": f"{dt_lbl} 向上缺口 {g_low:.2f}-{g_high:.2f}",
                    })
    unfilled_gaps.sort(key=lambda x: x["dist"])
    raw_levels.extend(unfilled_gaps[:2])

    raw_levels.append({
        "type": "res" if hi20 >= c_now else "sup",
        "price": round(hi20, 2),
        "priority": 2,
        "label": "20日上沿",
    })
    raw_levels.append({
        "type": "sup" if lo20 <= c_now else "res",
        "price": round(lo20, 2),
        "priority": 2,
        "label": "20日下沿",
    })

    win120 = prior[-min(120, len(prior)):]
    win60 = prior[-min(60, len(prior)):]
    if win120:
        hi120_bar = max(win120, key=lambda b: float(b[2]))
        lo120_bar = min(win120, key=lambda b: float(b[3]))
        raw_levels.append({
            "type": "res" if float(hi120_bar[2]) >= c_now else "sup",
            "price": round(float(hi120_bar[2]), 2),
            "priority": 2,
            "label": f"{hi120_bar[0][5:7]}.{hi120_bar[0][8:10]} 阶段前高",
        })
        raw_levels.append({
            "type": "major_sup" if float(lo120_bar[3]) <= c_now else "res",
            "price": round(float(lo120_bar[3]), 2),
            "priority": 2,
            "label": f"{lo120_bar[0][5:7]}.{lo120_bar[0][8:10]} 阶段前低",
        })
    if win60:
        hi60_bar = max(win60, key=lambda b: float(b[2]))
        raw_levels.append({
            "type": "res" if float(hi60_bar[2]) >= c_now else "sup",
            "price": round(float(hi60_bar[2]), 2),
            "priority": 3,
            "label": f"{hi60_bar[0][5:7]}.{hi60_bar[0][8:10]} 阶段前高",
        })

    hv_start = max(20, n - 45)
    best_spike = None
    for k in range(hv_start, n):
        avg_v = _mean([float(bars[m][5]) for m in range(k - 20, k)])
        if avg_v > 0:
            vr = float(bars[k][5]) / avg_v
            if vr >= 1.8 and (best_spike is None or vr > best_spike[0]):
                best_spike = (vr, bars[k])
    if best_spike is not None:
        vr, sb = best_spike
        dt_lbl = f"{sb[0][5:7]}.{sb[0][8:10]}"
        if float(sb[4]) >= float(sb[1]):
            sp_price = round(float(sb[3]), 2)
            raw_levels.append({
                "type": "sup" if sp_price <= c_now else "res",
                "price": sp_price,
                "priority": 2,
                "label": f"{dt_lbl} 倍量支撑 ({vr:.1f}x)",
            })
        else:
            sp_price = round(float(sb[2]), 2)
            raw_levels.append({
                "type": "res" if sp_price >= c_now else "sup",
                "price": sp_price,
                "priority": 2,
                "label": f"{dt_lbl} 倍量高点 ({vr:.1f}x)",
            })

    raw_levels.sort(key=lambda x: (x["priority"], abs(x["price"] - c_now) / max(c_now, 1e-6)))
    deduped = []
    for cand in raw_levels:
        if cand["price"] <= 0:
            continue
        if any(abs(cand["price"] - ex["price"]) / max(ex["price"], 1e-6) < 0.013 for ex in deduped):
            continue
        clean = {
            "type": cand["type"],
            "price": cand["price"],
            "label": cand["label"],
        }
        if cand["type"] == "gap":
            clean["low"] = cand["low"]
            clean["high"] = cand["high"]
        deduped.append(clean)

    above = sorted([x for x in deduped if x["price"] >= c_now], key=lambda x: x["price"] - c_now)
    below = sorted([x for x in deduped if x["price"] < c_now], key=lambda x: c_now - x["price"])
    picked = above[:3] + below[:2]
    if len(picked) < 3:
        for rem in deduped:
            if rem not in picked:
                picked.append(rem)
            if len(picked) >= 4:
                break
    picked.sort(key=lambda x: x["price"], reverse=True)
    return picked[:5]


def compute_broad_gate(market_json_path: pathlib.Path = MARKET_JSON) -> dict:
    """从 market_bundle.json 读取 883421 同花顺全A(沪深) 计算顶层大盘高压线阀门。"""
    if not market_json_path.exists():
        return {
            "code": "883421",
            "name": "同花顺全A(沪深)",
            "date": dt.date.today().isoformat(),
            "close": 0.0,
            "chgPct": 0.0,
            "ma5": 0.0,
            "ma20": 0.0,
            "ma60": 0.0,
            "pLine": None,
            "pLineProj": None,
            "distToPLinePct": 0.0,
            "underPressure": True,
            "posCap": "≤30% 快进快出",
            "posture": "未读取到全A基准，默认按高压线下 ≤30% 控仓防守。",
        }

    mb = json.loads(market_json_path.read_text(encoding="utf-8"))
    ds = mb["indices"]["883421"]
    bars = ds["bars"]
    closes = [float(b[4]) for b in bars]
    c_now = closes[-1]
    c_prev = closes[-2] if len(closes) > 1 else c_now
    chg_pct = ((c_now / c_prev) - 1.0) * 100.0 if c_prev > 0 else 0.0
    ma5 = _sma(closes, 5) or c_now
    ma20 = _sma(closes, 20) or c_now
    ma60 = _sma(closes, 60) or c_now

    pline_cfg = ds.get("pLine")
    proj = None
    pline_out = None
    if pline_cfg and pline_cfg.get("d1") and pline_cfg.get("d2"):
        d_to_idx = {b[0]: idx for idx, b in enumerate(bars)}
        i1 = d_to_idx.get(pline_cfg["d1"])
        i2 = d_to_idx.get(pline_cfg["d2"])
        if i1 is not None and i2 is not None and i2 > i1:
            h1 = float(pline_cfg["h1"])
            h2 = float(pline_cfg["h2"])
            slope = (math.log(h2) - math.log(h1)) / float(i2 - i1)
            proj = math.exp(math.log(h1) + slope * float(len(bars) - 1 - i1))
            pline_out = {
                "d1": pline_cfg["d1"],
                "h1": round(h1, 2),
                "d2": pline_cfg["d2"],
                "h2": round(h2, 2),
                "proj": round(proj, 2),
                "distPct": round((c_now / proj - 1.0) * 100.0, 2),
                "exited": bool(c_now > proj),
                "label": pline_cfg.get("label", "对数高压线"),
            }

    if pline_out is None:
        solved = solve_log_left_wrapping_line(bars, lookback=100)
        if solved.get("valid"):
            proj = solved["proj"]
            pline_out = {k: v for k, v in solved.items() if k != "valid"}

    dist_pct = ((c_now / proj - 1.0) * 100.0) if proj else 0.0
    under_pline = (proj is not None) and (c_now < proj)
    under_ma60 = c_now < ma60
    under_pressure = bool(under_pline or under_ma60)

    if under_pline:
        if c_now < ma20 * 0.97:
            pos_cap = "0%–10% 极弱防守"
            posture = (
                f"全A(883421)收 {c_now:.2f} ({chg_pct:+.2f}%)，跌破 MA20({ma20:.2f}) 且受高压线"
                f"({proj:.2f}) 与 MA60({ma60:.2f}) 压制；总仓位压至 0%–10% 观望保下限。"
            )
        else:
            pos_cap = "≤30% 快进快出"
            p_txt = f"对数高压线({proj:.2f})与 " if proj else ""
            posture = (
                f"同花顺全A(883421)收 {c_now:.2f} ({chg_pct:+.2f}%)，虽守住 MA20({ma20:.2f})，"
                f"上方仍受 {p_txt}MA60({ma60:.2f}) 压制；2.0 铁律总仓位封顶 ≤30% 快进快出（小偷小摸），突破高压线前禁重仓格局。"
            )
    elif under_ma60:
        pos_cap = "30%–50% 多头临界"
        p_txt = f"({proj:.2f}，{dist_pct:+.2f}%)" if proj else ""
        posture = (
            f"同花顺全A(883421)报 {c_now:.2f} ({chg_pct:+.2f}%)，已站上对数高压线{p_txt}进入多头临界区，"
            f"上方临近 MA60({ma60:.2f}) 与 20 日箱顶；总仓放宽至 30%–50% 仅做 #6/#5 右侧试多，放量站稳箱顶再开放 60%–100%。"
        )
    else:
        pos_cap = "60%–80% 顺势波段"
        posture = (
            f"同花顺全A(883421)收 {c_now:.2f} ({chg_pct:+.2f}%)，已站上对数高压线与 MA60({ma60:.2f})；"
            f"总仓位开放至 60%–80%，聚焦九宫格 #5/#6/#9 顺势拿波段。"
        )

    return {
        "code": "883421",
        "name": ds.get("shortName", "同花顺全A(沪深)"),
        "date": str(bars[-1][0]),
        "close": round(c_now, 2),
        "chgPct": round(chg_pct, 2),
        "ma5": round(ma5, 2),
        "ma20": round(ma20, 2),
        "ma60": round(ma60, 2),
        "pLine": pline_out,
        "pLineProj": round(proj, 2) if proj else None,
        "distToPLinePct": round(dist_pct, 2),
        "underPressure": under_pressure,
        "posCap": pos_cap,
        "posture": posture,
    }


_THSHY_AJAX_URLS = (
    "https://q.10jqka.com.cn/thshy/index/field/199112/order/desc/page/1/ajax/1/",
    "https://q.10jqka.com.cn/thshy/index/field/199112/order/desc/page/2/ajax/1/",
)


def discover_ths_industries() -> dict:
    """
    从同花顺二级行业两页批量概览页 (page 1 + page 2，共仅 2 次请求) 解析全部 90 个官方 881xxx 行业，
    并将两页 HTML 缓存在 _THSHY_HTML_PAGES_CACHE 供后续行业日 K 批量合成零额外请求复用；
    失败或残缺时自动回退至内置 90 行业字典。
    """
    global _THSHY_HTML_PAGES_CACHE
    industries = dict(DEFAULT_THS_INDUSTRIES)
    pages = []
    live = {}
    for url in _THSHY_AJAX_URLS:
        html = _http_get_text(url, referer="https://q.10jqka.com.cn/thshy/", encoding="gbk", retries=2)
        if not html:
            break
        row_matches = re.findall(r'/thshy/detail/code/(881\d{3})/?["\'][^>]*>([^<]+)</a>', html)
        if not row_matches:
            break
        pages.append(html)
        for code, nm in row_matches:
            clean_nm = nm.strip()
            if clean_nm and code not in live:
                live[code] = clean_nm
    if pages:
        with _CIRCUIT_LOCK:
            _THSHY_HTML_PAGES_CACHE = list(pages)
    else:
        html_root = _http_get_text("https://q.10jqka.com.cn/thshy/", encoding="gbk", retries=1)
        if html_root:
            row_matches = re.findall(r'/thshy/detail/code/(881\d{3})/?["\'][^>]*>([^<]+)</a>', html_root)
            if row_matches:
                with _CIRCUIT_LOCK:
                    _THSHY_HTML_PAGES_CACHE = [html_root]
                for code, nm in row_matches:
                    clean_nm = nm.strip()
                    if clean_nm and code not in live:
                        live[code] = clean_nm
    if len(live) >= 70:
        industries.update(live)
    return dict(sorted(industries.items()))


def _load_trading_calendar():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import trading_calendar as tc
    return tc


def _is_flat_stub_bar(o: float, h: float, l: float, c: float) -> bool:
    return c > 0 and abs(o - c) < 1e-6 and abs(h - c) < 1e-6 and abs(l - c) < 1e-6


def _http_get_ths_line(rel_path: str, retries: int = 2, pace_sec: float = 0.05) -> str:
    """优先请求同花顺 /v6/line/，失败自动回退 /v4/line/（若 d.10jqka 熔断则快速短路）。"""
    for ver in ("v6", "v4"):
        with _CIRCUIT_LOCK:
            if _THS_D_CIRCUIT_OPEN:
                return ""
        txt = _http_get_text(
            f"https://d.10jqka.com.cn/{ver}/{rel_path}",
            retries=retries if ver == "v6" else 1,
            pace_sec=pace_sec,
        )
        if txt and "(" in txt and ")" in txt:
            return txt
    return ""


_TAG_STRIP_RE = re.compile(r"<[^>]+>")
_THSHY_SEC_LINK_RE = re.compile(r'/thshy/detail/code/(881\d{3})/?["\'][^>]*>([^<]+)</a>', re.IGNORECASE)
_THSHY_LEADER_CODE_RE = re.compile(r"(?:stockpage\.10jqka\.com\.cn|code)/([036]\d{5})/?", re.IGNORECASE)


def _parse_ths_thshy_overview_html(html: str) -> dict:
    """
    解析同花顺二级行业概览页 (thshy/index/.../page/{1,2}/ajax/1/) 表格：
    仅需 2 个请求即可一次性提取全部 90 个 881xxx 行业的官方涨跌幅 (%)、总成交额 (亿元) 及领涨股。
    """
    if not html:
        return {}
    out = {}
    for tr_inner in _THS_Q_TR_RE.findall(html):
        m_sec = _THSHY_SEC_LINK_RE.search(tr_inner)
        if not m_sec:
            continue
        sec_code = m_sec.group(1).strip()
        sec_name = m_sec.group(2).strip()
        tds = _THS_Q_TD_RE.findall(tr_inner)
        if len(tds) < 5:
            continue
        try:
            chg_txt = _TAG_STRIP_RE.sub("", tds[2]).replace("%", "").replace(",", "").replace("+", "").strip()
            amt_txt = _TAG_STRIP_RE.sub("", tds[4]).replace(",", "").strip()
            chg_pct = float(chg_txt)
            amt_yi = float(amt_txt)
        except Exception:
            continue
        if amt_yi <= 0:
            continue
        leader_code = ""
        leader_name = ""
        leader_close = 0.0
        if len(tds) >= 11:
            m_lc = _THSHY_LEADER_CODE_RE.search(tds[9])
            if m_lc:
                leader_code = m_lc.group(1)
            leader_name = _TAG_STRIP_RE.sub("", tds[9]).strip()
            try:
                leader_close = float(_TAG_STRIP_RE.sub("", tds[10]).replace(",", "").strip())
            except Exception:
                leader_close = 0.0
        out[sec_code] = {
            "name": sec_name,
            "chg_pct": chg_pct,
            "amount_yi": amt_yi,
            "leader_code": leader_code,
            "leader_name": leader_name,
            "leader_close": leader_close,
        }
    return out


def _load_sector_constituents_seed(seed_path: pathlib.Path = None) -> dict:
    """加载 90 个 881xxx 行业的流动性 A 股成分股种子篮子 (observatory/data/ths_sector_constituents_seed.json)。"""
    p = pathlib.Path(seed_path) if seed_path else SECTOR_CONSTITUENTS_SEED_JSON
    if not p.exists():
        return {}
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
        raw = doc.get("sectors") if isinstance(doc, dict) else {}
        if not isinstance(raw, dict):
            return {}
        clean = {}
        for sec_code, arr in raw.items():
            if not isinstance(arr, list):
                continue
            items = []
            for pair in arr:
                if isinstance(pair, (list, tuple)) and len(pair) >= 2:
                    sc, sn = str(pair[0]).strip(), str(pair[1]).strip()
                    if _is_valid_ashare_stock(sc, sn):
                        items.append((sc, sn))
            if items:
                clean[str(sec_code)] = items
        return clean
    except Exception:
        return {}


def _fetch_tencent_batch_quotes(codes: list, batch_size: int = 60) -> dict:
    """
    通过腾讯实时行情批量接口 https://qt.gtimg.cn/q=sh600519,sz000001,... 一次性并发拉取上千只成分股盘口：
    海外 GitHub Actions (Azure US) 100% 零封禁、单批 60 只，~20 批总耗时约 0.8s，且携带交易所权威时间戳 p[30]。
    """
    unique = []
    seen = set()
    for raw_c in codes:
        c = str(raw_c or "").strip()
        if len(c) == 6 and c.isdigit() and c not in seen:
            seen.add(c)
            unique.append(c)
    if not unique:
        return {}

    batches = [unique[i : i + batch_size] for i in range(0, len(unique), batch_size)]

    def _fetch_one_batch(batch_codes: list) -> dict:
        syms = ",".join(f"{'sh' if c.startswith(('6', '9')) else 'sz'}{c}" for c in batch_codes)
        txt = _http_get_text(
            f"https://qt.gtimg.cn/q={syms}",
            referer="https://gu.qq.com/",
            encoding="gbk",
            retries=2,
            pace_sec=0.01,
        )
        if not txt:
            return {}
        parsed = {}
        for line in txt.splitlines():
            if "~" not in line:
                continue
            p = line.split("~")
            if len(p) <= 38:
                continue
            sc = str(p[2]).strip()
            sn = str(p[1]).strip()
            ts = str(p[30]).strip()
            if len(sc) != 6 or not sc.isdigit() or len(ts) < 8 or not ts[:8].isdigit():
                continue
            try:
                c_v = float(p[3] or 0.0)
                pc_v = float(p[4] or 0.0)
                o_v = float(p[5] or 0.0)
                chg_v = float(p[32] or 0.0)
                h_v = float(p[33] or 0.0)
                l_v = float(p[34] or 0.0)
                amt_yuan = float(p[37] or 0.0) * 1e4
            except Exception:
                continue
            if c_v <= 0 or pc_v <= 0:
                continue
            eff_o = o_v if o_v > 0 else c_v
            eff_h = max(h_v, eff_o, c_v) if h_v > 0 else max(eff_o, c_v)
            eff_l = min(l_v, eff_o, c_v) if l_v > 0 else min(eff_o, c_v)
            d_iso = f"{ts[:4]}-{ts[4:6]}-{ts[6:8]}"
            parsed[sc] = {
                "code": sc,
                "name": sn,
                "open": eff_o,
                "high": eff_h,
                "low": eff_l,
                "close": c_v,
                "prev_close": pc_v,
                "chgPct": chg_v,
                "amount": max(amt_yuan, 0.0),
                "date": d_iso,
            }
        return parsed

    out = {}
    max_w = min(6, len(batches))
    if max_w <= 1:
        for b in batches:
            out.update(_fetch_one_batch(b))
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_w) as pool:
            for part in pool.map(_fetch_one_batch, batches):
                out.update(part)
    return out


def _ensure_bulk_sector_snapshot_loaded() -> None:
    """
    海外 GitHub Actions (Azure US) 抗 17 次同花顺全局 WAF 封禁核心引擎（单次 run_full_sync 仅执行一次）：
      1. 优先复用 discover_ths_industries() 已拉取的 2 页 thshy 批量概览（0 额外 10jqka 请求，或最多补拉 2 页）；
      2. 结合 ths_sector_constituents_seed.json 90 行业成分股种子，通过腾讯 qt.gtimg.cn 批量接口一次性拉取全市场成分股实时盘口（0 10jqka 请求）；
      3. 若 thshy 2 页概览可用且与当日盘口日期一致：以官方行业涨跌幅与官方行业成交额精确锚定收盘价与成交额，并以成分股盘口比例补全真实今开/最高/最低；
      4. 若 Runner IP 已被 *.10jqka.com.cn 401/403 封禁（thshy 为空）：自动无缝降级至纯腾讯成分股篮子加权日 K 合成（0 10jqka 依赖），同时填满 90 行业正负成分股缓存，跳过 blockrank.js。
    """
    global _BULK_SNAPSHOT_LOADED, _BULK_SECTOR_BARS_CACHE, _BULK_CONSTITUENTS_HAS_LOSERS, _THSHY_HTML_PAGES_CACHE
    if _BULK_SNAPSHOT_LOADED:
        return
    with _BULK_SNAPSHOT_LOCK:
        if _BULK_SNAPSHOT_LOADED:
            return
        _BULK_SNAPSHOT_LOADED = True

        with _CIRCUIT_LOCK:
            cached_sectors = dict(_ACTIVE_CACHED_SECTOR_BARS)
            pool_by_sec = dict(_CACHED_STOCK_POOL_BY_SECTOR)
            pages = list(_THSHY_HTML_PAGES_CACHE)
            ths_q_open = _THS_Q_CIRCUIT_OPEN

        if len(cached_sectors) < 10:
            return

        if not pages and not ths_q_open:
            for url in _THSHY_AJAX_URLS:
                html = _http_get_text(url, referer="https://q.10jqka.com.cn/thshy/", encoding="gbk", retries=2)
                if not html:
                    break
                pages.append(html)
            if pages:
                with _CIRCUIT_LOCK:
                    _THSHY_HTML_PAGES_CACHE = list(pages)

        thshy_overview = {}
        for html in pages:
            thshy_overview.update(_parse_ths_thshy_overview_html(html))

        seed_map = _load_sector_constituents_seed()
        sec_stock_pairs = {}
        all_codes = []
        for sec_code in cached_sectors:
            pairs = []
            seen_sc = set()
            for sc, sn in seed_map.get(sec_code, []):
                if sc not in seen_sc and _is_valid_ashare_stock(sc, sn):
                    seen_sc.add(sc)
                    pairs.append((sc, sn))
            for it in pool_by_sec.get(sec_code, []):
                sc, sn = str(it.get("code") or ""), str(it.get("name") or "")
                if sc not in seen_sc and _is_valid_ashare_stock(sc, sn):
                    seen_sc.add(sc)
                    pairs.append((sc, sn))
            ov = thshy_overview.get(sec_code)
            if ov and ov.get("leader_code") and ov["leader_code"] not in seen_sc:
                if _is_valid_ashare_stock(ov["leader_code"], ov.get("leader_name") or ""):
                    seen_sc.add(ov["leader_code"])
                    pairs.append((ov["leader_code"], ov.get("leader_name") or ""))
            if pairs:
                sec_stock_pairs[sec_code] = pairs
                all_codes.extend(sc for sc, _ in pairs)

        tx_quotes = _fetch_tencent_batch_quotes(all_codes)

        tc = _load_trading_calendar()
        now = tc.now_bj()
        today_iso = now.date().isoformat()
        is_intraday = tc.is_cn_intraday_open(now)
        hm = now.hour * 60 + now.minute

        quote_dates = [q["date"] for q in tx_quotes.values() if q.get("date") and q["date"] <= today_iso]
        tx_trade_date = statistics.mode(quote_dates) if quote_dates else ""
        if tx_trade_date == today_iso and (not tc.is_cn_trading_day(now.date()) or hm < (9 * 60 + 26)):
            tx_trade_date = ""

        populated_constituents = {}
        for sec_code, pairs in sec_stock_pairs.items():
            c_list = []
            for sc, fallback_nm in pairs:
                q = tx_quotes.get(sc)
                if not q or (tx_trade_date and q["date"] != tx_trade_date):
                    continue
                nm = q["name"] or fallback_nm
                if not _is_valid_ashare_stock(sc, nm):
                    continue
                c_list.append(
                    {
                        "code": sc,
                        "name": nm,
                        "close": round(q["close"], 2),
                        "chgPct": round(q["chgPct"], 2),
                        "amount": max(q["amount"], 1e6),
                    }
                )
            if c_list:
                populated_constituents[sec_code] = c_list

        if populated_constituents:
            with _CIRCUIT_LOCK:
                _THS_Q_CONSTITUENTS_CACHE.update(populated_constituents)
                _BULK_CONSTITUENTS_HAS_LOSERS = True

        basket_ratios = {}
        for sec_code, pairs in sec_stock_pairs.items():
            sec_qs = [
                tx_quotes[sc]
                for sc, _ in pairs
                if sc in tx_quotes
                and (not tx_trade_date or tx_quotes[sc]["date"] == tx_trade_date)
                and tx_quotes[sc]["prev_close"] > 0
            ]
            if not sec_qs:
                continue
            weights = [math.sqrt(max(float(q["amount"]), 1e6)) for q in sec_qs]
            w_sum = sum(weights)
            if w_sum <= 0:
                continue
            r_o = sum(w * (q["open"] / q["prev_close"]) for w, q in zip(weights, sec_qs)) / w_sum
            r_h = sum(w * (q["high"] / q["prev_close"]) for w, q in zip(weights, sec_qs)) / w_sum
            r_l = sum(w * (q["low"] / q["prev_close"]) for w, q in zip(weights, sec_qs)) / w_sum
            r_c = sum(w * (q["close"] / q["prev_close"]) for w, q in zip(weights, sec_qs)) / w_sum
            basket_yi = sum(float(q["amount"]) for q in sec_qs) / 1e8
            basket_ratios[sec_code] = (len(sec_qs), r_o, r_h, r_l, r_c, basket_yi)

        eff_date = tx_trade_date
        if not eff_date and thshy_overview and _ACTIVE_TARGET_DATE and _ACTIVE_TARGET_DATE <= today_iso:
            if _ACTIVE_TARGET_DATE < today_iso or (tc.is_cn_trading_day(now.date()) and hm >= (9 * 60 + 26)):
                eff_date = _ACTIVE_TARGET_DATE

        if not eff_date:
            return

        thshy_is_fresh = False
        if thshy_overview:
            leader_checked = 0
            leader_matched = 0
            for ov in thshy_overview.values():
                lc = ov.get("leader_code") or ""
                l_close = float(ov.get("leader_close") or 0.0)
                q = tx_quotes.get(lc) if lc else None
                if q and q["date"] == eff_date and l_close > 0:
                    leader_checked += 1
                    if abs(l_close - q["close"]) <= max(0.06, q["close"] * 0.008):
                        leader_matched += 1
            if leader_checked >= 4:
                thshy_is_fresh = (leader_matched / float(leader_checked)) >= 0.5
            else:
                amt_changed = 0
                amt_total = 0
                chg_diffs = []
                for sec_code, ov in thshy_overview.items():
                    cb = cached_sectors.get(sec_code)
                    if cb:
                        amt_total += 1
                        if eff_date == str(cb[-1][0]) or abs(float(ov["amount_yi"]) - float(cb[-1][5])) > 0.03:
                            amt_changed += 1
                    br = basket_ratios.get(sec_code)
                    if br:
                        chg_diffs.append(abs(float(ov["chg_pct"]) - (br[4] - 1.0) * 100.0))
                amt_ok = (amt_total > 0) and ((amt_changed / float(amt_total)) >= 0.7)
                chg_ok = (not chg_diffs) or (statistics.median(chg_diffs) <= 3.0)
                thshy_is_fresh = bool(amt_ok and chg_ok)

        built = {}
        for sec_code, cached in cached_sectors.items():
            if not cached or len(cached) < 35:
                continue
            last_d = str(cached[-1][0])
            if eff_date > last_d:
                prev_c = float(cached[-1][4])
                prev_amt_yi = float(cached[-1][5])
            elif eff_date == last_d and len(cached) >= 2:
                prev_c = float(cached[-2][4])
                prev_amt_yi = float(cached[-2][5])
            else:
                continue
            if prev_c <= 0:
                continue

            br = basket_ratios.get(sec_code)
            ov = thshy_overview.get(sec_code) if thshy_is_fresh else None
            if ov is not None:
                c_v = round(prev_c * (1.0 + float(ov["chg_pct"]) / 100.0), 2)
                amt_yi = round(max(float(ov["amount_yi"]), 0.01), 2)
                if br is not None:
                    _, r_o, r_h, r_l, r_c, _ = br
                    drift = (c_v / max(prev_c * r_c, 1e-6)) if r_c > 0 else 1.0
                    drift = max(0.97, min(1.03, drift))
                    o_v = round(prev_c * r_o, 2)
                    h_v = round(max(o_v, c_v, prev_c * r_h * max(1.0, drift)), 2)
                    l_v = round(min(o_v, c_v, prev_c * r_l * min(1.0, drift)), 2)
                else:
                    o_v = round(prev_c, 2)
                    h_v = round(max(o_v, c_v), 2)
                    l_v = round(min(o_v, c_v), 2)
            elif br is not None and br[0] >= 3:
                _, r_o, r_h, r_l, r_c, basket_yi = br
                o_v = round(prev_c * r_o, 2)
                c_v = round(prev_c * r_c, 2)
                h_v = round(max(o_v, c_v, prev_c * r_h), 2)
                l_v = round(min(o_v, c_v, prev_c * r_l), 2)
                amt_yi = round(max(basket_yi, prev_amt_yi if prev_amt_yi > 0 else 1.0), 2)
            else:
                continue

            if c_v <= 0 or (is_intraday and _is_flat_stub_bar(o_v, h_v, l_v, c_v) and amt_yi <= 0):
                continue
            built[sec_code] = _merge_bars_by_date(cached, [[eff_date, o_v, h_v, l_v, c_v, amt_yi]])

        if built:
            mode_tag = (
                f"thshy-2page({len(thshy_overview)})+tx-quotes({len(tx_quotes)})"
                if thshy_is_fresh
                else f"tx-constituent-failover({len(tx_quotes)} quotes, thshy={len(thshy_overview)})"
            )
            print(f"[sectors-scanner] Bulk snapshot hydrated {len(built)}/{len(cached_sectors)} sectors for {eff_date} via {mode_tag}")
            with _CIRCUIT_LOCK:
                _BULK_SECTOR_BARS_CACHE = built
_THS_Q_XJ_RE = re.compile(r'class=["\']board-xj["\'][^>]*>(?:<[^>]+>|\s)*([0-9,]+(?:\.[0-9]+)?)', re.IGNORECASE)
_THS_Q_DL_RE = re.compile(
    r"<dt[^>]*>\s*([^<]+?)\s*</dt>\s*<dd[^>]*>(?:<[^>]+>|\s)*([+-]?[0-9,]+(?:\.[0-9]+)?)",
    re.IGNORECASE | re.DOTALL,
)
_THS_Q_TR_RE = re.compile(r"<tr[^>]*>(.*?)</tr>", re.IGNORECASE | re.DOTALL)
_THS_Q_TD_RE = re.compile(r"<td[^>]*>(.*?)</td>", re.IGNORECASE | re.DOTALL)


def _parse_ths_q_sector_detail_html(html: str) -> tuple:
    """
    解析 https://q.10jqka.com.cn/thshy/detail/code/{code}/ 静态 SSR 行情与首页成分股：
    返回 (quote_dict_or_empty, constituents_list)。
    quote_dict 字段: open, high, low, close, prev_close, amount_yi (亿元，与 d.10jqka 行业口径一致)。
    """
    if not html:
        return {}, []

    m_xj = _THS_Q_XJ_RE.search(html)
    c_v = float(m_xj.group(1).replace(",", "")) if m_xj else 0.0
    o_v = 0.0
    h_v = 0.0
    l_v = 0.0
    pc_v = 0.0
    amt_yi = 0.0

    for raw_lbl, raw_val in _THS_Q_DL_RE.findall(html):
        lbl = raw_lbl.strip()
        try:
            val = float(raw_val.replace(",", ""))
        except Exception:
            continue
        if "今开" in lbl:
            o_v = val
        elif "最高" in lbl:
            h_v = val
        elif "最低" in lbl:
            l_v = val
        elif "昨收" in lbl:
            pc_v = val
        elif "成交额" in lbl:
            if "万" in lbl and "亿" not in lbl:
                amt_yi = val / 1e4
            else:
                amt_yi = val

    quote = {}
    if c_v > 0 and (o_v > 0 or pc_v > 0):
        eff_o = o_v if o_v > 0 else c_v
        eff_h = max(h_v, eff_o, c_v) if h_v > 0 else max(eff_o, c_v)
        eff_l = min(l_v, eff_o, c_v) if l_v > 0 else min(eff_o, c_v)
        quote = {
            "open": round(eff_o, 2),
            "high": round(eff_h, 2),
            "low": round(eff_l, 2),
            "close": round(c_v, 2),
            "prev_close": round(pc_v, 2),
            "amount_yi": round(max(amt_yi, 0.0), 2),
        }

    constituents = []
    seen_codes = set()
    for tr_inner in _THS_Q_TR_RE.findall(html):
        tds = _THS_Q_TD_RE.findall(tr_inner)
        if len(tds) < 5:
            continue
        sc = _TAG_STRIP_RE.sub("", tds[1]).strip()
        sn = _TAG_STRIP_RE.sub("", tds[2]).strip()
        if sc in seen_codes or not _is_valid_ashare_stock(sc, sn):
            continue
        try:
            st_close = float(_TAG_STRIP_RE.sub("", tds[3]).replace(",", "").strip())
            st_chg = float(_TAG_STRIP_RE.sub("", tds[4]).replace("%", "").replace(",", "").replace("+", "").strip())
        except Exception:
            continue
        if st_close <= 0:
            continue
        st_amt = 1e8
        if len(tds) > 10:
            amt_txt = _TAG_STRIP_RE.sub("", tds[10]).replace(",", "").strip()
            m_amt = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*(亿|万)?", amt_txt)
            if m_amt:
                num = float(m_amt.group(1))
                unit = m_amt.group(2) or ""
                if num > 0:
                    st_amt = num * (1e8 if unit == "亿" else (1e4 if unit == "万" else 1.0))
        seen_codes.add(sc)
        constituents.append(
            {
                "code": sc,
                "name": sn,
                "close": st_close,
                "chgPct": st_chg,
                "amount": st_amt,
            }
        )

    return quote, constituents


def _fetch_ths_q_sector_detail(code: str, cached_bars: list) -> list:
    """
    海外 CI 抗限流增量通道：当本地已有 >=35 根历史行业日 K 时，优先通过
    https://q.10jqka.com.cn/thshy/detail/code/{code}/ 独立无 Cookie 会话拉取最新日 K 与成分股，
    以昨收价精确匹配历史收盘价推导交易日（零伪造日期），避免触发 d.10jqka.com.cn 11 次/窗口 403 封禁。
    """
    if not cached_bars:
        return []
    html = _http_get_text(
        f"https://q.10jqka.com.cn/thshy/detail/code/{code}/",
        referer="https://q.10jqka.com.cn/thshy/",
        encoding="gbk",
        retries=2,
        pace_sec=0.0,
        fresh_session=True,
    )
    quote, constituents = _parse_ths_q_sector_detail_html(html)
    if constituents:
        with _CIRCUIT_LOCK:
            _THS_Q_CONSTITUENTS_CACHE[code] = constituents
    if not quote:
        return []

    tc = _load_trading_calendar()
    now = tc.now_bj()
    today_iso = now.date().isoformat()
    is_intraday = tc.is_cn_intraday_open(now)
    hm = now.hour * 60 + now.minute

    prev_close = float(quote.get("prev_close") or 0.0)
    quote_date = ""
    if prev_close > 0:
        for b in reversed(cached_bars[-5:]):
            b_close = float(b[4])
            if abs(prev_close - b_close) <= max(0.08, b_close * 6e-4):
                quote_date = tc.next_cn_trading_day(str(b[0]))
                break

    if not quote_date and _ACTIVE_TARGET_DATE and _ACTIVE_TARGET_DATE > str(cached_bars[-1][0]):
        last_c = float(cached_bars[-1][4])
        if prev_close > 0 and last_c > 0 and abs(prev_close / last_c - 1.0) < 0.18:
            if abs(quote["close"] - last_c) > 1e-3 or abs(quote["open"] - float(cached_bars[-1][1])) > 1e-3:
                quote_date = _ACTIVE_TARGET_DATE

    if not quote_date or quote_date > today_iso:
        return []
    if quote_date == today_iso:
        if not tc.is_cn_trading_day(now.date()) or hm < (9 * 60 + 26):
            return []
        if is_intraday and _is_flat_stub_bar(quote["open"], quote["high"], quote["low"], quote["close"]) and quote["amount_yi"] <= 0:
            return []

    new_bar = [
        quote_date,
        quote["open"],
        quote["high"],
        quote["low"],
        quote["close"],
        quote["amount_yi"],
    ]
    return _merge_bars_by_date(cached_bars, [new_bar])


def fetch_ths_industry_bars(code: str) -> list:
    """
    拉取单个同花顺二级行业 881xxx 真实日 K 线（q.10jqka 增量热通道 + d.10jqka v6/v4 全量主源）：
    - 若 run_full_sync 已载入 >=35 根本地历史缓存，优先走 q.10jqka 详情页无 Cookie 增量合并（同时缓存成分股）；
    - 冷启动或需回补多日历史时拉取 last.js（不足 125 根补拉 2026.js）+ today.js；
    - 第 6 列统一为成交额（亿元，若无成交额字段则统一回退至成交量亿股）。
    """
    cached = _ACTIVE_CACHED_SECTOR_BARS.get(code) or []
    q_bars = []
    if len(cached) >= 35:
        if len(_ACTIVE_CACHED_SECTOR_BARS) >= 10:
            _ensure_bulk_sector_snapshot_loaded()
            with _CIRCUIT_LOCK:
                bulk_bars = list(_BULK_SECTOR_BARS_CACHE.get(code) or [])
            if len(bulk_bars) >= 35 and (not _ACTIVE_TARGET_DATE or str(bulk_bars[-1][0]) >= _ACTIVE_TARGET_DATE):
                return bulk_bars
        q_bars = _fetch_ths_q_sector_detail(code, cached)
        if len(q_bars) >= 35 and (not _ACTIVE_TARGET_DATE or str(q_bars[-1][0]) >= _ACTIVE_TARGET_DATE):
            return q_bars

    tc = _load_trading_calendar()
    now = tc.now_bj()
    today_iso = now.date().isoformat()
    is_intraday = tc.is_cn_intraday_open(now)

    raw_rows = {}
    txt_last = _http_get_ths_line(f"line/48_{code}/01/last.js")
    if txt_last and "(" in txt_last:
        try:
            jd = json.loads(txt_last[txt_last.find("(") + 1 : txt_last.rfind(")")])
            for row in (jd.get("data") or "").split(";"):
                if not row:
                    continue
                p = row.split(",")
                if len(p) >= 6 and len(p[0]) == 8:
                    raw_rows[p[0]] = p
        except Exception:
            pass

    # Only backfill yearly shards when last.js returned partial history; if last.js failed outright (0 rows),
    # avoid multiplying dead-host latency across 2026.js/2025.js and proceed straight to today.js.
    if 0 < len(raw_rows) < 125:
        for yr in ("2026", "2025"):
            txt_yr = _http_get_ths_line(f"line/48_{code}/01/{yr}.js", retries=1)
            if txt_yr and "(" in txt_yr:
                try:
                    jd = json.loads(txt_yr[txt_yr.find("(") + 1 : txt_yr.rfind(")")])
                    for row in (jd.get("data") or "").split(";"):
                        if not row:
                            continue
                        p = row.split(",")
                        if len(p) >= 6 and len(p[0]) == 8 and p[0] not in raw_rows:
                            raw_rows[p[0]] = p
                except Exception:
                    pass
            if len(raw_rows) >= 140:
                break

    today_obj = None
    txt_today = _http_get_ths_line(f"line/48_{code}/01/today.js", retries=3, pace_sec=0.06)
    if txt_today and "(" in txt_today:
        try:
            tjd = json.loads(txt_today[txt_today.find("(") + 1 : txt_today.rfind(")")]).get(f"48_{code}", {})
            raw_dt = str(tjd.get("1") or "")
            if len(raw_dt) == 8 and tjd.get("11"):
                today_obj = (raw_dt, tjd)
        except Exception:
            pass

    sorted_keys = sorted(raw_rows.keys())
    if not sorted_keys and not today_obj:
        return q_bars

    if sorted_keys:
        sample_tail = [raw_rows[k] for k in sorted_keys[-25:]]
        use_amount = all(len(p) >= 7 and float(p[6] or 0) > 0 for p in sample_tail)
        if today_obj and use_amount and float(today_obj[1].get("19") or 0) <= 0:
            use_amount = False
    else:
        use_amount = bool(today_obj and float(today_obj[1].get("19") or 0) > 0)

    bmap = {}
    for k in sorted_keys:
        p = raw_rows[k]
        try:
            d = f"{k[:4]}-{k[4:6]}-{k[6:8]}"
            o, h, l, c = float(p[1]), float(p[2]), float(p[3]), float(p[4])
            val_yi = (float(p[6]) / 1e8) if use_amount else (float(p[5]) / 1e8)
            if c > 0:
                bmap[d] = [d, round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(val_yi, 2)]
        except Exception:
            continue

    today_updated = False
    if today_obj:
        raw_dt, tjd = today_obj
        try:
            d = f"{raw_dt[:4]}-{raw_dt[4:6]}-{raw_dt[6:8]}"
            o = float(tjd.get("7") or tjd["11"])
            h = float(tjd.get("8") or tjd["11"])
            l = float(tjd.get("9") or tjd["11"])
            c = float(tjd["11"])
            val_yi = (float(tjd.get("19") or 0) / 1e8) if use_amount else (float(tjd.get("13") or 0) / 1e8)
            if c > 0 and not (is_intraday and _is_flat_stub_bar(o, h, l, c) and val_yi <= 0):
                bmap[d] = [d, round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(val_yi, 2)]
                today_updated = (d == today_iso)
        except Exception:
            pass

    if not today_updated and today_iso in bmap:
        tb = bmap[today_iso]
        if _is_flat_stub_bar(tb[1], tb[2], tb[3], tb[4]):
            bmap.pop(today_iso, None)

    d_bars = [bmap[k] for k in sorted(bmap.keys())]
    if cached and d_bars:
        d_bars = _merge_bars_by_date(cached, d_bars)
    if q_bars and (not d_bars or str(q_bars[-1][0]) > str(d_bars[-1][0])):
        return _merge_bars_by_date(d_bars, q_bars) if d_bars else q_bars
    return d_bars


def classify_nine_grid(
    c_now: float,
    ma5: float,
    ma20: float,
    ma60: float,
    hi20: float,
    hi120: float,
    atr_ratio: float,
    exited_diag: bool,
    dist_pline_pct,
    recent_maj_break: bool = False,
) -> tuple:
    """System 2.0 3x3 九宫格确定性分类器，返回 (cellNo, cellLabel, majorState, minorState)。"""
    if (exited_diag and c_now > ma60) or c_now > hi120 or (recent_maj_break and c_now > ma60):
        major_lvl = 2
        major_state = "active"
    elif (
        exited_diag
        or (dist_pline_pct is not None and dist_pline_pct > -4.0)
        or (c_now >= ma60 * 0.985 and c_now >= ma20)
    ):
        major_lvl = 1
        major_state = "critical"
    else:
        major_lvl = 0
        major_state = "inactive"

    gap_to_hi20 = (hi20 - c_now) / max(c_now, 1e-6)
    if c_now > hi20:
        minor_lvl = 2
        minor_state = "active"
    elif (0.0 <= gap_to_hi20 <= 0.038 and atr_ratio <= 1.18 and c_now >= ma20 * 0.985) or (
        0.0 <= gap_to_hi20 <= 0.026 and c_now >= ma5 * 0.995
    ):
        minor_lvl = 1
        minor_state = "critical"
    else:
        minor_lvl = 0
        minor_state = "inactive"

    grid_matrix = [[1, 2, 3], [4, 5, 6], [7, 8, 9]]
    cell_no = grid_matrix[minor_lvl][major_lvl]
    return cell_no, CELL_LABELS[cell_no], major_state, minor_state


def evaluate_sector(code: str, name: str, bars: list, broad_gate: dict, keep_bars: int = 100) -> dict:
    """对单个同花顺 881xxx 二级行业执行 1.0 / 2.0 / 3.0 三系统全套确定性几何评估。"""
    n = len(bars)
    if n < 25:
        raise ValueError(f"Sector {code} ({name}) has insufficient bars: {n}")

    closes = [float(b[4]) for b in bars]
    highs = [float(b[2]) for b in bars]
    vols = [float(b[5]) for b in bars]

    cur = bars[-1]
    c_now = closes[-1]
    c_prev = closes[-2]
    diff = c_now - c_prev
    chg_pct = ((c_now / c_prev) - 1.0) * 100.0 if c_prev > 0 else 0.0
    chg_5d = ((c_now / closes[-6]) - 1.0) * 100.0 if n >= 6 and closes[-6] > 0 else chg_pct
    chg_20d = ((c_now / closes[-21]) - 1.0) * 100.0 if n >= 21 and closes[-21] > 0 else chg_5d

    ma5 = _sma(closes, 5) or c_now
    ma20 = _sma(closes, 20) or c_now
    ma60 = _sma(closes, 60) or _sma(closes, min(n, 40)) or c_now

    _, _, atr_ratio = _compute_atr_ratio(bars)
    prior_vols = vols[-21:-1] if n >= 21 else vols[:-1]
    eff_vol = _load_trading_calendar().project_intraday_full_day_volume(vols[-1], str(cur[0]))
    vol_ratio = round(eff_vol / max(_mean(prior_vols), 1e-6), 2)

    prior20 = bars[-21:-1] if n >= 21 else bars[:-1]
    hi20 = max(float(b[2]) for b in prior20)
    lo20 = min(float(b[3]) for b in prior20)

    prior120 = bars[-min(121, n):-1]
    hi120 = max(float(b[2]) for b in prior120)
    lo120 = min(float(b[3]) for b in prior120)
    at_high_120 = bool(c_now >= hi120 * 0.998)

    recent_maj_break = False
    for back in range(1, min(15, n - 40)):
        idx_b = n - 1 - back
        win_prev = highs[max(0, idx_b - 90) : idx_b]
        if win_prev and closes[idx_b] > max(win_prev):
            recent_maj_break = True
            break

    min_kept_idx = max(0, n - keep_bars)
    solved_pl = solve_log_left_wrapping_line(bars, lookback=min(95, keep_bars - 2), min_index=min_kept_idx)
    if solved_pl.get("valid"):
        pline = {k: v for k, v in solved_pl.items() if k != "valid"}
        exited_diag = bool(pline["exited"])
        dist_pline_pct = pline["distPct"]
        p_proj = pline["proj"]
    else:
        pline = None
        exited_diag = True
        dist_pline_pct = None
        p_proj = None

    key_levels = extract_physical_key_levels(bars, lo20, hi20)

    above_kls = sorted([k for k in key_levels if k["price"] > c_now * 1.005], key=lambda k: k["price"])
    below_kls = sorted([k for k in key_levels if k["price"] < c_now * 0.995], key=lambda k: k["price"], reverse=True)

    overhead_res = above_kls[-1]["price"] if len(above_kls) >= 2 else (
        above_kls[0]["price"] if above_kls else (hi120 if hi120 > c_now * 1.02 else round(c_now * 1.18, 2))
    )
    near_res = above_kls[0] if above_kls else {"price": round(max(hi20, c_now * 1.08), 2), "label": "上方拓展目标"}
    near_sup = below_kls[0] if below_kls else {"price": round(lo20, 2), "label": "20日下沿"}

    physical_stop = near_sup["price"] if near_sup["price"] < c_now else round(min(lo20, c_now * 0.94), 2)
    denom = max(c_now - physical_stop, c_now * 0.03)
    space_rr = round(max(0.05, (overhead_res - c_now) / max(denom, 1e-6)), 2)

    if not exited_diag and p_proj is not None:
        if dist_pline_pct is not None and dist_pline_pct > -3.0:
            sys1 = {
                "title": "逼近高压线受阻",
                "chip": "chip-warn",
                "text": (
                    f"收盘 {c_now:.2f} 贴近对数高压线({p_proj:.2f}，差 {dist_pline_pct:+.1f}%)，"
                    f"上方 {near_res['label']}({near_res['price']:.2f}) 压制，空间盈亏比 {space_rr:.2f}:1，等放量突破站稳再跟。"
                ),
            }
        else:
            sys1 = {
                "title": "主跌高压线下观望",
                "chip": "chip-down",
                "text": (
                    f"仍处对数高压线({p_proj:.2f})下方 {abs(dist_pline_pct or 0):.1f}% 主跌通道，"
                    f"下方关键支撑看 {near_sup['label']}({near_sup['price']:.2f})，严守不左侧抄底铁律。"
                ),
            }
    elif c_now > hi20:
        sys1 = {
            "title": "右侧突破水平颈线",
            "chip": "chip-up",
            "text": (
                f"已摆脱高压线并放量({vol_ratio:.2f}x)站上20日上沿 {hi20:.2f}，主次结构完成多头转换；"
                f"防守位 {physical_stop:.2f}，上方空间盈亏比 {space_rr:.2f}:1。"
            ),
        }
    else:
        p_note = f"已横穿对数高压线({p_proj:.2f})转入" if p_proj else "处于高位"
        sys1 = {
            "title": "出斜线转次级震荡",
            "chip": "chip-warn",
            "text": (
                f"{p_note}次级水平箱体 [{lo20:.2f}, {hi20:.2f}] 整理；仅破斜线不等于反转，"
                f"需待收盘突破水平颈线 {hi20:.2f} 确认右侧买点（盈亏比 {space_rr:.2f}:1）。"
            ),
        }

    cell_no, cell_label, major_state, minor_state = classify_nine_grid(
        c_now, ma5, ma20, ma60, hi20, hi120, atr_ratio, exited_diag, dist_pline_pct, recent_maj_break
    )
    broad_under = bool(broad_gate.get("underPressure", True))
    broad_cap = broad_gate.get("posCap", "≤30% 快进快出")

    if cell_no in (1, 4, 7):
        s2_chip = "chip-down"
        s2_cap = "0% 左列略过"
        s2_title = f"#{cell_no} 左列剔除"
        s2_text = (
            f"位于九宫格【{cell_label}】，大级别未走好（MA60={ma60:.2f}），"
            f"按 2.0 选股池铁律直接剔除不看，杜绝弱势反弹诱多。"
        )
    elif cell_no in (5, 6):
        s2_chip = "chip-warn" if broad_under else "chip-up"
        s2_cap = broad_cap
        s2_title = f"#{cell_no} 核心备选池"
        s2_text = (
            f"位于九宫格【{cell_label}】(ATR收敛 {atr_ratio:.2f}，量比 {vol_ratio:.2f}x)，距20日上沿 {hi20:.2f} "
            f"仅 {((hi20 - c_now) / c_now * 100):.1f}%；受全A阀门约束（{broad_cap}），突破上沿仅轻仓快进快出。"
            if broad_under
            else f"位于九宫格【{cell_label}】(ATR收敛 {atr_ratio:.2f})，顺应全A多头（{broad_cap}）盯防 {hi20:.2f} 收盘突破配置 15%–20%。"
        )
    elif cell_no in (8, 9):
        s2_chip = "chip-up" if not broad_under or vol_ratio >= 1.25 else "chip-warn"
        s2_cap = broad_cap
        s2_title = f"#{cell_no} 右侧突破激活"
        s2_text = (
            f"位于九宫格【{cell_label}】，今日收盘越过20日上沿 {hi20:.2f}（量比 {vol_ratio:.2f}x）；"
            f"因全A仍处高压线下，总仓锁死 {broad_cap}，不追高加仓，跌回 {hi20:.2f} 下方及时止盈/止损。"
            if broad_under
            else f"位于九宫格【{cell_label}】（量比 {vol_ratio:.2f}x），双级别共振突破 {hi20:.2f}，可按 {broad_cap} 顺势持有。"
        )
    else:
        s2_chip = "chip-neutral"
        s2_cap = broad_cap
        s2_title = f"#{cell_no} 等待小级别收敛"
        s2_text = (
            f"位于九宫格【{cell_label}】，大级别初显企稳但小级别尚未贴近上沿 {hi20:.2f}；"
            f"耐心等小平台窄幅收敛晋级 #5/#6 后再出手（当前全A阀门：{broad_cap}）。"
        )

    sys2 = {
        "title": s2_title,
        "chip": s2_chip,
        "cellNo": cell_no,
        "cellLabel": cell_label,
        "posCap": s2_cap,
        "text": s2_text,
    }

    if c_now > hi20:
        sys3 = {
            "title": "突破20日上沿开多",
            "chip": "chip-up",
            "status": "BREAKOUT_UP",
            "text": (
                f"收盘 {c_now:.2f} 突破前20日水平箱体上沿 {hi20:.2f}（区间 [{lo20:.2f}, {hi20:.2f}]），"
                f"按 3.0 规则 1/10 等权试多，宽止损锚定下沿 {lo20:.2f}。"
            ),
        }
    elif c_now < lo20:
        sys3 = {
            "title": "跌破20日下沿离场",
            "chip": "chip-down",
            "status": "BREAKDOWN_DOWN",
            "text": (
                f"收盘 {c_now:.2f} 跌穿前20日水平箱体下沿 {lo20:.2f}（区间 [{lo20:.2f}, {hi20:.2f}]），"
                f"触发 3.0 水平破位无条件清仓信号，未重新站回箱体前观望。"
            ),
        }
    else:
        pos_in_box = (c_now - lo20) / max(hi20 - lo20, 1e-6)
        sys3 = {
            "title": "20日箱体内观望",
            "chip": "chip-neutral",
            "status": "IN_BOX",
            "text": (
                f"处于前20日水平箱体 [{lo20:.2f}, {hi20:.2f}] 的 {pos_in_box * 100:.0f}% 分位；"
                f"不画斜线、不猜方向，待收盘突破 {hi20:.2f} 跟多，或跌破 {lo20:.2f} 离场。"
            ),
        }

    grid_rank_bonus = {5: 90, 6: 85, 9: 82, 8: 75, 3: 58, 2: 52, 7: 35, 4: 22, 1: 10}[cell_no]
    prox_bonus = max(-15.0, min(15.0, (1.0 - abs(hi20 - c_now) / max(c_now, 1e-6) * 10.0) * 8.0))
    score = round(grid_rank_bonus + prox_bonus + max(-8.0, min(10.0, chg_pct * 1.5)) + min(6.0, vol_ratio * 2.0), 2)

    return {
        "code": code,
        "name": name,
        "date": str(cur[0]),
        "open": round(float(cur[1]), 2),
        "high": round(float(cur[2]), 2),
        "low": round(float(cur[3]), 2),
        "close": round(c_now, 2),
        "prevClose": round(c_prev, 2),
        "diff": round(diff, 2),
        "chgPct": round(chg_pct, 2),
        "chg5dPct": round(chg_5d, 2),
        "chg20dPct": round(chg_20d, 2),
        "amountYi": round(vols[-1], 2),
        "unit": "亿元",
        "volRatio": vol_ratio,
        "atrRatio": atr_ratio,
        "ma5": round(ma5, 2),
        "ma20": round(ma20, 2),
        "ma60": round(ma60, 2),
        "cellNo": cell_no,
        "cellLabel": cell_label,
        "majorState": major_state,
        "minorState": minor_state,
        "score": score,
        "pLine": pline,
        "box20": [round(lo20, 2), round(hi20, 2)],
        "lo20": round(lo20, 2),
        "hi20": round(hi20, 2),
        "hi120": round(hi120, 2),
        "lo120": round(lo120, 2),
        "atHigh120": at_high_120,
        "keyLevels": key_levels,
        "nearRes": near_res,
        "nearSup": near_sup,
        "spaceRR": space_rr,
        "sys1": sys1,
        "sys2": sys2,
        "sys3": sys3,
        "videoMention": {"mentioned": False},
        "signalStockCount": 0,
    }


VIDEO_THEME_RULES = [
    (
        ("成长", "双创", "科创", "半导体", "芯片"),
        ["半导体", "元件", "光学光电子", "电子化学品"],
        "成长/双创硬科技",
    ),
    (
        ("软件", "AI", "人工智能", "算力", "计算机"),
        ["软件开发", "IT服务", "计算机设备", "通信设备"],
        "科技算力应用",
    ),
    (
        ("石油", "原油", "油气"),
        ["油气开采及服务", "石油加工贸易"],
        "原油/油气链",
    ),
    (
        ("化工", "工业品", "PTA", "塑料", "纯碱"),
        ["化学制品", "化学原料", "化学纤维"],
        "化工/工业品链",
    ),
    (
        ("黄金", "白银", "贵金属"),
        ["贵金属"],
        "贵金属",
    ),
    (
        ("有色", "沪铜", "铜", "铝", "工业金属"),
        ["工业金属", "小金属", "能源金属"],
        "有色金属",
    ),
    (
        ("煤炭", "焦煤", "焦炭"),
        ["煤炭开采加工"],
        "煤炭能源",
    ),
    (
        ("钢铁", "螺纹", "黑色系", "铁矿"),
        ["钢铁"],
        "黑色钢铁",
    ),
    (
        ("银行", "红利", "高股息"),
        ["银行"],
        "银行红利",
    ),
    (
        ("证券", "券商", "多元金融", "互金"),
        ["证券", "多元金融"],
        "券商金融",
    ),
    (
        ("保险",),
        ["保险"],
        "保险",
    ),
    (
        ("房地产", "地产"),
        ["房地产"],
        "地产链",
    ),
    (
        ("白酒",),
        ["白酒"],
        "白酒",
    ),
    (
        ("零售", "消费", "商贸", "电商"),
        ["零售", "互联网电商", "食品加工制造"],
        "消费零售",
    ),
    (
        ("光伏", "新能源", "锂电", "固态电池", "电池"),
        ["电池", "光伏设备", "风电设备"],
        "新能源风景储",
    ),
    (
        ("军工", "航天", "低空"),
        ["军工装备", "军工电子"],
        "国防军工",
    ),
    (
        ("医药", "创新药", "医疗", "中药"),
        ["化学制药", "医疗服务", "中药"],
        "医药医疗",
    ),
    (
        ("游戏", "传媒", "短剧", "影视"),
        ["游戏", "文化传媒", "影视院线"],
        "传媒游戏",
    ),
]


def _infer_video_stance(corpus: str, theme_keywords: tuple, sector_name: str) -> str:
    """按复盘分句精确匹配该主题词所在子句的观点定调。"""
    clauses = [c.strip() for c in re.split(r"[。；|！\n]", corpus) if c.strip()]
    matched_clauses = [
        c for c in clauses if any(kw in c for kw in list(theme_keywords) + [sector_name])
    ]
    local_text = " ； ".join(matched_clauses) if matched_clauses else corpus

    if any(c in local_text for c in ("← 空", "试空", "下破", "破位")):
        return "破位防守（视频标注破位偏空）"
    if any(c in local_text for c in ("不咋好", "受阻", "压制", "弱势反抽", "回落", "不追")):
        return "受阻谨慎（视频提示反抽受阻）"
    if any(c in local_text for c in ("走好", "突破", "主升", "七星", "走强", "放量上攻", "← 多", "领涨")):
        return "右侧关注（视频提示结构偏强）"
    return "复盘重点跟踪"


def align_video_mentions(sectors: list, reviews_json_path: pathlib.Path = REVIEWS_JSON) -> dict:
    """将全部二级行业与 reviews_bundle.json 最新晚间复盘视频做穿透对齐。"""
    for sec in sectors:
        sec["videoMention"] = {"mentioned": False}

    if not reviews_json_path.exists():
        return {"alignedDate": None, "bvid": None, "matchedCount": 0}

    rb = json.loads(reviews_json_path.read_text(encoding="utf-8"))
    er_map = rb.get("eveningReviews") or {}
    if not er_map:
        return {"alignedDate": None, "bvid": None, "matchedCount": 0}

    sorted_dates = sorted(er_map.keys(), reverse=True)
    aligned_date = None
    aligned_rec = None
    latest_fallback_summary = ""

    newest_rec = er_map[sorted_dates[0]]
    if newest_rec.get("status") == "pending" and isinstance(newest_rec.get("fallbackRef"), dict):
        fb = newest_rec["fallbackRef"]
        latest_fallback_summary = str(fb.get("summary") or "")

    for d in sorted_dates:
        rec = er_map[d]
        if rec.get("status") == "aligned" and rec.get("bvid"):
            aligned_date = d
            aligned_rec = rec
            break

    if aligned_rec is None and isinstance(newest_rec.get("fallbackRef"), dict):
        fb = newest_rec["fallbackRef"]
        aligned_date = sorted_dates[0]
        aligned_rec = {
            "bvid": fb.get("bvid", ""),
            "title": fb.get("title", ""),
            "gengguiView": {"keyPoints": fb.get("summary", "")},
        }

    if not aligned_rec:
        return {"alignedDate": None, "bvid": None, "matchedCount": 0}

    bvid = str(aligned_rec.get("bvid") or "")
    title = str(aligned_rec.get("title") or "")
    gv = aligned_rec.get("gengguiView") or {}
    corpus_parts = [
        title,
        str(gv.get("regime") or ""),
        str(gv.get("positionCap") or ""),
        str(gv.get("keyPoints") or ""),
        str(gv.get("crossMarket") or ""),
        str(aligned_rec.get("diffNote") or ""),
        latest_fallback_summary,
    ]
    corpus = " | ".join(p for p in corpus_parts if p)

    explicit_map = {}
    for src_rec in (newest_rec, aligned_rec):
        for item in (src_rec.get("mentionedSectors") or []):
            if isinstance(item, dict):
                k = str(item.get("code") or item.get("name") or "").strip()
                if k:
                    explicit_map[k] = item
            elif isinstance(item, str) and item.strip():
                explicit_map[item.strip()] = {"stance": "复盘点名跟踪"}

    name_to_theme = {}
    for kws, target_names, theme_label in VIDEO_THEME_RULES:
        if any(kw in corpus for kw in kws):
            for t_name in target_names:
                if t_name not in name_to_theme:
                    stance = _infer_video_stance(corpus, kws, t_name)
                    name_to_theme[t_name] = (theme_label, stance)

    matched_count = 0
    for sec in sectors:
        code = sec["code"]
        name = sec["name"]
        matched_stance = None
        theme_tag = None

        if code in explicit_map or name in explicit_map:
            ex = explicit_map.get(code) or explicit_map.get(name)
            matched_stance = str(ex.get("stance") or "复盘点名跟踪")
            theme_tag = str(ex.get("theme") or name)
        elif name in corpus:
            matched_stance = _infer_video_stance(corpus, (name,), name)
            theme_tag = name
        elif name in name_to_theme:
            theme_tag, matched_stance = name_to_theme[name]

        if matched_stance:
            c_pct = sec["chgPct"]
            cell_no = sec["cellNo"]
            s3_status = sec["sys3"]["status"]
            if "偏空" in matched_stance or "受阻" in matched_stance or "破位" in matched_stance:
                if c_pct <= 0 or s3_status == "BREAKDOWN_DOWN" or cell_no in (1, 2, 4):
                    align_verdict = f"印证视频（{theme_tag}）：今日 {c_pct:+.2f}% 处于 #{cell_no}，未突破关键阻力前按视频控仓观望"
                else:
                    align_verdict = f"视频提示（{theme_tag}）谨慎：今日反抽 {c_pct:+.2f}% 处于 #{cell_no}，临近上方压力不追高"
            else:
                align_verdict = f"关联视频（{theme_tag}）：今日 {c_pct:+.2f}% 处于九宫格 #{cell_no}，按收盘关键位执行"

            sec["videoMention"] = {
                "mentioned": True,
                "bvid": bvid,
                "date": aligned_date,
                "title": title,
                "theme": theme_tag,
                "stance": matched_stance,
                "align": align_verdict,
            }
            matched_count += 1

    return {"alignedDate": aligned_date, "bvid": bvid, "title": title, "matchedCount": matched_count}


def select_industries_for_penetration(sectors: list, target_total: int = 22) -> tuple:
    """
    挑选穿透成分股的重点二级行业（~20–24 个）：
      1. 九宫格 #5, #6, #8, #9 全部优先入选；
      2. 视频提及 (videoMention.mentioned) 重点行业；
      3. 弱势下沿/领跌行业（含低分位 #1/#4 行业与当日跌幅居前行业）用于提取代表性 S 破位警示标的；
      4. 高结构评分 #3/#2 行业补齐。
    """
    selected = []
    seen = set()
    weak_codes = set()

    def _add(sec_code: str):
        if sec_code not in seen:
            seen.add(sec_code)
            selected.append(sec_code)

    priority_grid = sorted(
        [s for s in sectors if s["cellNo"] in (5, 6, 8, 9)],
        key=lambda s: ({5: 0, 6: 1, 9: 2, 8: 3}[s["cellNo"]], -s["score"]),
    )
    for s in priority_grid[:14]:
        _add(s["code"])

    mentioned = sorted(
        [s for s in sectors if s.get("videoMention", {}).get("mentioned")],
        key=lambda s: (s["chgPct"], -s["amountYi"]),
    )
    for s in mentioned[:5]:
        if s["chgPct"] < -0.5 or s["cellNo"] in (1, 4):
            weak_codes.add(s["code"])
        _add(s["code"])

    low_box_weak = sorted(
        [s for s in sectors if s["cellNo"] in (1, 4)],
        key=lambda s: ((s["close"] - s["lo20"]) / max(s["close"], 1e-6), s["chgPct"]),
    )
    for s in low_box_weak[:3]:
        weak_codes.add(s["code"])
        _add(s["code"])

    top_decliners = sorted(sectors, key=lambda s: s["chgPct"])
    for s in top_decliners[:3]:
        weak_codes.add(s["code"])
        _add(s["code"])

    rest_sorted = sorted(
        [s for s in sectors if s["code"] not in seen],
        key=lambda s: (-s["score"], -s["amountYi"]),
    )
    for s in rest_sorted:
        if len(selected) >= target_total:
            break
        _add(s["code"])

    return selected, weak_codes


def _is_valid_ashare_stock(code: str, name: str) -> bool:
    """过滤 ST/*ST/退市股、B 股 (900/200) 及非沪深主板/创业板/科创板代码。"""
    if not code or len(code) != 6 or not code.isdigit():
        return False
    if code.startswith(("900", "200", "4", "8", "92")):
        return False
    if not code.startswith(("60", "688", "689", "00", "300", "301")):
        return False
    up_name = (name or "").upper()
    if "ST" in up_name or "退" in up_name:
        return False
    return True


def fetch_sector_constituents(sector_code: str, include_losers: bool = False) -> list:
    """
    拉取同花顺二级行业成分股排行：
    - 若 q.10jqka 行业详情页已缓存该行业前排成分股且无需专门拉取领跌股 (include_losers=False)，
      直接复用内存缓存 + 历史信号池，避免消耗 d.10jqka.com.cn 的 11 次请求配额；
    - 否则请求 https://d.10jqka.com.cn/v2/blockrank/{code}/199112/d100.js（及 include_losers 时的 a100.js），
      并在 d.10jqka 403 限流时自动回退至 q.10jqka 缓存与历史信号池。
    """
    with _CIRCUIT_LOCK:
        q_cached = list(_THS_Q_CONSTITUENTS_CACHE.get(sector_code) or [])
        pool_cached = list(_CACHED_STOCK_POOL_BY_SECTOR.get(sector_code) or [])
        bulk_has_losers = _BULK_CONSTITUENTS_HAS_LOSERS

    by_code = {}
    has_loser_samples = bulk_has_losers or any(float(x.get("chgPct") or 0.0) < 0.0 for x in q_cached)
    if q_cached and len(q_cached) >= 5 and (not include_losers or has_loser_samples):
        for it in q_cached:
            by_code[it["code"]] = dict(it)
    else:
        urls = []
        if include_losers:
            urls.append(f"https://d.10jqka.com.cn/v2/blockrank/{sector_code}/199112/a100.js")
            if not q_cached:
                urls.append(f"https://d.10jqka.com.cn/v2/blockrank/{sector_code}/199112/d100.js")
        else:
            urls.append(f"https://d.10jqka.com.cn/v2/blockrank/{sector_code}/199112/d100.js")

        for url in urls:
            txt = _http_get_text(url)
            if not txt or "(" not in txt:
                continue
            try:
                jd = json.loads(txt[txt.find("(") + 1 : txt.rfind(")")])
                for it in (jd.get("items") or []):
                    sc = str(it.get("5") or "").strip()
                    sn = str(it.get("55") or "").strip()
                    if not _is_valid_ashare_stock(sc, sn):
                        continue
                    close = float(it.get("10") or 0)
                    amt = float(it.get("19") or 0)
                    chg = float(it.get("199112") or 0)
                    if close <= 0 or amt <= 0:
                        continue
                    by_code[sc] = {
                        "code": sc,
                        "name": sn,
                        "close": close,
                        "chgPct": chg,
                        "amount": amt,
                    }
            except Exception:
                continue

        for it in q_cached:
            if it["code"] not in by_code:
                by_code[it["code"]] = dict(it)

    for it in pool_cached:
        if it["code"] not in by_code:
            by_code[it["code"]] = dict(it)

    items = list(by_code.values())
    if not items:
        return []

    by_amt = sorted(items, key=lambda x: x["amount"], reverse=True)
    liquid_all = [x for x in by_amt if x["amount"] >= 5e7] or by_amt[: max(20, len(by_amt))]

    picked = []
    seen = set()

    def _take(cands: list, limit: int):
        count = 0
        for c in cands:
            if c["code"] not in seen:
                seen.add(c["code"])
                picked.append(c)
                count += 1
                if count >= limit:
                    break

    if include_losers:
        losers = sorted([x for x in liquid_all if x["chgPct"] <= -1.2], key=lambda x: (x["chgPct"], -x["amount"]))
        mild_losers = sorted([x for x in liquid_all if -1.2 < x["chgPct"] < 0.0], key=lambda x: -x["amount"])
        reclaimers = sorted([x for x in liquid_all if 0.6 <= x["chgPct"] <= 8.5], key=lambda x: -x["amount"])
        _take(losers, 6)
        _take(mild_losers, 3)
        _take(reclaimers, 4)
    else:
        breakouts = sorted([x for x in liquid_all if 1.0 <= x["chgPct"] <= 10.4], key=lambda x: -x["amount"])
        coilers = sorted([x for x in liquid_all if -1.8 <= x["chgPct"] <= 2.8], key=lambda x: -x["amount"])
        pullbacks = sorted([x for x in liquid_all if x["chgPct"] < -1.5], key=lambda x: (x["chgPct"], -x["amount"]))
        _take(breakouts, 5)
        _take(coilers, 5)
        _take(pullbacks, 3)

    _take(by_amt, max(0, 13 - len(picked)))
    return picked[:13]


def _parse_tencent_fqkline_json(txt: str, tx_sym: str, code: str) -> tuple:
    if not txt or not txt.lstrip().startswith("{"):
        return "", []
    try:
        payload = json.loads(txt)
        d = (payload.get("data") or {}).get(tx_sym) or {}
        rows = d.get("qfqday") or d.get("day") or []
        qt_row = (d.get("qt") or {}).get(tx_sym) or []
        qt_name = str(qt_row[1]).strip() if len(qt_row) > 2 else ""
    except Exception:
        return "", []

    if not rows:
        return qt_name, []

    vol_div = 1e6 if code.startswith(("688", "689")) else 1e4
    try:
        if len(qt_row) > 36 and float(qt_row[36] or 0) > 0 and len(rows[-1]) >= 6:
            raw_last_v = float(rows[-1][5] or 0)
            qt_hands = float(qt_row[36])
            if raw_last_v > qt_hands * 50.0:
                vol_div = 1e6
            elif raw_last_v < qt_hands * 5.0:
                vol_div = 1e4
    except Exception:
        pass

    bars = []
    for r in rows:
        if len(r) < 6:
            continue
        try:
            dt_iso = str(r[0])
            o = float(r[1])
            c = float(r[2])
            h = float(r[3])
            l = float(r[4])
            v_wan = float(r[5]) / vol_div
            if c <= 0 or h < max(o, c) - 0.05 or l > min(o, c) + 0.05:
                continue
            bars.append([dt_iso, round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(v_wan, 2)])
        except Exception:
            continue
    return qt_name, bars


def _fetch_ths_stock_qfq_fallback(code: str) -> list:
    """
    同花顺个股前复权 (/01/) 热备源（v6 主源 + v4 回退，与腾讯 qfqday 价格与成交量万手口径逐分一致）：
    https://d.10jqka.com.cn/v6/line/hs_{code}/01/last.js + today.js
    """
    tc = _load_trading_calendar()
    now = tc.now_bj()
    today_iso = now.date().isoformat()
    is_intraday = tc.is_cn_intraday_open(now)

    bmap = {}
    txt_last = _http_get_ths_line(f"line/hs_{code}/01/last.js", retries=2, pace_sec=0.06)
    if txt_last and "(" in txt_last:
        try:
            jd = json.loads(txt_last[txt_last.find("(") + 1 : txt_last.rfind(")")])
            for row in (jd.get("data") or "").split(";"):
                if not row:
                    continue
                p = row.split(",")
                if len(p) >= 6 and len(p[0]) == 8:
                    d = f"{p[0][:4]}-{p[0][4:6]}-{p[0][6:8]}"
                    o, h, l, c = float(p[1]), float(p[2]), float(p[3]), float(p[4])
                    v_wan = float(p[5]) / 1e6
                    if c > 0:
                        bmap[d] = [d, round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(v_wan, 2)]
        except Exception:
            pass

    today_updated = False
    txt_today = _http_get_ths_line(f"line/hs_{code}/01/today.js", retries=1, pace_sec=0.04)
    if txt_today and "(" in txt_today:
        try:
            tjd = json.loads(txt_today[txt_today.find("(") + 1 : txt_today.rfind(")")]).get(f"hs_{code}", {})
            raw_dt = str(tjd.get("1") or "")
            if len(raw_dt) == 8 and tjd.get("11"):
                d = f"{raw_dt[:4]}-{raw_dt[4:6]}-{raw_dt[6:8]}"
                o = float(tjd.get("7") or tjd["11"])
                h = float(tjd.get("8") or tjd["11"])
                l = float(tjd.get("9") or tjd["11"])
                c = float(tjd["11"])
                v_wan = float(tjd.get("13") or 0) / 1e6
                if c > 0 and not (is_intraday and _is_flat_stub_bar(o, h, l, c) and v_wan <= 0):
                    bmap[d] = [d, round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(v_wan, 2)]
                    today_updated = (d == today_iso)
        except Exception:
            pass

    if not today_updated and today_iso in bmap:
        tb = bmap[today_iso]
        if _is_flat_stub_bar(tb[1], tb[2], tb[3], tb[4]):
            bmap.pop(today_iso, None)

    return [bmap[k] for k in sorted(bmap.keys())]


def fetch_tencent_stock_qfq(code: str, count: int = 140) -> tuple:
    """
    拉取个股前复权 (qfq) 日 K 线（三级自动热备，带双源快速熔断，零合成数据）：
      1. 腾讯主源 web.ifzq.gtimg.cn/appstock/app/fqkline/get (带 501/空包快速熔断切换)
      2. 腾讯官方镜像网关 proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get (连续失败熔断)
      3. 同花顺前复权 d.10jqka.com.cn/v6/line/hs_{code}/01/last.js + today.js
    严格转换腾讯列顺序 [date, open, close, high, low, volume] -> [date, open, high, low, close, vol_wan]。
    """
    global _IFZQ_CIRCUIT_OPEN, _PROXY_QQ_CONSECUTIVE_FAILS, _PROXY_QQ_CIRCUIT_OPEN
    prefix = "sh" if code.startswith("6") else "sz"
    tx_sym = f"{prefix}{code}"

    if not _IFZQ_CIRCUIT_OPEN:
        url1 = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={tx_sym},day,,,{count},qfq"
        txt1 = _http_get_text(url1, referer="https://gu.qq.com/", retries=2, pace_sec=0.05)
        qt_name, bars = _parse_tencent_fqkline_json(txt1, tx_sym, code)
        if len(bars) >= 40:
            return qt_name, bars
        if not txt1 or not txt1.lstrip().startswith("{"):
            with _CIRCUIT_LOCK:
                _IFZQ_CIRCUIT_OPEN = True

    if not _PROXY_QQ_CIRCUIT_OPEN:
        url2 = f"https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param={tx_sym},day,,,{count},qfq"
        txt2 = _http_get_text(url2, referer="https://gu.qq.com/", retries=2, pace_sec=0.05)
        qt_name, bars = _parse_tencent_fqkline_json(txt2, tx_sym, code)
        if len(bars) >= 40:
            with _CIRCUIT_LOCK:
                _PROXY_QQ_CONSECUTIVE_FAILS = 0
            return qt_name, bars
        if not txt2 or not txt2.lstrip().startswith("{"):
            with _CIRCUIT_LOCK:
                _PROXY_QQ_CONSECUTIVE_FAILS += 1
                if _PROXY_QQ_CONSECUTIVE_FAILS >= _PROXY_QQ_FAIL_THRESHOLD:
                    _PROXY_QQ_CIRCUIT_OPEN = True

    ths_bars = _fetch_ths_stock_qfq_fallback(code)
    return "", ths_bars


def _stock_board_info(code: str, close: float) -> tuple:
    if code.startswith(("688", "689")):
        board, board_label, lot_unit = "star", "科创板", 200
    elif code.startswith(("300", "301")):
        board, board_label, lot_unit = "gem", "创业板", 100
    else:
        board, board_label, lot_unit = "main", "主板", 100
    min_lot_cash = int(round(close * lot_unit))
    return board, board_label, lot_unit, min_lot_cash


def evaluate_stock_signal(
    code: str,
    name: str,
    sector: dict,
    bars: list,
    broad_gate: dict,
    keep_bars: int = 95,
) -> dict:
    """对单只前复权个股执行 1.0/2.0/3.0 几何评估并匹配四大实战信号 (B1 / B2 / PRE_B / S)。"""
    n = len(bars)
    if n < 60:
        return None

    closes = [float(b[4]) for b in bars]
    highs = [float(b[2]) for b in bars]
    lows = [float(b[3]) for b in bars]
    vols = [float(b[5]) for b in bars]

    cur = bars[-1]
    prev = bars[-2]
    c_now = closes[-1]
    c_prev = closes[-2]
    if c_now <= 0 or c_prev <= 0:
        return None

    chg_pct = ((c_now / c_prev) - 1.0) * 100.0
    diff = c_now - c_prev

    ma5 = _sma(closes, 5) or c_now
    ma20 = _sma(closes, 20) or c_now
    ma60 = _sma(closes, 60) or c_now
    _, _, atr_ratio = _compute_atr_ratio(bars)
    eff_vol = _load_trading_calendar().project_intraday_full_day_volume(vols[-1], str(cur[0]))
    vol_ratio = round(eff_vol / max(_mean(vols[-21:-1]), 1e-6), 2)

    prior20 = bars[-21:-1]
    hi20 = max(float(b[2]) for b in prior20)
    lo20 = min(float(b[3]) for b in prior20)

    prior15 = bars[-16:-1]
    hi15 = max(float(b[2]) for b in prior15)
    lo15 = min(float(b[3]) for b in prior15)

    prior120 = bars[-min(121, n):-1]
    hi120 = max(float(b[2]) for b in prior120)
    lo120 = min(float(b[3]) for b in prior120)
    at_high_120 = bool(c_now >= hi120 * 0.998)

    min_kept_idx = max(0, n - keep_bars)
    solved_pl = solve_log_left_wrapping_line(bars, lookback=min(88, keep_bars - 2), min_index=min_kept_idx)
    if solved_pl.get("valid"):
        pline = {k: v for k, v in solved_pl.items() if k != "valid"}
        exited_diag = bool(pline["exited"])
        dist_pline_pct = pline["distPct"]
    else:
        pline = None
        exited_diag = True
        dist_pline_pct = None

    cell_no, cell_label, _, _ = classify_nine_grid(
        c_now, ma5, ma20, ma60, hi20, hi120, atr_ratio, exited_diag, dist_pline_pct
    )

    key_levels = extract_physical_key_levels(bars, lo20, hi20)
    board, board_label, lot_unit, min_lot_cash = _stock_board_info(code, c_now)

    higher_candidates = [k["price"] for k in key_levels if k["price"] >= c_now * 1.035]
    if hi120 >= c_now * 1.035:
        higher_candidates.append(round(hi120, 2))
    if at_high_120 or not higher_candidates:
        target_price = round(c_now * 1.18, 2)
    else:
        meaningful = [p for p in sorted(higher_candidates) if p >= c_now * 1.05]
        target_price = round(meaningful[0] if meaningful else sorted(higher_candidates)[-1], 2)

    signal = None
    markers = []
    trigger_price = round(hi20, 2)
    stop_price = round(lo20, 2)
    rank_score = 0.0

    # --- 1. B1 (B1 右侧突破) ---
    broke_20 = (c_now > hi20) and (c_prev <= hi20 * 1.02)
    tight_15 = ((hi15 - lo15) / max(lo15, 1e-6) <= 0.22) and exited_diag and (c_now > hi15) and (c_prev <= hi15 * 1.015)
    if (broke_20 or tight_15) and (0.8 <= chg_pct <= 10.5) and (vol_ratio >= 1.20):
        ref_neck = hi20 if broke_20 else hi15
        recent10_low = min(lows[-11:-1])
        raw_stop = lo20 if (c_now - lo20) / c_now <= 0.13 else max(recent10_low, round(ref_neck * 0.93, 2))
        stop_price = round(min(raw_stop, c_now * 0.968), 2)
        trigger_price = round(ref_neck, 2)
        signal = "B1"
        markers = [{"date": str(cur[0]), "kind": "B1", "price": round(c_now, 2), "label": "B1"}]
        rank_score = 80.0 + min(15.0, vol_ratio * 4.0) + (8.0 if broke_20 else 3.0) + (6.0 if exited_diag else 0.0)

    # --- 2. B2 (B2 破底翻 S→B) ---
    if signal is None:
        best_b2 = None
        for sup_len in (15, 20):
            for s_idx in range(n - 10, n - 1):
                if s_idx - sup_len < 0:
                    continue
                sup_win = lows[s_idx - sup_len : s_idx]
                l_sup = min(sup_win)
                if closes[s_idx - 1] < l_sup or closes[s_idx] >= l_sup:
                    continue
                sub_range = range(s_idx, n - 1)
                low_idx = min(sub_range, key=lambda idx: lows[idx])
                shake_low = lows[low_idx]
                shake_date = str(bars[low_idx][0])

                reclaim_idx = None
                for r_idx in range(max(low_idx + 1, n - 3), n):
                    if closes[r_idx] > l_sup and closes[r_idx - 1] <= l_sup * 1.003:
                        reclaim_idx = r_idx
                        break
                if reclaim_idx is None:
                    continue
                if c_now <= l_sup or (c_now - l_sup) / l_sup > 0.09:
                    continue
                reclaim_chg = ((closes[reclaim_idx] / closes[reclaim_idx - 1]) - 1.0) * 100.0
                reclaim_vr = vols[reclaim_idx] / max(_mean(vols[max(0, reclaim_idx - 20) : reclaim_idx]), 1e-6)
                if not (chg_pct > 0 or vol_ratio >= 1.15 or (reclaim_chg >= 0.8 and reclaim_vr >= 1.15)):
                    continue
                cand_stop = round(shake_low * 0.99, 2)
                if (c_now - cand_stop) / c_now > 0.15:
                    continue
                b2_score = 78.0 + min(12.0, max(vol_ratio, reclaim_vr) * 3.5) + (4.0 if reclaim_idx == n - 1 else 1.5)
                if best_b2 is None or b2_score > best_b2[0]:
                    best_b2 = (
                        b2_score,
                        round(l_sup, 2),
                        cand_stop,
                        [
                            {"date": shake_date, "kind": "S", "price": round(shake_low, 2), "label": "S"},
                            {
                                "date": str(bars[reclaim_idx][0]),
                                "kind": "B2",
                                "price": round(closes[reclaim_idx], 2),
                                "label": "B2",
                            },
                        ],
                    )
        if best_b2 is not None:
            rank_score, trigger_price, stop_price, markers = best_b2
            signal = "B2"

    # --- 3. PRE_B (Pre-B #5临界) ---
    gap_hi20 = (hi20 - c_now) / c_now
    if (
        signal is None
        and cell_no in (5, 6)
        and (0.0 <= gap_hi20 <= 0.032)
        and (atr_ratio <= 1.12)
        and (c_now >= ma20 * 0.99)
    ):
        recent10_low = min(lows[-10:])
        raw_stop = lo20 if (c_now - lo20) / c_now <= 0.115 else min(recent10_low * 0.992, c_now * 0.955)
        stop_price = round(min(raw_stop, c_now * 0.972), 2)
        trigger_price = round(hi20, 2)
        signal = "PRE_B"
        markers = [{"date": str(cur[0]), "kind": "PRE_B", "price": round(c_now, 2), "label": "Pre-B"}]
        rank_score = 76.0 + (0.032 - gap_hi20) * 300.0 + (1.15 - atr_ratio) * 15.0 + (5.0 if cell_no == 5 else 2.0)

    # --- 4. S (S 破位警示) ---
    if signal is None:
        lo20_yest = min(float(b[3]) for b in bars[-22:-2]) if n >= 23 else lo20
        broke_today = c_now < lo20
        broke_yest_unrec = (c_prev < lo20_yest) and (c_now < lo20_yest)
        if broke_today or broke_yest_unrec:
            broken_floor = lo20 if broke_today else lo20_yest
            brk_bar = cur if broke_today else prev
            trigger_price = round(broken_floor, 2)
            lower_sup = lo120 if lo120 < c_now * 0.98 else round(c_now * 0.93, 2)
            stop_price = round(min(lower_sup, c_now * 0.965), 2)
            res_above = [p for p in (broken_floor, ma20, hi20) if p >= c_now * 1.02]
            target_price = round(min(res_above) if res_above else max(hi20, c_now * 1.06), 2)
            signal = "S"
            markers = [{"date": str(brk_bar[0]), "kind": "S", "price": round(float(brk_bar[4]), 2), "label": "S"}]
            rank_score = 72.0 + min(15.0, abs(chg_pct) * 1.8) + (6.0 if broke_today else 2.0) + min(6.0, vol_ratio * 2.0)

    if signal is None:
        return None

    stop_pct = round(abs(c_now - stop_price) / c_now * 100.0, 2)
    space_rr = round(max(0.05, (target_price - c_now) / max(abs(c_now - stop_price), c_now * 0.03)), 2)

    if signal in ("B1", "B2", "PRE_B") and space_rr < 1.15:
        return None

    star_notice = (
        f" 【科创板200股起购：单手最低约 {min_lot_cash:,} 元，1/10 单槽需 ≥{min_lot_cash * 10:,} 元账户资金】"
        if board == "star"
        else ""
    )
    broad_cap = broad_gate.get("posCap", "≤30% 快进快出")
    meta = SIGNAL_META[signal]

    if signal == "B1":
        verdict = (
            f"收盘 {c_now:.2f} ({chg_pct:+.2f}%，量比 {vol_ratio:.2f}x) 放量突破水平颈线 {trigger_price:.2f} 触发 B1 右侧买点；"
            f"物理止损设于 {stop_price:.2f} (-{stop_pct:.1f}%)，上方目标阻力 {target_price:.2f}（空间盈亏比 {space_rr:.2f}:1），"
            f"受全A阀门约束（{broad_cap}）仅做轻仓试错。{star_notice}"
        ).strip()
    elif signal == "B2":
        sh_dt = markers[0]["date"][5:]
        verdict = (
            f"前期 {sh_dt} 下探 {markers[0]['price']:.2f} 跌破支撑 {trigger_price:.2f} 完成诱空洗盘，"
            f"现放量收复 {trigger_price:.2f} 收于 {c_now:.2f} 触发 S→B 破底翻；硬止损锁死诱空低点下方 {stop_price:.2f} "
            f"(-{stop_pct:.1f}%)，上方目标 {target_price:.2f}（盈亏比 {space_rr:.2f}:1）。{star_notice}"
        ).strip()
    elif signal == "PRE_B":
        verdict = (
            f"九宫格【{cell_label}】窄幅收敛（ATR比 {atr_ratio:.2f}），收盘 {c_now:.2f} 距水平突破触发位 {trigger_price:.2f} "
            f"仅 {((trigger_price - c_now) / c_now * 100):.2f}%；坚持右侧原则不提前抢跑，待收盘站上 {trigger_price:.2f} 后跟进，"
            f"预设止损 {stop_price:.2f} (-{stop_pct:.1f}%)，目标 {target_price:.2f}（盈亏比 {space_rr:.2f}:1）。{star_notice}"
        ).strip()
    else:
        verdict = (
            f"收盘 {c_now:.2f} ({chg_pct:+.2f}%) 有效跌穿前20日水平箱体下沿 {trigger_price:.2f}，触发 B→S / 3.0 破位离场警示！"
            f"上方 {target_price:.2f} 构成重压、下方仅剩 {stop_price:.2f} 支撑（多头盈亏比仅 {space_rr:.2f}:1），"
            f"严禁左侧摊平抄底，未放量收复 {trigger_price:.2f} 前一律空仓回避。{star_notice}"
        ).strip()

    sys1_obj = {
        "title": "已出高压线" if exited_diag else "受制高压线",
        "chip": "chip-up" if (exited_diag and signal in ("B1", "B2")) else ("chip-down" if signal == "S" else "chip-warn"),
        "text": (
            f"{'已摆脱对数高压线' if exited_diag else '仍处对数高压线下方'}，"
            f"触发位 {trigger_price:.2f} / 止损位 {stop_price:.2f} / 目标位 {target_price:.2f}（空间盈亏比 {space_rr:.2f}:1）。"
        ),
    }
    sys2_obj = {
        "title": f"#{cell_no} {board_label}",
        "chip": meta["chip"],
        "cellNo": cell_no,
        "cellLabel": cell_label,
        "posCap": "0% 破位回避" if signal == "S" else broad_cap,
        "text": f"九宫格【{cell_label}】，量比 {vol_ratio:.2f}x，ATR收敛 {atr_ratio:.2f}，大盘仓位阀门 {broad_cap}。",
    }
    sys3_obj = {
        "title": "箱体上破 (1/10)" if c_now > hi20 else ("箱体下破清仓" if c_now < lo20 else "20日箱体内"),
        "chip": "chip-up" if c_now > hi20 else ("chip-down" if c_now < lo20 else "chip-neutral"),
        "text": f"前20日水平箱体 [{lo20:.2f}, {hi20:.2f}]，最小一手资金约 {min_lot_cash:,} 元（{lot_unit}股/手）。",
    }

    return {
        "code": code,
        "symbol": f"{'sh' if code.startswith('6') else 'sz'}{code}",
        "name": name,
        "sectorCode": sector["code"],
        "sectorName": sector["name"],
        "sectorCellNo": sector["cellNo"],
        "signal": signal,
        "signalLabel": meta["label"],
        "chip": meta["chip"],
        "board": board,
        "boardLabel": board_label,
        "lotUnit": lot_unit,
        "minLotCash": min_lot_cash,
        "date": str(cur[0]),
        "open": round(float(cur[1]), 2),
        "high": round(float(cur[2]), 2),
        "low": round(float(cur[3]), 2),
        "close": round(c_now, 2),
        "prevClose": round(c_prev, 2),
        "diff": round(diff, 2),
        "chgPct": round(chg_pct, 2),
        "volWan": round(vols[-1], 2),
        "unit": "万手",
        "volRatio": vol_ratio,
        "atrRatio": atr_ratio,
        "ma5": round(ma5, 2),
        "ma20": round(ma20, 2),
        "ma60": round(ma60, 2),
        "cellNo": cell_no,
        "cellLabel": cell_label,
        "triggerPrice": trigger_price,
        "stopPrice": stop_price,
        "stopPct": stop_pct,
        "targetPrice": target_price,
        "atHigh120": at_high_120,
        "spaceRR": space_rr,
        "pLine": pline,
        "box20": [round(lo20, 2), round(hi20, 2)],
        "lo20": round(lo20, 2),
        "hi20": round(hi20, 2),
        "keyLevels": key_levels,
        "markers": markers,
        "sysVerdict": verdict,
        "sys1": sys1_obj,
        "sys2": sys2_obj,
        "sys3": sys3_obj,
        "_rankScore": round(rank_score + (space_rr * 2.5 if signal != "S" else 0.0) + (3.0 if board == "star" else 0.0), 2),
    }


def _build_summary(sectors: list, stock_pool: list, video_align_info: dict) -> dict:
    grid_counts = {str(i): 0 for i in range(1, 10)}
    for s in sectors:
        grid_counts[str(s["cellNo"])] = grid_counts.get(str(s["cellNo"]), 0) + 1

    sig_counts = {"B1": 0, "B2": 0, "PRE_B": 0, "S": 0}
    for st in stock_pool:
        sig_counts[st["signal"]] = sig_counts.get(st["signal"], 0) + 1
    sig_counts["total"] = len(stock_pool)

    priority_sectors = [
        {"code": s["code"], "name": s["name"], "cellNo": s["cellNo"], "chgPct": s["chgPct"]}
        for s in sectors
        if s["cellNo"] in (5, 6, 8, 9)
    ][:15]

    return {
        "totalSectors": len(sectors),
        "upCount": sum(1 for s in sectors if s["chgPct"] > 0),
        "downCount": sum(1 for s in sectors if s["chgPct"] < 0),
        "flatCount": sum(1 for s in sectors if s["chgPct"] == 0),
        "exitedPLineCount": sum(1 for s in sectors if s["pLine"] is None or s["pLine"].get("exited")),
        "boxBreakoutCount": sum(1 for s in sectors if s["sys3"]["status"] == "BREAKOUT_UP"),
        "boxBreakdownCount": sum(1 for s in sectors if s["sys3"]["status"] == "BREAKDOWN_DOWN"),
        "videoMentionCount": sum(1 for s in sectors if s.get("videoMention", {}).get("mentioned")),
        "alignedVideo": video_align_info,
        "gridCounts": grid_counts,
        "prioritySectors": priority_sectors,
        "signalCounts": sig_counts,
    }


def _load_cached_sector_bars(out_json_path: pathlib.Path) -> dict:
    """从已有 sectors_bundle.json 与 bars_chunks/881*.json 读取行业历史 K 线缓存作为断流兜底。"""
    cached = {}
    try:
        if out_json_path.exists():
            bundle = json.loads(out_json_path.read_text(encoding="utf-8"))
            for code, bars in (bundle.get("sectorBars") or {}).items():
                if isinstance(bars, list) and len(bars) >= 35:
                    cached[str(code)] = bars
    except Exception:
        pass

    chunks_dir = out_json_path.parent / "bars_chunks"
    try:
        if chunks_dir.exists():
            for p in chunks_dir.glob("881*.json"):
                code = p.stem
                if code in cached:
                    continue
                try:
                    chunk = json.loads(p.read_text(encoding="utf-8"))
                    bars = chunk.get("bars") if isinstance(chunk, dict) else None
                    if isinstance(bars, list) and len(bars) >= 35:
                        cached[code] = bars
                except Exception:
                    continue
    except Exception:
        pass

    return cached


def _merge_bars_by_date(base_bars: list, patch_bars: list) -> list:
    """按日期键合并 K 线数组（patch_bars 覆盖或追加至 base_bars 后按日期升序返回）。"""
    bmap = {}
    for src in (base_bars or [], patch_bars or []):
        for b in src:
            if isinstance(b, (list, tuple)) and len(b) >= 5 and b[0]:
                bmap[str(b[0])] = list(b)
    return [bmap[k] for k in sorted(bmap.keys())]


def _load_cached_stock_pool_by_sector(out_json_path: pathlib.Path) -> dict:
    """从已有 sectors_bundle.json 读取历史 stockPool 成分股映射作为 blockrank 限流兜底种子。"""
    grouped = {}
    try:
        if out_json_path.exists():
            bundle = json.loads(out_json_path.read_text(encoding="utf-8"))
            for item in (bundle.get("stockPool") or []):
                if not isinstance(item, dict):
                    continue
                sc = str(item.get("code") or "").strip()
                sn = str(item.get("name") or "").strip()
                sec_code = str(item.get("sectorCode") or "").strip()
                if not sec_code or not _is_valid_ashare_stock(sc, sn):
                    continue
                grouped.setdefault(sec_code, []).append(
                    {
                        "code": sc,
                        "name": sn,
                        "close": float(item.get("close") or 1.0),
                        "chgPct": float(item.get("chgPct") or 0.0),
                        "amount": 1e8,
                    }
                )
    except Exception:
        pass
    return grouped


def run_full_sync(
    out_json_path: pathlib.Path = SECTORS_JSON,
    market_json_path: pathlib.Path = MARKET_JSON,
    reviews_json_path: pathlib.Path = REVIEWS_JSON,
    max_workers: int = 6,
) -> dict:
    """执行全量同花顺二级行业扫描 + 重点行业成分股穿透评估并写入 sectors_bundle.json。"""
    global _ACTIVE_CACHED_SECTOR_BARS, _ACTIVE_TARGET_DATE, _CACHED_STOCK_POOL_BY_SECTOR
    global _BULK_SNAPSHOT_LOADED, _BULK_SECTOR_BARS_CACHE, _BULK_CONSTITUENTS_HAS_LOSERS, _THSHY_HTML_PAGES_CACHE
    t0 = time.time()
    cached_sector_bars = _load_cached_sector_bars(out_json_path)
    cached_pool_by_sec = _load_cached_stock_pool_by_sector(out_json_path)
    broad_gate = compute_broad_gate(market_json_path)
    _THSHY_HTML_PAGES_CACHE = []
    industries = discover_ths_industries()
    print(f"[sectors-scanner] Discovered {len(industries)} THS 881xxx secondary industries. Broad gate: {broad_gate['posCap']}")

    mkt_latest_date = ""
    try:
        if market_json_path and pathlib.Path(market_json_path).exists():
            mkt_doc = json.loads(pathlib.Path(market_json_path).read_text(encoding="utf-8"))
            bars_883421 = ((mkt_doc.get("indices") or {}).get("883421") or {}).get("bars") or []
            if bars_883421:
                mkt_latest_date = str(bars_883421[-1][0] or "").strip()
    except Exception:
        mkt_latest_date = ""

    _ACTIVE_CACHED_SECTOR_BARS = cached_sector_bars
    _ACTIVE_TARGET_DATE = mkt_latest_date
    _CACHED_STOCK_POOL_BY_SECTOR = cached_pool_by_sec
    _BULK_SNAPSHOT_LOADED = False
    _BULK_SECTOR_BARS_CACHE = {}
    _BULK_CONSTITUENTS_HAS_LOSERS = False
    try:
        return _run_full_sync_body(
            t0=t0,
            out_json_path=out_json_path,
            reviews_json_path=reviews_json_path,
            max_workers=max_workers,
            cached_sector_bars=cached_sector_bars,
            broad_gate=broad_gate,
            industries=industries,
            mkt_latest_date=mkt_latest_date,
        )
    finally:
        _ACTIVE_CACHED_SECTOR_BARS = {}
        _ACTIVE_TARGET_DATE = ""
        _CACHED_STOCK_POOL_BY_SECTOR = {}
        _BULK_SNAPSHOT_LOADED = False
        _BULK_SECTOR_BARS_CACHE = {}
        _BULK_CONSTITUENTS_HAS_LOSERS = False
        _THSHY_HTML_PAGES_CACHE = []


def _run_full_sync_body(
    t0: float,
    out_json_path: pathlib.Path,
    reviews_json_path: pathlib.Path,
    max_workers: int,
    cached_sector_bars: dict,
    broad_gate: dict,
    industries: dict,
    mkt_latest_date: str,
) -> dict:

    raw_sector_bars = {}
    partial_sector_bars = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        fut_map = {pool.submit(fetch_ths_industry_bars, code): (code, name) for code, name in industries.items()}
        for fut in concurrent.futures.as_completed(fut_map):
            code, name = fut_map[fut]
            try:
                bars = fut.result()
                cached = cached_sector_bars.get(code) or []
                if len(bars) >= 35:
                    # Preserve newer cached dates if live edge CDN transiently returned T-1
                    if cached and str(cached[-1][0]) > str(bars[-1][0]):
                        raw_sector_bars[code] = _merge_bars_by_date(cached, bars)
                    else:
                        raw_sector_bars[code] = bars
                elif bars:
                    partial_sector_bars[code] = bars
            except Exception:
                pass

    # 对偶发抖动未拿满或 today.js 漏拉导致日期停留在 T-1 的行业执行并发退避重试 + 清连接会话，最后再用本地历史缓存兜底确保 90/90 完整率
    def _compute_target_date() -> str:
        observed_dates = [str(b[-1][0]) for b in raw_sector_bars.values() if b]
        cands = []
        if mkt_latest_date:
            cands.append(mkt_latest_date)
        if observed_dates:
            cands.append(statistics.mode(observed_dates))
        return max(cands) if cands else ""

    target_date = _compute_target_date()

    def _needs_sector_retry(c: str) -> bool:
        bars_c = raw_sector_bars.get(c)
        if not bars_c or len(bars_c) < 35:
            return True
        return bool(target_date and str(bars_c[-1][0]) < target_date)

    for retry_idx, delay in enumerate((0.4, 0.9, 1.5)):
        with _CIRCUIT_LOCK:
            both_open = _THS_D_CIRCUIT_OPEN and _THS_Q_CIRCUIT_OPEN
        if both_open:
            break
        pending = [code for code in industries if _needs_sector_retry(code)]
        if not pending:
            break
        time.sleep(delay)

        def _retry_one(sec_code: str, clear_sess: bool = (retry_idx >= 1)):
            if clear_sess:
                _TLS.session = None
            try:
                return sec_code, fetch_ths_industry_bars(sec_code)
            except Exception:
                return sec_code, []

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max_workers)) as rpool:
            for code, bars in rpool.map(_retry_one, pending):
                base_bars = raw_sector_bars.get(code) or cached_sector_bars.get(code) or []
                if bars:
                    merged = _merge_bars_by_date(base_bars, bars) if base_bars else bars
                    if len(merged) >= 35:
                        raw_sector_bars[code] = merged
                    elif len(bars) > len(partial_sector_bars.get(code) or []):
                        partial_sector_bars[code] = bars
        target_date = _compute_target_date()

    if len(raw_sector_bars) < 70:
        raise RuntimeError(f"Insufficient THS industries fetched ({len(raw_sector_bars)} < 70); check network.")

    for code in industries:
        if code in raw_sector_bars:
            continue
        cached = cached_sector_bars.get(code)
        partial = partial_sector_bars.get(code) or []
        if cached and len(cached) >= 35:
            if partial:
                raw_sector_bars[code] = _merge_bars_by_date(cached, partial)
                print(
                    f"[sectors-scanner] FALLBACK {code} {industries[code]} "
                    f"merged {len(partial)} live bar(s) onto {len(cached)} cached bars",
                    file=sys.stderr,
                )
            else:
                raw_sector_bars[code] = cached
                print(
                    f"[sectors-scanner] FALLBACK {code} {industries[code]} "
                    f"using {len(cached)} cached bars (last={cached[-1][0]})",
                    file=sys.stderr,
                )
        else:
            print(
                f"[sectors-scanner] WARN {code} {industries[code]} returned {len(partial)} bars after retry (no local cache)",
                file=sys.stderr,
            )

    latest_dates = [b[-1][0] for b in raw_sector_bars.values() if b]
    trade_date = statistics.mode(latest_dates)

    sectors = []
    sector_bars_kept = {}
    for code, name in industries.items():
        bars = raw_sector_bars.get(code)
        if not bars:
            continue
        sec_eval = evaluate_sector(code, name, bars, broad_gate, keep_bars=100)
        sectors.append(sec_eval)
        sector_bars_kept[code] = bars[-100:]

    video_align_info = align_video_mentions(sectors, reviews_json_path)

    grid_order = {5: 0, 6: 1, 9: 2, 8: 3, 3: 4, 2: 5, 7: 6, 4: 7, 1: 8}
    sectors.sort(key=lambda s: (grid_order.get(s["cellNo"], 9), -s["score"], -s["chgPct"]))
    sec_by_code = {s["code"]: s for s in sectors}

    selected_sec_codes, weak_sec_codes = select_industries_for_penetration(sectors, target_total=22)
    # Prioritize weak/declining industries first so their a100.js (loser list) gets first dibs on d.10jqka quota
    ordered_sec_codes = sorted(selected_sec_codes, key=lambda sc: 0 if sc in weak_sec_codes else 1)
    print(f"[sectors-scanner] Penetrating {len(ordered_sec_codes)} candidate industries (weak/declining={len(weak_sec_codes)})...")

    candidate_stocks = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        fut_map = {
            pool.submit(fetch_sector_constituents, sc, sc in weak_sec_codes): sc
            for sc in ordered_sec_codes
        }
        for fut in concurrent.futures.as_completed(fut_map):
            sc = fut_map[fut]
            try:
                items = fut.result()
                for it in items:
                    st_code = it["code"]
                    if st_code not in candidate_stocks:
                        candidate_stocks[st_code] = (it["name"], sc)
            except Exception as exc:
                print(f"[sectors-scanner] WARN blockrank {sc} failed: {exc}", file=sys.stderr)

    print(f"[sectors-scanner] Fetching qfq daily K-lines for {len(candidate_stocks)} unique candidate stocks...")

    buckets = {"B1": [], "B2": [], "PRE_B": [], "S": []}
    all_stock_bars = {}

    def _scan_stock_batch(batch_dict: dict):
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            fmap = {
                pool.submit(fetch_tencent_stock_qfq, st_code, 140): (st_code, st_name, sec_code)
                for st_code, (st_name, sec_code) in batch_dict.items()
            }
            for fut in concurrent.futures.as_completed(fmap):
                st_code, st_name, sec_code = fmap[fut]
                try:
                    qt_name, sbars = fut.result()
                except Exception:
                    continue
                if len(sbars) < 65 or sbars[-1][0] < trade_date[:8]:
                    continue
                final_name = qt_name or st_name
                if not _is_valid_ashare_stock(st_code, final_name):
                    continue
                ev = evaluate_stock_signal(st_code, final_name, sec_by_code[sec_code], sbars, broad_gate, keep_bars=95)
                if ev is not None:
                    buckets[ev["signal"]].append(ev)
                    all_stock_bars[st_code] = sbars[-95:]

    _scan_stock_batch(candidate_stocks)

    scarce = [k for k, arr in buckets.items() if len(arr) < 8]
    if scarce and (time.time() - t0) < 240.0:
        already_sec = set(selected_sec_codes)
        extra_secs = []
        extra_weak = set()
        if "S" in scarce:
            s_cands = sorted(
                [s for s in sectors if s["code"] not in already_sec],
                key=lambda s: (s["chgPct"], (s["close"] - s["lo20"]) / max(s["close"], 1e-6)),
            )
            for s in s_cands[:8]:
                extra_secs.append(s["code"])
                extra_weak.add(s["code"])
        if any(k in scarce for k in ("B1", "B2", "PRE_B")):
            b_cands = [s["code"] for s in sectors if s["code"] not in already_sec and s["code"] not in extra_weak]
            extra_secs.extend(b_cands[:6])
        extra_secs = list(dict.fromkeys(extra_secs))
        if extra_secs:
            print(f"[sectors-scanner] Expanding penetration to {len(extra_secs)} extra industries for buckets {scarce}...")
            extra_stocks = {}
            with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
                fmap = {
                    pool.submit(fetch_sector_constituents, sc, sc in extra_weak): sc
                    for sc in extra_secs
                }
                for fut in concurrent.futures.as_completed(fmap):
                    sc = fmap[fut]
                    for it in (fut.result() or []):
                        if it["code"] not in candidate_stocks and it["code"] not in extra_stocks:
                            extra_stocks[it["code"]] = (it["name"], sc)
            _scan_stock_batch(extra_stocks)

    per_bucket_cap = {"B1": 11, "B2": 11, "PRE_B": 11, "S": 11}
    stock_pool = []
    stock_bars_kept = {}
    sec_hit_counts = {}

    for sig_key in ("B1", "B2", "PRE_B", "S"):
        cands = sorted(buckets[sig_key], key=lambda x: -x["_rankScore"])
        per_sec_in_bucket = {}
        picked_for_sig = []
        for item in cands:
            sc = item["sectorCode"]
            if per_sec_in_bucket.get(sc, 0) >= 3 and len(cands) > per_bucket_cap[sig_key]:
                continue
            per_sec_in_bucket[sc] = per_sec_in_bucket.get(sc, 0) + 1
            clean_item = {k: v for k, v in item.items() if not k.startswith("_")}
            picked_for_sig.append(clean_item)
            if len(picked_for_sig) >= per_bucket_cap[sig_key]:
                break
        stock_pool.extend(picked_for_sig)
        for it in picked_for_sig:
            stock_bars_kept[it["code"]] = all_stock_bars[it["code"]]
            sec_hit_counts[it["sectorCode"]] = sec_hit_counts.get(it["sectorCode"], 0) + 1

    for sec in sectors:
        sec["signalStockCount"] = sec_hit_counts.get(sec["code"], 0)

    summary = _build_summary(sectors, stock_pool, video_align_info)
    updated_at = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")

    bundle = {
        "tradeDate": trade_date,
        "updatedAt": updated_at,
        "broadGate": broad_gate,
        "summary": summary,
        "signalMeta": SIGNAL_META,
        "sectors": sectors,
        "stockPool": stock_pool,
        "sectorBars": sector_bars_kept,
        "stockBars": stock_bars_kept,
    }

    out_json_path.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(bundle, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    _assert_no_secrets(serialized, str(out_json_path))
    out_json_path.write_text(serialized, encoding="utf-8")
    export_sectors_sharded_assets(bundle, out_json_path.parent)

    elapsed = time.time() - t0
    print(
        f"[sectors-scanner] Synced {len(sectors)} sectors & {len(stock_pool)} signal stocks "
        f"({summary['signalCounts']}) for {trade_date} in {elapsed:.1f}s -> {out_json_path} ({len(serialized):,} bytes)"
    )
    return bundle


def run_align_review(
    sectors_json_path: pathlib.Path = SECTORS_JSON,
    reviews_json_path: pathlib.Path = REVIEWS_JSON,
) -> dict:
    """不重爬全市场个股，仅将现有 sectors_bundle.json 与最新 reviews_bundle.json 重新执行晚间视频提及对齐。"""
    if not sectors_json_path.exists():
        raise FileNotFoundError(f"{sectors_json_path} does not exist; run --sync first.")

    bundle = json.loads(sectors_json_path.read_text(encoding="utf-8"))
    sectors = bundle.get("sectors") or []
    stock_pool = bundle.get("stockPool") or []

    video_info = align_video_mentions(sectors, reviews_json_path)
    bundle["summary"] = _build_summary(sectors, stock_pool, video_info)
    bundle["updatedAt"] = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")

    serialized = json.dumps(bundle, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    _assert_no_secrets(serialized, str(sectors_json_path))
    sectors_json_path.write_text(serialized, encoding="utf-8")
    export_sectors_sharded_assets(bundle, sectors_json_path.parent)
    print(
        f"[align-review] Aligned {video_info.get('matchedCount', 0)} sectors against "
        f"{video_info.get('bvid')} ({video_info.get('alignedDate')}) -> {sectors_json_path}"
    )
    return bundle


def export_sectors_sharded_assets(
    bundle: dict,
    data_dir: pathlib.Path = DATA_DIR,
) -> dict:
    """
    在不修改 sectors_bundle.json 的前提下，额外拆出：
      1. sectors_index.json（严格 < 20 KB 轻量索引，供 SPA 首屏零延迟加载）
      2. bars_chunks/{code}.json（每个行业与信号股的完整 detail 对象 + 历史 bars 分片）
    """
    data_dir = pathlib.Path(data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    chunks_dir = data_dir / "bars_chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)

    trade_date = bundle.get("tradeDate") or ""
    bg = bundle.get("broadGate") or {}
    sm = dict(bundle.get("summary") or {})
    sm.pop("prioritySectors", None)
    sm.pop("alignedVideo", None)

    sectors = bundle.get("sectors") or []
    stock_pool = bundle.get("stockPool") or []
    sec_bars_map = bundle.get("sectorBars") or {}
    stk_bars_map = bundle.get("stockBars") or {}

    idx_sectors = [
        {
            "code": s["code"],
            "name": s["name"],
            "close": round(float(s.get("close") or 0), 2),
            "chg": round(float(s.get("chgPct") or 0), 2),
            "cell": s["cellNo"],
            "score": round(float(s.get("score") or 0), 1),
            "ex": 1 if (s.get("pLine") or {}).get("exited") else 0,
            "rr": round(float(s.get("spaceRR") or 0), 2),
            "cnt": s.get("signalStockCount", 0),
            "vid": 1 if (s.get("videoMention") or {}).get("mentioned") else 0,
        }
        for s in sectors
    ]
    idx_stocks = [
        {
            "code": x["code"],
            "name": x["name"],
            "sec": x["sectorCode"],
            "sig": x["signal"],
            "close": round(float(x.get("close") or 0), 2),
            "chg": round(float(x.get("chgPct") or 0), 2),
            "cell": x["cellNo"],
            "trig": round(float(x.get("triggerPrice") or 0), 2),
            "stop": round(float(x.get("stopPrice") or 0), 2),
            "spct": round(float(x.get("stopPct") or 0), 2),
            "rr": round(float(x.get("spaceRR") or 0), 2),
        }
        for x in stock_pool
    ]

    idx_obj = {
        "version": "2.0",
        "tradeDate": trade_date,
        "updatedAt": bundle.get("updatedAt") or "",
        "chunkDir": "bars_chunks",
        "broadGate": {
            k: bg.get(k)
            for k in (
                "code",
                "name",
                "date",
                "close",
                "chgPct",
                "ma20",
                "ma60",
                "pLineProj",
                "distToPLinePct",
                "underPressure",
                "posCap",
                "posture",
            )
        },
        "summary": sm,
        "sectors": idx_sectors,
        "stockPool": idx_stocks,
    }

    idx_raw = json.dumps(idx_obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    idx_bytes = len(idx_raw.encode("utf-8"))
    if idx_bytes >= 20000:
        if isinstance(idx_obj["broadGate"].get("posture"), str):
            idx_obj["broadGate"]["posture"] = idx_obj["broadGate"]["posture"][:48]
        for k_drop in ("flatCount", "boxBreakoutCount", "boxBreakdownCount", "videoMentionCount"):
            sm.pop(k_drop, None)
        idx_obj["summary"] = sm
        idx_raw = json.dumps(idx_obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        idx_bytes = len(idx_raw.encode("utf-8"))
    _assert_no_secrets(idx_raw, "sectors_index.json")
    if idx_bytes >= 20480:
        raise ValueError(f"sectors_index.json size {idx_bytes} bytes exceeds 20 KB budget (<20480)")

    index_path = data_dir / "sectors_index.json"
    index_path.write_text(idx_raw, encoding="utf-8", newline="\n")

    written_codes = set()
    items_to_write = []
    for sec in sectors:
        code = str(sec["code"])
        items_to_write.append(("sector", code, sec, sec_bars_map.get(code) or []))
    for stk in stock_pool:
        code = str(stk["code"])
        items_to_write.append(("stock", code, stk, stk_bars_map.get(code) or []))

    for kind, code, full_item, bars in items_to_write:
        if not re.match(r"^[A-Za-z0-9_-]+$", code):
            raise ValueError(f"Non-ASCII or unsafe shard code: {code}")
        chunk_obj = {
            "version": "2.0",
            "kind": kind,
            "code": code,
            "tradeDate": trade_date,
            "detail": full_item,
            "bars": bars,
        }
        chunk_raw = json.dumps(chunk_obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        _assert_no_secrets(chunk_raw, f"bars_chunks/{code}.json")
        (chunks_dir / f"{code}.json").write_text(chunk_raw, encoding="utf-8", newline="\n")
        written_codes.add(code)

    for stale in chunks_dir.glob("*.json"):
        if stale.stem not in written_codes:
            stale.unlink()

    print(
        f"[sectors-shards] Exported {index_path} ({idx_bytes:,} bytes) + "
        f"{len(written_codes)} shards -> {chunks_dir}"
    )
    return {
        "indexPath": str(index_path),
        "indexBytes": idx_bytes,
        "chunkCount": len(written_codes),
    }


def extract_sectors_patch(
    out_patch_path: str,
    sectors_json_path: pathlib.Path = SECTORS_JSON,
    tail_bars: int = 2,
) -> dict:
    """
    导出严格 < 25KB 的紧凑跨云端兜底补丁 JSON：
    包含 tradeDate, updatedAt, broadGate, summary, sectors, stockPool,
    以及 sectorBars / stockBars 各自最新 2 根 K 线；
    配合 merge_sectors_patch() 在海外 CI 合并历史 K 线并无损水合全部三系统评估字段。
    """
    bundle = json.loads(sectors_json_path.read_text(encoding="utf-8"))

    compact_sectors = [
        {
            "code": s["code"],
            "close": s["close"],
            "chgPct": s["chgPct"],
            "cellNo": s["cellNo"],
        }
        for s in (bundle.get("sectors") or [])
    ]

    full_pool = bundle.get("stockPool") or []
    s_bars = bundle.get("sectorBars") or {}
    st_bars = bundle.get("stockBars") or {}

    bg = bundle.get("broadGate") or {}
    compact_gate = {
        "code": bg.get("code", "883421"),
        "name": bg.get("name", "同花顺全A(沪深)"),
        "date": bg.get("date"),
        "close": bg.get("close"),
        "chgPct": bg.get("chgPct"),
        "pLineProj": bg.get("pLineProj"),
        "ma60": bg.get("ma60"),
        "underPressure": bg.get("underPressure", True),
        "posCap": bg.get("posCap", "≤30% 快进快出"),
        "posture": bg.get("posture", ""),
    }

    raw_sum = dict(bundle.get("summary") or {})
    raw_sum.pop("prioritySectors", None)

    def _build_patch_with_per_bucket(per_b: int) -> tuple:
        selected_pool = []
        for sig in ("B1", "B2", "PRE_B", "S"):
            selected_pool.extend([x for x in full_pool if x.get("signal") == sig][:per_b])
        c_stocks = [
            {
                "code": st["code"],
                "name": st["name"],
                "sectorCode": st["sectorCode"],
                "signal": st["signal"],
                "close": st["close"],
                "chgPct": st["chgPct"],
                "volRatio": st["volRatio"],
                "atrRatio": st["atrRatio"],
                "cellNo": st["cellNo"],
                "triggerPrice": st["triggerPrice"],
                "stopPrice": st["stopPrice"],
                "targetPrice": st["targetPrice"],
                "atHigh120": st["atHigh120"],
                "spaceRR": st["spaceRR"],
                "box20": st["box20"],
                "markers": st["markers"],
            }
            for st in selected_pool
        ]
        keep_codes = {x["code"] for x in c_stocks}
        p_obj = {
            "tradeDate": bundle.get("tradeDate"),
            "updatedAt": bundle.get("updatedAt"),
            "broadGate": compact_gate,
            "summary": raw_sum,
            "sectors": compact_sectors,
            "stockPool": c_stocks,
            "sectorBars": {code: (bars or [])[-tail_bars:] for code, bars in s_bars.items()},
            "stockBars": {code: (bars or [])[-tail_bars:] for code, bars in st_bars.items() if code in keep_codes},
        }
        p_raw = json.dumps(p_obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        return p_obj, p_raw

    patch, raw = None, ""
    for per_b in (11, 9, 8, 7, 6, 5, 4):
        patch, raw = _build_patch_with_per_bucket(per_b)
        if len(raw.encode("utf-8")) < 24800:
            break

    out_p = pathlib.Path(out_patch_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    _assert_no_secrets(raw, out_patch_path)
    out_p.write_text(raw, encoding="utf-8")
    byte_len = len(raw.encode("utf-8"))
    print(
        f"[extract-patch] Wrote compact sectors patch ({byte_len:,} bytes < 25KB, "
        f"{len(compact_sectors)} sectors, {len(patch['stockPool'])} stocks) -> {out_p}"
    )
    return patch


def _hydrate_stock_from_compact(st: dict, bars: list, broad_gate: dict) -> dict:
    """将紧凑补丁中的 stockPool 条目结合本地合并后的 K 线水合为完整 schema。"""
    code = st["code"]
    c_now = float(st["close"])
    board, board_label, lot_unit, min_lot_cash = _stock_board_info(code, c_now)
    sig = st["signal"]
    meta = SIGNAL_META.get(sig, SIGNAL_META["B1"])
    sec_code = st["sectorCode"]
    sec_name = st.get("sectorName") or DEFAULT_THS_INDUSTRIES.get(sec_code, sec_code)
    trig = float(st["triggerPrice"])
    stop = float(st["stopPrice"])
    targ = float(st["targetPrice"])
    stop_pct = round(abs(c_now - stop) / max(c_now, 1e-6) * 100.0, 2)
    space_rr = float(st.get("spaceRR") or round((targ - c_now) / max(abs(c_now - stop), c_now * 0.03), 2))
    lo20, hi20 = st.get("box20") or [round(c_now * 0.94, 2), round(trig, 2)]
    cell_no = int(st.get("cellNo") or 5)
    cell_label = CELL_LABELS.get(cell_no, CELL_LABELS[5])
    broad_cap = (broad_gate or {}).get("posCap", "≤30% 快进快出")

    closes = [float(b[4]) for b in bars] if bars else [c_now]
    cur = bars[-1] if bars else [st.get("date", ""), c_now, c_now, c_now, c_now, 0.0]
    prev_c = closes[-2] if len(closes) >= 2 else round(c_now / (1.0 + float(st.get("chgPct", 0)) / 100.0), 2)

    pline = None
    key_levels = [
        {"type": "res", "price": round(float(hi20), 2), "label": "20日上沿"},
        {"type": "sup", "price": round(float(lo20), 2), "label": "20日下沿"},
    ]
    if len(bars) >= 25:
        solved = solve_log_left_wrapping_line(bars, lookback=min(88, len(bars) - 2), min_index=0)
        if solved.get("valid"):
            pline = {k: v for k, v in solved.items() if k != "valid"}
        key_levels = extract_physical_key_levels(bars, float(lo20), float(hi20))

    star_notice = (
        f" 【科创板200股起购：单手最低约 {min_lot_cash:,} 元，1/10 单槽需 ≥{min_lot_cash * 10:,} 元账户资金】"
        if board == "star"
        else ""
    )
    verdict = st.get("sysVerdict") or (
        f"{meta['label']}：收盘 {c_now:.2f} ({float(st.get('chgPct', 0)):+.2f}%)，触发位 {trig:.2f}，"
        f"止损/防守位 {stop:.2f} (-{stop_pct:.1f}%)，目标位 {targ:.2f}（空间盈亏比 {space_rr:.2f}:1，全A阀门 {broad_cap}）。{star_notice}"
    ).strip()

    return {
        "code": code,
        "symbol": f"{'sh' if code.startswith('6') else 'sz'}{code}",
        "name": st["name"],
        "sectorCode": sec_code,
        "sectorName": sec_name,
        "sectorCellNo": st.get("sectorCellNo", cell_no),
        "signal": sig,
        "signalLabel": st.get("signalLabel", meta["label"]),
        "chip": st.get("chip", meta["chip"]),
        "board": board,
        "boardLabel": board_label,
        "lotUnit": lot_unit,
        "minLotCash": min_lot_cash,
        "date": str(cur[0]),
        "open": round(float(cur[1]), 2),
        "high": round(float(cur[2]), 2),
        "low": round(float(cur[3]), 2),
        "close": round(c_now, 2),
        "prevClose": round(float(prev_c), 2),
        "diff": round(c_now - float(prev_c), 2),
        "chgPct": round(float(st.get("chgPct", 0.0)), 2),
        "volWan": round(float(cur[5]), 2),
        "unit": "万手",
        "volRatio": float(st.get("volRatio", 1.0)),
        "atrRatio": float(st.get("atrRatio", 1.0)),
        "ma5": round(_sma(closes, 5) or c_now, 2),
        "ma20": round(_sma(closes, 20) or c_now, 2),
        "ma60": round(_sma(closes, 60) or c_now, 2),
        "cellNo": cell_no,
        "cellLabel": cell_label,
        "triggerPrice": round(trig, 2),
        "stopPrice": round(stop, 2),
        "stopPct": stop_pct,
        "targetPrice": round(targ, 2),
        "atHigh120": bool(st.get("atHigh120", False)),
        "spaceRR": round(space_rr, 2),
        "pLine": st.get("pLine", pline),
        "box20": [round(float(lo20), 2), round(float(hi20), 2)],
        "lo20": round(float(lo20), 2),
        "hi20": round(float(hi20), 2),
        "keyLevels": st.get("keyLevels", key_levels),
        "markers": st.get("markers") or [],
        "sysVerdict": verdict,
        "sys1": st.get("sys1") or {
            "title": "关键位盈亏比评估",
            "chip": meta["chip"],
            "text": f"触发 {trig:.2f} / 止损 {stop:.2f} / 目标 {targ:.2f}（盈亏比 {space_rr:.2f}:1）。",
        },
        "sys2": st.get("sys2") or {
            "title": f"#{cell_no} {board_label}",
            "chip": meta["chip"],
            "cellNo": cell_no,
            "cellLabel": cell_label,
            "posCap": "0% 破位回避" if sig == "S" else broad_cap,
            "text": f"九宫格【{cell_label}】，大盘仓位阀门 {broad_cap}。",
        },
        "sys3": st.get("sys3") or {
            "title": "20日水平箱体",
            "chip": meta["chip"],
            "text": f"前20日水平箱体 [{float(lo20):.2f}, {float(hi20):.2f}]，单手资金约 {min_lot_cash:,} 元。",
        },
    }


def merge_sectors_patch(
    patch_dict: dict,
    sectors_json_path=SECTORS_JSON,
    reviews_json_path=REVIEWS_JSON,
) -> dict:
    """
    供 daily_update.py 导入的跨云端补丁合并器：
    将 patch_dict 中的最新行业/个股 K 线与信号池合并进本地 sectors_bundle.json，
    自动重算完整的三系统评估与晚间视频对齐，保证海外 GitHub Actions Runner 离线兜底零缺失。
    """
    if not isinstance(patch_dict, dict):
        raise ValueError("patch_dict must be a dictionary")

    target_path = pathlib.Path(sectors_json_path)
    rev_path = pathlib.Path(reviews_json_path)
    if target_path.exists():
        bundle = json.loads(target_path.read_text(encoding="utf-8"))
    else:
        bundle = {
            "tradeDate": patch_dict.get("tradeDate"),
            "updatedAt": patch_dict.get("updatedAt"),
            "broadGate": patch_dict.get("broadGate") or {},
            "summary": patch_dict.get("summary") or {},
            "signalMeta": SIGNAL_META,
            "sectors": [],
            "stockPool": [],
            "sectorBars": {},
            "stockBars": {},
        }

    broad_gate = compute_broad_gate()
    if patch_dict.get("broadGate"):
        merged_bg = dict(broad_gate)
        merged_bg.update({k: v for k, v in patch_dict["broadGate"].items() if v is not None})
        broad_gate = merged_bg
    bundle["broadGate"] = broad_gate
    if patch_dict.get("tradeDate"):
        bundle["tradeDate"] = patch_dict["tradeDate"]

    sec_bars_map = bundle.setdefault("sectorBars", {})
    for code, incoming_bars in (patch_dict.get("sectorBars") or {}).items():
        if not isinstance(incoming_bars, list):
            continue
        by_dt = {b[0]: b for b in (sec_bars_map.get(code) or []) if isinstance(b, list) and len(b) >= 6}
        for b in incoming_bars:
            if isinstance(b, list) and len(b) >= 6:
                by_dt[str(b[0])] = b
        sec_bars_map[code] = [by_dt[k] for k in sorted(by_dt.keys())][-100:]

    stk_bars_map = bundle.setdefault("stockBars", {})
    for code, incoming_bars in (patch_dict.get("stockBars") or {}).items():
        if not isinstance(incoming_bars, list):
            continue
        by_dt = {b[0]: b for b in (stk_bars_map.get(code) or []) if isinstance(b, list) and len(b) >= 6}
        for b in incoming_bars:
            if isinstance(b, list) and len(b) >= 6:
                by_dt[str(b[0])] = b
        stk_bars_map[code] = [by_dt[k] for k in sorted(by_dt.keys())][-95:]

    existing_sec_map = {s["code"]: s for s in (bundle.get("sectors") or [])}
    rebuilt_sectors = []
    for p_sec in (patch_dict.get("sectors") or []):
        code = p_sec["code"]
        name = p_sec.get("name") or DEFAULT_THS_INDUSTRIES.get(code, code)
        bars = sec_bars_map.get(code) or []
        if len(bars) >= 25:
            rebuilt_sectors.append(evaluate_sector(code, name, bars, broad_gate, keep_bars=100))
        elif code in existing_sec_map:
            merged_s = dict(existing_sec_map[code])
            merged_s.update(p_sec)
            merged_s["name"] = name
            rebuilt_sectors.append(merged_s)
    if rebuilt_sectors:
        grid_order = {5: 0, 6: 1, 9: 2, 8: 3, 3: 4, 2: 5, 7: 6, 4: 7, 1: 8}
        rebuilt_sectors.sort(key=lambda s: (grid_order.get(s["cellNo"], 9), -s.get("score", 0), -s.get("chgPct", 0)))
        bundle["sectors"] = rebuilt_sectors

    sec_cell_lookup = {s["code"]: s["cellNo"] for s in (bundle.get("sectors") or [])}
    if isinstance(patch_dict.get("stockPool"), list) and patch_dict["stockPool"]:
        hydrated_pool = []
        sec_hit_counts = {}
        for st in patch_dict["stockPool"]:
            code = st["code"]
            if len(stk_bars_map.get(code) or []) < 65:
                try:
                    _, fetched_bars = fetch_tencent_stock_qfq(code, 140)
                    if fetched_bars:
                        stk_bars_map[code] = _merge_bars_by_date(stk_bars_map.get(code) or [], fetched_bars)[-95:]
                except Exception:
                    pass
            st_copy = dict(st)
            st_copy.setdefault("sectorCellNo", sec_cell_lookup.get(st_copy["sectorCode"], st_copy.get("cellNo", 5)))
            hydrated = _hydrate_stock_from_compact(st_copy, stk_bars_map.get(code) or [], broad_gate)
            hydrated_pool.append(hydrated)
            sec_hit_counts[hydrated["sectorCode"]] = sec_hit_counts.get(hydrated["sectorCode"], 0) + 1
        bundle["stockPool"] = hydrated_pool
        for sec in bundle.get("sectors") or []:
            sec["signalStockCount"] = sec_hit_counts.get(sec["code"], 0)

    video_info = align_video_mentions(bundle.get("sectors") or [], rev_path)
    bundle["summary"] = _build_summary(bundle.get("sectors") or [], bundle.get("stockPool") or [], video_info)
    bundle["signalMeta"] = SIGNAL_META
    bundle["updatedAt"] = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")

    raw = json.dumps(bundle, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    _assert_no_secrets(raw, str(target_path))
    target_path.write_text(raw, encoding="utf-8")
    export_sectors_sharded_assets(bundle, target_path.parent)
    print(f"[merge-sectors-patch] Merged sectors patch for {bundle.get('tradeDate')} -> {target_path}")
    return bundle


def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="耿鬼趋势观测台 · 同花顺二级行业(881xxx)与穿透个股信号扫描引擎")
    ap.add_argument("--sync", action="store_true", help="全量拉取同花顺二级行业与穿透成分股日K，生成 sectors_bundle.json")
    ap.add_argument("--align-review", action="store_true", help="基于最新 reviews_bundle.json 重新对齐现有 sectors_bundle.json 的 videoMention")
    ap.add_argument("--extract-patch", metavar="PATCH_PATH", help="导出 <25KB 轻量跨云端补丁 JSON")
    ap.add_argument("--merge-patch", metavar="PATCH_PATH", help="将轻量补丁合并入 sectors_bundle.json")
    ap.add_argument("--export-shards", action="store_true", help="离线将现有 sectors_bundle.json 拆分为 <20KB 索引与 bars_chunks/*.json 分片")
    ap.add_argument("--out", default=str(SECTORS_JSON), help="输出 sectors_bundle.json 路径")
    ap.add_argument("--workers", type=int, default=6, help="并发 HTTP 请求线程数上限（默认 6，温和限速）")
    return ap


def main():
    ap = build_arg_parser()
    args = ap.parse_args()
    out_path = pathlib.Path(args.out)

    if not (args.sync or args.align_review or args.extract_patch or args.merge_patch or args.export_shards):
        ap.print_help()
        return

    if args.sync:
        run_full_sync(out_json_path=out_path, max_workers=max(1, min(8, args.workers)))
    if args.merge_patch:
        patch_obj = json.loads(pathlib.Path(args.merge_patch).read_text(encoding="utf-8"))
        merge_sectors_patch(patch_obj, sectors_json_path=out_path)
    if args.align_review and not args.sync:
        run_align_review(sectors_json_path=out_path)
    if args.extract_patch:
        extract_sectors_patch(args.extract_patch, sectors_json_path=out_path)
    if args.export_shards and not args.sync:
        if not out_path.exists():
            raise FileNotFoundError(f"{out_path} does not exist; run --sync first.")
        bundle_obj = json.loads(out_path.read_text(encoding="utf-8"))
        export_sectors_sharded_assets(bundle_obj, out_path.parent)


if __name__ == "__main__":
    main()
