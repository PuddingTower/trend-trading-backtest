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
import json
import os
import subprocess
import xml.etree.ElementTree as ET
import numpy as np
import requests
from PIL import Image

DEFAULT_UA = (
    "Mozilla/5.0 (compatible; Google-Agent; "
    "+https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
)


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
