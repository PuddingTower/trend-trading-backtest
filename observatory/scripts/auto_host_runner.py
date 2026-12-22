#!/usr/bin/env python3
"""
Windows 本机无人值守准点托管器 (auto_host_runner.py)
======================================================
单实例锁 + 滚动日志 + 健康门禁前置拦截 + 安全推送 GitHub Pages：
  1. 若遇法定节假日/休市日（evening_bili 除外），静默跳过无意义轮询；
  2. git pull --rebase --autostash origin master；
  3. daily_update.py --sync-market --sync-sectors --sync-arena --arena-mode <mode> --sync-autobrain --build；
  4. health_watchdog.py --strict（任何关键不变量不通过，拒绝推送污染线上！）；
  5. 仅 git add 明确白名单数据与跳转壳文件，提交并 3 次重试 push origin master。
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import pathlib
import subprocess
import sys
import time

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
OBS_DIR = SCRIPT_DIR.parent
REPO_ROOT = OBS_DIR.parent
LOGS_DIR = OBS_DIR / "logs"
LOCK_FILE = LOGS_DIR / "auto_host.lock"
LOG_FILE = LOGS_DIR / "auto_host.log"

sys.path.insert(0, str(SCRIPT_DIR))
import trading_calendar as tc

GIT_WHITELIST = [
    "observatory/data/market_bundle.json",
    "observatory/data/reviews_bundle.json",
    "observatory/data/sectors_bundle.json",
    "observatory/data/sectors_index.json",
    "observatory/data/bars_chunks",
    "observatory/data/arena_bundle.json",
    "observatory/data/arena_state.json",
    "observatory/data/arena_etf_bars.json",
    "observatory/data/arena_cn_active_bars.json",
    "observatory/data/portal_bundle.json",
    "observatory/data/portal_snapshot.json",
    "observatory/data/videos_digest.json",
    "observatory/data/uzi_overlay.json",
    "observatory/data/uzi_shards.json",
    "observatory/data/uzi_shadow_log.csv",
    "observatory/data/weekly_audit.json",
    "observatory/data/strategy_incubator.json",
    "observatory/data/health_status.json",
]


def _log(msg: str) -> None:
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    line = f"[{tc.now_bj().strftime('%Y-%m-%d %H:%M:%S CST')}] {msg}"
    print(line, flush=True)
    # 滚动日志 > 2 MB 时自动保留后半段
    try:
        if LOG_FILE.exists() and LOG_FILE.stat().st_size > 2 * 1024 * 1024:
            tail = LOG_FILE.read_text(encoding="utf-8", errors="ignore")[-500_000:]
            LOG_FILE.write_text(tail, encoding="utf-8")
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def _acquire_lock() -> bool:
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    if LOCK_FILE.exists():
        age_sec = time.time() - LOCK_FILE.stat().st_mtime
        if age_sec < 900:  # 15 min stale timeout
            _log(f"SKIP: another auto_host instance is active (lock age={age_sec:.0f}s)")
            return False
        _log(f"WARN: reclaiming stale lock (age={age_sec:.0f}s)")
    LOCK_FILE.write_text(f"{os.getpid()} {tc.now_bj_iso()}\n", encoding="utf-8")
    return True


def _release_lock() -> None:
    try:
        LOCK_FILE.unlink(missing_ok=True)
    except Exception:
        pass


def _run_cmd(cmd: list[str], cwd: pathlib.Path = REPO_ROOT, timeout: int = 300) -> subprocess.CompletedProcess:
    _log("RUN: " + " ".join(cmd))
    cp = subprocess.run(
        cmd,
        cwd=str(cwd),
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=timeout,
    )
    if cp.stdout.strip():
        for l in cp.stdout.strip().splitlines()[-15:]:
            _log("  | " + l)
    if cp.returncode != 0 and cp.stderr.strip():
        for l in cp.stderr.strip().splitlines()[-15:]:
            _log("  ! " + l)
    return cp


def main() -> int:
    ap = argparse.ArgumentParser(description="Candle Ledger Windows 本机无人值守准点托管器")
    ap.add_argument(
        "--slot",
        choices=["pre_open", "intraday", "post_close", "futures_night", "evening_bili", "manual"],
        default="manual",
    )
    ap.add_argument("--dry-run", action="store_true", help="仅验证锁、交易日历与命令规划，不推送 Git")
    ap.add_argument("--no-push", action="store_true", help="执行同步与门禁，但不提交/推送 Git")
    args = ap.parse_args()

    now = tc.now_bj()
    if args.slot in ("pre_open", "intraday", "post_close", "futures_night") and not tc.is_cn_trading_day(now.date()):
        _log(f"SKIP slot={args.slot}: {now.date().isoformat()} is non-trading day (weekend/holiday).")
        return 0
    if args.slot == "futures_night" and not tc.has_futures_night_session(now.date()):
        _log(f"SKIP slot=futures_night: no futures night session on {now.date().isoformat()} (pre-holiday).")
        return 0

    if not _acquire_lock():
        return 0

    try:
        arena_mode = {
            "pre_open": "futures_day_pre",
            "futures_night": "futures_night_pre",
            "post_close": "auto",
            "intraday": "auto",
            "evening_bili": "auto",
            "manual": "auto",
        }[args.slot]

        _log(f"=== START auto_host slot={args.slot} arena_mode={arena_mode} dry_run={args.dry_run} ===")
        if args.dry_run:
            _log(f"Calendar: today={now.date().isoformat()} trading={tc.is_cn_trading_day(now.date())} closed_cn={tc.latest_closed_cn_trading_day(now)} exp_fut={tc.latest_expected_closed_futures_session(now)}")
            _log("Would run: git pull -> daily_update --sync-market --sync-sectors --sync-arena --sync-autobrain --build -> health_watchdog --strict -> commit/push")
            return 0

        py = sys.executable
        _run_cmd(["git", "pull", "--rebase", "--autostash", "origin", "master"], timeout=120)

        sync_cmd = [
            py,
            "observatory/scripts/daily_update.py",
            "--sync-market",
            "--sync-sectors",
            "--sync-arena",
            "--arena-mode",
            arena_mode,
            "--sync-autobrain",
            "--build",
        ]
        cp_sync = _run_cmd(sync_cmd, timeout=300)
        if cp_sync.returncode != 0:
            _log(f"ERROR: daily_update exited {cp_sync.returncode}; aborting push.")
            return cp_sync.returncode

        cp_hw = _run_cmd([py, "observatory/scripts/health_watchdog.py", "--strict"], timeout=120)
        if cp_hw.returncode != 0:
            _log("ERROR: health_watchdog --strict FAILED; refusing to push broken state!")
            return 2

        if args.no_push:
            _log("DONE (--no-push): local sync & health gate passed.")
            return 0

        add_targets = [p for p in GIT_WHITELIST if (REPO_ROOT / p).exists()]
        _run_cmd(["git", "add", "--"] + add_targets, timeout=60)
        cp_diff = subprocess.run(
            ["git", "diff", "--cached", "--quiet"],
            cwd=str(REPO_ROOT),
        )
        if cp_diff.returncode == 0:
            _log("No staged data changes to commit.")
            return 0

        msg = f"chore(autohost): {now.strftime('%Y-%m-%d_%H%M')} {args.slot} verified sync"
        cp_cm = _run_cmd(["git", "commit", "-m", msg], timeout=60)
        if cp_cm.returncode != 0:
            return cp_cm.returncode

        for attempt in range(1, 4):
            _run_cmd(["git", "pull", "--rebase", "--autostash", "origin", "master"], timeout=120)
            cp_push = _run_cmd(["git", "push", "origin", "master"], timeout=120)
            if cp_push.returncode == 0:
                _log(f"SUCCESS: pushed {msg} on attempt {attempt}")
                return 0
            time.sleep(attempt * 5)
        _log("ERROR: git push failed after 3 attempts.")
        return 3
    finally:
        _release_lock()


if __name__ == "__main__":
    raise SystemExit(main())
