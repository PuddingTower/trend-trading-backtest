#!/usr/bin/env python3
"""
提炼 Skill 确定性自动大脑 (skill_autobrain.py)
================================================
当外部云端 Gemini Web 任务断联或停摆时，严格依据已提炼的
@genggui-trend-trading v2.0（1.0 / 2.0 / 3.0 Avalon）及 M3/M4/M5 规则，
自动生成与最新行情 tradeDate 100% 对齐的：
  1. B 站 UP 主「趋势耿鬼」新投稿防污染自动入库（videos_digest + eveningReviews 元数据索引）；
  2. 七大核心指数三系统确定性判词（subagentOpinions）；
  3. 首页中枢简报与买前核对单（portal_bundle.json）；
  4. 多 Skill 赛场选手过期批注刷新（含盘中实时触发/破损告警）。
零 AI 套话、零口算幻觉、零密钥依赖。
"""

from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import math
import pathlib
import re
import sys
from typing import Any, Dict, List, Optional

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
OBS_DIR = SCRIPT_DIR.parent
DATA_DIR = OBS_DIR / "data"

MARKET_JSON = DATA_DIR / "market_bundle.json"
REVIEWS_JSON = DATA_DIR / "reviews_bundle.json"
SECTORS_JSON = DATA_DIR / "sectors_bundle.json"
ARENA_JSON = DATA_DIR / "arena_bundle.json"
ARENA_STATE_JSON = DATA_DIR / "arena_state.json"
ARENA_ETF_JSON = DATA_DIR / "arena_etf_bars.json"
PORTAL_JSON = DATA_DIR / "portal_bundle.json"
VIDEOS_DIGEST_JSON = DATA_DIR / "videos_digest.json"
GEMINI_BRIEF_JSON = DATA_DIR / "gemini_task_brief.json"
PAGES_BASE_URL = "https://puddingtower.github.io/trend-trading-backtest"

sys.path.insert(0, str(SCRIPT_DIR))
import sectors_scanner as ss
import trading_calendar as tc

INDEX_META = [
    ("883421", "同花顺全A(沪深)"),
    ("883957", "同花顺全A(沪深京)"),
    ("sh000001", "上证指数"),
    ("sz399635", "创业板等权"),
    ("sh000681", "科创价格"),
    ("comm_fut", "商品十指 COMM-10"),
    ("sh000979", "中证商品"),
]

GENGGUI_UID = "3546761960360178"
STALE_NOTE_MARKERS = ("下周一", "周五夜盘", "本周一", "上周")


def _read_json(path: pathlib.Path, default: Any = None) -> Any:
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _write_json(path: pathlib.Path, obj: Any, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if compact:
        txt = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    else:
        txt = json.dumps(obj, ensure_ascii=False, indent=2) + "\n"
    path.write_text(txt, encoding="utf-8", newline="\n")


def _extract_date_from_title(title: str, pub_time_bj: str) -> str:
    m = re.search(r"(2[4-9])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])", title or "")
    if m:
        return f"20{m.group(1)}-{m.group(2)}-{m.group(3)}"
    if pub_time_bj and len(pub_time_bj) >= 10:
        return pub_time_bj[:10]
    return tc.now_bj().date().isoformat()


def _is_placeholder_episode(ep: Dict[str, Any]) -> bool:
    s = str(ep.get("summary") or "").strip()
    return (not s) or ("自动巡检入库" in s) or ("待深度逐帧精读" in s)


def _is_primary_daily_review_title(title: str) -> bool:
    t = str(title or "")
    return any(k in t for k in ("复盘", "实盘", "周评"))


def _classify_bili_title(title: str) -> str:
    t = str(title or "")
    if any(k in t for k in ("停更", "刷圈", "闲聊", "Vlog", "公告")):
        return "other"
    if any(k in t for k in ("每日训练", "匿名大赛", "测试赛", "盲训")):
        return "train"
    if any(k in t for k in ("复盘", "实盘", "周评", "盘面")):
        return "daily"
    return "daily"


def auto_sync_bilibili_reviews(
    reviews_obj: Dict[str, Any],
    videos_obj: Dict[str, Any],
    allow_network: bool = True,
) -> Dict[str, Any]:
    """轻量巡检 B 站 UP 主「趋势耿鬼」新投稿并按防污染口径补齐元数据索引。"""
    result = {"checked": False, "addedVideos": 0, "addedReviews": 0, "latestBvid": ""}
    if not allow_network:
        return result
    try:
        import daily_update as du
        tmp_dir = OBS_DIR / "logs" / "bili_auto_check"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        res = du.check_bilibili_latest(str(tmp_dir), watch_latest=False)
        videos = res.get("videos") or []
    except Exception as exc:
        print(f"[autobrain] WARN Bilibili auto-check failed: {exc}", file=sys.stderr)
        return result

    result["checked"] = True
    if not videos:
        return result

    result["latestBvid"] = str(videos[0].get("bvid") or "")
    eps = list(videos_obj.get("episodes") or [])
    existing_bvids = {str(e.get("bvid") or "").strip() for e in eps if e.get("bvid")}
    er_map = reviews_obj.setdefault("eveningReviews", {})

    for v in videos[:8]:
        bvid = str(v.get("bvid") or "").strip()
        if not bvid:
            continue
        title = html.unescape(str(v.get("title") or "").strip())
        pub_bj = str(v.get("pub_time_bj") or "")
        duration = str(v.get("duration") or "")
        vid_date = _extract_date_from_title(title, pub_bj)
        kind = _classify_bili_title(title)

        if bvid not in existing_bvids and kind in ("daily", "train"):
            series_lbl = "每日复盘" if kind == "daily" else "每日训练"
            norm_ep = {
                "id": f"{kind}_{vid_date}_{bvid}",
                "series": kind,
                "seriesLabel": series_lbl,
                "epNo": 0,
                "date": vid_date,
                "bvid": bvid,
                "title": title,
                "duration": duration,
                "url": f"https://www.bilibili.com/video/{bvid}",
                "summary": f"自动巡检入库（发布时间 {pub_bj or vid_date}，时长 {duration or '--'}）；待深度逐帧精读补全板书细节。",
                "takeaways": [f"标题：{title}", f"发布时间：{pub_bj or vid_date}", "状态：已自动索引防遗漏，点击原视频可直看。"],
                "boardEvidence": [],
                "pitfalls": [],
            }
            eps.append(norm_ep)
            existing_bvids.add(bvid)
            result["addedVideos"] += 1

        if kind == "daily":
            prev_er = er_map.get(vid_date)
            # 若已有人工/深度精读 aligned 且含完整 gengguiView，绝不覆盖
            has_deep = (
                isinstance(prev_er, dict)
                and prev_er.get("status") == "aligned"
                and isinstance(prev_er.get("gengguiView"), dict)
                and bool(prev_er["gengguiView"].get("regime"))
            )
            prev_is_primary = isinstance(prev_er, dict) and _is_primary_daily_review_title(prev_er.get("title", ""))
            cur_is_primary = _is_primary_daily_review_title(title)
            should_set_er = (
                not has_deep
                and (
                    not isinstance(prev_er, dict)
                    or (cur_is_primary and not prev_is_primary)
                    or (cur_is_primary == prev_is_primary and prev_er.get("bvid") != bvid)
                )
            )
            if should_set_er:
                er_map[vid_date] = {
                    "status": "indexed",
                    "bvid": bvid,
                    "title": title,
                    "duration": duration,
                    "pubTimeBj": pub_bj,
                    "gengguiView": {
                        "regime": f"已检测到 {vid_date} 新复盘视频《{title}》({duration})，元数据已入库；待晚间深度精读补充具体点位观点。",
                        "positionCap": "暂按当前确定性大盘阀门执行",
                        "keyPoints": "未完成逐帧精读前，绝不凭标题臆测视频观点，仅执行已校验的量化规则。",
                        "crossMarket": "",
                    },
                    "diffNote": "Skill AutoBrain 自动巡检补录索引（防停更漏记）。",
                }
                result["addedReviews"] += 1

    # Re-sort eveningReviews newest first
    reviews_obj["eveningReviews"] = {k: er_map[k] for k in sorted(er_map.keys(), reverse=True)}

    if result["addedVideos"] > 0:
        daily_eps = sorted(
            [e for e in eps if e.get("series") == "daily"],
            key=lambda x: (str(x.get("date") or ""), 1 if _is_primary_daily_review_title(str(x.get("title") or "")) else 0),
            reverse=True,
        )
        other_eps = [e for e in eps if e.get("series") != "daily"]
        all_eps = daily_eps + other_eps
        counts: Dict[str, int] = {}
        for ep in all_eps:
            sk = str(ep.get("series") or "")
            counts[sk] = counts.get(sk, 0) + 1
        for ov in videos_obj.get("seriesOverview") or []:
            ov["count"] = counts.get(str(ov.get("key") or ""), 0)
        videos_obj["episodes"] = all_eps
        videos_obj["totalCount"] = len(all_eps)
        videos_obj["updatedAt"] = tc.now_bj_iso()

    return result


def _eval_index_geometry(bars: List[List[Any]]) -> Dict[str, Any]:
    closes = [float(b[4]) for b in bars]
    highs = [float(b[2]) for b in bars]
    lows = [float(b[3]) for b in bars]
    vols = [float(b[5]) for b in bars]
    c_now = closes[-1]
    c_prev = closes[-2] if len(closes) >= 2 else c_now
    chg_pct = ((c_now / c_prev) - 1.0) * 100.0 if c_prev > 0 else 0.0
    ma5 = ss._sma(closes, 5) or c_now
    ma20 = ss._sma(closes, 20) or c_now
    ma60 = ss._sma(closes, 60) or ss._sma(closes, min(len(closes), 40)) or c_now
    prior20 = bars[-21:-1] if len(bars) >= 21 else bars[:-1]
    hi20 = max(float(b[2]) for b in prior20) if prior20 else highs[-1]
    lo20 = min(float(b[3]) for b in prior20) if prior20 else lows[-1]
    hi120 = max(highs[-min(120, len(highs)) :])
    _, _, atr_ratio = ss._compute_atr_ratio(bars)
    eff_vol = tc.project_intraday_full_day_volume(vols[-1], str(bars[-1][0]))
    prior_vols = vols[-21:-1] if len(vols) >= 21 else vols[:-1]
    vol_ratio = eff_vol / max(ss._mean(prior_vols), 1e-6) if prior_vols else 1.0

    solved = ss.solve_log_left_wrapping_line(bars, lookback=100)
    pline = solved if solved.get("valid") else None
    p_proj = float(pline["proj"]) if pline else None
    dist_pline = ((c_now / p_proj) - 1.0) * 100.0 if p_proj else None
    exited_diag = bool(c_now > p_proj) if p_proj else True

    cell_no, cell_label, _, _ = ss.classify_nine_grid(
        c_now, ma5, ma20, ma60, hi20, hi120, atr_ratio, exited_diag, dist_pline
    )
    box_w_pct = ((hi20 - lo20) / max(lo20, 1e-6)) * 100.0
    mid_box = (hi20 + lo20) * 0.5
    pos_in_box = ((c_now - lo20) / max(hi20 - lo20, 1e-6)) * 100.0
    dist_hi20_pct = ((hi20 / c_now) - 1.0) * 100.0 if c_now > 0 else 0.0

    return {
        "date": str(bars[-1][0]),
        "c": c_now,
        "chgPct": chg_pct,
        "ma5": ma5,
        "ma20": ma20,
        "ma60": ma60,
        "hi20": hi20,
        "lo20": lo20,
        "hi120": hi120,
        "atrRatio": atr_ratio,
        "volRatio": vol_ratio,
        "pline": pline,
        "pProj": p_proj,
        "distPLine": dist_pline,
        "exitedDiag": exited_diag,
        "cellNo": cell_no,
        "cellLabel": cell_label,
        "boxWPct": box_w_pct,
        "midBox": mid_box,
        "posInBox": pos_in_box,
        "distHi20Pct": dist_hi20_pct,
    }


def _build_single_index_opinion(code: str, name: str, bars: List[List[Any]], is_all_a: bool, broad_g: Dict[str, Any]) -> Dict[str, Any]:
    g = _eval_index_geometry(bars)
    c, chg, hi20, lo20, ma5, ma20, ma60 = g["c"], g["chgPct"], g["hi20"], g["lo20"], g["ma5"], g["ma20"], g["ma60"]
    p_proj, dist_pl, exited = g["pProj"], g["distPLine"], g["exitedDiag"]
    cell_no, cell_label = g["cellNo"], g["cellLabel"]
    box_w, mid_b, pos_box, vr = g["boxWPct"], g["midBox"], g["posInBox"], g["volRatio"]
    is_intraday = (g["date"] == tc.now_bj().date().isoformat()) and tc.is_cn_intraday_open()
    bar_tag = "盘中实时" if is_intraday else "收盘"
    sign = "+" if chg >= 0 else ""

    # System 1.0
    if p_proj is not None and not exited:
        s1_title = "受制对数高压线防熊旗"
        s1_chip = "chip-warn" if (dist_pl or -99) > -3.0 else "chip-down"
        s1_text = (
            f"{bar_tag} {c:.2f} ({sign}{chg:.2f}%) 仍在对数左包高压线 {p_proj:.2f} 下方 {abs(dist_pl or 0):.2f}%，"
            f"上方看 20 日箱顶 {hi20:.2f}（差 {g['distHi20Pct']:+.2f}%），折算量比 {vr:.2f}x。"
            f"1.0 纪律：未带量站稳高压线前禁左侧抄底；存量多单守 7%~13% 物理硬止损。"
        )
    elif c > hi20:
        s1_title = "脱离斜线突破水平颈线"
        s1_chip = "chip-up"
        s1_text = (
            f"{bar_tag} {c:.2f} ({sign}{chg:.2f}%) 已脱离高压线并越过 20 日箱顶 {hi20:.2f}（折算量比 {vr:.2f}x），"
            f"上方阻力看前高 {g['hi120']:.2f}。开仓须核查 EP10 早盘真实量柱与分时成交对比蓝穿黄正开口，严守 7%~13% 硬损。"
        )
    else:
        s1_title = "已出高压线 · 临界箱顶" if g["distHi20Pct"] <= 3.0 else "脱离高压线转次级箱体"
        s1_chip = "chip-warn"
        pl_txt = f"已站上对数高压线 {p_proj:.2f} (+{abs(dist_pl or 0):.2f}%)" if p_proj else "已脱离下降趋势"
        s1_text = (
            f"{bar_tag} {c:.2f} ({sign}{chg:.2f}%) {pl_txt}，距 20 日箱顶 {hi20:.2f} 仅差 {g['distHi20Pct']:.2f}%，"
            f"上方压制 MA60({ma60:.2f})。仅破斜线未破水平颈线前严防假突破，须等 30m 真实放量确认。"
        )

    # System 2.0
    if is_all_a:
        if not exited:
            pos_cap = "总仓位 10%–30%" if c >= ma20 else "总仓位 0%–10%"
            s2_chip = "chip-warn" if c >= ma20 else "chip-down"
            s2_title = "三档高压线下控仓" if c >= ma20 else "二档弱势试错"
        elif c > hi20 or c >= ma60:
            pos_cap = "总仓位 60%–100%"
            s2_chip = "chip-up"
            s2_title = "四档主次共振多头"
        else:
            pos_cap = "总仓位 30%–50%"
            s2_chip = "chip-warn"
            s2_title = "三档+多头临界"
        s2_text = (
            f"轮回化势诀定级九宫格 #{cell_no}【{cell_label}】，{bar_tag} {c:.2f} 对 MA5({ma5:.2f})/MA20({ma20:.2f})/MA60({ma60:.2f})。"
            f"总闸封顶【{pos_cap}】：有效站稳 {hi20:.2f} 且 MA60 走平后方可放开至 60%–100%，跌回高压线 {p_proj or lo20:.2f} 下方立即退守 ≤30%。"
        )
    else:
        if cell_no in (1, 4, 7):
            pos_cap = "0% (左列略过)"
            s2_chip = "chip-down"
        elif cell_no in (5, 6):
            pos_cap = "轻仓备选 #5/#6" if not broad_g["exitedDiag"] else "优先顺势 #5/#6"
            s2_chip = "chip-warn" if not broad_g["exitedDiag"] else "chip-up"
        elif cell_no in (8, 9):
            pos_cap = "右侧激活 #8/#9"
            s2_chip = "chip-up"
        else:
            pos_cap = "观察待收敛"
            s2_chip = "chip-neutral"
        s2_title = f"#{cell_no} {pos_cap}"
        s2_text = (
            f"九宫格落入 #{cell_no}【{cell_label}】（ATR收敛 {g['atrRatio']:.2f}，折算量比 {vr:.2f}x），"
            f"MA20={ma20:.2f} / MA60={ma60:.2f}。总仓位服从全A(883421)总闸约束，左列 #1/#4/#7 一律清零略过。"
        )

    # System 3.0 Avalon
    wide_flag = box_w > 15.0
    stop_ref = mid_b if wide_flag else lo20
    if c > hi20:
        s3_title = "突破20日箱顶开多"
        s3_chip = "chip-up"
        s3_act = f"已向上突破箱顶 {hi20:.2f}，按 Avalon 1% 动态总权益以损定仓，初损设{'半幅中轴 ' if wide_flag else '箱底 '}{stop_ref:.2f}。"
    elif c < lo20:
        s3_title = "跌破20日箱底清仓"
        s3_chip = "chip-down"
        s3_act = f"已跌穿箱底 {lo20:.2f}，无条件清仓离场（双向期货反手挂空），未站回箱内前不抄底。"
    else:
        s3_title = "箱体临界待突破" if pos_box >= 80.0 else ("箱体下沿预警" if pos_box <= 20.0 else "箱内震荡观望")
        s3_chip = "chip-warn" if pos_box >= 80.0 or pos_box <= 20.0 else "chip-neutral"
        s3_act = (
            f"处于箱体 {pos_box:.0f}% 分位（箱宽 {box_w:.1f}%{' >15% 启用半幅止损' if wide_flag else ''}），"
            f"存量防守位锚定 {stop_ref:.2f}；未有效越过 {hi20:.2f} 不盲目提前满仓。"
        )
    s3_text = f"20 日纯水平箱体 [{lo20:.2f}, {hi20:.2f}]，废除斜线与主观预测。{s3_act} 浮盈 ≥6% 后按 ≥6 日次级水平平台单向移损。"

    # Consensus (one tight BLUF paragraph)
    if is_all_a:
        if exited and c <= hi20:
            cons = (
                f"{name}{bar_tag}报 {c:.2f} ({sign}{chg:.2f}%)，已站上对数高压线 {p_proj:.2f} 进入多头临界区，"
                f"上方紧贴 20 日箱顶 {hi20:.2f}（差 {g['distHi20Pct']:.2f}%）与 MA60({ma60:.2f})。"
                f"操作策略：总仓封顶 30%–50%，只买 #6/#5 强板块主板或双创 ETF，单笔严格按 1% 以损定仓并预埋物理止损，带量收复 {hi20:.2f} 再扩仓。"
            )
        elif exited and c > hi20:
            cons = (
                f"{name}{bar_tag}报 {c:.2f} ({sign}{chg:.2f}%)，已先后突破高压线与 20 日箱顶 {hi20:.2f}，确认多头主升切换。"
                f"操作策略：总仓开放至 60%–100%，聚焦 #6/#5/#9 右侧突破标的，单票封顶 15%–20%，严格执行移动止损。"
            )
        else:
            cons = (
                f"{name}{bar_tag}报 {c:.2f} ({sign}{chg:.2f}%)，仍受高压线 {p_proj or hi20:.2f} 压制。"
                f"总仓位锁死 ≤30% 快进快出，仅做 #5/#6 短差试错，严禁重仓格局死扛。"
            )
    else:
        cons = (
            f"{name}{bar_tag}报 {c:.2f} ({sign}{chg:.2f}%)，居九宫格 #{cell_no}，20 日箱体 [{lo20:.2f}, {hi20:.2f}]（分位 {pos_box:.0f}%）。"
            f"大方向严格服从全A(883421)总闸，按箱体边界触发条件单执行。"
        )

    return {
        "consensus": cons,
        "sys1": {"title": s1_title, "chip": s1_chip, "text": s1_text},
        "sys2": {
            "title": s2_title,
            "posCap": pos_cap,
            "chip": s2_chip,
            "cellNo": cell_no,
            "cellLabel": cell_label,
            "text": s2_text,
        },
        "sys3": {"title": s3_title, "chip": s3_chip, "text": s3_text},
    }


def synthesize_subagent_opinions(
    market_obj: Dict[str, Any],
    sectors_obj: Dict[str, Any],
    trade_date: str,
) -> Dict[str, Dict[str, Any]]:
    indices = market_obj.get("indices") or {}
    bars_a = [b for b in ((indices.get("883421") or {}).get("bars") or []) if str(b[0]) <= trade_date]
    broad_g = _eval_index_geometry(bars_a) if bars_a else {"exitedDiag": False}
    out: Dict[str, Dict[str, Any]] = {}
    for code, fallback_name in INDEX_META:
        info = indices.get(code) or {}
        bars = [b for b in (info.get("bars") or []) if str(b[0]) <= trade_date]
        if len(bars) < 25:
            continue
        nm = info.get("shortName") or info.get("name") or fallback_name
        out[code] = _build_single_index_opinion(code, nm, bars, is_all_a=(code == "883421"), broad_g=broad_g)
    return out


def synthesize_portal_brief(
    market_obj: Dict[str, Any],
    sectors_obj: Dict[str, Any],
    arena_obj: Dict[str, Any],
    reviews_obj: Dict[str, Any],
    trade_date: str,
) -> Dict[str, Any]:
    existing = _read_json(PORTAL_JSON, {}) or {}
    indices = market_obj.get("indices") or {}
    bars_a = [b for b in ((indices.get("883421") or {}).get("bars") or []) if str(b[0]) <= trade_date]
    g = _eval_index_geometry(bars_a) if bars_a else {"c": 0.0, "chgPct": 0.0, "pProj": 0.0, "hi20": 0.0, "lo20": 0.0, "ma60": 0.0, "exitedDiag": False, "distHi20Pct": 0.0, "cellNo": 5, "volRatio": 1.0}
    c, chg, p_proj, hi20, ma60 = g["c"], g["chgPct"], g["pProj"] or 0.0, g["hi20"], g["ma60"]
    sign = "+" if chg >= 0 else ""

    if g["exitedDiag"] and c <= hi20:
        headline = f"全A站上高压线进入多头临界：紧盯 {hi20:.2f} 箱顶突破，总仓封顶 30%–50%"
        regime_tag = "多头临界 · 总仓 30%–50%"
        regime_tone = "warn"
    elif g["exitedDiag"] and c > hi20:
        headline = f"全A放量突破 {hi20:.2f} 箱顶确认转多，按 #6/#5 主线顺势 60%–100%"
        regime_tag = "主升共振 · 总仓 60%–100%"
        regime_tone = "up"
    else:
        headline = f"全A仍处高压线 {p_proj:.2f} 下方，锁死 ≤30% 总闸防假突破"
        regime_tag = "高压线下 · ≤30%快进快出"
        regime_tone = "warn"

    sec_sum = (sectors_obj.get("summary") or {})
    gc = sec_sum.get("gridCounts") or {}
    sc = sec_sum.get("signalCounts") or {}
    c6, c5, c9 = int(gc.get("6", 0) or 0), int(gc.get("5", 0) or 0), int(gc.get("9", 0) or 0)
    b1_n, preb_n, b2_n = int(sc.get("B1", 0) or 0), int(sc.get("PRE_B", 0) or 0), int(sc.get("B2", 0) or 0)

    # Top #6 / #5 sectors
    prio_secs = [
        s for s in (sectors_obj.get("sectors") or []) if s.get("cellNo") in (6, 5, 9)
    ]
    prio_secs.sort(key=lambda s: ({6: 0, 5: 1, 9: 2}.get(s.get("cellNo"), 9), -float(s.get("chgPct") or 0)))
    prio_names = "、".join(f"{s['name']}(#{s['cellNo']})" for s in prio_secs[:4]) or "暂无"

    # Arena live summary (triggered buys & stop alerts!)
    cn_players = ((arena_obj.get("markets") or {}).get("cn") or {}).get("players") or []
    fut_players = ((arena_obj.get("markets") or {}).get("futures") or {}).get("players") or []
    stop_alerts: List[str] = []
    trig_buys: List[str] = []
    seen_s = set()
    seen_t = set()
    for p in cn_players:
        for h in p.get("holdings") or []:
            if h.get("intradayStopHit") and h["code"] not in seen_s:
                seen_s.add(h["code"])
                stop_alerts.append(f"{h['name']}({h['code']})低{h.get('intradayLow', h['price'])}破止损{h['stopPrice']}")
        for od in p.get("pendingOrders") or []:
            if od.get("intradayTriggered") and od.get("side") == "ENTRY" and od["code"] not in seen_t:
                seen_t.add(od["code"])
                trig_buys.append(f"{od['name']}({od['code']})")

    cn_lead = sorted(cn_players, key=lambda p: float(p.get("liveTotalReturnPct", p.get("totalReturnPct", 0))), reverse=True)[:1]
    fut_lead = sorted(fut_players, key=lambda p: float(p.get("liveTotalReturnPct", p.get("totalReturnPct", 0))), reverse=True)[:1]
    cn_lead_txt = f"{cn_lead[0]['shortName']} {cn_lead[0].get('liveTotalReturnPct', cn_lead[0]['totalReturnPct']):+.2f}%" if cn_lead else "--"
    fut_lead_txt = f"{fut_lead[0]['shortName']} {fut_lead[0].get('liveTotalReturnPct', fut_lead[0]['totalReturnPct']):+.2f}%" if fut_lead else "--"

    now_hm = tc.now_bj().strftime("%Y-%m-%d %H:%M")
    is_intra = (trade_date == tc.now_bj().date().isoformat()) and tc.is_cn_intraday_open()
    bar_lbl = "盘中" if is_intra else "收盘"
    summary = (
        f"{trade_date} {bar_lbl}同花顺全A(883421)报 {c:.2f} ({sign}{chg:.2f}%)，"
        f"{'已站上' if g['exitedDiag'] else '低于'}对数高压线 {p_proj:.2f}，距 20 日箱顶 {hi20:.2f} 差 {g['distHi20Pct']:+.2f}%。"
        f"90 行业 #6 皇冠 {c6} / #5 双临界 {c5} / #9 主升 {c9}（领跑：{prio_names}），信号池 B1 {b1_n} / Pre-B {preb_n} / B2 {b2_n}。"
        f"赛场 A股领跑 {cn_lead_txt}、期货领跑 {fut_lead_txt}"
        + (f"；盘中触损：{', '.join(stop_alerts[:3])}" if stop_alerts else "")
        + (f"；盘中已触发买单：{', '.join(trig_buys[:4])}" if trig_buys else "")
        + "。"
    )

    p0_text = (
        f"883421 报 {c:.2f}，高压线 {p_proj:.2f} / 20日箱顶 {hi20:.2f} / MA60 {ma60:.2f}；"
        f"守稳 {p_proj:.2f} 上方锁 30%–50% 试多，放量站稳 {hi20:.2f} 开放 60%–100%，跌回高压线下方防假突缩回 ≤30%。"
        if g["exitedDiag"]
        else f"883421 报 {c:.2f} 受制高压线 {p_proj:.2f}，未有效突破前严禁越过三成总闸追高格局。"
    )
    if stop_alerts or trig_buys:
        p1_parts = []
        if stop_alerts:
            p1_parts.append(f"触损预警：{', '.join(stop_alerts[:3])}")
        if trig_buys:
            p1_parts.append(f"触发挂单：{', '.join(trig_buys[:4])}")
        p1_text = "；".join(p1_parts) + "。点击进入 ④ 赛场查看实时盘口与止损价。"
        p1_tone = "down" if stop_alerts else "accent"
    else:
        p1_text = f"A股领跑 {cn_lead_txt}，期货领跑 {fut_lead_txt}；当前无新增盘中触损，全部挂单实时监控中。"
        p1_tone = "accent"

    p2_text = f"优先关注 {prio_names}；信号池 B1 {b1_n} / Pre-B {preb_n} / B2 {b2_n}，买入前叠加 UZI 排雷排除硬雷与毒图。"

    focus_alerts = [
        {"tag": "P0 全A多头临界" if g["exitedDiag"] else "P0 高压线压制", "tone": "warn", "text": p0_text, "href": "#/today"},
        {"tag": "P1 赛场实时触发", "tone": p1_tone, "text": p1_text, "href": "#/arena"},
        {"tag": "P2 优先板块与信号", "tone": "neutral", "text": p2_text, "href": "#/radar?filter=cell56"},
    ]

    action_checklist = [
        {"id": "chk_gate", "text": f"确认 883421 守稳高压线 {p_proj:.2f} 上方（当前 {c:.2f}），突破 {hi20:.2f} 前总仓不超过 50%，不追高超支点 +5%"},
        {"id": "chk_pool", "text": f"仅在 #6/#5 优先行业（{prio_names}）与主板/双创 ETF 中选空间 R:R ≥2:1 标的，避开 300/688 个股高波动风险"},
        {"id": "chk_size", "text": "按 Avalon 3.0 以损定仓：单笔最大亏损 ≤ 总权益 1%，反推股数且单票封顶 15%–20%"},
        {"id": "chk_stop", "text": "下单同步预埋 -7%~-10% 或箱底/半幅物理硬止损；牢记 A 股 T+1 当日假突破无法卖出，破损须次日开盘无条件止损"},
    ]

    out = dict(existing)
    out.update({
        "version": "1.0",
        "tradeDate": trade_date,
        "updatedAt": tc.now_bj_iso(),
        "managedBy": "Skill AutoBrain (1.0/2.0/3.0 确定性自动托管)",
        "headline": headline,
        "regimeTag": regime_tag,
        "regimeTone": regime_tone,
        "summary": summary,
        "focusAlerts": focus_alerts,
        "actionChecklist": action_checklist,
        "lastSyncNote": f"Skill AutoBrain 确定性三系统自动同步（{now_hm} CST · 零停更零脑裂）",
    })
    out.setdefault("pinnedLinks", [
        {"title": "B 站云端夜巡阅览室", "desc": "趋势耿鬼全量精读笔记库", "href": "https://puddingtower.github.io/bili-nightwatch/", "tag": "笔记"},
    ])
    return out


def refresh_arena_notes_if_stale(
    state_obj: Dict[str, Any],
    arena_obj: Dict[str, Any],
    trade_date: str,
    force: bool = False,
) -> int:
    """刷新过期选手批注（含旧日期/下周一/周五夜盘文案），写入真实净值与盘中触发状态。"""
    updated = 0
    for mkey in ("cn", "futures"):
        mst_s = (state_obj.get("markets") or {}).get(mkey) or {}
        mst_b = (arena_obj.get("markets") or {}).get(mkey) or {}
        last_sess = str(mst_s.get("lastSettledSession") or "")
        next_sess = str(mst_s.get("nextTargetSession") or "")
        players_b = mst_b.get("players") or []
        by_id = {p["id"]: p for p in players_b}
        for pid, acct_s in (mst_s.get("accounts") or {}).items():
            old_note = str(acct_s.get("note") or "")
            is_stale = (
                force
                or not old_note
                or any(mk in old_note for mk in STALE_NOTE_MARKERS)
                or str(state_obj.get("lastAiDecisionDate") or "") < last_sess.split("_")[0]
            )
            if not is_stale or pid not in by_id:
                continue
            pb = by_id[pid]
            eq = float(pb.get("liveEquity", pb.get("equity", 200000.0)))
            ret = float(pb.get("liveTotalReturnPct", pb.get("totalReturnPct", 0.0)))
            rank = pb.get("rank", "-")
            pos_n = int(pb.get("positionCount") or 0)
            stop_n = int(pb.get("intradayStopHitCount") or 0)
            trig_n = int(pb.get("intradayTriggeredCount") or 0)
            extra = []
            if stop_n > 0:
                extra.append(f"盘中触损{stop_n}笔待盯防")
            if trig_n > 0:
                extra.append(f"盘中触发条件单{trig_n}笔")
            extra_txt = (" · " + " / ".join(extra)) if extra else ""
            new_note = (
                f"[{trade_date} 实时] 净值 ¥{eq:,.2f} ({ret:+.2f}%) 列第 {rank}，持仓 {pos_n} 笔，"
                f"已结算至 {last_sess}，挂单瞄准 {next_sess}{extra_txt}。"
            )
            acct_s["note"] = new_note
            pb["note"] = new_note
            updated += 1
    if updated > 0:
        state_obj["lastAiDecisionDate"] = trade_date
        state_obj["aiDecisionSummary"] = (
            f"{trade_date} Skill AutoBrain 已接管刷新：修复孤儿持仓行情、同步实时盘口触发与止损状态，"
            f"A股结算至 {(state_obj.get('markets') or {}).get('cn', {}).get('lastSettledSession')}，"
            f"期货结算至 {(state_obj.get('markets') or {}).get('futures', {}).get('lastSettledSession')}。"
        )
        arena_obj["lastAiDecisionDate"] = trade_date
        arena_obj["aiDecisionSummary"] = state_obj["aiDecisionSummary"]
    return updated


def _compact_arena_player(p: Dict[str, Any], last_settled: str, next_target: str) -> Dict[str, Any]:
    return {
        "id": p.get("id"),
        "name": p.get("name"),
        "rank": p.get("rank"),
        "equity": p.get("equity"),
        "liveEquity": p.get("liveEquity"),
        "totalReturnPct": p.get("totalReturnPct"),
        "liveTotalReturnPct": p.get("liveTotalReturnPct"),
        "cash": p.get("cash"),
        "exposurePct": p.get("exposurePct"),
        "lastSettledSession": last_settled,
        "nextTargetSession": next_target,
        "intradayStopHitCount": int(p.get("intradayStopHitCount") or 0),
        "intradayTriggeredCount": int(p.get("intradayTriggeredCount") or 0),
        "holdings": [
            {
                "code": h.get("code"),
                "name": h.get("name"),
                "direction": h.get("direction", "long"),
                "shares": h.get("shares"),
                "cost": h.get("cost"),
                "price": h.get("price"),
                "livePrice": h.get("livePrice"),
                "stopPrice": h.get("stopPrice"),
                "pnlPct": h.get("livePnlPct", h.get("pnlPct")),
                "intradayStopHit": bool(h.get("intradayStopHit")),
                "intradayStatus": h.get("intradayStatus", ""),
            }
            for h in (p.get("holdings") or [])[:10]
        ],
        "pendingOrders": [
            {
                "code": o.get("code"),
                "name": o.get("name"),
                "side": o.get("side"),
                "direction": o.get("direction", "long"),
                "orderType": o.get("orderType"),
                "triggerPrice": o.get("triggerPrice"),
                "stopPrice": o.get("stopPrice"),
                "intradayTriggered": bool(o.get("intradayTriggered")),
                "intradayStatus": o.get("intradayStatus", ""),
            }
            for o in (p.get("pendingOrders") or [])[:5]
        ],
    }


def _calc_wilder_atr20_from_bars(bars: List[List[Any]]) -> float:
    if len(bars) < 3:
        return 0.0
    trs = []
    for i in range(1, len(bars)):
        h, l, pc = float(bars[i][2]), float(bars[i][3]), float(bars[i - 1][4])
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    if not trs:
        return 0.0
    atr = sum(trs[: min(20, len(trs))]) / float(min(20, len(trs)))
    for tr in trs[20:]:
        atr = atr + (tr - atr) / 20.0
    return round(atr, 4)


def _calc_ema_last(values: List[float], span: int) -> float:
    if not values:
        return 0.0
    alpha = 2.0 / (span + 1.0)
    v = float(values[0])
    for x in values[1:]:
        v = alpha * float(x) + (1.0 - alpha) * v
    return round(v, 4)


def build_gemini_task_brief(
    market_obj: Optional[Dict[str, Any]] = None,
    sectors_obj: Optional[Dict[str, Any]] = None,
    arena_obj: Optional[Dict[str, Any]] = None,
    reviews_obj: Optional[Dict[str, Any]] = None,
    videos_obj: Optional[Dict[str, Any]] = None,
    allow_network: bool = True,
) -> Dict[str, Any]:
    """
    预构建 < 40KB 零克隆静态简报包 observatory/data/gemini_task_brief.json：
    让云端 Gemini Task 仅用只读 curl 即可获取全部确定性几何数字、合规主板+双创ETF候选池、
    13 大主力期货指标与保证金红线、赛场精确账本、B 站预抽取板书入口与周度审计硬账。
    """
    import arena_engine as ae
    import weekly_audit as wa

    market_obj = market_obj if market_obj is not None else (_read_json(MARKET_JSON, {}) or {})
    sectors_obj = sectors_obj if sectors_obj is not None else (_read_json(SECTORS_JSON, {}) or {})
    arena_obj = arena_obj if arena_obj is not None else (_read_json(ARENA_JSON, {}) or {})
    reviews_obj = reviews_obj if reviews_obj is not None else (_read_json(REVIEWS_JSON, {}) or {})
    videos_obj = videos_obj if videos_obj is not None else (_read_json(VIDEOS_DIGEST_JSON, {}) or {})
    etf_doc = _read_json(ARENA_ETF_JSON, {}) or {}
    etf_bars_map = etf_doc.get("etfBars") or {}

    now = tc.now_bj()
    today_iso = now.date().isoformat()
    indices_map = market_obj.get("indices") or {}
    bars_a = ((indices_map.get("883421") or {}).get("bars") or [])
    trade_date = str(bars_a[-1][0]) if bars_a else str(sectors_obj.get("tradeDate") or today_iso)

    # 1. Calendar
    calendar_obj = {
        "todayBj": today_iso,
        "nowBj": tc.now_bj_iso(),
        "isTradingDayToday": tc.is_cn_trading_day(today_iso),
        "latestClosedCn": tc.latest_closed_cn_trading_day(now),
        "nextCnTradingDay": tc.next_cn_trading_day(today_iso),
        "expectedClosedFut": tc.latest_expected_closed_futures_session(now),
        "hasTonightFuturesSession": tc.has_futures_night_session(today_iso),
        "nextFutSession": ((arena_obj.get("markets") or {}).get("futures") or {}).get("nextTargetSession") or tc.next_futures_session(tc.latest_expected_closed_futures_session(now)),
    }

    # 2. 7 Core Indices deterministic geometry
    indices7: List[Dict[str, Any]] = []
    for code, fallback_name in INDEX_META:
        info = indices_map.get(code) or {}
        bars = [b for b in (info.get("bars") or []) if str(b[0]) <= trade_date]
        if len(bars) < 25:
            continue
        g = _eval_index_geometry(bars)
        indices7.append({
            "code": code,
            "name": info.get("shortName") or info.get("name") or fallback_name,
            "date": g["date"],
            "close": round(g["c"], 2),
            "chgPct": round(g["chgPct"], 2),
            "ma5": round(g["ma5"], 2),
            "ma20": round(g["ma20"], 2),
            "ma60": round(g["ma60"], 2),
            "hi20": round(g["hi20"], 2),
            "lo20": round(g["lo20"], 2),
            "hi120": round(g["hi120"], 2),
            "pLineProj": round(g["pProj"], 2) if g["pProj"] is not None else None,
            "distPLinePct": round(g["distPLine"], 2) if g["distPLine"] is not None else None,
            "exitedDiag": bool(g["exitedDiag"]),
            "cellNo": g["cellNo"],
            "boxWPct": round(g["boxWPct"], 1),
            "midBox": round(g["midBox"], 2),
            "posInBoxPct": round(g["posInBox"], 1),
            "volRatio": round(g["volRatio"], 2),
            "atrRatio": round(g["atrRatio"], 2),
        })

    # 3. Top 12 priority sectors (#6 / #5 / #9)
    prio_secs = [s for s in (sectors_obj.get("sectors") or []) if s.get("cellNo") in (6, 5, 9)]
    prio_secs.sort(key=lambda s: ({6: 0, 5: 1, 9: 2}.get(s.get("cellNo"), 9), -float(s.get("chgPct") or 0)))
    priority_sectors = [
        {
            "code": s.get("code"),
            "name": s.get("name"),
            "cellNo": s.get("cellNo"),
            "close": s.get("close"),
            "chgPct": s.get("chgPct"),
            "volRatio": s.get("volRatio"),
            "distPct": (s.get("pLine") or {}).get("distPct"),
            "hi20": s.get("hi20"),
            "lo20": s.get("lo20"),
            "spaceRR": s.get("spaceRR"),
        }
        for s in prio_secs[:12]
    ]

    # 4. Strictly compliant CN pool (Main-Board B1/PRE_B/B2 + 8 ChiNext/STAR ETFs)
    compliant_cn_pool: List[Dict[str, Any]] = []
    stock_bars_map = sectors_obj.get("stockBars") or {}
    for stk in (sectors_obj.get("stockPool") or []):
        sig = str(stk.get("signal") or "").upper()
        if sig not in ("B1", "B2", "PRE_B"):
            continue
        code = str(stk.get("code") or "").strip()
        nm = re.sub(r"\s+", "", str(stk.get("name") or ""))
        ok, atype, _ = ae.validate_cn_symbol(code, nm)
        if not ok or atype != "main_stock":
            continue
        bars_c = stock_bars_map.get(code) or []
        hi15 = round(max(float(b[2]) for b in bars_c[-15:]), 2) if len(bars_c) >= 15 else stk.get("triggerPrice")
        lo10 = round(min(float(b[3]) for b in bars_c[-10:]), 2) if len(bars_c) >= 10 else stk.get("stopPrice")
        atr20 = _calc_wilder_atr20_from_bars(bars_c)
        compliant_cn_pool.append({
            "code": code,
            "name": nm,
            "assetType": "main_stock",
            "sectorName": stk.get("sectorName"),
            "sectorCellNo": stk.get("sectorCellNo"),
            "signal": sig,
            "close": stk.get("close"),
            "chgPct": stk.get("chgPct"),
            "hi20": stk.get("hi20"),
            "lo20": stk.get("lo20"),
            "hi15": hi15,
            "lo10": lo10,
            "wilderAtr20": atr20,
            "stopPrice": stk.get("stopPrice"),
            "spaceRR": stk.get("spaceRR"),
        })
    compliant_cn_pool.sort(key=lambda x: (-float(x.get("spaceRR") or 0), -float(x.get("chgPct") or 0)))
    compliant_cn_pool = compliant_cn_pool[:16]

    for ecode, einfo in ae.CN_GEM_STAR_ETFS.items():
        ebars = etf_bars_map.get(ecode) or []
        if not ebars:
            continue
        last_e = ebars[-1]
        prev_e = ebars[-2] if len(ebars) >= 2 else last_e
        ec = float(last_e[4])
        epc = float(prev_e[4])
        compliant_cn_pool.append({
            "code": ecode,
            "name": einfo["name"],
            "assetType": "gem_star_etf",
            "sectorName": einfo["sector"],
            "sectorCellNo": None,
            "signal": "ETF_POOL",
            "close": round(ec, 3),
            "chgPct": round(((ec / epc) - 1.0) * 100.0, 2) if epc > 0 else 0.0,
            "hi20": round(max(float(b[2]) for b in ebars[-20:]), 3),
            "lo20": round(min(float(b[3]) for b in ebars[-20:]), 3),
            "hi15": round(max(float(b[2]) for b in ebars[-15:]), 3),
            "lo10": round(min(float(b[3]) for b in ebars[-10:]), 3),
            "wilderAtr20": _calc_wilder_atr20_from_bars(ebars),
            "stopPrice": round(max(ec * 0.92, min(float(b[3]) for b in ebars[-10:])), 3),
            "spaceRR": None,
        })

    # 5. 13 benchmark futures pool (with 20W 1-lot margin affordability)
    futures_pool: List[Dict[str, Any]] = []
    fut_daily = ae.fetch_sina_futures_daily(50) if allow_network else {}
    snap_by_sym = {str(x.get("sym")): x for x in (market_obj.get("futuresSnap") or []) if x.get("sym")}
    live_fut_by_sym: Dict[str, Dict[str, Any]] = {}
    for p in ((arena_obj.get("markets") or {}).get("futures") or {}).get("players") or []:
        for h in p.get("holdings") or []:
            if h.get("code") and h.get("livePrice"):
                live_fut_by_sym[str(h["code"])] = h
        for o in p.get("pendingOrders") or []:
            if o.get("code") and o.get("livePrice"):
                live_fut_by_sym[str(o["code"])] = o
    for sym, spec in ae.FUTURES_SPECS.items():
        bars_f = fut_daily.get(sym) or []
        mult = float(spec["mult"])
        if len(bars_f) >= 20:
            closes_f = [float(b[4]) for b in bars_f]
            c_f = float(closes_f[-1])
            hi20_f = round(max(float(b[2]) for b in bars_f[-20:]), 2)
            lo20_f = round(min(float(b[3]) for b in bars_f[-20:]), 2)
            ma20_f = round(sum(closes_f[-20:]) / 20.0, 2)
            ema10_f = round(_calc_ema_last(closes_f, 10), 2)
            ema20_f = round(_calc_ema_last(closes_f, 20), 2)
            atr20_f = round(_calc_wilder_atr20_from_bars(bars_f), 2)
        else:
            sn = snap_by_sym.get(sym) or {}
            lh = live_fut_by_sym.get(sym) or {}
            c_f = float(lh.get("livePrice") or lh.get("price") or sn.get("close") or 0.0)
            hi20_f = sn.get("hi20")
            lo20_f = sn.get("lo20")
            ma20_f = ema10_f = ema20_f = atr20_f = None
        one_lot_margin = round(c_f * mult * ae.FUTURES_MARGIN_RATE, 0) if c_f > 0 else 0
        affordable = bool(c_f > 0 and one_lot_margin <= ae.INITIAL_CAPITAL * ae.FUTURES_MAX_MARGIN_PCT)
        futures_pool.append({
            "sym": sym,
            "name": spec["name"],
            "sector": spec["sector"],
            "mult": int(mult),
            "close": round(c_f, 2),
            "hi20": hi20_f,
            "lo20": lo20_f,
            "ma20": ma20_f,
            "ema10": ema10_f,
            "ema20": ema20_f,
            "wilderAtr20": atr20_f,
            "oneLotMargin": int(one_lot_margin),
            "affordable20w": affordable,
        })

    # 6. Arena summary
    cn_mkt = (arena_obj.get("markets") or {}).get("cn") or {}
    fut_mkt = (arena_obj.get("markets") or {}).get("futures") or {}
    arena_summary = {
        "seasonId": arena_obj.get("seasonId"),
        "initialCapital": arena_obj.get("initialCapital", 200000),
        "intradayLive": arena_obj.get("intradayLive"),
        "cn": {
            "lastSettledSession": cn_mkt.get("tradeDate"),
            "nextTargetSession": cn_mkt.get("nextTargetSession"),
            "players": [
                _compact_arena_player(p, str(cn_mkt.get("tradeDate") or ""), str(cn_mkt.get("nextTargetSession") or ""))
                for p in (cn_mkt.get("players") or [])
            ],
        },
        "futures": {
            "lastSettledSession": fut_mkt.get("tradeDate"),
            "nextTargetSession": fut_mkt.get("nextTargetSession"),
            "players": [
                _compact_arena_player(p, str(fut_mkt.get("tradeDate") or ""), str(fut_mkt.get("nextTargetSession") or ""))
                for p in (fut_mkt.get("players") or [])
            ],
        },
    }

    # 7. Bilibili latest videos, pending backlog & pre-rendered storyboard URL
    er_map = reviews_obj.get("eveningReviews") or {}
    bili_items: List[Dict[str, Any]] = []
    pending_candidates: List[Dict[str, Any]] = []
    seen_bvid = set()
    for ep in (videos_obj.get("episodes") or []):
        series_k = str(ep.get("series") or "")
        if series_k not in ("daily", "train"):
            continue
        bvid = str(ep.get("bvid") or "").strip()
        if not bvid or bvid in seen_bvid:
            continue
        seen_bvid.add(bvid)
        ed = str(ep.get("date") or "")
        title_s = str(ep.get("title") or "")
        is_primary = _is_primary_daily_review_title(title_s)
        is_digested = not _is_placeholder_episode(ep)
        er_item = er_map.get(ed) or {}
        if series_k == "train":
            is_aligned = is_digested
            rev_status = "aligned" if is_digested else "indexed"
        else:
            is_aligned = is_digested and (er_item.get("status") == "aligned" if er_item.get("bvid") == bvid else True)
            rev_status = "aligned" if is_aligned else ("indexed" if not is_digested else str(er_item.get("status") or "indexed"))
        entry_dict = {
            "bvid": bvid,
            "title": title_s,
            "date": ed,
            "duration": ep.get("duration"),
            "kind": series_k,
            "isPrimaryDaily": is_primary,
            "isAligned": is_aligned,
            "reviewStatus": rev_status,
        }
        if len(bili_items) < 6:
            bili_items.append(entry_dict)
        if not is_digested:
            pending_candidates.append(entry_dict)

    pending_candidates.sort(
        key=lambda x: (1 if (x["kind"] == "daily" and x["isPrimaryDaily"]) else (0 if x["kind"] == "daily" else -1), str(x["date"] or "")),
        reverse=True,
    )
    pending_videos = [
        {
            "bvid": x["bvid"],
            "title": x["title"],
            "date": x["date"],
            "duration": x["duration"],
            "kind": x["kind"],
            "manifestUrl": f"{PAGES_BASE_URL}/observatory/bili_pending/{x['bvid']}/manifest.json",
        }
        for x in pending_candidates[:4]
    ]
    latest_daily = (
        next((x for x in pending_candidates if x["kind"] == "daily" and x["isPrimaryDaily"]), None)
        or next((x for x in pending_candidates if x["kind"] == "daily"), None)
        or next((x for x in bili_items if x["kind"] == "daily" and x["isPrimaryDaily"]), None)
        or next((x for x in bili_items if x["kind"] == "daily"), None)
    )
    bili_latest = {
        "latestDailyBvid": latest_daily["bvid"] if latest_daily else "",
        "latestDailyTitle": latest_daily["title"] if latest_daily else "",
        "latestDailyDate": latest_daily["date"] if latest_daily else "",
        "latestDailyManifestUrl": f"{PAGES_BASE_URL}/observatory/bili_latest/manifest.json",
        "pendingCount": len(pending_candidates),
        "pendingIndexUrl": f"{PAGES_BASE_URL}/observatory/bili_pending/index.json",
        "pendingVideos": pending_videos,
        "recent": bili_items,
    }

    # 8. Weekly audit deterministic stats (compact)
    weekly_compact: Dict[str, Any] = {}
    try:
        raw_st = wa.compute_deterministic_stats()
        aa = raw_st.get("arenaAudit") or {}
        uzi_cf = raw_st.get("uziCounterfactual") or {}
        weekly_compact = {
            "asOfDate": raw_st.get("asOfDate"),
            "accounting": {
                "allPassed": (aa.get("accounting") or {}).get("allPassed"),
                "checkedAccounts": (aa.get("accounting") or {}).get("checkedAccounts"),
                "anomalyCount": (aa.get("accounting") or {}).get("anomalyCount"),
            },
            "rejectedAiOrderCount": aa.get("rejectedAiOrderCount", 0),
            "uziCounterfactual": {
                "loggedDays": uzi_cf.get("loggedDays"),
                "targetDays": uzi_cf.get("targetDays"),
                "totalEntries": uzi_cf.get("totalEntries"),
                "sampleStatus": uzi_cf.get("sampleStatus"),
                "sampleStatusLabel": uzi_cf.get("sampleStatusLabel"),
                "maturedCounts": uzi_cf.get("maturedCounts"),
                "counterfactual": uzi_cf.get("counterfactual"),
            },
            "cnLeader": ((aa.get("markets") or {}).get("cn") or {}).get("leader"),
            "cnLaggard": ((aa.get("markets") or {}).get("cn") or {}).get("laggard"),
            "futLeader": ((aa.get("markets") or {}).get("futures") or {}).get("leader"),
            "futLaggard": ((aa.get("markets") or {}).get("futures") or {}).get("laggard"),
        }
    except Exception as exc:
        weekly_compact = {"error": str(exc)}

    brief = {
        "version": "4.0-zero-clone",
        "tradeDate": trade_date,
        "updatedAt": tc.now_bj_iso(),
        "calendar": calendar_obj,
        "broadGate": sectors_obj.get("broadGate") or {},
        "indices7": indices7,
        "prioritySectors": priority_sectors,
        "compliantCnPool": compliant_cn_pool,
        "futuresPool": futures_pool,
        "arenaStateSummary": arena_summary,
        "biliLatest": bili_latest,
        "weeklyAuditStats": weekly_compact,
    }

    txt = json.dumps(brief, ensure_ascii=False, separators=(",", ":"))
    # Strict < 40KB budget safety trim
    if len(txt.encode("utf-8")) > 40_000:
        brief["prioritySectors"] = brief["prioritySectors"][:8]
        brief["compliantCnPool"] = [x for x in brief["compliantCnPool"] if x["assetType"] == "gem_star_etf"] + [
            x for x in brief["compliantCnPool"] if x["assetType"] == "main_stock"
        ][:10]
        txt = json.dumps(brief, ensure_ascii=False, separators=(",", ":"))
    GEMINI_BRIEF_JSON.write_text(txt, encoding="utf-8", newline="\n")
    print(f"[autobrain] Built gemini_task_brief.json ({len(txt.encode('utf-8')):,} bytes, tradeDate={trade_date})")
    return brief


def ensure_fresh_brain(allow_network: bool = True, force: bool = False) -> Dict[str, Any]:
    """总入口：确保 reviews_bundle / videos_digest / portal_bundle / arena notes 与最新行情 tradeDate 100% 同步。"""
    market_obj = _read_json(MARKET_JSON, {}) or {}
    sectors_obj = _read_json(SECTORS_JSON, {}) or {}
    reviews_obj = _read_json(REVIEWS_JSON, {}) or {}
    portal_obj = _read_json(PORTAL_JSON, {}) or {}
    arena_obj = _read_json(ARENA_JSON, {}) or {}
    state_obj = _read_json(ARENA_STATE_JSON, {}) or {}
    videos_obj = _read_json(VIDEOS_DIGEST_JSON, {"version": "1.0", "updatedAt": "", "totalCount": 0, "seriesOverview": [], "episodes": []})

    bars_a = ((market_obj.get("indices") or {}).get("883421") or {}).get("bars") or []
    target_date = str(bars_a[-1][0]) if bars_a else str(sectors_obj.get("tradeDate") or tc.now_bj().date().isoformat())

    bili_res = auto_sync_bilibili_reviews(reviews_obj, videos_obj, allow_network=allow_network)
    if bili_res["addedVideos"] > 0:
        _write_json(VIDEOS_DIGEST_JSON, videos_obj, compact=True)

    sub_ops = reviews_obj.setdefault("subagentOpinions", {})
    need_ops = force or (target_date not in sub_ops) or (max(sub_ops.keys(), default="") < target_date)
    if need_ops:
        sub_ops[target_date] = synthesize_subagent_opinions(market_obj, sectors_obj, target_date)
        reviews_obj["subagentOpinions"] = {k: sub_ops[k] for k in sorted(sub_ops.keys())}
        milestones = [m for m in (reviews_obj.get("milestoneDates") or []) if m.get("date") != target_date]
        reviews_obj["milestoneDates"] = [{"date": target_date, "label": f"{target_date[5:]} 三系统自动巡检"}] + milestones[:4]
        reviews_obj["updatedAt"] = tc.now_bj_iso()

    if need_ops or bili_res["addedReviews"] > 0:
        _write_json(REVIEWS_JSON, reviews_obj, compact=False)

    notes_updated = refresh_arena_notes_if_stale(state_obj, arena_obj, target_date, force=force)
    if notes_updated > 0:
        state_obj["updatedAt"] = tc.now_bj_iso()
        arena_obj["updatedAt"] = tc.now_bj_iso()
        _write_json(ARENA_STATE_JSON, state_obj, compact=False)
        _write_json(ARENA_JSON, arena_obj, compact=True)

    portal_date = str(portal_obj.get("tradeDate") or "").strip()
    need_portal = force or (portal_date < target_date) or notes_updated > 0 or need_ops
    if need_portal:
        new_portal = synthesize_portal_brief(market_obj, sectors_obj, arena_obj, reviews_obj, target_date)
        _write_json(PORTAL_JSON, new_portal, compact=False)
    elif portal_date > target_date and target_date:
        # Self-heal split-brain when an early-morning/pre-open dispatch stamped portal ahead of market_bundle
        print(f"[autobrain] Clamping split-brain portal tradeDate {portal_date} -> {target_date}")
        portal_obj["tradeDate"] = target_date
        portal_obj["updatedAt"] = tc.now_bj_iso()
        _write_json(PORTAL_JSON, portal_obj, compact=False)
        need_portal = True

    brief_info = build_gemini_task_brief(
        market_obj=market_obj,
        sectors_obj=sectors_obj,
        arena_obj=arena_obj,
        reviews_obj=reviews_obj,
        videos_obj=videos_obj,
        allow_network=allow_network,
    )

    summary = {
        "targetDate": target_date,
        "opinionsRefreshed": need_ops,
        "portalRefreshed": need_portal,
        "arenaNotesUpdated": notes_updated,
        "geminiBriefBytes": len(json.dumps(brief_info, ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
        "bili": bili_res,
    }
    print(f"[autobrain] {json.dumps(summary, ensure_ascii=False)}")
    return summary


def main():
    ap = argparse.ArgumentParser(description="Skill AutoBrain 确定性三系统自动大脑")
    ap.add_argument("--force", action="store_true", help="强制重新生成当日判词、简报与赛场批注")
    ap.add_argument("--offline", action="store_true", help="离线模式（跳过 B 站巡检）")
    args = ap.parse_args()
    ensure_fresh_brain(allow_network=not args.offline, force=args.force)


if __name__ == "__main__":
    main()
