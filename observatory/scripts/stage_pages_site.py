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
    ("observatory/data/uzi_shards.json", 300),
    ("observatory/data/weekly_audit.json", 500),
    ("observatory/data/strategy_incubator.json", 100),
    ("observatory/visual_cards/visual_critic_rubric.md", 300),
]

FORBIDDEN_STAGE_PATHS = {
    "assets/vendor/tailwindcss-3.4.17.js",
}


def _assert_ascii_path(rel_posix: str) -> None:
    if any(ord(ch) > 127 for ch in rel_posix):
        raise ValueError(f"Non-ASCII path found in staged site: {rel_posix}")


def stage_site(out_dir: pathlib.Path, require_visual_cards: bool = False) -> int:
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
            raise RuntimeError(f"Missing legacy redirect shell in staged site: {shell_rel}")
        sz = sp.stat().st_size
        if sz >= 1024:
            raise RuntimeError(f"Legacy redirect shell must stay < 1 KB: {shell_rel} (size={sz})")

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


def verify_live_site(base_url: str, retries: int = 3, delay_sec: float = 8.0) -> None:
    import requests

    base = base_url.rstrip("/") + "/"
    probes = [
        ("", 300),
        ("index.html", 300),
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
        ("observatory/data/uzi_shards.json", 300),
        ("observatory/visual_cards/visual_critic_rubric.md", 300),
        ("observatory/visual_cards/manifest.json", 60),
    ]
    encodings = ["gzip, deflate, br", "identity"]

    last_errors = []
    for attempt in range(1, retries + 1):
        errors = []
        for path_part, min_bytes in probes:
            url = base + path_part
            for ae in encodings:
                try:
                    r = requests.get(
                        url,
                        headers={"Accept-Encoding": ae, "Cache-Control": "no-cache"},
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
    ap.add_argument("--verify-url", metavar="URL", help="Probe live deployed GitHub Pages URL across gzip & identity")
    ap.add_argument("--retries", type=int, default=3, help="Number of probe retries for --verify-url")
    ap.add_argument("--delay", type=float, default=8.0, help="Delay seconds between --verify-url retries")
    args = ap.parse_args()

    if args.out:
        stage_site(pathlib.Path(args.out), require_visual_cards=args.require_visual_cards)
    if args.verify_url:
        verify_live_site(args.verify_url, retries=args.retries, delay_sec=args.delay)
    if not args.out and not args.verify_url:
        ap.print_help()


if __name__ == "__main__":
    main()
