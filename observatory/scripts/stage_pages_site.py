#!/usr/bin/env python3
"""
Stage a clean, ASCII-only static site directory for GitHub Pages deployment,
and optionally run post-deploy HTTP smoke checks across gzip & identity encodings.
"""

import argparse
import pathlib
import shutil
import sys
import time

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent

ROOT_FILES = [
    "index.html",
    "genggui.html",
    "uzi.html",
    "incubator.html",
    "futures.html",
    "ashare.html",
    "futures_replay_trader.html",
    "trendline_algorithms.html",
    "sw-genggui.js",
    "manifest.webmanifest",
    "genggui.webmanifest",
]

COPY_DIRS = [
    "assets",
    "src",
    "examples",
    "observatory/data",
]

EXTRA_FILES = [
    "observatory/index.html",
]

REQUIRED_NON_EMPTY = [
    "index.html",
    "genggui.html",
    "observatory/index.html",
    "uzi.html",
    "incubator.html",
    "futures.html",
    "ashare.html",
    "sw-genggui.js",
    "manifest.webmanifest",
    "genggui.webmanifest",
    "assets/theme.css",
    "assets/vendor/tailwindcss-3.4.17.js",
    "src/app/bootPage.js",
    "src/app/shell.html",
    "observatory/data/portal_snapshot.json",
    "observatory/data/market_bundle.json",
    "observatory/data/weekly_audit.json",
    "observatory/data/strategy_incubator.json",
]


def stage_site(out_dir: pathlib.Path) -> int:
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Always write .nojekyll so GitHub Pages serves all paths verbatim
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")

    copied = 0
    for rel in ROOT_FILES + EXTRA_FILES:
        src = REPO_ROOT / rel
        if not src.exists():
            raise FileNotFoundError(f"Missing required site file: {src}")
        dst = out_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied += 1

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
            if any(ord(ch) > 127 for ch in rel_posix):
                raise ValueError(f"Non-ASCII path found in staged site: {rel_posix}")
            dst = out_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            copied += 1

    # Integrity gate: verify every required file exists and is non-zero
    zero_files = []
    for p in out_dir.rglob("*"):
        if p.is_file() and p.name != ".nojekyll" and p.stat().st_size == 0:
            zero_files.append(p.relative_to(out_dir).as_posix())
    if zero_files:
        raise RuntimeError(f"Zero-byte files detected in staged site: {zero_files}")

    for req in REQUIRED_NON_EMPTY:
        rp = out_dir / req
        if not rp.exists() or rp.stat().st_size < 100:
            size = rp.stat().st_size if rp.exists() else -1
            raise RuntimeError(f"Required site file missing or too small: {req} (size={size})")

    total_bytes = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    print(f"[stage-pages] Staged {copied} files ({total_bytes / 1024:.1f} KB) into {out_dir}")
    return copied


def verify_live_site(base_url: str, retries: int = 3, delay_sec: float = 8.0) -> None:
    import requests

    base = base_url.rstrip("/") + "/"
    probes = [
        ("", 10000),
        ("index.html", 10000),
        ("genggui.html", 50000),
        ("observatory/", 50000),
        ("uzi.html", 10000),
        ("incubator.html", 8000),
        ("futures.html", 500),
        ("ashare.html", 500),
        ("sw-genggui.js", 1000),
        ("src/app/bootPage.js", 500),
        ("assets/vendor/tailwindcss-3.4.17.js", 100000),
        ("observatory/data/portal_snapshot.json", 1000),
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
                    if r.status_code != 200 or n < min_bytes:
                        errors.append(
                            f"{path_part or '/'} [{ae}] -> status={r.status_code} len={n} (<{min_bytes}) ETag={r.headers.get('ETag')}"
                        )
                except Exception as exc:
                    errors.append(f"{path_part or '/'} [{ae}] -> {type(exc).__name__}: {exc}")
        if not errors:
            print(f"[verify-live] All {len(probes) * len(encodings)} probes passed on attempt {attempt}.")
            return
        last_errors = errors
        print(f"[verify-live] Attempt {attempt}/{retries} found {len(errors)} issue(s):")
        for e in errors:
            print(f"  - {e}")
        if attempt < retries:
            time.sleep(delay_sec)

    raise SystemExit(
        "Live GitHub Pages verification failed:\n" + "\n".join("  " + e for e in last_errors)
    )


def main():
    ap = argparse.ArgumentParser(description="Stage clean GitHub Pages artifact & verify live deployment")
    ap.add_argument("--out", metavar="DIR", help="Stage clean static site files into DIR")
    ap.add_argument("--verify-url", metavar="URL", help="Probe live deployed GitHub Pages URL across gzip & identity")
    ap.add_argument("--retries", type=int, default=3, help="Number of probe retries for --verify-url")
    ap.add_argument("--delay", type=float, default=8.0, help="Delay seconds between --verify-url retries")
    args = ap.parse_args()

    if args.out:
        stage_site(pathlib.Path(args.out))
    if args.verify_url:
        verify_live_site(args.verify_url, retries=args.retries, delay_sec=args.delay)
    if not args.out and not args.verify_url:
        ap.print_help()


if __name__ == "__main__":
    main()
