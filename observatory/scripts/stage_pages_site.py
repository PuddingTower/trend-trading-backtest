#!/usr/bin/env python3
"""
Stage a clean, ASCII-only static site directory for GitHub Pages deployment (Candle Ledger v2.0),
combining Vite precompiled dist/ assets, <1 KB legacy redirect shells, PWA manifests/SW,
and observatory/data/ JSON + sharded bar chunks.
"""

import argparse
import pathlib
import shutil
import sys
import time

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
DIST_DIR = REPO_ROOT / "dist"

EXTRA_ROOT_FILES = [
    "sw-genggui.js",
    "manifest.webmanifest",
    "genggui.webmanifest",
]

COPY_DIRS = [
    "observatory/data",
    "examples",
]

LEGACY_REDIRECT_SHELLS = [
    "genggui.html",
    "observatory/index.html",
    "uzi.html",
    "incubator.html",
    "futures.html",
    "ashare.html",
    "futures_replay_trader.html",
    "trendline_algorithms.html",
]

REQUIRED_NON_EMPTY = [
    ("index.html", 300),
    ("replay.html", 300),
    ("genggui.html", 200),
    ("observatory/index.html", 200),
    ("uzi.html", 200),
    ("incubator.html", 200),
    ("futures.html", 200),
    ("ashare.html", 200),
    ("futures_replay_trader.html", 200),
    ("trendline_algorithms.html", 200),
    ("sw-genggui.js", 1000),
    ("manifest.webmanifest", 300),
    ("genggui.webmanifest", 300),
    ("assets/favicon.svg", 100),
    ("observatory/data/portal_snapshot.json", 1000),
    ("observatory/data/sectors_index.json", 1000),
    ("observatory/data/market_bundle.json", 1000),
    ("observatory/data/gemini_task_brief.json", 500),
    ("observatory/data/uzi_shards.json", 300),
    ("observatory/data/weekly_audit.json", 500),
    ("observatory/data/strategy_incubator.json", 100),
    ("observatory/visual_cards/visual_critic_rubric.md", 300),
    ("observatory/bili_latest/manifest.json", 60),
    ("observatory/bili_pending/index.json", 20),
]

FORBIDDEN_STAGE_PATHS = {
    "assets/vendor/tailwindcss-3.4.17.js",
}


def _assert_ascii_path(rel_posix: str) -> None:
    if any(ord(ch) > 127 for ch in rel_posix):
        raise ValueError(f"Non-ASCII path found in staged site: {rel_posix}")


def _build_uzi_fallback_chunk(code: str, bars: list, uzi_item: dict, trade_date: str) -> dict:
    """Build a valid v2.0 bars_chunks/{code}.json payload from real cached/fetched bars + UZI metadata."""
    detail = dict(uzi_item or {})
    detail["code"] = code
    if bars:
        closes = [float(b[4]) for b in bars]
        highs = [float(b[2]) for b in bars]
        lows = [float(b[3]) for b in bars]
        last = bars[-1]
        prev = bars[-2] if len(bars) >= 2 else last
        c_now = float(last[4])
        c_prev = float(prev[4])
        detail.setdefault("close", round(c_now, 2))
        if "chgPct" not in detail and c_prev > 0:
            detail["chgPct"] = round((c_now / c_prev - 1.0) * 100.0, 2)
        prior20 = bars[-21:-1] if len(bars) >= 21 else bars[:-1]
        if prior20:
            hi20 = round(max(float(b[2]) for b in prior20), 2)
            lo20 = round(min(float(b[3]) for b in prior20), 2)
            detail.setdefault("hi20", hi20)
            detail.setdefault("lo20", lo20)
            detail.setdefault("box20", [lo20, hi20])
        try:
            if str(SCRIPT_DIR) not in sys.path:
                sys.path.insert(0, str(SCRIPT_DIR))
            import sectors_scanner as ss

            if not detail.get("pLine") and len(bars) >= 25:
                pl = ss.solve_log_left_wrapping_line(bars, lookback=min(95, len(bars)))
                if pl.get("valid"):
                    detail["pLine"] = pl
            if not detail.get("keyLevels") and detail.get("lo20") and detail.get("hi20"):
                detail["keyLevels"] = ss.extract_physical_key_levels(
                    bars, float(detail["lo20"]), float(detail["hi20"])
                )
        except Exception:
            pass
    return {
        "version": "2.0",
        "kind": "stock",
        "code": code,
        "tradeDate": trade_date or (str(bars[-1][0]) if bars else ""),
        "detail": detail,
        "bars": bars[-95:],
    }


def backfill_uzi_chunks_for_staged_site(
    out_dir: pathlib.Path,
    data_dir: pathlib.Path = None,
    allow_network: bool = False,
) -> int:
    """
    Ensure every UZI-screened stock in uzi_overlay.json (latest run) & uzi_shards.json has a real
    bars_chunks/{code}.json file inside the staged site so Radar/UZI never hits HTTP 404/503 blank charts.
    Uses local real caches (arena_cn_active_bars.json, arena_etf_bars.json, sectors_bundle.json) first,
    and optionally fetches missing real qfq bars via sectors_scanner when allow_network=True.
    """
    import concurrent.futures
    import json as _json
    import re as _re

    src_data = pathlib.Path(data_dir) if data_dir is not None else (REPO_ROOT / "observatory" / "data")
    chunks_dir = out_dir / "observatory" / "data" / "bars_chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)

    uzi_by_code: dict = {}
    trade_date = ""
    overlay_p = src_data / "uzi_overlay.json"
    if overlay_p.exists():
        try:
            ov = _json.loads(overlay_p.read_text(encoding="utf-8-sig"))
            runs = ov.get("runs") or []
            if runs and isinstance(runs[0], dict):
                trade_date = str(runs[0].get("tradeDate") or "")
                for it in (runs[0].get("items") or []):
                    c = str((it or {}).get("code") or "").strip()
                    if c:
                        uzi_by_code[c] = it
        except Exception:
            pass

    shards_p = src_data / "uzi_shards.json"
    if shards_p.exists():
        try:
            sh = _json.loads(shards_p.read_text(encoding="utf-8-sig"))
            for c in (sh.get("allCodes") or []):
                cs = str(c or "").strip()
                if cs and cs not in uzi_by_code:
                    uzi_by_code[cs] = {"code": cs}
        except Exception:
            pass

    missing = [
        c for c in uzi_by_code
        if _re.match(r"^[A-Za-z0-9_-]+$", c) and not (chunks_dir / f"{c}.json").exists()
    ]
    if not missing:
        return 0

    local_bar_maps: list = []
    for fname, key in (
        ("sectors_bundle.json", "stockBars"),
        ("arena_cn_active_bars.json", "stockBars"),
        ("arena_etf_bars.json", "etfBars"),
    ):
        fp = src_data / fname
        if fp.exists():
            try:
                doc = _json.loads(fp.read_text(encoding="utf-8-sig"))
                bmap = doc.get(key)
                if isinstance(bmap, dict):
                    local_bar_maps.append(bmap)
            except Exception:
                pass

    resolved_bars: dict = {}
    still_missing: list = []
    for c in missing:
        best_bars = []
        for bm in local_bar_maps:
            cand = bm.get(c) or []
            if len(cand) > len(best_bars):
                best_bars = cand
        if len(best_bars) >= 15:
            resolved_bars[c] = best_bars
        else:
            still_missing.append(c)

    if allow_network and still_missing:
        try:
            if str(SCRIPT_DIR) not in sys.path:
                sys.path.insert(0, str(SCRIPT_DIR))
            import sectors_scanner as ss

            def _fetch_one(code_s: str):
                try:
                    _, fbars = ss.fetch_tencent_stock_qfq(code_s, count=110)
                    return code_s, fbars
                except Exception:
                    return code_s, []

            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                for code_s, fbars in pool.map(_fetch_one, still_missing):
                    if fbars and len(fbars) >= 15:
                        resolved_bars[code_s] = fbars
        except Exception as exc:
            print(f"[stage-pages] WARN UZI chunk network backfill failed (non-fatal): {exc}", file=sys.stderr)

    written = 0
    for code_s, bars in resolved_bars.items():
        chunk_obj = _build_uzi_fallback_chunk(code_s, bars, uzi_by_code.get(code_s) or {}, trade_date)
        raw = _json.dumps(chunk_obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        (chunks_dir / f"{code_s}.json").write_text(raw, encoding="utf-8", newline="\n")
        written += 1

    if written > 0:
        print(
            f"[stage-pages] Backfilled {written}/{len(missing)} missing UZI stock shard(s) "
            f"into {chunks_dir} (allow_network={allow_network})"
        )
    return written


def _restore_cached_bili_pack(
    cache_bvid_dir: pathlib.Path,
    dst_dir: pathlib.Path,
    require_audio_if_ffmpeg: bool,
    require_asr: bool,
):
    """Restore a cached per-BVID pack into dst_dir if still valid for current ffmpeg/ASR capabilities."""
    import json as _json

    raw_manifest_p = cache_bvid_dir / "_raw_pack_manifest.json"
    if not raw_manifest_p.exists():
        return None
    try:
        m = _json.loads(raw_manifest_p.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(m, dict) or not m.get("bvid"):
        return None

    has_ffmpeg_now = bool(shutil.which("ffmpeg"))
    audio_name = str(m.get("audio_file") or "").strip()
    if require_audio_if_ffmpeg and has_ffmpeg_now and not audio_name:
        # Cached under a runner without ffmpeg (or degraded run); re-pack now that ffmpeg is present
        if not bool(m.get("has_ffmpeg")) or float(m.get("stream_coverage_sec") or 0.0) > 0:
            return None
    if audio_name and not (cache_bvid_dir / audio_name).exists():
        return None
    if require_asr and audio_name and not (m.get("subtitles") or []):
        return None

    restored_kfs = []
    for kf_src in (m.get("saved_keyframes") or []):
        kf_name = pathlib.Path(str(kf_src)).name
        src_kf = cache_bvid_dir / kf_name
        if src_kf.exists() and src_kf.stat().st_size > 100:
            dst_kf = dst_dir / kf_name
            shutil.copy2(src_kf, dst_kf)
            restored_kfs.append(str(dst_kf))
    if not restored_kfs and not audio_name:
        return None

    if audio_name:
        shutil.copy2(cache_bvid_dir / audio_name, dst_dir / audio_name)
    tr_name = str(m.get("transcript_file") or "").strip()
    if tr_name and (cache_bvid_dir / tr_name).exists():
        shutil.copy2(cache_bvid_dir / tr_name, dst_dir / tr_name)

    m = dict(m)
    m["saved_keyframes"] = restored_kfs
    return m


def _save_cached_bili_pack(cache_bvid_dir: pathlib.Path, src_dir: pathlib.Path, raw_manifest: dict) -> None:
    import json as _json

    if cache_bvid_dir.exists():
        shutil.rmtree(cache_bvid_dir, ignore_errors=True)
    cache_bvid_dir.mkdir(parents=True, exist_ok=True)
    audio_name = str(raw_manifest.get("audio_file") or "").strip()
    if audio_name and (src_dir / audio_name).exists():
        shutil.copy2(src_dir / audio_name, cache_bvid_dir / audio_name)
    tr_name = str(raw_manifest.get("transcript_file") or "").strip()
    if tr_name and (src_dir / tr_name).exists():
        shutil.copy2(src_dir / tr_name, cache_bvid_dir / tr_name)
    for kf_src in (raw_manifest.get("saved_keyframes") or []):
        src_kf = pathlib.Path(str(kf_src))
        if src_kf.exists() and src_kf.stat().st_size > 100:
            shutil.copy2(src_kf, cache_bvid_dir / src_kf.name)
    (cache_bvid_dir / "_raw_pack_manifest.json").write_text(
        _json.dumps(raw_manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def stage_site(
    out_dir: pathlib.Path,
    require_visual_cards: bool = False,
    fetch_uzi_chunks: bool = False,
    bili_cache_dir: pathlib.Path = None,
    enable_asr: bool = False,
) -> int:
    dist_index = DIST_DIR / "index.html"
    if not dist_index.exists():
        raise FileNotFoundError(
            f"Missing Vite build artifact {dist_index}; run 'npm run build' before stage_pages_site.py"
        )

    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Always write .nojekyll so GitHub Pages serves all paths verbatim
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")

    copied = 0

    # 1) Copy precompiled Vite dist/ (index.html, hashed assets/*, PWA icons, <1KB redirect shells)
    for src in sorted(DIST_DIR.rglob("*")):
        if not src.is_file():
            continue
        rel = src.relative_to(DIST_DIR)
        rel_posix = rel.as_posix()
        if rel_posix in FORBIDDEN_STAGE_PATHS:
            continue
        _assert_ascii_path(rel_posix)
        dst = out_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied += 1

    # 2) Ensure latest root PWA Service Worker & manifests are copied
    for rel_name in EXTRA_ROOT_FILES:
        src = REPO_ROOT / rel_name
        if not src.exists():
            raise FileNotFoundError(f"Missing required root file: {src}")
        _assert_ascii_path(rel_name)
        dst = out_dir / rel_name
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied += 1

    # 3) Copy observatory/data/ (including sectors_index.json & bars_chunks/*.json) + examples/
    for rel_dir in COPY_DIRS:
        src_dir = REPO_ROOT / rel_dir
        if not src_dir.exists():
            continue
        for src in sorted(src_dir.rglob("*")):
            if not src.is_file():
                continue
            if "__pycache__" in src.parts or src.suffix in (".pyc", ".pyo"):
                continue
            rel = src.relative_to(REPO_ROOT)
            rel_posix = rel.as_posix()
            if rel_posix in FORBIDDEN_STAGE_PATHS:
                continue
            _assert_ascii_path(rel_posix)
            dst = out_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            copied += 1

    # 3b) Stage static visual-critic rubric & pre-rendered K-line PNG cards (never committed to git)
    vc_dir = out_dir / "observatory" / "visual_cards"
    vc_dir.mkdir(parents=True, exist_ok=True)
    rubric_src = REPO_ROOT / "observatory" / "prompts" / "visual_critic_rubric.md"
    if not rubric_src.exists():
        raise FileNotFoundError(f"Missing visual critic rubric: {rubric_src}")
    shutil.copy2(rubric_src, vc_dir / "visual_critic_rubric.md")
    copied += 1

    try:
        if str(SCRIPT_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPT_DIR))
        import render_visual_cards

        vc_manifest = render_visual_cards.render_all_shard_cards(vc_dir)
        vc_count = int(vc_manifest.get("count") or 0)
        copied += vc_count + 1  # PNGs + manifest.json
        print(f"[stage-pages] Rendered {vc_count} visual K-line card(s) -> {vc_dir}")
    except ImportError as exc:
        if require_visual_cards:
            raise RuntimeError(f"Visual card rendering required but dependency missing: {exc}") from exc
        print(f"[stage-pages] WARN skipping visual K-line PNG cards (optional dep missing): {exc}", file=sys.stderr)

    # 3c) Stage pending Bilibili videos (voice audio.m4a + HD/timeline keyframes) for zero-clone Gemini Task
    import json as _json
    bili_dir = out_dir / "observatory" / "bili_latest"
    bili_dir.mkdir(parents=True, exist_ok=True)
    pending_root = out_dir / "observatory" / "bili_pending"
    pending_root.mkdir(parents=True, exist_ok=True)
    base_pages = "https://puddingtower.github.io/trend-trading-backtest/observatory/"
    pending_index: dict = {
        "count": 0,
        "items": [],
    }
    bili_manifest: dict = {
        "bvid": "",
        "title": "",
        "date": "",
        "status": "empty",
        "keyframeUrls": [],
        "topComments": [],
        "danmakuSample": [],
    }
    brief_path = REPO_ROOT / "observatory" / "data" / "gemini_task_brief.json"
    if brief_path.exists():
        try:
            brief_doc = _json.loads(brief_path.read_text(encoding="utf-8"))
            bl = brief_doc.get("biliLatest") or {}
            pending_list = list(bl.get("pendingVideos") or [])[:4]
            latest_bvid = str(bl.get("latestDailyBvid") or "").strip()
            latest_title = str(bl.get("latestDailyTitle") or "").strip()
            latest_date = str(bl.get("latestDailyDate") or "").strip()

            if str(SCRIPT_DIR) not in sys.path:
                sys.path.insert(0, str(SCRIPT_DIR))
            import bili_agent_toolkit as bat

            effective_asr = bool(enable_asr and bat.is_asr_available())
            if enable_asr and not effective_asr:
                print(
                    "[stage-pages] WARN --enable-asr requested but sherpa-onnx or ffmpeg unavailable; "
                    "continuing without ASR",
                    file=sys.stderr,
                )
            cache_root = pathlib.Path(bili_cache_dir).expanduser() if bili_cache_dir else None
            if cache_root is not None and cache_root.exists():
                keep_bvids = {str(pv.get("bvid") or "").strip() for pv in pending_list if pv.get("bvid")}
                for stale_entry in list(cache_root.iterdir()):
                    if stale_entry.is_dir() and stale_entry.name not in keep_bvids:
                        shutil.rmtree(stale_entry, ignore_errors=True)

            first_staged_meta = None
            first_staged_dir = None
            for pv in pending_list:
                pbvid = str(pv.get("bvid") or "").strip()
                if not pbvid:
                    continue
                pv_dir = pending_root / pbvid
                pv_dir.mkdir(parents=True, exist_ok=True)
                pv_base = base_pages + "bili_pending/" + pbvid + "/"
                item_manifest: dict = {
                    "bvid": pbvid,
                    "title": str(pv.get("title") or ""),
                    "date": str(pv.get("date") or ""),
                    "kind": str(pv.get("kind") or "daily"),
                    "duration": str(pv.get("duration") or ""),
                    "status": "metadata_only",
                    "modality": "timeline_frames_only",
                    "isUpowerExclusive": False,
                    "streamCoverageSec": 0.0,
                    "audioUrl": "",
                    "transcriptUrl": "",
                    "transcriptSource": "",
                    "hasTranscript": False,
                    "transcriptChars": 0,
                    "keyframeUrls": [],
                    "keyframeTimestamps": [],
                    "subtitles": [],
                    "topComments": [],
                    "danmakuSample": [],
                }
                try:
                    m = None
                    from_cache = False
                    if cache_root is not None:
                        m = _restore_cached_bili_pack(
                            cache_root / pbvid,
                            pv_dir,
                            require_audio_if_ffmpeg=True,
                            require_asr=effective_asr,
                        )
                        from_cache = m is not None
                    if m is None:
                        m = bat.pack_video_for_pages(
                            pbvid,
                            str(pv_dir),
                            max_keyframes=12,
                            enable_asr=effective_asr,
                        )
                        if cache_root is not None:
                            try:
                                _save_cached_bili_pack(cache_root / pbvid, pv_dir, m)
                            except Exception as c_exc:
                                print(f"[stage-pages] WARN saving bili cache for {pbvid} failed: {c_exc}", file=sys.stderr)

                    kf_urls = []
                    for kf_src in (m.get("saved_keyframes") or []):
                        src_p = pathlib.Path(kf_src)
                        if src_p.exists() and src_p.stat().st_size > 100:
                            kf_urls.append(pv_base + src_p.name)
                            copied += 1
                    audio_name = str(m.get("audio_file") or "").strip()
                    audio_url = (pv_base + audio_name) if (audio_name and (pv_dir / audio_name).exists()) else ""
                    if audio_url:
                        copied += 1
                    tr_name = str(m.get("transcript_file") or "").strip()
                    tr_url = (pv_base + tr_name) if (tr_name and (pv_dir / tr_name).exists()) else ""
                    if tr_url:
                        copied += 1
                    subs = (m.get("subtitles") or [])[:300]
                    tr_chars = sum(len(str(x)) for x in subs)
                    tr_src = str(m.get("transcript_source") or ("bili_subtitle" if subs else "")).strip()
                    item_manifest.update({
                        "title": str(m.get("title") or pv.get("title") or ""),
                        "durationSec": m.get("duration_sec"),
                        "isUpowerExclusive": bool(m.get("is_upower_exclusive")),
                        "streamCoverageSec": float(m.get("stream_coverage_sec") or 0.0),
                        "modality": str(m.get("modality") or "timeline_frames_only"),
                        "status": "ready" if (audio_url or kf_urls or subs) else "metadata_only",
                        "audioUrl": audio_url,
                        "transcriptUrl": tr_url,
                        "transcriptSource": tr_src,
                        "hasTranscript": bool(subs),
                        "transcriptChars": tr_chars,
                        "keyframeCount": len(kf_urls),
                        "keyframeUrls": kf_urls,
                        "keyframeTimestamps": (m.get("keyframe_timestamps") or [])[:len(kf_urls)],
                        "subtitles": subs,
                        "topComments": (m.get("top_comments") or [])[:10],
                        "danmakuSample": (m.get("danmaku_sample") or [])[:80],
                    })
                    print(
                        f"[stage-pages] Packed pending {pbvid} ({item_manifest['modality']}, "
                        f"audio={'yes' if audio_url else 'no'}, transcript={tr_src or 'none'}/{tr_chars}ch, "
                        f"kf={len(kf_urls)}, cache={'hit' if from_cache else 'miss'})"
                    )
                except Exception as exc:
                    item_manifest["fallbackError"] = f"{type(exc).__name__}: {str(exc)[:180]}"
                    print(f"[stage-pages] WARN packing pending {pbvid} skipped (non-fatal): {exc}", file=sys.stderr)
                (pv_dir / "manifest.json").write_text(
                    _json.dumps(item_manifest, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
                copied += 1
                pending_index["items"].append({
                    "bvid": pbvid,
                    "title": item_manifest["title"],
                    "date": item_manifest["date"],
                    "kind": item_manifest["kind"],
                    "duration": item_manifest["duration"],
                    "status": item_manifest["status"],
                    "modality": item_manifest["modality"],
                    "isUpowerExclusive": item_manifest["isUpowerExclusive"],
                    "streamCoverageSec": item_manifest["streamCoverageSec"],
                    "manifestUrl": pv_base + "manifest.json",
                    "audioUrl": item_manifest["audioUrl"],
                    "transcriptUrl": item_manifest["transcriptUrl"],
                    "hasTranscript": item_manifest["hasTranscript"],
                    "transcriptSource": item_manifest["transcriptSource"],
                    "transcriptChars": item_manifest["transcriptChars"],
                    "keyframeCount": len(item_manifest["keyframeUrls"]),
                })
                if first_staged_meta is None:
                    first_staged_meta = item_manifest
                    first_staged_dir = pv_dir

            if first_staged_meta is not None and first_staged_dir is not None:
                bili_manifest = dict(first_staged_meta)
                mirrored_kfs = []
                for idx_m, kf_url in enumerate(first_staged_meta.get("keyframeUrls") or [], start=1):
                    fname = kf_url.rsplit("/", 1)[-1]
                    src_f = first_staged_dir / fname
                    if src_f.exists():
                        dst_name = f"kf_{idx_m:02d}{src_f.suffix}"
                        shutil.copy2(src_f, bili_dir / dst_name)
                        mirrored_kfs.append(base_pages + "bili_latest/" + dst_name)
                        copied += 1
                bili_manifest["keyframeUrls"] = mirrored_kfs
                src_audio = first_staged_dir / "audio.m4a"
                if src_audio.exists() and src_audio.stat().st_size > 1024:
                    shutil.copy2(src_audio, bili_dir / "audio.m4a")
                    bili_manifest["audioUrl"] = base_pages + "bili_latest/audio.m4a"
                    copied += 1
                src_tr = first_staged_dir / "transcript.txt"
                if src_tr.exists() and src_tr.stat().st_size > 0:
                    shutil.copy2(src_tr, bili_dir / "transcript.txt")
                    bili_manifest["transcriptUrl"] = base_pages + "bili_latest/transcript.txt"
                    copied += 1
            elif latest_bvid:
                bili_manifest.update({
                    "bvid": latest_bvid,
                    "title": latest_title,
                    "date": latest_date,
                    "status": "all_digested",
                })
        except Exception as exc:
            print(f"[stage-pages] WARN reading gemini_task_brief.json for bili_pending failed: {exc}", file=sys.stderr)
    pending_index["count"] = len(pending_index["items"])
    (pending_root / "index.json").write_text(
        _json.dumps(pending_index, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    copied += 1
    (bili_dir / "manifest.json").write_text(_json.dumps(bili_manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    copied += 1

    # 3d) Backfill any missing UZI stock bar chunks into staged _site/observatory/data/bars_chunks/
    copied += backfill_uzi_chunks_for_staged_site(
        out_dir,
        data_dir=REPO_ROOT / "observatory" / "data",
        allow_network=bool(require_visual_cards or fetch_uzi_chunks),
    )

    # 4) Integrity gates: zero-byte check, forbidden JIT check, <1KB redirect shells, non-empty required files
    zero_files = []
    for p in out_dir.rglob("*"):
        if not p.is_file():
            continue
        rel_posix = p.relative_to(out_dir).as_posix()
        _assert_ascii_path(rel_posix)
        if rel_posix in FORBIDDEN_STAGE_PATHS:
            raise RuntimeError(f"Forbidden legacy runtime found in staged site: {rel_posix}")
        if p.name != ".nojekyll" and p.stat().st_size == 0:
            zero_files.append(rel_posix)
    if zero_files:
        raise RuntimeError(f"Zero-byte files detected in staged site: {zero_files}")

    for shell_rel in LEGACY_REDIRECT_SHELLS:
        sp = out_dir / shell_rel
        if not sp.exists():
            root_shell = REPO_ROOT / shell_rel
            if root_shell.exists():
                sp.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(root_shell, sp)
                copied += 1
            else:
                raise RuntimeError(f"Missing legacy redirect shell in staged site: {shell_rel}")
        sz = sp.stat().st_size
        if sz >= 1024:
            raise RuntimeError(f"Legacy redirect shell must stay < 1 KB: {shell_rel} (size={sz})")

    if require_visual_cards:
        vc_manifest_p = out_dir / "observatory" / "visual_cards" / "manifest.json"
        if not vc_manifest_p.exists() or vc_manifest_p.stat().st_size < 60:
            raise RuntimeError(f"Required visual cards manifest missing or too small: {vc_manifest_p}")
        _json.loads(vc_manifest_p.read_text(encoding="utf-8"))

    for req_rel, min_sz in REQUIRED_NON_EMPTY:
        rp = out_dir / req_rel
        if not rp.exists() or rp.stat().st_size < min_sz:
            size = rp.stat().st_size if rp.exists() else -1
            raise RuntimeError(f"Required site file missing or too small: {req_rel} (size={size}, min={min_sz})")

    assets_dir = out_dir / "assets"
    js_entries = list(assets_dir.glob("index-*.js")) if assets_dir.exists() else []
    css_entries = list(assets_dir.glob("index-*.css")) if assets_dir.exists() else []
    if not js_entries or not css_entries:
        raise RuntimeError("Missing hashed Vite entry bundle assets/index-*.js or assets/index-*.css in staged site")

    chunks_dir = out_dir / "observatory" / "data" / "bars_chunks"
    chunk_files = list(chunks_dir.glob("*.json")) if chunks_dir.exists() else []
    if len(chunk_files) < 90:
        raise RuntimeError(f"Expected >= 90 bar shard files in observatory/data/bars_chunks, got {len(chunk_files)}")

    total_bytes = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    total_kb = total_bytes / 1024.0
    print(f"[stage-pages] Staged {copied} files ({total_kb:.1f} KB) into {out_dir}")
    return copied


def verify_live_site(base_url: str, retries: int = 6, delay_sec: float = 10.0) -> None:
    import requests

    base = base_url.rstrip("/") + "/"
    probes = [
        ("", 300),
        ("index.html", 300),
        ("replay.html", 300),
        ("genggui.html", 200),
        ("observatory/", 200),
        ("uzi.html", 200),
        ("incubator.html", 200),
        ("futures.html", 200),
        ("ashare.html", 200),
        ("sw-genggui.js", 1000),
        ("manifest.webmanifest", 300),
        ("observatory/data/portal_snapshot.json", 1000),
        ("observatory/data/sectors_index.json", 1000),
        ("observatory/data/gemini_task_brief.json", 500),
        ("observatory/data/uzi_shards.json", 300),
        ("observatory/visual_cards/visual_critic_rubric.md", 300),
        ("observatory/visual_cards/manifest.json", 60),
        ("observatory/bili_latest/manifest.json", 60),
        ("observatory/bili_pending/index.json", 20),
    ]
    encodings = ["gzip, deflate", "identity"]

    last_errors = []
    for attempt in range(1, retries + 1):
        errors = []
        for path_part, min_bytes in probes:
            url = base + path_part
            for ae in encodings:
                try:
                    r = requests.get(
                        url,
                        headers={"Accept-Encoding": ae, "Cache-Control": "no-cache", "User-Agent": "gh-pages-smoke/3.0"},
                        timeout=20,
                    )
                    n = len(r.content)
                    etag = r.headers.get("ETag")
                    if r.status_code != 200 or n < min_bytes:
                        errors.append(
                            f"{path_part or '/'} [{ae}] -> status={r.status_code} len={n} (<{min_bytes}) ETag={etag}"
                        )
                except Exception as exc:
                    err_name = type(exc).__name__
                    errors.append(f"{path_part or '/'} [{ae}] -> {err_name}: {exc}")
        if not errors:
            total_probes = len(probes) * len(encodings)
            print(f"[verify-live] All {total_probes} probes passed on attempt {attempt}.")
            return
        last_errors = errors
        err_count = len(errors)
        print(f"[verify-live] Attempt {attempt}/{retries} found {err_count} issue(s):")
        for e in errors:
            print(f"  - {e}")
        if attempt < retries:
            time.sleep(delay_sec)

    joined = "\n".join("  " + e for e in last_errors)
    raise SystemExit("Live GitHub Pages verification failed:\n" + joined)


def main():
    ap = argparse.ArgumentParser(description="Stage clean GitHub Pages artifact & verify live deployment")
    ap.add_argument("--out", metavar="DIR", help="Stage clean static site files into DIR")
    ap.add_argument(
        "--require-visual-cards",
        action="store_true",
        help="Fail staging if matplotlib/numpy are unavailable to render observatory/visual_cards/*.png",
    )
    ap.add_argument(
        "--fetch-uzi-chunks",
        action="store_true",
        help="Fetch missing UZI stock bars over network during staging even without --require-visual-cards",
    )
    ap.add_argument(
        "--bili-cache-dir",
        metavar="DIR",
        default="",
        help="Optional per-BVID disk cache directory to reuse packed audio/keyframes/transcript across CI runs",
    )
    ap.add_argument(
        "--enable-asr",
        action="store_true",
        help="Run local CPU SenseVoiceSmall ASR (sherpa-onnx) on pending Bilibili audio when subtitles are empty",
    )
    ap.add_argument("--verify-url", metavar="URL", help="Probe live deployed GitHub Pages URL across gzip & identity")
    ap.add_argument("--retries", type=int, default=6, help="Number of probe retries for --verify-url")
    ap.add_argument("--delay", type=float, default=10.0, help="Delay seconds between --verify-url retries")
    args = ap.parse_args()

    if args.out:
        stage_site(
            pathlib.Path(args.out),
            require_visual_cards=args.require_visual_cards,
            fetch_uzi_chunks=args.fetch_uzi_chunks,
            bili_cache_dir=pathlib.Path(args.bili_cache_dir) if args.bili_cache_dir else None,
            enable_asr=args.enable_asr,
        )
    if args.verify_url:
        verify_live_site(args.verify_url, retries=args.retries, delay_sec=args.delay)
    if not args.out and not args.verify_url:
        ap.print_help()


if __name__ == "__main__":
    main()
