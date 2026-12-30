#!/usr/bin/env python3
"""
耿鬼趋势观测台 · 每日收盘行情与晚 22:00 B 站复盘同步构建器 (daily_update.py)
==========================================================================
1. --sync-market : 同步同花顺全A(沪深) 883421 (合并 last.js + today.js)、883957、
                   腾讯日K (000001.SH / 399635.SZ / 000681.SH / 000979.SH)
                   与新浪十大商品期货主力连续等权指数 (COMM-10) 至 market_bundle.json
2. --check-bili  : 检查 B 站 UP 主 趋势耿鬼 (UID: 3546761960360178) 最新投稿，
                   自动调用 bili_agent_toolkit 提取高清分镜关键帧、热评置顶与弹幕
3. --apply-review: 将当日三系统子 Agent 评估与晚间视频提炼 JSON 写入 reviews_bundle.json
4. --build       : 将 market_bundle.json + reviews_bundle.json 编译注入静态单页
                   genggui.html 与 observatory/index.html（零后端，GitHub Pages 秒开）
"""

import argparse
import datetime as dt
import hashlib
import json
import pathlib
import re
import sys
import time
import urllib.parse
import requests

GOOGLE_AGENT_UA = (
    "Mozilla/5.0 (compatible; Google-Agent; "
    "+https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
)
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
GENGGUI_UID = "3546761960360178"
PIPELINE_ORDER = ("step_arena_forward", "weekly_audit", "skill_autobrain")

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
OBS_DIR = SCRIPT_DIR.parent
REPO_ROOT = OBS_DIR.parent
MARKET_JSON = OBS_DIR / "data" / "market_bundle.json"
REVIEWS_JSON = OBS_DIR / "data" / "reviews_bundle.json"
SECTORS_JSON = OBS_DIR / "data" / "sectors_bundle.json"
ARENA_JSON = OBS_DIR / "data" / "arena_bundle.json"
PORTAL_JSON = OBS_DIR / "data" / "portal_bundle.json"
PORTAL_SNAPSHOT_JSON = OBS_DIR / "data" / "portal_snapshot.json"
VIDEOS_DIGEST_JSON = OBS_DIR / "data" / "videos_digest.json"
UZI_OVERLAY_JSON = OBS_DIR / "data" / "uzi_overlay.json"
UZI_SHADOW_CSV = OBS_DIR / "data" / "uzi_shadow_log.csv"
WEEKLY_AUDIT_JSON = OBS_DIR / "data" / "weekly_audit.json"
STRATEGY_INCUBATOR_JSON = OBS_DIR / "data" / "strategy_incubator.json"
SHELL_HTML = SCRIPT_DIR / "app_shell.html"
PORTAL_SHELL_HTML = SCRIPT_DIR / "portal_shell.html"
UZI_SHELL_HTML = SCRIPT_DIR / "uzi_shell.html"
INCUBATOR_SHELL_HTML = SCRIPT_DIR / "incubator_shell.html"
OUT_ROOT_HTML = REPO_ROOT / "genggui.html"
OUT_SUB_HTML = OBS_DIR / "index.html"
OUT_INDEX_HTML = REPO_ROOT / "index.html"
OUT_UZI_HTML = REPO_ROOT / "uzi.html"
OUT_INCUBATOR_HTML = REPO_ROOT / "incubator.html"

SINA_FUT_TEN = ["AU0", "AG0", "CU0", "AL0", "RB0", "I0", "SC0", "TA0", "M0", "CF0"]
SINA_SNAP_SIX = [
    ("AU0", "沪金连续"),
    ("AG0", "沪银连续"),
    ("CU0", "沪铜连续"),
    ("SC0", "原油连续"),
    ("RB0", "螺纹连续"),
    ("M0", "豆粕连续"),
]


def _load_trading_calendar():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import trading_calendar as tc
    return tc


def _is_flat_stub_bar(o: float, h: float, l: float, c: float) -> bool:
    return c > 0 and abs(o - c) < 1e-6 and abs(h - c) < 1e-6 and abs(l - c) < 1e-6


def _fetch_ths_url_with_fallback(session: requests.Session, rel_path: str, timeout: int = 12):
    """优先请求同花顺新版 /v6/line/，仅在非 403/501 的失败时回退 /v4/line/（遇 403 WAF 立刻短路）。"""
    for ver in ("v6", "v4"):
        url = f"https://d.10jqka.com.cn/{ver}/{rel_path}"
        for attempt in range(2):
            try:
                r = session.get(url, timeout=timeout)
                if r.status_code == 200 and "(" in r.text and ")" in r.text:
                    return r
                if r.status_code in (403, 501):
                    return None
            except Exception:
                pass
            if attempt == 0:
                time.sleep(0.25)
    return None


def fetch_ths_daily(
    code: str,
    start_ymd: str = "20260415",
    incremental: bool = False,
    existing_last_date: str = "",
) -> list:
    """拉取同花顺指数日K（v6 主源 + v4 回退）并合并 today.js，清洗集合竞价残缺桩。"""
    tc = _load_trading_calendar()
    now = tc.now_bj()
    today_iso = now.date().isoformat()
    is_intraday = tc.is_cn_intraday_open(now)
    active_td = tc.expected_active_cn_trade_date(now)
    prev_td = tc.prev_cn_trading_day(active_td)

    s = requests.Session()
    s.headers.update({"User-Agent": BROWSER_UA, "Referer": "https://q.10jqka.com.cn/"})
    bmap = {}

    def _apply_today_js() -> tuple:
        rt_loc = _fetch_ths_url_with_fallback(s, f"line/48_{code}/01/today.js", timeout=12)
        if rt_loc is None:
            return False, ""
        tjd = json.loads(rt_loc.text[rt_loc.text.find("(") + 1 : rt_loc.text.rfind(")")]).get(f"48_{code}", {})
        raw_dt = str(tjd.get("1") or "")
        if len(raw_dt) == 8 and raw_dt >= start_ymd and tjd.get("11"):
            d_loc = f"{raw_dt[:4]}-{raw_dt[4:6]}-{raw_dt[6:8]}"
            o_v = round(float(tjd.get("7") or tjd["11"]), 2)
            h_v = round(float(tjd.get("8") or tjd["11"]), 2)
            l_v = round(float(tjd.get("9") or tjd["11"]), 2)
            c_v = round(float(tjd["11"]), 2)
            v_v = round(float(tjd.get("13") or 0) / 1e8, 2)
            if c_v > 0 and not (is_intraday and _is_flat_stub_bar(o_v, h_v, l_v, c_v) and v_v <= 0):
                bmap[d_loc] = [d_loc, o_v, h_v, l_v, c_v, v_v]
                return (d_loc == today_iso), d_loc
        return False, ""

    # 热缓存单请求快速通道：当本地已对齐至上一交易日 (prev_td) 或当日，仅拉 today.js (1 次请求/指数)，大幅节省海外 CI 同花顺配额
    if incremental and existing_last_date and existing_last_date >= prev_td:
        _, td_date = _apply_today_js()
        if td_date and (td_date == existing_last_date or tc.prev_cn_trading_day(td_date) <= existing_last_date):
            return [bmap[k] for k in sorted(bmap.keys())]

    segs = ("last",) if incremental else ("last", "2026")
    for seg in segs:
        r = _fetch_ths_url_with_fallback(s, f"line/48_{code}/01/{seg}.js", timeout=12)
        if r is not None:
            jd = json.loads(r.text[r.text.find("(") + 1 : r.text.rfind(")")])
            for row in (jd.get("data") or "").split(";"):
                if not row:
                    continue
                p = row.split(",")
                if len(p) >= 6 and p[0] >= start_ymd:
                    d = f"{p[0][:4]}-{p[0][4:6]}-{p[0][6:8]}"
                    bmap[d] = [
                        d,
                        round(float(p[1]), 2),
                        round(float(p[2]), 2),
                        round(float(p[3]), 2),
                        round(float(p[4]), 2),
                        round(float(p[5]) / 1e8, 2),
                    ]
    today_updated, _ = _apply_today_js()

    # 清洗 last.js 09:25 集合竞价塞入的 O=H=L=C 残缺桩（若 today.js 未覆盖到今日真实盘口）
    if not today_updated and today_iso in bmap:
        tb = bmap[today_iso]
        if _is_flat_stub_bar(tb[1], tb[2], tb[3], tb[4]):
            print(f"[sync-market] Dropped flat auction stub bar for THS {code} on {today_iso}: {tb}", file=sys.stderr)
            bmap.pop(today_iso, None)

    return [bmap[k] for k in sorted(bmap.keys())]


def _get_with_retry(session: requests.Session, url: str, timeout: int = 12, retries: int = 3):
    last_exc = None
    for attempt in range(retries):
        try:
            r = session.get(url, timeout=timeout)
            if r.status_code == 200 and r.text:
                return r
        except Exception as exc:
            last_exc = exc
        if attempt + 1 < retries:
            time.sleep(0.4 * (attempt + 1))
    if last_exc is not None:
        raise last_exc
    return None


def fetch_tencent_daily(sym: str, start_iso: str = "2026-04-15") -> list:
    """拉取腾讯日K (sh000001 / sz399635 / sh000681 / sh000979)，双主机退避重试。"""
    hosts = (
        f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={sym},day,,,320,",
        f"https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param={sym},day,,,320,",
    )
    last_exc = None
    data = {}
    for attempt in range(3):
        url = hosts[attempt % len(hosts)]
        try:
            r = requests.get(url, headers={"User-Agent": GOOGLE_AGENT_UA}, timeout=12)
            r.raise_for_status()
            cand = (r.json().get("data") or {}).get(sym) or {}
            if cand.get("day") or cand.get("qfqday"):
                data = cand
                break
        except Exception as exc:
            last_exc = exc
        if attempt + 1 < 3:
            time.sleep(0.4 * (attempt + 1))
    if not data:
        if last_exc is not None:
            raise last_exc
        return []
    rows = data.get("day") or data.get("qfqday") or []
    out = []
    for row in rows:
        if len(row) >= 6 and row[0] >= start_iso:
            # Tencent index volume is in 手 or 万手 depending on index; normalize to 亿/千万 scale consistent with bundle
            vol = round(float(row[5]) / 1e6, 2)
            out.append([
                row[0],
                round(float(row[1]), 2),
                round(float(row[3]), 2),
                round(float(row[4]), 2),
                round(float(row[2]), 2),
                vol,
            ])
    return out


def fetch_sina_futures_bundle(existing_comm_bars: list, start_iso: str = "2026-04-15"):
    """拉取新浪十大商品主力连续日K，更新等权指数 COMM-10 与六大主力合约快照。"""
    s = requests.Session()
    s.headers.update({"User-Agent": GOOGLE_AGENT_UA, "Referer": "https://finance.sina.com.cn/"})
    series = {}
    for sym in SINA_FUT_TEN:
        url = (
            f"https://stock2.finance.sina.com.cn/futures/api/jsonp.php/"
            f"var%20_{sym}=/InnerFuturesNewService.getDailyKLine?symbol={sym}"
        )
        try:
            r = _get_with_retry(s, url, timeout=12, retries=3)
        except Exception:
            r = None
        if r is not None and r.status_code == 200 and "(" in r.text:
            arr = json.loads(r.text[r.text.find("(") + 1 : r.text.rfind(")")])
            bmap = {}
            for item in arr:
                d = item.get("d", "")
                if d >= start_iso:
                    bmap[d] = [
                        d,
                        float(item["o"]),
                        float(item["h"]),
                        float(item["l"]),
                        float(item["c"]),
                        float(item.get("v") or 0),
                    ]
            series[sym] = bmap

    # Overlay latest realtime/post-close quote from hq.sinajs.cn if newer date exists
    nf_list = ",".join(f"nf_{sym}" for sym in SINA_FUT_TEN)
    try:
        hq = _get_with_retry(s, f"https://hq.sinajs.cn/list={nf_list}", timeout=10, retries=3)
    except Exception:
        hq = None
    if hq is not None and hq.status_code == 200:
        for line in hq.text.splitlines():
            if '="' not in line:
                continue
            lhs, rhs = line.split('="', 1)
            sym = lhs.split("nf_")[-1].strip()
            parts = rhs.rstrip('";').split(",")
            if sym in series and len(parts) > 17:
                dt_str = parts[17].strip()
                o, h, l, c = float(parts[2] or 0), float(parts[3] or 0), float(parts[4] or 0), float(parts[8] or 0)
                v = float(parts[14] or 0)
                if dt_str >= start_iso and c > 0:
                    series[sym][dt_str] = [dt_str, o if o > 0 else c, h if h > 0 else c, l if l > 0 else c, c, v]

    # Build equal-weighted COMM-10 index anchored to existing_comm_bars base
    existing_map = {b[0]: b for b in existing_comm_bars}
    all_dates = sorted({d for m in series.values() for d in m.keys() if d >= start_iso})
    if existing_comm_bars and all_dates:
        anchor_date = existing_comm_bars[-1][0]
        anchor_val = existing_comm_bars[-1][4]
        for idx_d, d in enumerate(all_dates):
            if d <= anchor_date and d in existing_map:
                continue
            prev_d = all_dates[idx_d - 1] if idx_d > 0 else None
            if not prev_d or prev_d not in existing_map:
                continue
            prev_close_idx = existing_map[prev_d][4]
            rels_o, rels_h, rels_l, rels_c, vol_sum = [], [], [], [], 0.0
            for sym in SINA_FUT_TEN:
                if d in series[sym] and prev_d in series[sym] and series[sym][prev_d][4] > 0:
                    pc = series[sym][prev_d][4]
                    cur = series[sym][d]
                    rels_o.append(cur[1] / pc)
                    rels_h.append(cur[2] / pc)
                    rels_l.append(cur[3] / pc)
                    rels_c.append(cur[4] / pc)
                    vol_sum += cur[5] / 1e5
            if len(rels_c) >= 6:
                o_v = round(prev_close_idx * (sum(rels_o) / len(rels_o)), 2)
                c_v = round(prev_close_idx * (sum(rels_c) / len(rels_c)), 2)
                h_v = round(max(o_v, c_v, prev_close_idx * (sum(rels_h) / len(rels_h))), 2)
                l_v = round(min(o_v, c_v, prev_close_idx * (sum(rels_l) / len(rels_l))), 2)
                existing_map[d] = [d, o_v, h_v, l_v, c_v, round(vol_sum, 2)]

    # Build 6-contract snapshot
    snaps = []
    for sym, cname in SINA_SNAP_SIX:
        sbars = [series[sym][k] for k in sorted(series.get(sym, {}).keys())]
        if len(sbars) >= 2:
            cur = sbars[-1]
            prv = sbars[-2]
            prior20 = sbars[max(0, len(sbars) - 21) : -1] or sbars[-20:]
            snaps.append({
                "sym": sym,
                "name": cname,
                "date": cur[0],
                "close": round(cur[4], 2),
                "chg": round((cur[4] / prv[4] - 1.0) * 100.0, 2) if prv[4] else 0.0,
                "hi20": round(max(x[2] for x in prior20), 2),
                "lo20": round(min(x[3] for x in prior20), 2),
            })

    return [existing_map[k] for k in sorted(existing_map.keys())], snaps


SECRET_RE = re.compile(
    r"(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}"
    r"|AIza[0-9A-Za-z\-_]{30,}|CandleLedger_PrivateWatch|private_watch_positions)",
    re.IGNORECASE,
)


def _assert_no_secrets(text: str, label: str = "payload"):
    m = SECRET_RE.search(text or "")
    if m:
        raise ValueError(f"[security] Potential secret token detected in {label}; aborting.")


def sync_market_data():
    bundle = json.loads(MARKET_JSON.read_text(encoding="utf-8"))
    ok_sources = 0
    ths_fetched = {}
    for ths_code in ("883421", "883957"):
        try:
            prev_bars = (bundle["indices"].get(ths_code) or {}).get("bars") or []
            has_warm_history = len(prev_bars) >= 100
            prev_last_d = str(prev_bars[-1][0]) if prev_bars else ""
            bars = fetch_ths_daily(ths_code, incremental=has_warm_history, existing_last_date=prev_last_d)
            if bars:
                ths_fetched[ths_code] = bars
                existing = {b[0]: b for b in bundle["indices"][ths_code]["bars"]}
                for b in bars:
                    existing[b[0]] = b
                bundle["indices"][ths_code]["bars"] = [existing[k] for k in sorted(existing.keys())]
                ok_sources += 1
        except Exception as exc:
            print(f"[sync-market] WARN ths {ths_code} failed: {exc}", file=sys.stderr)

    # 若 883421 与 883957 任一方缺失最新日 K，对称按比例锚定补齐
    def _ratio_anchor_series(dst_code: str, src_code: str, vol_scale: float = 1.0) -> int:
        dst_bars = bundle["indices"][dst_code]["bars"]
        src_bars = bundle["indices"][src_code]["bars"]
        if not (dst_bars and src_bars and dst_bars[-1][0] < src_bars[-1][0]):
            return 0
        src_map = {b[0]: b for b in src_bars}
        dst_map = {b[0]: b for b in dst_bars}
        anchor_d = dst_bars[-1][0]
        if anchor_d not in src_map or src_map[anchor_d][4] <= 0:
            return 0
        ratio = dst_map[anchor_d][4] / src_map[anchor_d][4]
        added = 0
        for bs in src_bars:
            if bs[0] > anchor_d:
                est = [
                    bs[0],
                    round(bs[1] * ratio, 2),
                    round(bs[2] * ratio, 2),
                    round(bs[3] * ratio, 2),
                    round(bs[4] * ratio, 2),
                    round(bs[5] * vol_scale, 2),
                ]
                dst_map[bs[0]] = est
                added += 1
                print(
                    f"[sync-market] FALLBACK ALERT: {dst_code} missing {bs[0]}; ratio-anchored from {src_code} -> {est}",
                    file=sys.stderr,
                )
        if added:
            bundle["indices"][dst_code]["bars"] = [dst_map[k] for k in sorted(dst_map.keys())]
        return added

    _ratio_anchor_series("883421", "883957", vol_scale=0.995)
    _ratio_anchor_series("883957", "883421", vol_scale=1.005)

    for tx_code in ("sh000001", "sz399635", "sh000681", "sh000979"):
        try:
            bars = fetch_tencent_daily(tx_code)
            if bars:
                existing = {b[0]: b for b in bundle["indices"][tx_code]["bars"]}
                for b in bars:
                    if b[0] not in existing or b[0] >= bundle["indices"][tx_code]["bars"][-1][0]:
                        # Preserve volume unit scale on existing historical bars, update latest bars
                        existing[b[0]] = b
                bundle["indices"][tx_code]["bars"] = [existing[k] for k in sorted(existing.keys())]
                ok_sources += 1
        except Exception as exc:
            print(f"[sync-market] WARN tencent {tx_code} failed: {exc}", file=sys.stderr)

    try:
        comm_bars, snaps = fetch_sina_futures_bundle(bundle["indices"]["comm_fut"]["bars"])
        if comm_bars:
            bundle["indices"]["comm_fut"]["bars"] = comm_bars
            ok_sources += 1
        if snaps:
            bundle["futuresSnap"] = snaps
    except Exception as exc:
        print(f"[sync-market] WARN sina futures failed: {exc}", file=sys.stderr)

    # 跨源兜底桥接：若 883421 与 883957 均落后于腾讯 sh000001 + sz399635，用二者均值涨跌幅锚定补齐
    bars_sh = bundle["indices"]["sh000001"]["bars"]
    bars_cy = bundle["indices"]["sz399635"]["bars"]
    map_sh = {b[0]: b for b in bars_sh}
    map_cy = {b[0]: b for b in bars_cy}
    common_tx_dates = sorted(set(map_sh.keys()) & set(map_cy.keys()))
    for ths_code in ("883421", "883957"):
        t_bars = bundle["indices"][ths_code]["bars"]
        if not (t_bars and common_tx_dates and t_bars[-1][0] < common_tx_dates[-1]):
            continue
        t_map = {b[0]: b for b in t_bars}
        for d_tx in common_tx_dates:
            if d_tx <= t_bars[-1][0]:
                continue
            prev_candidates = [d for d in common_tx_dates if d < d_tx and d in t_map]
            if not prev_candidates:
                continue
            prev_d = prev_candidates[-1]
            sh_pc, cy_pc = map_sh[prev_d][4], map_cy[prev_d][4]
            if sh_pc <= 0 or cy_pc <= 0:
                continue
            prev_c = t_map[prev_d][4]
            b_sh, b_cy = map_sh[d_tx], map_cy[d_tx]
            o_v = round(prev_c * 0.5 * (b_sh[1] / sh_pc + b_cy[1] / cy_pc), 2)
            c_v = round(prev_c * 0.5 * (b_sh[4] / sh_pc + b_cy[4] / cy_pc), 2)
            h_v = round(max(o_v, c_v, prev_c * 0.5 * (b_sh[2] / sh_pc + b_cy[2] / cy_pc)), 2)
            l_v = round(min(o_v, c_v, prev_c * 0.5 * (b_sh[3] / sh_pc + b_cy[3] / cy_pc)), 2)
            est = [d_tx, o_v, h_v, l_v, c_v, round(t_map[prev_d][5], 2)]
            t_map[d_tx] = est
            t_bars = [t_map[k] for k in sorted(t_map.keys())]
            print(
                f"[sync-market] FALLBACK ALERT: {ths_code} missing {d_tx}; bridged from sh000001+sz399635 -> {est}",
                file=sys.stderr,
            )
        bundle["indices"][ths_code]["bars"] = [t_map[k] for k in sorted(t_map.keys())]

    # A 股腾讯指数若仍落后 883421，则按比例锚定补齐
    for eq_code in ("sh000001", "sz399635", "sh000681"):
        _ratio_anchor_series(eq_code, "883421", vol_scale=1.0)

    # 商品指数互备桥接：comm_fut <-> sh000979
    _ratio_anchor_series("comm_fut", "sh000979", vol_scale=1.0)
    _ratio_anchor_series("sh000979", "comm_fut", vol_scale=1.0)

    if ok_sources > 0:
        bundle["updatedAt"] = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")
        MARKET_JSON.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    latest_a = bundle["indices"]["883421"]["bars"][-1]
    print(f"[sync-market] Sources ok={ok_sources}/7 -> 883421 latest: {latest_a}")
    if not getattr(sync_market_data, "_skip_auto_sectors", False):
        try:
            sync_sectors_data()
        except Exception as exc:
            print(f"[sync-market] WARN auto sync_sectors_data failed: {exc}", file=sys.stderr)
        # 09:30 开盘跨边界防脑裂：若行业同步晚几秒拿到新交易日 T，补刷一次指数避免 market=T-1 vs sectors=T
        try:
            if SECTORS_JSON.exists() and not getattr(sync_market_data, "_in_open_refresh", False):
                sec_doc = json.loads(SECTORS_JSON.read_text(encoding="utf-8"))
                sec_td = str(sec_doc.get("tradeDate") or "").strip()
                cur_a_d = str(bundle["indices"]["883421"]["bars"][-1][0] or "").strip()
                if sec_td and cur_a_d and sec_td > cur_a_d:
                    print(f"[sync-market] Open-boundary refresh: sectors={sec_td} > market={cur_a_d}; refreshing indices once")
                    sync_market_data._skip_auto_sectors = True
                    sync_market_data._in_open_refresh = True
                    try:
                        sync_market_data()
                    finally:
                        sync_market_data._skip_auto_sectors = False
                        sync_market_data._in_open_refresh = False
        except Exception as exc:
            print(f"[sync-market] WARN open-boundary refresh failed: {exc}", file=sys.stderr)
    try:
        refresh_hourly_analysis()
    except Exception as exc:
        print(f"[sync-market] WARN refresh_hourly_analysis failed: {exc}", file=sys.stderr)


def refresh_hourly_analysis():
    """基于最新 market_bundle + sectors_bundle 刷新工作日整点确定性分析日志与同步时间戳（不覆盖晚间人工/模型深度复盘）。"""
    if not MARKET_JSON.exists():
        return
    now_bj = dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))
    now_iso = now_bj.isoformat(timespec="seconds")
    now_hm = now_bj.strftime("%H:%M")
    now_day = now_bj.strftime("%Y-%m-%d")

    market_obj = json.loads(MARKET_JSON.read_text(encoding="utf-8"))
    bars_a = ((market_obj.get("indices") or {}).get("883421") or {}).get("bars") or []
    a_date = str(bars_a[-1][0]) if bars_a else now_day
    a_close = float(bars_a[-1][4]) if bars_a else 0.0
    a_prev = float(bars_a[-2][4]) if len(bars_a) >= 2 else a_close
    a_chg = round((a_close / a_prev - 1.0) * 100.0, 2) if a_prev else 0.0
    sign = "+" if a_chg >= 0 else ""

    sec_summary = {}
    if SECTORS_JSON.exists():
        try:
            sec_summary = json.loads(SECTORS_JSON.read_text(encoding="utf-8")).get("summary") or {}
        except Exception:
            sec_summary = {}
    gc = sec_summary.get("gridCounts") or {}
    sc = sec_summary.get("signalCounts") or {}
    c6 = int(gc.get("6", 0) or 0)
    c5 = int(gc.get("5", 0) or 0)
    c9 = int(gc.get("9", 0) or 0)
    sig_tot = int(sc.get("total", 0) or 0)

    log_line = (
        f"{now_day} {now_hm} CST 工作日整点自动更新：全A {a_close:.2f} ({sign}{a_chg:.2f}%) · "
        f"#6 皇冠 {c6} / #5 双临界 {c5} / #9 主升 {c9} · 穿透信号 {sig_tot} 只"
    )
    hour_prefix = f"{now_day} {now_bj.strftime('%H')}:"

    if REVIEWS_JSON.exists():
        rb = json.loads(REVIEWS_JSON.read_text(encoding="utf-8"))
        logs = [x for x in (rb.get("lastSyncLogs") or []) if isinstance(x, str) and not x.startswith(hour_prefix)]
        rb["lastSyncLogs"] = [log_line] + logs[:7]
        rb["updatedAt"] = now_iso
        REVIEWS_JSON.write_text(json.dumps(rb, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")

    if PORTAL_JSON.exists():
        pb = json.loads(PORTAL_JSON.read_text(encoding="utf-8"))
        pb["lastSyncNote"] = f"工作日每小时自动更新行情与 90 行业/信号分析（最近 {now_day} {now_hm} CST） · 晚间 22:00 对齐 B 站复盘"
        pb["hourlyPulse"] = {
            "updatedAt": now_iso,
            "tradeDate": a_date,
            "allAClose": round(a_close, 2),
            "allAChgPct": a_chg,
            "grid6": c6,
            "grid5": c5,
            "grid9": c9,
            "signalTotal": sig_tot,
        }
        PORTAL_JSON.write_text(json.dumps(pb, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
    print(f"[hourly-analysis] {log_line}")




def _load_sectors_scanner():
    sys.path.insert(0, str(SCRIPT_DIR))
    import sectors_scanner as ss
    return ss


def sync_sectors_data():
    ss = _load_sectors_scanner()
    ss.run_full_sync(
        out_json_path=SECTORS_JSON,
        market_json_path=MARKET_JSON,
        reviews_json_path=REVIEWS_JSON,
    )


def align_sectors_with_review():
    if not SECTORS_JSON.exists():
        return
    ss = _load_sectors_scanner()
    ss.run_align_review(
        sectors_json_path=SECTORS_JSON,
        reviews_json_path=REVIEWS_JSON,
    )


def extract_sectors_patch(out_path: str, tail_bars: int = 2):
    if not SECTORS_JSON.exists():
        raise FileNotFoundError(f"{SECTORS_JSON} does not exist; run --sync-sectors first.")
    ss = _load_sectors_scanner()
    ss.extract_sectors_patch(
        out_patch_path=out_path,
        sectors_json_path=SECTORS_JSON,
        tail_bars=tail_bars,
    )


def _merge_sectors_patch(patch: dict):
    if not isinstance(patch, dict):
        return
    try:
        ss = _load_sectors_scanner()
        ss.merge_sectors_patch(patch, SECTORS_JSON, REVIEWS_JSON)
        print(f"[apply-review] Merged sectorsPatch into {SECTORS_JSON}")
    except Exception as exc:
        print(f"[apply-review] WARN merging sectorsPatch failed: {exc}", file=sys.stderr)


def extract_market_patch(out_path: str, tail_bars: int = 3):
    """导出各指数最近 N 根 K 线与期货快照，作为跨云端发布的行情兜底补丁。"""
    bundle = json.loads(MARKET_JSON.read_text(encoding="utf-8"))
    patch = {
        "updatedAt": bundle.get("updatedAt"),
        "indices": {
            code: (info.get("bars") or [])[-tail_bars:]
            for code, info in (bundle.get("indices") or {}).items()
        },
        "futuresSnap": bundle.get("futuresSnap") or [],
    }
    pathlib.Path(out_path).write_text(json.dumps(patch, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[extract-market-patch] Wrote compact market patch ({len(patch['indices'])} indices) -> {out_path}")


def _merge_market_patch(patch: dict):
    """将 review payload 中附带的 marketPatch 合并入 market_bundle.json（用于海外 Runner 行情接口不可达兜底）。"""
    if not isinstance(patch, dict):
        return
    bundle = json.loads(MARKET_JSON.read_text(encoding="utf-8"))
    merged_bars = 0
    for code, bars in (patch.get("indices") or {}).items():
        if code not in bundle.get("indices", {}) or not isinstance(bars, list):
            continue
        existing = {b[0]: b for b in bundle["indices"][code]["bars"]}
        for b in bars:
            if isinstance(b, list) and len(b) >= 6 and isinstance(b[0], str) and re.match(r"^\d{4}-\d{2}-\d{2}$", b[0]):
                existing[b[0]] = b
                merged_bars += 1
        bundle["indices"][code]["bars"] = [existing[k] for k in sorted(existing.keys())]
    if isinstance(patch.get("futuresSnap"), list) and patch["futuresSnap"]:
        bundle["futuresSnap"] = patch["futuresSnap"]
    if merged_bars > 0 or patch.get("futuresSnap"):
        bundle["updatedAt"] = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")
        MARKET_JSON.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"[apply-review] Merged marketPatch ({merged_bars} bars) into {MARKET_JSON}")


def _wbi_sign(params: dict, img_key: str, sub_key: str) -> dict:
    mixin_key_enc_tab = [
        46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
        33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
        61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
        36, 20, 34, 44, 52,
    ]
    raw = img_key + sub_key
    mixin_key = "".join(raw[i] for i in mixin_key_enc_tab)[:32]
    signed = dict(params, wts=int(time.time()))
    signed = dict(sorted(signed.items()))
    signed = {k: "".join(c for c in str(v) if c not in "!'()*") for k, v in signed.items()}
    query = urllib.parse.urlencode(signed)
    signed["w_rid"] = hashlib.md5((query + mixin_key).encode("utf-8")).hexdigest()
    return signed


def check_bilibili_latest(out_dir: str, watch_latest: bool = True) -> dict:
    """检查 UP 主 趋势耿鬼 (UID: 3546761960360178) 最新视频并提取关键帧与评论。"""
    out_path = pathlib.Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    s = requests.Session()
    s.headers.update({"User-Agent": GOOGLE_AGENT_UA, "Referer": "https://space.bilibili.com/"})
    try:
        spi = s.get("https://api.bilibili.com/x/frontend/finger/spi", timeout=10).json().get("data", {})
        if "b_3" in spi:
            s.cookies.set("buvid3", spi["b_3"], domain=".bilibili.com")
        if "b_4" in spi:
            s.cookies.set("buvid4", spi["b_4"], domain=".bilibili.com")
    except Exception:
        pass

    videos = []
    # Method 1: Polymer dynamic space feed (defensive JSON check)
    try:
        r_feed = s.get(
            "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space",
            params={"host_mid": GENGGUI_UID},
            timeout=12,
        )
        feed = r_feed.json() if (r_feed.status_code == 200 and r_feed.text.strip().startswith("{")) else {}
    except Exception:
        feed = {}
    for item in (feed.get("data", {}).get("items") or []):
        major = ((item.get("modules") or {}).get("module_dynamic") or {}).get("major") or {}
        arc = major.get("archive")
        if arc and arc.get("bvid"):
            pub_ts_raw = ((item.get("modules") or {}).get("module_author") or {}).get("pub_ts") or 0
            try:
                pub_ts = int(pub_ts_raw)
            except (TypeError, ValueError):
                pub_ts = 0
            pub_bj = (
                dt.datetime.fromtimestamp(pub_ts, tz=dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
                if pub_ts
                else ""
            )
            videos.append({
                "bvid": arc["bvid"],
                "title": arc.get("title", ""),
                "duration": arc.get("duration_text", ""),
                "desc": arc.get("desc", ""),
                "pub_ts": pub_ts,
                "pub_time_bj": pub_bj,
            })

    # Fallback Method 2: WBI space arc search & WBI keyword search
    if not videos:
        try:
            r_nav = s.get("https://api.bilibili.com/x/web-interface/nav", timeout=10)
            nav = (r_nav.json().get("data", {}).get("wbi_img", {}) if r_nav.text.strip().startswith("{") else {})
            img_k = nav.get("img_url", "").rsplit("/", 1)[-1].split(".")[0]
            sub_k = nav.get("sub_url", "").rsplit("/", 1)[-1].split(".")[0]
            if img_k and sub_k:
                signed = _wbi_sign({"mid": GENGGUI_UID, "ps": 6, "pn": 1, "order": "pubdate"}, img_k, sub_k)
                r_arc = s.get("https://api.bilibili.com/x/space/wbi/arc/search", params=signed, timeout=12)
                arc_res = r_arc.json() if (r_arc.status_code == 200 and r_arc.text.strip().startswith("{")) else {}
            else:
                arc_res = {}
        except Exception:
            arc_res = {}
        for v in (arc_res.get("data", {}).get("list", {}).get("vlist") or []):
            try:
                pub_ts = int(v.get("created") or 0)
            except (TypeError, ValueError):
                pub_ts = 0
            pub_bj = dt.datetime.fromtimestamp(pub_ts, tz=dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S") if pub_ts else ""
            videos.append({
                "bvid": v["bvid"],
                "title": v.get("title", ""),
                "duration": v.get("length", ""),
                "desc": v.get("description", ""),
                "pub_ts": pub_ts,
                "pub_time_bj": pub_bj,
            })
        if not videos and img_k and sub_k:
            try:
                kw_signed = _wbi_sign({"search_type": "video", "keyword": "趋势耿鬼", "order": "pubdate", "page": 1}, img_k, sub_k)
                r_kw = s.get("https://api.bilibili.com/x/web-interface/wbi/search/type", params=kw_signed, timeout=12)
                kw_res = r_kw.json() if (r_kw.status_code == 200 and r_kw.text.strip().startswith("{")) else {}
                for v in (kw_res.get("data", {}).get("result") or []):
                    if str(v.get("mid")) == GENGGUI_UID and v.get("bvid"):
                        try:
                            pub_ts = int(v.get("pubdate") or 0)
                        except (TypeError, ValueError):
                            pub_ts = 0
                        pub_bj = dt.datetime.fromtimestamp(pub_ts, tz=dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S") if pub_ts else ""
                        clean_title = re.sub(r"<[^>]+>", "", v.get("title", ""))
                        videos.append({
                            "bvid": v["bvid"],
                            "title": clean_title,
                            "duration": v.get("duration", ""),
                            "desc": v.get("description", ""),
                            "pub_ts": pub_ts,
                            "pub_time_bj": pub_bj,
                        })
            except Exception:
                pass

    result = {"uid": GENGGUI_UID, "checked_at": dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(), "videos": videos[:6]}
    if watch_latest and videos:
        sys.path.insert(0, str(SCRIPT_DIR))
        import bili_agent_toolkit as bat

        latest_bvid = videos[0]["bvid"]
        watch_dir = out_path / latest_bvid
        meta = bat.watch_video_headless(latest_bvid, str(watch_dir), max_keyframes=12, user_agent=GOOGLE_AGENT_UA)
        result["latest_watch"] = meta

    summary_file = out_path / "bili_latest_check.json"
    summary_file.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[check-bili] Found {len(videos)} videos. Latest: {videos[0] if videos else None}")
    print(f"[check-bili] Saved details to {summary_file}")
    return result


def _load_arena_engine():
    sys.path.insert(0, str(SCRIPT_DIR))
    import arena_engine as ae
    return ae


def sync_arena_data(fetch_futures: bool = True, mode: str = "auto"):
    ae = _load_arena_engine()
    ae.step_arena_forward(
        market_json_path=MARKET_JSON,
        sectors_json_path=SECTORS_JSON,
        out_arena_path=ARENA_JSON,
        mode=mode,
        allow_network=fetch_futures,
    )


def _apply_arena_decisions(decisions: dict):
    if not isinstance(decisions, dict):
        return
    try:
        ae = _load_arena_engine()
        ae.apply_arena_decisions(
            decisions=decisions,
            arena_json_path=ARENA_JSON,
            market_json_path=MARKET_JSON,
            sectors_json_path=SECTORS_JSON,
            allow_network=True,
        )
    except Exception as exc:
        print(f"[apply-review] WARN applying arenaDecisions failed: {exc}", file=sys.stderr)


def _latest_market_trade_date(market_path: pathlib.Path = MARKET_JSON) -> str:
    """Return latest bar date of 883421 from market_bundle.json, or '' if unavailable."""
    if not market_path.exists():
        return ""
    try:
        mkt = json.loads(market_path.read_text(encoding="utf-8-sig"))
        bars = ((mkt.get("indices") or {}).get("883421") or {}).get("bars") or []
        if bars:
            d = str(bars[-1][0] or "").strip()
            if re.match(r"^\d{4}-\d{2}-\d{2}$", d):
                return d
    except Exception:
        pass
    return ""


def _merge_portal_brief(trade_date: str, brief, rb: dict):
    """同步更新 portal_bundle.json，使根目录 index.html PWA 始终与 Gemini Task 日更对齐（且永不超前 market_bundle 造成脑裂）。"""
    existing = {}
    if PORTAL_JSON.exists():
        try:
            existing = json.loads(PORTAL_JSON.read_text(encoding="utf-8"))
        except Exception:
            existing = {}

    now_iso = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")
    prev_date = str(existing.get("tradeDate") or "")
    mkt_date = _latest_market_trade_date(MARKET_JSON)
    effective_date = trade_date
    if mkt_date and effective_date > mkt_date:
        print(
            f"[apply-review] Clamping portal_bundle tradeDate {effective_date} -> {mkt_date} "
            f"(market 883421 not yet at {effective_date}; prevents zero_split_brain)"
        )
        effective_date = mkt_date
    if prev_date and prev_date > effective_date and (not mkt_date or prev_date <= mkt_date):
        effective_date = prev_date

    out = dict(existing) if isinstance(existing, dict) else {}
    out["version"] = "1.0"
    out["tradeDate"] = effective_date
    out["updatedAt"] = now_iso
    out.setdefault("managedBy", "Gemini Web Task (Carbon)")

    if isinstance(brief, dict):
        for k in (
            "headline",
            "regimeTag",
            "regimeTone",
            "summary",
            "focusAlerts",
            "actionChecklist",
            "pinnedLinks",
            "lastSyncNote",
            "managedBy",
        ):
            if k in brief and brief[k] is not None:
                out[k] = brief[k]
        if out.get("regimeTone") not in ("up", "down", "warn", "neutral", "accent"):
            out["regimeTone"] = "warn"
    else:
        op_all = (rb.get("subagentOpinions") or {}).get(effective_date) or {}
        op_a = op_all.get("883421") or {}
        pos_cap = ((op_a.get("sys2") or {}).get("posCap") or "").strip()
        if pos_cap and (not out.get("regimeTag") or effective_date > prev_date):
            out["regimeTag"] = pos_cap
        cons = (op_a.get("consensus") or "").strip()
        if cons and (not out.get("summary") or effective_date > prev_date):
            out["summary"] = cons
            if not out.get("headline") or effective_date > prev_date:
                out["headline"] = cons.split("。", 1)[0][:72]

    PORTAL_JSON.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
    print(f"[apply-review] Updated portal bundle for {effective_date} -> {PORTAL_JSON}")


def _merge_video_digest(trade_date: str, payload: dict, rb: dict):
    """将每日最新对齐的视频提炼或显式 videoDigest 写入 videos_digest.json。"""
    items = []
    vd = payload.get("videoDigest")
    if isinstance(vd, dict):
        items.append(vd)
    elif isinstance(vd, list):
        items.extend(x for x in vd if isinstance(x, dict))

    er = payload.get("eveningReview")
    if isinstance(er, dict) and er.get("status") == "aligned" and er.get("bvid"):
        bvid = str(er["bvid"]).strip()
        if not any(str(x.get("bvid") or "").strip() == bvid for x in items):
            gv = er.get("gengguiView") or {}
            takeaways = []
            for label, field in (
                ("盘面定性", "regime"),
                ("仓位要求", "positionCap"),
                ("核心点位", "keyPoints"),
                ("跨市场动向", "crossMarket"),
            ):
                val = str(gv.get(field) or "").strip()
                if val:
                    takeaways.append(f"{label} — {val}" if not val.startswith(label) else val)
            diff = str(er.get("diffNote") or "").strip()
            items.append({
                "id": f"daily_{trade_date}_{bvid}",
                "series": "daily",
                "seriesLabel": "每日复盘",
                "epNo": 0,
                "date": trade_date,
                "bvid": bvid,
                "title": str(er.get("title") or "").strip(),
                "duration": str(er.get("duration") or ""),
                "url": f"https://www.bilibili.com/video/{bvid}",
                "summary": str(gv.get("regime") or diff).strip(),
                "takeaways": takeaways[:4],
                "boardEvidence": [diff] if diff else [],
                "pitfalls": [],
            })

    if not items:
        return

    if VIDEOS_DIGEST_JSON.exists():
        digest = json.loads(VIDEOS_DIGEST_JSON.read_text(encoding="utf-8"))
    else:
        digest = {"version": "1.0", "updatedAt": "", "totalCount": 0, "seriesOverview": [], "episodes": []}

    existing = list(digest.get("episodes") or [])
    daily_list = [e for e in existing if e.get("series") == "daily"]
    course_list = [e for e in existing if e.get("series") != "daily"]

    for raw_item in items:
        bvid = str(raw_item.get("bvid") or "").strip()
        series = str(raw_item.get("series") or "daily").strip()
        eid = str(raw_item.get("id") or f"{series}_{raw_item.get('date') or trade_date}_{bvid}").strip()
        norm = {
            "id": eid,
            "series": series,
            "seriesLabel": str(
                raw_item.get("seriesLabel")
                or ("每日复盘" if series == "daily" else ("实战盲训" if series == "train" else series))
            ),
            "epNo": int(raw_item.get("epNo") or 0),
            "date": str(raw_item.get("date") or trade_date),
            "bvid": bvid,
            "title": str(raw_item.get("title") or "").strip(),
            "duration": str(raw_item.get("duration") or ""),
            "url": str(raw_item.get("url") or (f"https://www.bilibili.com/video/{bvid}" if bvid else "")),
            "summary": str(raw_item.get("summary") or "").strip(),
            "takeaways": list(raw_item.get("takeaways") or [])[:4],
            "boardEvidence": list(raw_item.get("boardEvidence") or [])[:2],
            "pitfalls": list(raw_item.get("pitfalls") or [])[:2],
        }
        if series == "daily":
            daily_list = [e for e in daily_list if e.get("id") != eid and (not bvid or e.get("bvid") != bvid)]
            daily_list.append(norm)
        elif series == "train":
            course_list = [
                e for e in course_list
                if e.get("id") != eid and not (e.get("series") == "train" and bvid and e.get("bvid") == bvid)
            ]
            course_list.append(norm)
        else:
            course_list = [e for e in course_list if e.get("id") != eid]
            course_list.append(norm)

    daily_list.sort(key=lambda x: str(x.get("date") or ""), reverse=True)
    all_eps = daily_list + course_list
    counts = {}
    for ep in all_eps:
        counts[ep.get("series")] = counts.get(ep.get("series"), 0) + 1
    for ov in digest.get("seriesOverview") or []:
        ov["count"] = counts.get(ov.get("key"), 0)
    digest["episodes"] = all_eps
    digest["totalCount"] = len(all_eps)
    digest["updatedAt"] = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")
    VIDEOS_DIGEST_JSON.write_text(json.dumps(digest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8", newline="\n")
    print(f"[apply-review] Updated {VIDEOS_DIGEST_JSON} ({len(all_eps)} episodes)")


def _load_uzi_selector():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import uzi_selector
    return uzi_selector


def _load_weekly_audit():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import weekly_audit
    return weekly_audit


def _load_incubator_store():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import incubator_store
    return incubator_store


def apply_uzi_overlay_file(uzi_json_path: str):
    """单独合入 Gemini Task 产出的临界 B 点 UZI 排雷缩圈 JSON（零侵入 reviews/arena）。"""
    raw_text = pathlib.Path(uzi_json_path).read_text(encoding="utf-8-sig")
    _assert_no_secrets(raw_text, uzi_json_path)
    payload = json.loads(raw_text)
    if "uziOverlay" in payload and isinstance(payload["uziOverlay"], dict):
        overlay = payload["uziOverlay"]
        trade_date = str(payload.get("date") or overlay.get("tradeDate") or "").strip()
    else:
        overlay = payload
        trade_date = str(overlay.get("tradeDate") or overlay.get("date") or "").strip()
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", trade_date):
        raise ValueError(f"Invalid trade_date in UZI overlay payload: {trade_date!r}")
    us = _load_uzi_selector()
    doc = us.merge_uzi_overlay(overlay, trade_date)
    latest = (doc.get("runs") or [{}])[0]
    c = latest.get("counts") or {}
    print(
        f"[apply-uzi] Merged UZI overlay for {trade_date} "
        f"(total={c.get('total', 0)}, G={c.get('green', 0)}, Y={c.get('yellow', 0)}, R={c.get('red', 0)}) -> {UZI_OVERLAY_JSON}"
    )


def _load_health_watchdog():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import health_watchdog
    return health_watchdog


_VALID_ARENA_MODES = ("auto", "cn", "futures", "futures_day_pre", "futures_night_pre")


def _resolve_review_arena_mode(explicit_mode: str, catchup: dict = None) -> str:
    mode = str(explicit_mode or "").strip().lower()
    if mode not in _VALID_ARENA_MODES:
        mode = ""
    if catchup:
        if catchup.get("cnArenaBehind"):
            return "auto"
        if catchup.get("futArenaBehind"):
            if not mode:
                return "futures"
            if mode == "cn":
                return "auto"
    return mode


def apply_daily_review(review_json_path: str):
    """将当日复盘提炼、三系统子 Agent 观点、多 Skill 对决决策、视频精读、中枢简报与 UZI 外挂排雷合并入数据束。"""
    raw_text = pathlib.Path(review_json_path).read_text(encoding="utf-8-sig")
    _assert_no_secrets(raw_text, review_json_path)
    payload = json.loads(raw_text)
    if not isinstance(payload, dict) or not re.match(r"^\d{4}-\d{2}-\d{2}$", str(payload.get("date") or "")):
        raise ValueError("review payload must be a JSON object with valid 'date' (YYYY-MM-DD)")
    if not any(
        k in payload
        for k in (
            "eveningReview",
            "subagentOpinions",
            "sectorsPatch",
            "marketPatch",
            "arenaDecisions",
            "portalBrief",
            "portalPatch",
            "videoDigest",
            "uziOverlay",
            "visualCritic",
            "weeklyAudit",
            "strategyIncubator",
        )
    ):
        raise ValueError("review payload must contain at least one supported review/overlay/audit/incubator key")

    trade_date = payload["date"]
    has_core_review = any(
        k in payload
        for k in (
            "eveningReview",
            "subagentOpinions",
            "sectorsPatch",
            "marketPatch",
            "arenaDecisions",
            "portalBrief",
            "portalPatch",
            "videoDigest",
            "auditRow",
            "syncLogs",
        )
    )
    if payload.get("uziOverlay"):
        us = _load_uzi_selector()
        doc = us.merge_uzi_overlay(payload["uziOverlay"], trade_date)
        latest = (doc.get("runs") or [{}])[0]
        c = latest.get("counts") or {}
        print(
            f"[apply-review] Merged uziOverlay for {trade_date} "
            f"(total={c.get('total', 0)}, G={c.get('green', 0)}, Y={c.get('yellow', 0)}, R={c.get('red', 0)})"
        )
    if payload.get("visualCritic"):
        us = _load_uzi_selector()
        vc_res = us.merge_visual_critic_patch(payload["visualCritic"], trade_date)
        print(
            f"[apply-review] Merged visualCritic for {trade_date} "
            f"(attached={vc_res['attached']}/{vc_res['totalSubmitted']})"
        )
    if payload.get("weeklyAudit"):
        wa = _load_weekly_audit()
        wa.merge_weekly_audit_payload(payload["weeklyAudit"], trade_date)
        print(f"[apply-review] Merged weeklyAudit for {trade_date} -> {WEEKLY_AUDIT_JSON}")
    if payload.get("strategyIncubator"):
        inc = _load_incubator_store()
        inc_doc = inc.merge_incubator_payload(payload["strategyIncubator"], trade_date)
        print(
            f"[apply-review] Merged strategyIncubator for {trade_date} "
            f"(total={inc_doc['stats']['total']}, pass={inc_doc['stats']['pass']})"
        )
    explicit_arena_mode = str(payload.get("arenaMode") or "").strip().lower()
    if not has_core_review:
        catchup = None
        try:
            catchup = _load_health_watchdog().get_watermark_catchup_needs()
        except Exception as exc:
            print(f"[apply-review] WARN watermark catchup probe failed: {exc}", file=sys.stderr)
        if catchup and (catchup.get("marketBehind") or catchup.get("marketPreCloseIntraday")):
            print(
                f"[apply-review] Addon-only payload detected stale/pre-close market data "
                f"(mkt={catchup.get('marketLatest883421')}, sectors={catchup.get('sectorsDate')}, "
                f"target={catchup.get('latestClosedCn')}, preClose={catchup.get('marketPreCloseIntraday')}) -> running sync_market_data()"
            )
            try:
                sync_market_data()
            except Exception as exc:
                print(f"[apply-review] WARN addon-only sync_market_data failed: {exc}", file=sys.stderr)
        effective_arena_mode = _resolve_review_arena_mode(explicit_arena_mode, catchup)
        if effective_arena_mode:
            cn_cur = catchup.get("cnLastSettled", "") if catchup else ""
            cn_tgt = catchup.get("latestClosedCn", "") if catchup else ""
            fut_cur = catchup.get("futLastSettled", "") if catchup else ""
            fut_tgt = catchup.get("expectedClosedFut", "") if catchup else ""
            print(
                f"[apply-review] Addon-only payload catching up Arena "
                f"(mode={effective_arena_mode}, cn={cn_cur}->{cn_tgt}, fut={fut_cur}->{fut_tgt})"
            )
            try:
                sync_arena_data(fetch_futures=True, mode=effective_arena_mode)
            except Exception as exc:
                print(f"[apply-review] WARN addon-only forward step arena (mode={effective_arena_mode}) failed: {exc}", file=sys.stderr)
        return

    if payload.get("marketPatch"):
        _merge_market_patch(payload["marketPatch"])
    if payload.get("sectorsPatch"):
        _merge_sectors_patch(payload["sectorsPatch"])
    catchup = None
    try:
        catchup = _load_health_watchdog().get_watermark_catchup_needs()
    except Exception as exc:
        print(f"[apply-review] WARN watermark catchup probe failed: {exc}", file=sys.stderr)
    if (
        catchup
        and not payload.get("marketPatch")
        and not payload.get("sectorsPatch")
        and (catchup.get("marketBehind") or catchup.get("marketPreCloseIntraday"))
    ):
        print(
            f"[apply-review] Core review detected stale/pre-close market data "
            f"(mkt={catchup.get('marketLatest883421')}, sectors={catchup.get('sectorsDate')}, "
            f"target={catchup.get('latestClosedCn')}, preClose={catchup.get('marketPreCloseIntraday')}) -> running sync_market_data()"
        )
        try:
            sync_market_data()
        except Exception as exc:
            print(f"[apply-review] WARN core review sync_market_data failed: {exc}", file=sys.stderr)
    effective_arena_mode = _resolve_review_arena_mode(explicit_arena_mode, catchup)
    if effective_arena_mode:
        if effective_arena_mode != explicit_arena_mode:
            cn_cur = catchup.get("cnLastSettled", "") if catchup else ""
            cn_tgt = catchup.get("latestClosedCn", "") if catchup else ""
            fut_cur = catchup.get("futLastSettled", "") if catchup else ""
            fut_tgt = catchup.get("expectedClosedFut", "") if catchup else ""
            print(
                f"[apply-review] Upgraded Arena catch-up mode {explicit_arena_mode or '(none)'} -> {effective_arena_mode} "
                f"(cn={cn_cur}->{cn_tgt}, fut={fut_cur}->{fut_tgt})"
            )
        try:
            sync_arena_data(fetch_futures=True, mode=effective_arena_mode)
        except Exception as exc:
            print(f"[apply-review] WARN forward step arena (mode={effective_arena_mode}) failed: {exc}", file=sys.stderr)
    elif payload.get("marketPatch") or payload.get("sectorsPatch"):
        try:
            sync_arena_data(fetch_futures=False, mode="cn")
        except Exception as exc:
            print(f"[apply-review] WARN refresh arena after patch failed: {exc}", file=sys.stderr)
    if payload.get("arenaDecisions"):
        _apply_arena_decisions(payload["arenaDecisions"])

    has_review_or_portal = any(
        k in payload
        for k in (
            "eveningReview",
            "subagentOpinions",
            "portalBrief",
            "portalPatch",
            "videoDigest",
            "auditRow",
            "syncLogs",
        )
    )
    if not has_review_or_portal:
        print(
            f"[apply-review] Arena/patch-only payload for {trade_date}; "
            "preserving existing reviews_bundle & portal_bundle tradeDate (zero split-brain)."
        )
        return

    rb = json.loads(REVIEWS_JSON.read_text(encoding="utf-8"))
    mkt_date = _latest_market_trade_date(MARKET_JSON)
    effective_review_date = min(trade_date, mkt_date) if mkt_date else trade_date

    if "eveningReview" in payload:
        # Put newest first
        new_er = {trade_date: payload["eveningReview"]}
        for k, v in rb.get("eveningReviews", {}).items():
            if k != trade_date:
                new_er[k] = v
        rb["eveningReviews"] = new_er

    if "subagentOpinions" in payload:
        if mkt_date and trade_date > mkt_date:
            print(
                f"[apply-review] Clamping subagentOpinions key {trade_date} -> {effective_review_date} "
                f"(market 883421 latest={mkt_date})"
            )
        rb.setdefault("subagentOpinions", {})[effective_review_date] = payload["subagentOpinions"]

    if "auditRow" in payload and payload["auditRow"]:
        existing_ledger = [r for r in rb.get("auditLedger", []) if r.get("date") != payload["auditRow"].get("date")]
        rb["auditLedger"] = [payload["auditRow"]] + existing_ledger

    if "syncLogs" in payload and payload["syncLogs"]:
        rb["lastSyncLogs"] = payload["syncLogs"]

    # Update milestoneDates quick-jump pills (keep top 5) without clobbering existing label on portal-only runs
    existing_dates = {m.get("date") for m in rb.get("milestoneDates", [])}
    if payload.get("pillLabel") or effective_review_date not in existing_dates or "eveningReview" in payload or "subagentOpinions" in payload:
        label = payload.get("pillLabel") or f"{effective_review_date[5:]} 最新复盘"
        milestones = [m for m in rb.get("milestoneDates", []) if m.get("date") != effective_review_date]
        for m in milestones:
            if "今日收盘" in m.get("label", ""):
                m["label"] = m["label"].replace("今日收盘", "收盘复盘")
        rb["milestoneDates"] = sorted(
            [{"date": effective_review_date, "label": label}] + milestones,
            key=lambda x: str(x.get("date") or ""),
            reverse=True,
        )[:5]
    rb["updatedAt"] = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")

    REVIEWS_JSON.write_text(json.dumps(rb, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
    print(f"[apply-review] Merged review for {effective_review_date} into {REVIEWS_JSON}")
    _merge_video_digest(trade_date, payload, rb)
    _merge_portal_brief(effective_review_date, payload.get("portalBrief") or payload.get("portalPatch"), rb)
    if "eveningReview" in payload and SECTORS_JSON.exists():
        try:
            align_sectors_with_review()
        except Exception as exc:
            print(f"[apply-review] WARN align_sectors_with_review failed: {exc}", file=sys.stderr)


def build_portal_snapshot(
    market_obj: dict,
    reviews_obj: dict,
    sectors_obj: dict,
    arena_obj: dict,
    portal_obj: dict,
    videos_obj: dict = None,
    uzi_meta: dict = None,
    weekly_audit_meta: dict = None,
    incubator_meta: dict = None,
) -> dict:
    """编译根目录 index.html PWA 所需的轻量中枢快照（约 20KB，离线秒开 + 在线热刷新）。"""
    index_order = [
        ("883421", "同花顺全A(沪深)"),
        ("883957", "同花顺全A(沪深京)"),
        ("sh000001", "上证指数"),
        ("sz399635", "创业板等权"),
        ("sh000681", "科创价格"),
        ("comm_fut", "商品十指 COMM-10"),
        ("sh000979", "中证商品"),
    ]
    indices_map = market_obj.get("indices") or {}
    indices_out = []
    replay_real = {}
    for code, fallback_name in index_order:
        info = indices_map.get(code) or {}
        bars = info.get("bars") or []
        if not bars:
            continue
        last = bars[-1]
        prev = bars[-2] if len(bars) >= 2 else last
        close = float(last[4])
        prev_close = float(prev[4])
        chg_pct = round((close / prev_close - 1.0) * 100.0, 2) if prev_close else 0.0
        indices_out.append({
            "code": code,
            "name": info.get("name") or fallback_name,
            "date": last[0],
            "close": round(close, 2),
            "prevClose": round(prev_close, 2),
            "chgPct": chg_pct,
        })
        if code in ("883421", "comm_fut"):
            replay_real[code] = [[b[0], b[1], b[2], b[3], b[4]] for b in bars[-90:]]

    date_candidates = [
        d for d in (
            (indices_out[0]["date"] if indices_out else ""),
            sectors_obj.get("tradeDate") or "",
            portal_obj.get("tradeDate") or "",
            arena_obj.get("tradeDate") or "",
        )
        if isinstance(d, str) and re.match(r"^\d{4}-\d{2}-\d{2}$", d)
    ]
    trade_date = max(date_candidates) if date_candidates else ""

    sub_opinions = reviews_obj.get("subagentOpinions") or {}
    op_date = trade_date if trade_date in sub_opinions else (sorted(sub_opinions.keys())[-1] if sub_opinions else "")
    op_a = (sub_opinions.get(op_date) or {}).get("883421") or {}

    er_all = reviews_obj.get("eveningReviews") or {}
    er_date = trade_date if trade_date in er_all else (sorted(er_all.keys())[-1] if er_all else "")
    er_item = er_all.get(er_date) or {}

    priority_sectors = []
    for sec in sectors_obj.get("sectors") or []:
        if sec.get("cellNo") in (6, 5, 9):
            pl = sec.get("pLine") or {}
            priority_sectors.append({
                "code": sec.get("code"),
                "name": sec.get("name"),
                "cellNo": sec.get("cellNo"),
                "cellLabel": sec.get("cellLabel"),
                "chgPct": sec.get("chgPct"),
                "close": sec.get("close"),
                "distPct": pl.get("distPct"),
                "exited": bool(pl.get("exited")),
            })
    cell_rank = {6: 0, 5: 1, 9: 2}
    priority_sectors.sort(key=lambda x: (cell_rank.get(x.get("cellNo"), 9), -(float(x.get("chgPct") or 0))))

    sig_rank = {"B1": 0, "B2": 1, "PRE_B": 2, "S": 3}
    top_stocks = []
    for stk in sectors_obj.get("stockPool") or []:
        top_stocks.append({
            "code": stk.get("code"),
            "name": (stk.get("name") or "").replace(" ", ""),
            "sectorName": stk.get("sectorName"),
            "boardLabel": stk.get("boardLabel"),
            "signal": stk.get("signal"),
            "signalLabel": stk.get("signalLabel"),
            "close": stk.get("close"),
            "chgPct": stk.get("chgPct"),
            "stopPrice": stk.get("stopPrice"),
            "stopPct": stk.get("stopPct"),
            "spaceRR": stk.get("spaceRR"),
        })
    top_stocks.sort(key=lambda x: (sig_rank.get(x.get("signal"), 9), -(float(x.get("chgPct") or 0))))

    def _compact_players(plist):
        out_p = []
        for p in sorted(plist or [], key=lambda item: int(item.get("rank") or 99)):
            out_p.append({
                "id": p.get("id"),
                "shortName": p.get("shortName") or p.get("name"),
                "name": p.get("name"),
                "color": p.get("color"),
                "rank": p.get("rank"),
                "totalReturnPct": p.get("totalReturnPct"),
                "dayChangePct": p.get("dayChangePct"),
                "maxDrawdownPct": p.get("maxDrawdownPct"),
                "positionCount": p.get("positionCount"),
                "exposurePct": p.get("exposurePct"),
                "winRatePct": p.get("winRatePct"),
                "note": p.get("note"),
            })
        return out_p

    arena_mkts = arena_obj.get("markets") or {}
    v_obj = videos_obj if isinstance(videos_obj, dict) else {}
    v_eps = list(v_obj.get("episodes") or [])
    def _compact_video(ep):
        return {
            "id": ep.get("id"),
            "series": ep.get("series"),
            "seriesLabel": ep.get("seriesLabel"),
            "date": ep.get("date"),
            "bvid": ep.get("bvid"),
            "title": ep.get("title"),
            "duration": ep.get("duration"),
            "url": ep.get("url"),
            "summary": ep.get("summary"),
            "takeaways": list(ep.get("takeaways") or [])[:3],
        }
    latest_daily = [_compact_video(e) for e in v_eps if e.get("series") == "daily"][:4]
    featured_courses = []
    for sk in ("sys1", "sys2", "sys3", "train"):
        matches = [e for e in v_eps if e.get("series") == sk]
        if matches:
            featured_courses.append(_compact_video(matches[-1]))

    ts_candidates = [
        str(t).strip()
        for t in (
            market_obj.get("updatedAt"),
            sectors_obj.get("updatedAt"),
            arena_obj.get("updatedAt"),
            portal_obj.get("updatedAt"),
            reviews_obj.get("updatedAt"),
            ((portal_obj.get("hourlyPulse") or {}).get("updatedAt") if isinstance(portal_obj, dict) else ""),
        )
        if isinstance(t, str) and len(str(t).strip()) >= 16
    ]
    latest_updated_at = max(ts_candidates) if ts_candidates else ""

    return {
        "version": "1.0",
        "tradeDate": trade_date,
        "updatedAt": latest_updated_at,
        "syncSchedule": "工作日每小时自动更新（行情 + 90 行业划线 + 个股信号 + 虚拟盘）",
        "portal": portal_obj,
        "indices": indices_out,
        "futuresSnap": market_obj.get("futuresSnap") or [],
        "replayReal": replay_real,
        "gate": {
            "date": op_date,
            "consensus": op_a.get("consensus") or "",
            "sys1": op_a.get("sys1") or {},
            "sys2": op_a.get("sys2") or {},
            "sys3": op_a.get("sys3") or {},
            "lastSyncLogs": (reviews_obj.get("lastSyncLogs") or [])[:6],
            "latestReview": {
                "date": er_date,
                "status": er_item.get("status") or "",
                "title": er_item.get("title") or ((er_item.get("fallbackRef") or {}).get("title") or ""),
                "bvid": er_item.get("bvid") or ((er_item.get("fallbackRef") or {}).get("bvid") or ""),
            },
        },
        "sectors": {
            "tradeDate": sectors_obj.get("tradeDate") or "",
            "summary": sectors_obj.get("summary") or {},
            "prioritySectors": priority_sectors[:16],
            "topStocks": top_stocks[:20],
        },
        "arena": {
            "tradeDate": arena_obj.get("tradeDate") or "",
            "initialCapital": arena_obj.get("initialCapital") or 200000,
            "seasonId": arena_obj.get("seasonId") or "",
            "lastAiDecisionDate": arena_obj.get("lastAiDecisionDate") or "",
            "aiDecisionSummary": arena_obj.get("aiDecisionSummary") or "",
            "cn": _compact_players((arena_mkts.get("cn") or {}).get("players")),
            "futures": _compact_players((arena_mkts.get("futures") or {}).get("players")),
        },
        "videoDigests": {
            "totalCount": v_obj.get("totalCount") or len(v_eps),
            "updatedAt": v_obj.get("updatedAt") or "",
            "seriesOverview": v_obj.get("seriesOverview") or [],
            "latestDaily": latest_daily,
            "featuredCourses": featured_courses,
        },
        "uzi": uzi_meta or {},
        "weeklyAudit": weekly_audit_meta or {},
        "incubator": incubator_meta or {},
    }


V2_LEGACY_REDIRECT_SPECS = [
    ("genggui.html", "耿鬼观测台 · 烛台簿", "./index.html", "/today", True),
    ("observatory/index.html", "观测台 · 烛台簿", "../index.html", "/today", True),
    ("uzi.html", "UZI排雷 · 烛台簿", "./index.html", "/radar?layer=uzi", False),
    ("incubator.html", "赛场孵化 · 烛台簿", "./index.html", "/arena?tab=incubator", False),
    ("ashare.html", "A股工作台 · 烛台簿", "./index.html", "/workbench/ashare", False),
    ("futures.html", "期货工作台 · 烛台簿", "./index.html", "/workbench/futures", False),
    ("futures_replay_trader.html", "期货复盘 · 烛台簿", "./index.html", "/workbench/futures", False),
    ("trendline_algorithms.html", "趋势线算法 · 烛台簿", "./index.html", "/library?tab=algorithms", False),
]


def _render_v2_redirect_html(title: str, target_base: str, default_route: str, with_genggui_map: bool) -> str:
    hash_map_json = (
        '{"#sectors":"/radar","#uzi":"/radar?layer=uzi","#arena":"/arena","#skills":"/library?tab=rules","#videos":"/library?tab=videos"}'
        if with_genggui_map
        else "{}"
    )
    fallback_href = f"{target_base}#{default_route}"
    html = (
        '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">'
        f'<meta http-equiv="refresh" content="0;url={fallback_href}">'
        f"<title>{title}</title>"
        f"<script>(function(){{var m={hash_map_json};var h=location.hash||'';"
        f"var r=m[h]||(h.indexOf('#/')===0?h.slice(1):'{default_route}');"
        "var q=location.search?location.search.slice(1):'';"
        "if(q)r+=(r.indexOf('?')>=0?'&':'?')+q;"
        f"location.replace('{target_base}#'+r);}})();</script></head>"
        f'<body><a href="{fallback_href}">进入烛台簿 v2.0</a></body></html>'
    )
    raw_len = len(html.encode("utf-8"))
    assert raw_len < 1024, f"Redirect shell exceeds 1 KB: {raw_len} bytes"
    return html


def _write_v2_redirect_shells():
    """写出 < 1 KB 的向下兼容跳转壳与根启动壳，彻底停止生成 1.47 MB 内联 JSON 巨石 HTML。"""
    for rel_path, title, target_base, default_route, with_map in V2_LEGACY_REDIRECT_SPECS:
        out_p = REPO_ROOT / rel_path
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(
            _render_v2_redirect_html(title, target_base, default_route, with_map),
            encoding="utf-8",
            newline="\n",
        )

    root_launcher = (
        '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">'
        '<meta name="apple-mobile-web-app-capable" content="yes">'
        '<title>烛台簿 · Candle Ledger v2.0</title>'
        '<link rel="icon" type="image/svg+xml" href="./assets/favicon.svg">'
        '<link rel="manifest" href="./manifest.webmanifest">'
        '<link rel="apple-touch-icon" sizes="180x180" href="./assets/pwa/ledger-apple-touch-icon.png">'
        '<link rel="apple-touch-icon" sizes="167x167" href="./assets/pwa/ledger-icon-167.png">'
        '<script>location.replace("./dist/index.html"+(location.search||"")+(location.hash||"#/today"));</script>'
        '</head><body><a href="./dist/index.html#/today">进入烛台簿 v2.0</a></body></html>'
    )
    assert len(root_launcher.encode("utf-8")) < 1024
    OUT_INDEX_HTML.write_text(root_launcher, encoding="utf-8", newline="\n")

    replay_launcher = (
        '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">'
        '<meta name="apple-mobile-web-app-capable" content="yes">'
        '<title>烛台回放终端 · Candle Replay Pro</title>'
        '<link rel="icon" type="image/svg+xml" href="./assets/favicon.svg">'
        '<script>location.replace("./dist/replay.html"+(location.search||"")+(location.hash||""));</script>'
        '</head><body><a href="./dist/replay.html">进入烛台回放终端 (Candle Replay Pro)</a></body></html>'
    )
    assert len(replay_launcher.encode("utf-8")) < 1024
    (REPO_ROOT / "replay.html").write_text(replay_launcher, encoding="utf-8", newline="\n")


def _load_skill_autobrain():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import skill_autobrain
    return skill_autobrain


def sync_autobrain(allow_network: bool = True, force: bool = False):
    try:
        sb = _load_skill_autobrain()
        sb.ensure_fresh_brain(allow_network=allow_network, force=force)
    except Exception as exc:
        print(f"[autobrain] WARN ensure_fresh_brain failed: {exc}", file=sys.stderr)


def build_pages():
    """v2.0 数据流构建器：严格遵循 PIPELINE_ORDER (step_arena_forward -> weekly_audit -> skill_autobrain)，再导出分片索引与 portal_snapshot.json。"""
    weekly_audit_doc = {}
    weekly_audit_meta = {}
    try:
        wa = _load_weekly_audit()
        weekly_audit_doc = wa.load_or_build_audit_doc(preserve_llm=True)
        wa_text = json.dumps(weekly_audit_doc, ensure_ascii=False, indent=2)
        _assert_no_secrets(wa_text, "weekly_audit.json")
        WEEKLY_AUDIT_JSON.write_text(wa_text + "\n", encoding="utf-8", newline="\n")
        weekly_audit_meta = wa.build_weekly_audit_portal_meta(weekly_audit_doc)
    except Exception as exc:
        print(f"[build] WARN sync weekly_audit skipped: {exc}", file=sys.stderr)

    sync_autobrain(allow_network=False, force=False)
    market_raw = MARKET_JSON.read_text(encoding="utf-8").strip()
    reviews_raw = REVIEWS_JSON.read_text(encoding="utf-8").strip()
    if SECTORS_JSON.exists():
        sectors_raw = SECTORS_JSON.read_text(encoding="utf-8").strip()
        try:
            _load_sectors_scanner().export_sectors_sharded_assets(json.loads(sectors_raw), SECTORS_JSON.parent)
        except Exception as exc:
            print(f"[build] WARN export sectors shards skipped: {exc}", file=sys.stderr)
    else:
        sectors_raw = json.dumps(
            {"tradeDate": "", "sectors": [], "sectorBars": {}, "stockPool": [], "stockBars": {}, "summary": {}},
            ensure_ascii=False,
        )
    if ARENA_JSON.exists():
        arena_raw = ARENA_JSON.read_text(encoding="utf-8").strip()
    else:
        arena_raw = json.dumps({"version": "1.0", "markets": {"cn": {"players": []}, "futures": {"players": []}}}, ensure_ascii=False)
    if PORTAL_JSON.exists():
        portal_raw = PORTAL_JSON.read_text(encoding="utf-8").strip()
    else:
        portal_raw = json.dumps({"version": "1.0", "managedBy": "Gemini Web Task (Carbon)"}, ensure_ascii=False)
    if VIDEOS_DIGEST_JSON.exists():
        videos_raw = VIDEOS_DIGEST_JSON.read_text(encoding="utf-8").strip()
    else:
        videos_raw = json.dumps({"version": "1.0", "totalCount": 0, "seriesOverview": [], "episodes": []}, ensure_ascii=False)

    _assert_no_secrets(market_raw, "market_bundle.json")
    _assert_no_secrets(reviews_raw, "reviews_bundle.json")
    _assert_no_secrets(sectors_raw, "sectors_bundle.json")
    _assert_no_secrets(arena_raw, "arena_bundle.json")
    _assert_no_secrets(portal_raw, "portal_bundle.json")
    _assert_no_secrets(videos_raw, "videos_digest.json")

    uzi_doc = {}
    uzi_shadow = {}
    uzi_meta = {}
    try:
        us = _load_uzi_selector()
        sectors_obj_loaded = json.loads(sectors_raw)
        reviews_obj_loaded = json.loads(reviews_raw)
        portal_obj_loaded = json.loads(portal_raw)
        uzi_doc = us.sync_pending_selection(sectors_obj_loaded, reviews_obj_loaded, portal_obj_loaded)
        us.export_all_shards(sectors_obj_loaded, reviews_obj_loaded, portal_obj_loaded)
        uzi_shadow = us.load_shadow_summary()
        uzi_meta = us.build_uzi_portal_meta(uzi_doc, uzi_shadow)
    except Exception as exc:
        print(f"[build] WARN sync UZI overlay skipped: {exc}", file=sys.stderr)

    uzi_compact = json.dumps(uzi_doc, ensure_ascii=False, separators=(",", ":"))
    shadow_compact = json.dumps(uzi_shadow, ensure_ascii=False, separators=(",", ":"))
    _assert_no_secrets(uzi_compact, "uzi_overlay.json")
    _assert_no_secrets(shadow_compact, "uzi_shadow_log.csv")

    incubator_doc = {}
    incubator_meta = {}
    try:
        inc = _load_incubator_store()
        incubator_doc = inc.ensure_incubator_file()
        incubator_meta = inc.build_incubator_portal_meta(incubator_doc)
    except Exception as exc:
        print(f"[build] WARN sync strategy_incubator skipped: {exc}", file=sys.stderr)

    snap_obj = build_portal_snapshot(
        json.loads(market_raw),
        json.loads(reviews_raw),
        json.loads(sectors_raw),
        json.loads(arena_raw),
        json.loads(portal_raw),
        json.loads(videos_raw),
        uzi_meta=uzi_meta,
        weekly_audit_meta=weekly_audit_meta,
        incubator_meta=incubator_meta,
    )
    snap_compact = json.dumps(snap_obj, ensure_ascii=False, separators=(",", ":"))
    _assert_no_secrets(snap_compact, "portal_snapshot")
    PORTAL_SNAPSHOT_JSON.write_text(snap_compact, encoding="utf-8", newline="\n")

    _write_v2_redirect_shells()
    snap_bytes = PORTAL_SNAPSHOT_JSON.stat().st_size
    genggui_bytes = OUT_ROOT_HTML.stat().st_size
    print(f"[build] Synced portal_snapshot.json ({snap_bytes} bytes) & v2 <1KB redirect shells (genggui.html={genggui_bytes} bytes)")


def main():
    ap = argparse.ArgumentParser(description="耿鬼趋势观测台每日同步与静态构建工具")
    ap.add_argument("--sync-market", action="store_true", help="同步五指数与商品期货最新收盘日K线")
    ap.add_argument("--sync-sectors", action="store_true", help="扫描同花顺全二级行业划线与强势板块成分股 B/S 信号")
    ap.add_argument("--sync-arena", action="store_true", help="按最新真实已收盘时段前瞻推进多 Skill 虚拟盘对决数据")
    ap.add_argument("--arena-mode", choices=["auto", "cn", "futures", "futures_day_pre", "futures_night_pre"], default="auto", help="前瞻推进市场模式")
    ap.add_argument("--align-sectors", action="store_true", help="将已有行业数据包与最新晚间视频点名板块重新对齐")
    ap.add_argument("--extract-sectors-patch", metavar="OUT_JSON", help="导出同花顺二级行业与个股信号轻量兜底补丁 JSON")
    ap.add_argument("--check-bili", action="store_true", help="检查趋势耿鬼最新 B 站投稿并提取关键帧")
    ap.add_argument("--watch-bvid", metavar="BVID", help="直接对指定 BVID 提取 4800x2700 分镜关键帧、热评与弹幕")
    ap.add_argument("--bili-out", default="/tmp/genggui_bili_check", help="B 站视频分镜与摘要输出目录")
    ap.add_argument("--no-watch", action="store_true", help="仅列出投稿列表，不下载最新视频分镜")
    ap.add_argument("--apply-review", metavar="JSON_PATH", help="合并当日视频观点与三系统评估 JSON")
    ap.add_argument("--apply-uzi", metavar="JSON_PATH", help="单独合并临界 B 点 UZI 排雷缩圈 JSON")
    ap.add_argument("--extract-market-patch", metavar="OUT_JSON", help="导出最新 3 根日K与期货快照的轻量兜底补丁 JSON")
    ap.add_argument("--sync-autobrain", action="store_true", help="运行确定性三系统自动大脑补齐最新判词、简报、B站索引与赛场批注")
    ap.add_argument("--force-autobrain", action="store_true", help="强制刷新当日 AutoBrain 全部文案与判词")
    ap.add_argument("--build", action="store_true", help="编译生成 genggui.html、observatory/index.html、uzi.html 与 index.html")
    args = ap.parse_args()

    if args.sync_market:
        sync_market_data._skip_auto_sectors = bool(args.sync_sectors)
        sync_market_data()
    if args.sync_sectors:
        sync_sectors_data()
    if args.sync_arena:
        sync_arena_data(fetch_futures=True, mode=args.arena_mode)
    if args.align_sectors:
        align_sectors_with_review()
    if args.extract_sectors_patch:
        extract_sectors_patch(args.extract_sectors_patch)
    if args.extract_market_patch:
        extract_market_patch(args.extract_market_patch)
    if args.check_bili:
        check_bilibili_latest(args.bili_out, watch_latest=not args.no_watch)
    if args.watch_bvid:
        sys.path.insert(0, str(SCRIPT_DIR))
        import bili_agent_toolkit as bat
        out_p = pathlib.Path(args.bili_out) / args.watch_bvid
        meta = bat.watch_video_headless(args.watch_bvid, str(out_p), max_keyframes=12, user_agent=GOOGLE_AGENT_UA)
        print(f"[watch-bvid] Extracted keyframes & comments for {args.watch_bvid} -> {out_p}")
    if args.apply_review:
        apply_daily_review(args.apply_review)
    if args.apply_uzi:
        apply_uzi_overlay_file(args.apply_uzi)
    if args.sync_autobrain or args.force_autobrain:
        sync_autobrain(allow_network=True, force=bool(args.force_autobrain))
    if args.build:
        build_pages()
    if not (args.sync_market or args.sync_sectors or args.sync_arena or args.align_sectors or args.extract_market_patch or args.extract_sectors_patch or args.check_bili or args.watch_bvid or args.apply_review or args.apply_uzi or args.sync_autobrain or args.force_autobrain or args.build):
        ap.print_help()


if __name__ == "__main__":
    main()
