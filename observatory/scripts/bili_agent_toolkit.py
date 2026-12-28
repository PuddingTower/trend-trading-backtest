#!/usr/bin/env python3
"""
Bilibili AI Agent Watcher & Downloader Toolkit (bili_agent_toolkit.py)
======================================================================
1. 免登录多模态“看视频”模式 (watch):
   - 调用 B 站公开播放器接口 (x/player/pagelist, x/player/v2, x/player/videoshot)
   - 拉取高清 4800x2700 时间轴分镜拼图并基于像素变化率/笔迹密度自动抽取核心课件板书关键帧
   - 同步拉取全量时间戳弹幕 (comment.bilibili.com/<cid>.xml) 与热门评论/置顶笔记/@AI视频小助理摘要
2. 高清音视频与字幕下载模式 (download):
   - 封装 yt-dlp + ffmpeg 处理 B 站 DASH 音画分离 (.m4s) 自动混流为标准 MP4，或仅提取单声道语音 MP3 供多模态模型直听

用法示例:
  python3 bili_agent_toolkit.py watch BV1pNSzY2E7y --out-dir ./bili_watch_out
  python3 bili_agent_toolkit.py download BV1pNSzY2E7y --mode mp4 --cookies-from-browser chrome
  python3 bili_agent_toolkit.py download BV1pNSzY2E7y --mode audio --out-dir ./bili_audio
"""

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET
from pathlib import Path
import numpy as np
import requests
from PIL import Image

DEFAULT_UA = (
    "Mozilla/5.0 (compatible; Google-Agent; "
    "+https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
)
CHROME_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]
OVERSEAS_CDN_MIRRORS = [
    "upos-hz-mirrorakam.akamaized.net",
    "upos-sz-mirroraliov.bilivideo.com",
    "upos-sz-mirrorcos.bilivideo.com",
    "upos-sz-estgcos.bilivideo.com",
]


def get_wbi_mixin_key(s: requests.Session) -> tuple:
    nav = s.get("https://api.bilibili.com/x/web-interface/nav", timeout=10).json()
    data = nav.get("data") or {}
    is_login = bool(data.get("isLogin"))
    wbi_img = data.get("wbi_img") or {}
    img_key = wbi_img.get("img_url", "").rsplit("/", 1)[-1].split(".")[0]
    sub_key = wbi_img.get("sub_url", "").rsplit("/", 1)[-1].split(".")[0]
    raw = img_key + sub_key
    mixin = "".join(raw[i] for i in MIXIN_KEY_ENC_TAB)[:32]
    return mixin, is_login


def sign_wbi(params: dict, mixin_key: str) -> dict:
    p = dict(params)
    p["wts"] = int(time.time())
    clean = {k: re.sub(r"[!'()*]", "", str(v)) for k, v in sorted(p.items())}
    query = urllib.parse.urlencode(clean)
    w_rid = hashlib.md5((query + mixin_key).encode("utf-8")).hexdigest()
    clean["w_rid"] = w_rid
    return clean


def build_mirror_candidates(urls: list) -> list:
    in_actions = os.environ.get("GITHUB_ACTIONS") == "true"
    raw_clean = [u for u in urls if u and "mcdn.bilivideo" not in u and ":8000" not in u and ":8080" not in u]
    base_list = raw_clean or [u for u in urls if u]
    mirrors = []
    for u in base_list:
        parsed = urllib.parse.urlsplit(u)
        if ".bilivideo." in parsed.netloc or ".akamaized.net" in parsed.netloc:
            for host in OVERSEAS_CDN_MIRRORS:
                mirrors.append(urllib.parse.urlunsplit((parsed.scheme, host, parsed.path, parsed.query, parsed.fragment)))
    ordered = (mirrors + base_list) if in_actions else (base_list + mirrors)
    out = []
    seen = set()
    for u in ordered:
        if u and u not in seen:
            seen.add(u)
            out.append(u)
    return out


def download_stream_to_file(s: requests.Session, urls: list, dest: Path, min_bytes: int = 16384) -> bool:
    candidates = build_mirror_candidates(urls)
    headers = {
        "User-Agent": CHROME_UA,
        "Referer": "https://www.bilibili.com/",
        "Origin": "https://www.bilibili.com",
    }
    for url in candidates:
        try:
            with s.get(url, headers=headers, stream=True, timeout=(6, 25)) as r:
                if r.status_code not in (200, 206):
                    continue
                total = 0
                with open(dest, "wb") as f:
                    for chunk in r.iter_content(chunk_size=262144):
                        if chunk:
                            f.write(chunk)
                            total += len(chunk)
                if total >= min_bytes:
                    return True
        except Exception:
            continue
    return False


def _fmt_mmss(sec_val: float) -> str:
    sec = max(0, int(round(sec_val)))
    m, s = divmod(sec, 60)
    return f"{m:02d}:{s:02d}"


def _extract_keyframes_from_video_hd(video_path: Path, out_dir: Path, max_frames: int = 12) -> tuple:
    # Use a short OS temp directory so Windows MAX_PATH (WinError 206) never trips on nested staging paths
    sample_dir = Path(tempfile.mkdtemp(prefix="bili_kf_"))
    try:
        try:
            subprocess.run(
                [
                    "ffmpeg", "-hide_banner", "-loglevel", "error",
                    "-i", str(video_path),
                    "-vf", "fps=1/10,scale='min(1280,iw)':-2",
                    "-q:v", "3",
                    str(sample_dir / "sample_%04d.jpg"),
                ],
                check=False,
                timeout=90,
            )
        except subprocess.TimeoutExpired:
            print(f"[bili-pack] WARN ffmpeg keyframe sampling timed out for {video_path.name}")
        samples = sorted(sample_dir.glob("sample_*.jpg"))
        candidates = []
        for idx, sp in enumerate(samples):
            try:
                im = Image.open(sp).convert("RGB")
                thumb = im.resize((320, 180))
                arr = np.asarray(thumb, dtype=np.float32)
                if arr.mean() < 6.0:
                    continue
                maxc, minc = arr.max(axis=2), arr.min(axis=2)
                ink = ((maxc > 115) & ((maxc - minc) > 45)).mean()
                contrast = arr.std() / 64.0
                edges = np.abs(np.diff(arr, axis=1)).mean() / 32.0
                score = ink * 10.0 + contrast + edges
                t_sec = idx * 10
                candidates.append((score, t_sec, sp, arr))
            except Exception:
                continue
        candidates.sort(key=lambda x: -x[0])
        picked = []
        for item in candidates:
            if all(np.abs(item[3] - p[3]).mean() >= 6.0 for p in picked):
                picked.append(item)
            if len(picked) >= max_frames:
                break
        picked.sort(key=lambda x: x[1])
        saved = []
        timestamps = []
        out_dir.mkdir(parents=True, exist_ok=True)
        for rank, (_, t_sec, sp, _) in enumerate(picked, 1):
            dst = out_dir / f"kf_{rank:02d}.jpg"
            shutil.copy2(sp, dst)
            saved.append(str(dst))
            timestamps.append(_fmt_mmss(t_sec))
        return saved, timestamps
    finally:
        shutil.rmtree(sample_dir, ignore_errors=True)


def _extract_videoshot_timeline(s: requests.Session, bvid: str, cid: int, duration_sec: int, out_dir: Path, max_frames: int = 12) -> tuple:
    vs = (
        s.get(
            "https://api.bilibili.com/x/player/videoshot",
            params={"bvid": bvid, "cid": cid, "index": 1},
            timeout=10,
        ).json().get("data") or {}
    )
    img_list = vs.get("image") or []
    index_arr = vs.get("index") or []
    total_cells = max(len(img_list) * 100, 1)
    candidates = []
    f_idx = 0
    for s_i, img_u in enumerate(img_list):
        full_u = "https:" + img_u if img_u.startswith("//") else img_u
        ir = None
        for attempt in range(3):
            try:
                resp = s.get(full_u, timeout=15)
                if resp.status_code == 200:
                    ir = resp
                    break
            except Exception:
                time.sleep(0.5 * (attempt + 1))
        if ir is None:
            continue
        sheet_p = out_dir / f"_sheet_{s_i}.jpg"
        sheet_p.write_bytes(ir.content)
        im = Image.open(sheet_p).convert("RGB")
        cw, ch = im.size[0] // 10, im.size[1] // 10
        for ry in range(10):
            for rx in range(10):
                cell_idx = f_idx
                f_idx += 1
                crop = im.crop((rx * cw, ry * ch, (rx + 1) * cw, (ry + 1) * ch))
                arr = np.asarray(crop, dtype=np.float32)
                if arr.mean() < 5.0:
                    continue
                maxc, minc = arr.max(axis=2), arr.min(axis=2)
                ink = ((maxc > 120) & ((maxc - minc) > 50)).mean()
                light = (minc > 185).mean()
                score = light * 6.0 + ink * 12.0 + arr.std() / 80.0
                if cell_idx < len(index_arr) and isinstance(index_arr[cell_idx], (int, float)):
                    est_sec = float(index_arr[cell_idx])
                else:
                    est_sec = (cell_idx / float(total_cells)) * max(duration_sec, 1)
                candidates.append((score, est_sec, crop, arr))
        sheet_p.unlink(missing_ok=True)
    # Trim trailing blank grid cells beyond video duration
    if duration_sec > 0:
        candidates = [c for c in candidates if c[1] <= duration_sec + 10]
    candidates.sort(key=lambda x: -x[0])
    picked = []
    for item in candidates:
        if all(np.abs(item[3] - p[3]).mean() >= 6.0 for p in picked):
            picked.append(item)
        if len(picked) >= max_frames:
            break
    picked.sort(key=lambda x: x[1])
    saved = []
    timestamps = []
    for rank, (_, est_sec, crop, _) in enumerate(picked, 1):
        dst = out_dir / f"kf_{rank:02d}.jpg"
        crop.save(dst, quality=92)
        saved.append(str(dst))
        timestamps.append(_fmt_mmss(est_sec))
    return saved, timestamps


def pack_video_for_pages(
    bvid: str,
    out_dir: str,
    max_keyframes: int = 12,
    include_compact_mp4: bool = False,
) -> dict:
    """Zero-cookie pack for GitHub Pages / Gemini Task: voice audio.m4a + HD/timeline keyframes + comments/danmaku."""
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    s = create_session(CHROME_UA)

    view = s.get("https://api.bilibili.com/x/web-interface/view", params={"bvid": bvid}, timeout=12).json().get("data") or {}
    if not view:
        raise RuntimeError(f"Video {bvid} metadata unavailable")
    aid = view.get("aid")
    owner = (view.get("owner") or {}).get("name", "")
    title = str(view.get("title") or bvid).strip()
    desc = str(view.get("desc") or "")[:1500]
    pubdate = int(view.get("pubdate") or 0)
    pubdate_bj = (
        dt.datetime.fromtimestamp(pubdate, tz=dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
        if pubdate
        else ""
    )
    pages = view.get("pages") or []
    p0 = pages[0] if pages else {"cid": view.get("cid"), "duration": view.get("duration", 0)}
    cid = int(p0["cid"])
    duration_sec = int(p0.get("duration") or view.get("duration") or 0)
    is_upower = bool(view.get("is_upower_exclusive"))

    pv2 = s.get("https://api.bilibili.com/x/player/v2", params={"bvid": bvid, "cid": cid}, timeout=10).json().get("data") or {}
    chapters = [vp.get("content") for vp in (pv2.get("view_points") or [])]

    subtitles = []
    for sub in ((pv2.get("subtitle") or {}).get("subtitles") or [])[:2]:
        sub_u = sub.get("subtitle_url") or ""
        if sub_u:
            full_su = "https:" + sub_u if sub_u.startswith("//") else sub_u
            try:
                sj = s.get(full_su, timeout=10).json()
                for b in (sj.get("body") or [])[:600]:
                    sec = int(float(b.get("from", 0)))
                    subtitles.append(f"[{sec // 60:02d}:{sec % 60:02d}] {str(b.get('content', '')).strip()}")
                if subtitles:
                    break
            except Exception:
                pass

    comments = []
    if aid:
        try:
            rep = s.get(
                "https://api.bilibili.com/x/v2/reply",
                params={"type": 1, "oid": aid, "sort": 2, "ps": 20},
                timeout=10,
            ).json().get("data") or {}
            top_upper = (rep.get("upper") or {}).get("top")
            if top_upper:
                comments.append({
                    "author": top_upper["member"]["uname"],
                    "pinned": True,
                    "likes": top_upper.get("like", 0),
                    "message": str(top_upper["content"]["message"])[:800],
                })
            for r in (rep.get("replies") or [])[:11]:
                comments.append({
                    "author": r["member"]["uname"],
                    "pinned": False,
                    "likes": r.get("like", 0),
                    "message": str(r["content"]["message"])[:500],
                })
        except Exception:
            pass

    danmaku_sample = []
    try:
        dm_resp = s.get(f"https://comment.bilibili.com/{cid}.xml", timeout=10)
        dm_resp.encoding = "utf-8"
        root = ET.fromstring(dm_resp.text)
        raw_dm = sorted(
            [
                (round(float(d.attrib["p"].split(",")[0]), 1), (d.text or "").strip())
                for d in root.findall("d")
                if (d.text or "").strip()
            ],
            key=lambda x: x[0],
        )
        step = max(1, len(raw_dm) // 120) if raw_dm else 1
        for t_dm, txt_dm in raw_dm[::step][:120]:
            danmaku_sample.append(f"[{_fmt_mmss(t_dm)}] {txt_dm}")
    except Exception:
        pass

    has_ffmpeg = bool(shutil.which("ffmpeg"))
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"bili_pack_{bvid}_"))
    audio_file = ""
    video_file = ""
    stream_coverage_sec = 0.0
    saved_keyframes = []
    keyframe_timestamps = []
    modality = "timeline_frames_only"

    try:
        mixin_key, _ = get_wbi_mixin_key(s)
        raw_v = None
        raw_a = None

        # 1. Public videos: try full DASH 720P video + clean separate audio (zero-cookie WBI)
        if not is_upower:
            try:
                q_params = sign_wbi({"bvid": bvid, "cid": cid, "qn": 64, "fnval": 4048, "fourk": 1}, mixin_key)
                play = s.get("https://api.bilibili.com/x/player/wbi/playurl", params=q_params, timeout=12).json().get("data") or {}
                dash = play.get("dash") or {}
                dash_dur = float(dash.get("duration") or play.get("timelength", 0) / 1000.0 or 0.0)
                videos = [v for v in (dash.get("video") or []) if int(v.get("id", 0)) <= 64]
                if videos:
                    videos.sort(key=lambda v: (int(v.get("id", 0)), 1 if "avc" in str(v.get("codecs", "")) else 0), reverse=True)
                    cv = videos[0]
                    v_urls = [cv.get("baseUrl", ""), cv.get("base_url", "")] + (cv.get("backupUrl") or cv.get("backup_url") or [])
                    cand_v = tmp_dir / "raw_video.m4s"
                    if download_stream_to_file(s, [u for u in v_urls if u], cand_v, min_bytes=32768):
                        raw_v = cand_v
                        stream_coverage_sec = round(dash_dur or float(duration_sec), 1)
                audios = dash.get("audio") or []
                if audios:
                    audios.sort(key=lambda a: int(a.get("id", 0)), reverse=True)
                    ca = audios[0]
                    a_urls = [ca.get("baseUrl", ""), ca.get("base_url", "")] + (ca.get("backupUrl") or ca.get("backup_url") or [])
                    cand_a = tmp_dir / "raw_audio.m4s"
                    if download_stream_to_file(s, [u for u in a_urls if u], cand_a, min_bytes=8192):
                        raw_a = cand_a
                        if stream_coverage_sec <= 0:
                            stream_coverage_sec = round(dash_dur or float(duration_sec), 1)
            except Exception as exc:
                print(f"[bili-pack] WARN DASH probe failed for {bvid}: {exc}")

        # 2. Fallback / UPOWER preview: WBI try_look=1 muxed MP4
        if raw_a is None and raw_v is None:
            try:
                q_params = sign_wbi({"bvid": bvid, "cid": cid, "qn": 80, "fnval": 1, "fourk": 1, "try_look": 1}, mixin_key)
                play = s.get("https://api.bilibili.com/x/player/wbi/playurl", params=q_params, timeout=12).json().get("data") or {}
                durls = play.get("durl") or []
                if durls:
                    d0 = durls[0]
                    m_urls = [d0.get("url", "")] + (d0.get("backup_url") or [])
                    cand_mp4 = tmp_dir / "raw_muxed.mp4"
                    if download_stream_to_file(s, [u for u in m_urls if u], cand_mp4, min_bytes=16384):
                        raw_v = cand_mp4
                        stream_coverage_sec = round(float(d0.get("length", 0)) / 1000.0, 1)
            except Exception as exc:
                print(f"[bili-pack] WARN try_look fallback failed for {bvid}: {exc}")

        audio_src = raw_a if raw_a is not None else raw_v
        if has_ffmpeg and audio_src is not None:
            dst_audio = out_path / "audio.m4a"
            try:
                proc_a = subprocess.run(
                    [
                        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                        "-i", str(audio_src),
                        "-vn", "-c:a", "aac", "-ac", "1", "-ar", "16000", "-b:a", "24k",
                        "-movflags", "+faststart",
                        str(dst_audio),
                    ],
                    check=False,
                    timeout=90,
                )
                if proc_a.returncode == 0 and dst_audio.exists() and dst_audio.stat().st_size > 1024:
                    audio_file = "audio.m4a"
            except subprocess.TimeoutExpired:
                print(f"[bili-pack] WARN ffmpeg audio encode timed out for {bvid}")
                dst_audio.unlink(missing_ok=True)

        if include_compact_mp4 and has_ffmpeg and raw_v is not None and not is_upower:
            dst_mp4 = out_path / "video.mp4"
            in_args = ["-i", str(raw_v)]
            map_args = []
            if raw_a is not None:
                in_args += ["-i", str(raw_a)]
                map_args = ["-map", "0:v:0", "-map", "1:a:0"]
            try:
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                        *in_args, *map_args,
                        "-vf", "fps=1.0,scale='min(1280,iw)':-2",
                        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ac", "1", "-ar", "16000", "-b:a", "24k",
                        "-movflags", "+faststart",
                        str(dst_mp4),
                    ],
                    check=False,
                    timeout=120,
                )
            except subprocess.TimeoutExpired:
                print(f"[bili-pack] WARN ffmpeg video encode timed out for {bvid}")
                dst_mp4.unlink(missing_ok=True)
            if dst_mp4.exists() and 1024 < dst_mp4.stat().st_size <= 30 * 1024 * 1024:
                video_file = "video.mp4"
            elif dst_mp4.exists():
                dst_mp4.unlink(missing_ok=True)

        full_video_ok = (
            has_ffmpeg
            and raw_v is not None
            and not is_upower
            and duration_sec > 0
            and stream_coverage_sec >= duration_sec * 0.8
        )
        if full_video_ok:
            saved_keyframes, keyframe_timestamps = _extract_keyframes_from_video_hd(raw_v, out_path, max_frames=max_keyframes)
            if audio_file and saved_keyframes:
                modality = "full_audio_and_hd_frames"
        if not saved_keyframes:
            saved_keyframes, keyframe_timestamps = _extract_videoshot_timeline(
                s, bvid, cid, duration_sec, out_path, max_frames=max_keyframes
            )
            if audio_file:
                if not is_upower and duration_sec > 0 and stream_coverage_sec >= duration_sec * 0.8:
                    modality = "full_audio_and_timeline_frames"
                else:
                    modality = "preview_audio_and_full_timeline_frames"
            else:
                modality = "timeline_frames_only"
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    manifest = {
        "bvid": bvid,
        "cid": cid,
        "aid": aid,
        "owner": owner,
        "title": title,
        "description": desc,
        "pubdate_bj": pubdate_bj,
        "duration_sec": duration_sec,
        "is_upower_exclusive": is_upower,
        "stream_coverage_sec": stream_coverage_sec,
        "modality": modality,
        "audio_file": audio_file,
        "video_file": video_file,
        "chapters": chapters,
        "subtitles": subtitles,
        "top_comments_count": len(comments),
        "top_comments": comments,
        "danmaku_sample": danmaku_sample,
        "keyframe_count": len(saved_keyframes),
        "keyframe_timestamps": keyframe_timestamps,
        "saved_keyframes": saved_keyframes,
    }
    (out_path / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(
        f"[bili-pack] {bvid} ({modality}, cov={stream_coverage_sec:.0f}/{duration_sec}s, "
        f"audio={'yes' if audio_file else 'no'}, kf={len(saved_keyframes)}) -> {out_path}"
    )
    return manifest


def create_session(user_agent: str = DEFAULT_UA) -> requests.Session:
    s = requests.Session()
    s.headers.update({"User-Agent": user_agent, "Referer": "https://www.bilibili.com/"})
    try:
        spi = s.get("https://api.bilibili.com/x/frontend/finger/spi", timeout=10).json().get("data", {})
        if "b_3" in spi:
            s.cookies.set("buvid3", spi["b_3"], domain=".bilibili.com")
        if "b_4" in spi:
            s.cookies.set("buvid4", spi["b_4"], domain=".bilibili.com")
    except Exception:
        pass
    return s


def watch_video_headless(bvid: str, out_dir: str, max_keyframes: int = 12, user_agent: str = DEFAULT_UA) -> dict:
    """免登录提取 B 站视频分镜关键帧、章节、热评摘要与时间戳弹幕，供多模态 Agent 直接阅读。"""
    os.makedirs(out_dir, exist_ok=True)
    s = create_session(user_agent)

    pl = s.get("https://api.bilibili.com/x/player/pagelist", params={"bvid": bvid}, timeout=10).json()["data"][0]
    cid = pl["cid"]
    title = pl["part"]
    duration = pl["duration"]

    pv2 = s.get("https://api.bilibili.com/x/player/v2", params={"bvid": bvid, "cid": cid}, timeout=10).json().get("data", {})
    aid = pv2.get("aid")
    chapters = [vp.get("content") for vp in (pv2.get("view_points") or [])]
    subtitles = pv2.get("subtitle", {}).get("subtitles", [])

    # 1. 提取高赞评论、置顶笔记与 @AI视频小助理 摘要
    comments = []
    if aid:
        rep = s.get("https://api.bilibili.com/x/v2/reply", params={"type": 1, "oid": aid, "sort": 2, "ps": 20}, timeout=10).json().get("data", {})
        top_upper = (rep.get("upper") or {}).get("top")
        if top_upper:
            comments.append({
                "author": top_upper["member"]["uname"],
                "pinned": True,
                "likes": top_upper.get("like", 0),
                "message": top_upper["content"]["message"],
            })
        for r in (rep.get("replies") or []):
            comments.append({
                "author": r["member"]["uname"],
                "pinned": False,
                "likes": r.get("like", 0),
                "message": r["content"]["message"],
            })

    # 2. 提取时间戳弹幕
    dm_resp = s.get(f"https://comment.bilibili.com/{cid}.xml", timeout=10)
    dm_resp.encoding = "utf-8"
    root = ET.fromstring(dm_resp.text)
    danmaku = sorted(
        [(round(float(d.attrib["p"].split(",")[0]), 1), (d.text or "").strip()) for d in root.findall("d") if (d.text or "").strip()],
        key=lambda x: x[0],
    )

    # 3. 提取高清时间轴分镜拼图并去重抽取核心板书/PPT 关键帧
    vs = s.get("https://api.bilibili.com/x/player/videoshot", params={"bvid": bvid, "cid": cid, "index": 1}, timeout=10).json().get("data", {})
    candidates = []
    f_idx = 0
    for img_u in (vs.get("image") or []):
        full_u = "https:" + img_u if img_u.startswith("//") else img_u
        ir = s.get(full_u, timeout=15)
        if ir.status_code != 200:
            continue
        sheet_path = os.path.join(out_dir, f"{bvid}_{os.path.basename(full_u)}")
        with open(sheet_path, "wb") as f:
            f.write(ir.content)
        im = Image.open(sheet_path).convert("RGB")
        cw, ch = im.size[0] // 10, im.size[1] // 10
        for ry in range(10):
            for rx in range(10):
                f_idx += 1
                crop = im.crop((rx * cw, ry * ch, (rx + 1) * cw, (ry + 1) * ch))
                arr = np.asarray(crop, dtype=np.float32)
                if arr.mean() < 4.0:
                    continue
                maxc, minc = arr.max(axis=2), arr.min(axis=2)
                ink = ((maxc > 120) & ((maxc - minc) > 50)).mean()
                light = (minc > 185).mean()
                score = light * 8.0 + ink * 12.0 + arr.std() / 100.0
                candidates.append((score, f_idx, crop, arr))

    candidates.sort(key=lambda x: -x[0])
    picked = []
    for item in candidates:
        if all(np.abs(item[3] - p[3]).mean() >= 12.0 for p in picked):
            picked.append(item)
        if len(picked) >= max_keyframes:
            break
    picked.sort(key=lambda x: x[1])

    keyframe_files = []
    for _, fno, crop, _ in picked:
        kf_path = os.path.join(out_dir, f"{bvid}_keyframe_{fno:04d}.png")
        crop.save(kf_path)
        keyframe_files.append(kf_path)

    manifest = {
        "bvid": bvid,
        "cid": cid,
        "aid": aid,
        "title": title,
        "duration_sec": duration,
        "chapters": chapters,
        "subtitles_meta": subtitles,
        "top_comments_count": len(comments),
        "top_comments": comments[:12],
        "danmaku_count": len(danmaku),
        "danmaku_sample": [f"[{int(t//60):02d}:{int(t%60):02d}] {txt}" for t, txt in danmaku[:80]],
        "saved_keyframes": keyframe_files,
    }
    manifest_path = os.path.join(out_dir, f"{bvid}_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    print(f"[OK] Extracted {bvid} ({title}) -> {manifest_path} ({len(keyframe_files)} keyframes)")
    return manifest


def download_video(bvid: str, out_dir: str, mode: str = "mp4", cookies_browser: str = "", cookies_file: str = ""):
    """调用 yt-dlp + ffmpeg 下载 B 站 DASH 高清视频 (mp4) 或轻量级语音轨 (audio) 供 Agent 转写/直听。"""
    os.makedirs(out_dir, exist_ok=True)
    url = bvid if bvid.startswith("http") else f"https://www.bilibili.com/video/{bvid}"
    cmd = ["yt-dlp", "--write-subs", "--write-auto-subs", "--sub-langs", "ai-zh,zh.*"]
    if cookies_browser:
        cmd += ["--cookies-from-browser", cookies_browser]
    elif cookies_file:
        cmd += ["--cookies", cookies_file]

    if mode == "audio":
        cmd += [
            "-f", "bestaudio/best",
            "-x", "--audio-format", "mp3",
            "--postprocessor-args", "ffmpeg:-ac 1 -ar 16000 -b:a 24k",
            "-o", os.path.join(out_dir, "%(id)s_%(title)s.%(ext)s"),
            url,
        ]
    else:
        cmd += [
            "-f", "bestvideo+bestaudio/best",
            "--merge-output-format", "mp4",
            "-o", os.path.join(out_dir, "%(id)s_%(title)s.%(ext)s"),
            url,
        ]
    print("Running:", " ".join(cmd))
    subprocess.run(cmd, check=True)


def main():
    parser = argparse.ArgumentParser(description="Bilibili AI Agent Watcher & Downloader Toolkit")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_watch = sub.add_parser("watch", help="免登录提取分镜板书关键帧、弹幕与评论摘要")
    p_watch.add_argument("bvid", help="B站视频 BV 号，如 BV1pNSzY2E7y")
    p_watch.add_argument("--out-dir", default="./bili_watch_out", help="输出目录")
    p_watch.add_argument("--max-keyframes", type=int, default=12, help="抽取关键帧上限")

    p_dl = sub.add_parser("download", help="通过 yt-dlp + ffmpeg 下载 MP4 视频或单声道语音 MP3")
    p_dl.add_argument("bvid", help="B站视频 BV 号或完整链接")
    p_dl.add_argument("--mode", choices=["mp4", "audio"], default="mp4", help="mp4=完整音画混流, audio=16kHz轻量语音包")
    p_dl.add_argument("--out-dir", default="./bili_downloads", help="保存目录")
    p_dl.add_argument("--cookies-from-browser", default="", help="浏览器名，如 chrome / edge / firefox")
    p_dl.add_argument("--cookies-file", default="", help="Netscape 格式 cookies.txt 路径")

    args = parser.parse_args()
    if args.cmd == "watch":
        watch_video_headless(args.bvid, args.out_dir, args.max_keyframes)
    elif args.cmd == "download":
        download_video(args.bvid, args.out_dir, args.mode, args.cookies_from_browser, args.cookies_file)


if __name__ == "__main__":
    main()
