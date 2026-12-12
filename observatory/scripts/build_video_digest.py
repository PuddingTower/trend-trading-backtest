#!/usr/bin/env python3
"""
耿鬼全系列视频精读凝练生成器 (build_video_digest.py)
====================================================
整合两份真实源数据，产出供网页「每日板块 → 耿鬼全集精读」直接展示的紧凑 JSON (videos_digest.json)：
  1. observatory/data/reviews_bundle.json 中的每日复盘提炼 (series = "daily")
  2. bili-nightwatch/data/reports_bundle.json 中的 32 期系统课与盲训全集精读 (series = sys1/sys2/sys3/train)
"""

import datetime as dt
import json
import pathlib
import re

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
OBS_DIR = SCRIPT_DIR.parent
REPO_ROOT = OBS_DIR.parent
REVIEWS_JSON = OBS_DIR / "data" / "reviews_bundle.json"
OUT_DIGEST_JSON = OBS_DIR / "data" / "videos_digest.json"
DEFAULT_BILI_REPORTS = REPO_ROOT.parent / "bili-nightwatch" / "data" / "reports_bundle.json"


def _clean_text(text: str, max_len: int = 220) -> str:
    s = str(text or "").strip()
    if not s:
        return ""
    s = re.sub(r"【[^】]{1,28}】\s*", "", s)
    s = re.sub(r"^[（(]kf_\d+[^)）]*[)）]\s*", "", s)
    s = s.replace("——", "，").replace("；", "，")
    s = re.sub(r"^(一句话总结|核心结论|核心发现|关键在于)[：:]\s*", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > max_len:
        cut = s[:max_len]
        best = -1
        for m in re.finditer(r"[。！？，]", cut):
            pos = m.start()
            # Avoid cutting inside decimal numbers or tiny prefixes
            if pos >= int(max_len * 0.48):
                best = pos
        if best > 0:
            s = cut[: best + 1]
        else:
            s = cut.rstrip("，、 ")
        # Drop trailing unclosed parenthesis snippet
        for op, cl in (("（", "）"), ("(", ")")):
            if s.count(op) > s.count(cl):
                idx = s.rfind(op)
                if idx >= int(len(s) * 0.45):
                    s = s[:idx].rstrip("，、 ")
        if not s.endswith(("。", "！", "？")):
            s = s.rstrip("，、：: ") + "。"
    return s


def _fmt_duration(sec_val) -> str:
    try:
        sec = int(float(sec_val))
    except Exception:
        return str(sec_val or "")
    if sec <= 0:
        return ""
    m, s = divmod(sec, 60)
    return f"{m}:{s:02d}"


def _classify_report(title: str):
    t = title or ""
    if "从零构建交易系统" in t:
        m = re.search(r"】\s*(\d+)\.", t)
        return "sys1", "1.0 从零构建", int(m.group(1)) if m else 99
    if "交易系统2.0" in t:
        m = re.search(r"】\s*(\d+)\.", t)
        return "sys2", "2.0 轮回化势诀", int(m.group(1)) if m else 99
    if "趋势量化" in t:
        return "sys3", "3.0 Avalon与量化", 1
    if "技术指标到底能不能赚钱" in t:
        return "sys3", "3.0 Avalon与量化", 2
    if "Avalon 3.0" in t or "趋势通正式版" in t:
        return "sys3", "3.0 Avalon与量化", 3
    if "长假训练特辑 - 1" in t:
        return "train", "实战盲训", 1
    if "长假训练特辑 - 2" in t:
        return "train", "实战盲训", 2
    if "长假训练特辑 - 3" in t:
        return "train", "实战盲训", 3
    if "期货训练演示" in t:
        return "train", "实战盲训", 4
    return "train", "实战盲训", 5


def _extract_course_date(title: str, analyzed_at: str) -> str:
    m = re.search(r"\b(26\d{4})\b", title or "")
    if m:
        ymd = m.group(1)
        return f"20{ymd[:2]}-{ymd[2:4]}-{ymd[4:6]}"
    if analyzed_at and len(analyzed_at) >= 10:
        return analyzed_at[:10]
    return ""


def build_digest(bili_reports_path: pathlib.Path = DEFAULT_BILI_REPORTS) -> dict:
    episodes = []

    # 1. Daily review videos from reviews_bundle.json
    if REVIEWS_JSON.exists():
        rb = json.loads(REVIEWS_JSON.read_text(encoding="utf-8"))
        for date_key, item in (rb.get("eveningReviews") or {}).items():
            if not isinstance(item, dict) or item.get("status") != "aligned":
                continue
            bvid = str(item.get("bvid") or "").strip()
            if not bvid:
                continue
            gv = item.get("gengguiView") or {}
            takeaways = []
            for label, field in (
                ("盘面定性", "regime"),
                ("仓位要求", "positionCap"),
                ("核心点位", "keyPoints"),
                ("跨市场动向", "crossMarket"),
            ):
                val = _clean_text(gv.get(field) or "", max_len=200)
                if val:
                    takeaways.append(f"{label} — {val}" if not val.startswith(label) else val)
            diff = _clean_text(item.get("diffNote") or "", max_len=210)
            episodes.append({
                "id": f"daily_{date_key}_{bvid}",
                "series": "daily",
                "seriesLabel": "每日复盘",
                "epNo": 0,
                "date": date_key,
                "bvid": bvid,
                "title": str(item.get("title") or "").strip(),
                "duration": str(item.get("duration") or ""),
                "url": f"https://www.bilibili.com/video/{bvid}",
                "summary": _clean_text(gv.get("regime") or diff, max_len=160),
                "takeaways": takeaways[:4],
                "boardEvidence": [diff] if diff else [],
                "pitfalls": [],
            })

    episodes.sort(key=lambda x: x.get("date") or "", reverse=True)

    # 2. All 32 full course / training reports from bili-nightwatch
    course_items = []
    batch_notes = {}
    if bili_reports_path.exists():
        bd = json.loads(bili_reports_path.read_text(encoding="utf-8"))
        for bs in bd.get("batchSummaries") or []:
            bid = bs.get("batch_id") or ""
            if bid:
                batch_notes[bid] = _clean_text(bs.get("one_liner") or bs.get("synthesis") or "", max_len=180)
        for rep in bd.get("reports") or []:
            title = str(rep.get("title") or "").strip()
            bvid = str(rep.get("bvid") or "").strip()
            if not title or not bvid:
                continue
            series, series_label, ep_no = _classify_report(title)
            takeaways = [
                _clean_text(x, max_len=210)
                for x in (rep.get("key_takeaways") or [])[:4]
                if _clean_text(x, max_len=210)
            ]
            board_ev = [
                _clean_text(x, max_len=190)
                for x in (rep.get("visual_board_details") or [])[:2]
                if _clean_text(x, max_len=190)
            ]
            pitfalls = [
                _clean_text(x, max_len=190)
                for x in (rep.get("blindspots_or_risks") or [])[:2]
                if _clean_text(x, max_len=190)
            ]
            course_items.append({
                "id": str(rep.get("job_id") or f"{series}_{ep_no}_{bvid}"),
                "series": series,
                "seriesLabel": series_label,
                "epNo": ep_no,
                "date": _extract_course_date(title, str(rep.get("analyzed_at") or "")),
                "bvid": bvid,
                "title": title,
                "duration": _fmt_duration(rep.get("duration_sec")),
                "url": str(rep.get("url") or f"https://www.bilibili.com/video/{bvid}"),
                "summary": _clean_text(rep.get("one_liner") or "", max_len=230),
                "takeaways": takeaways,
                "boardEvidence": board_ev,
                "pitfalls": pitfalls,
            })

    series_order = {"sys1": 1, "sys2": 2, "sys3": 3, "train": 4}
    course_items.sort(key=lambda x: (series_order.get(x["series"], 9), int(x.get("epNo") or 99)))
    all_episodes = episodes + course_items

    counts = {}
    for ep in all_episodes:
        counts[ep["series"]] = counts.get(ep["series"], 0) + 1

    series_overview = [
        {
            "key": "daily",
            "label": "每日复盘",
            "count": counts.get("daily", 0),
            "desc": "每日收盘后对齐 UP 主最新行情复盘与观点验证，有新视频自动追加入库。",
        },
        {
            "key": "sys1",
            "label": "1.0 体系",
            "count": counts.get("sys1", 0),
            "desc": batch_notes.get("genggui_1_0") or "12 期从零构建交易系统：对数高压线、大盘四维筛选、5m/30m 真实放量与 7%–13% 物理硬止损。",
        },
        {
            "key": "sys2",
            "label": "2.0 轮回化势诀",
            "count": counts.get("sys2", 0),
            "desc": batch_notes.get("genggui_2_0") or "12 期轮回化势诀：大盘四档总仓位阀门、3×3 九宫格股池分级与反手突破规范。",
        },
        {
            "key": "sys3",
            "label": "3.0 Avalon",
            "count": counts.get("sys3", 0),
            "desc": batch_notes.get("genggui_3_0") or "去斜向趋势线与滞后指标，水平箱体配合 1%–2% 以损定仓与蒙特卡洛仓位上限。",
        },
        {
            "key": "train",
            "label": "实战盲训",
            "count": counts.get("train", 0),
            "desc": batch_notes.get("genggui_training") or "5 期盲测复盘实录：条件单预埋、盘中硬损不犹豫与连续亏损期生存规律。",
        },
    ]

    return {
        "version": "1.0",
        "updatedAt": dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds"),
        "totalCount": len(all_episodes),
        "seriesOverview": series_overview,
        "episodes": all_episodes,
    }


def main():
    digest = build_digest()
    OUT_DIGEST_JSON.write_text(
        json.dumps(digest, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
        newline="\n",
    )
    print(f"[video-digest] Wrote {digest['totalCount']} episodes -> {OUT_DIGEST_JSON} ({OUT_DIGEST_JSON.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
