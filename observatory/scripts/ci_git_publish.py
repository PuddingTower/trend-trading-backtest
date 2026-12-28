#!/usr/bin/env python3
"""
Conflict-safe, fail-closed CI git publisher for Genggui Observatory Auto Publish.

Solves three historical CI failure modes:
  1. Silent push failures: a bash retry loop ending with `sleep` exited 0 even when all pushes failed.
  2. Concurrent non-fast-forward / JSON rebase conflicts: when two auto-publish runs overlap
     (e.g. a review dispatch + periodic sync), generated observatory/data/*.json files conflict on
     plain `git pull --rebase`. On conflict, this publisher aborts the rebase, resets cleanly to
     `origin/<branch>`, preserves fresher synced market/sectors bundles when requested, replays the
     deterministic apply+build+watchdog pipeline on top of the latest remote HEAD, re-scans staged
     diffs for secrets, re-commits, and retries the push cleanly.
  3. Shallow clone rebase issues: explicitly fetches remote branch before rebasing.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import List, Optional, Sequence

SECRET_RE = re.compile(
    r"(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}"
    r"|AIza[0-9A-Za-z\-_]{30,}|CandleLedger_PrivateWatch|private_watch_positions)",
    re.IGNORECASE,
)

DEFAULT_PUBLISH_PATHS: List[str] = [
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
    "observatory/data/gemini_task_brief.json",
    "observatory/data/health_status.json",
    "genggui.html",
    "observatory/index.html",
    "index.html",
    "uzi.html",
    "incubator.html",
    "ashare.html",
    "futures.html",
    "futures_replay_trader.html",
    "trendline_algorithms.html",
    "replay.html",
]

PRESERVABLE_MARKET_FILES = (
    "observatory/data/market_bundle.json",
    "observatory/data/sectors_bundle.json",
)


def _run_git(repo_root: pathlib.Path, args: Sequence[str], check: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=check,
    )


def _existing_publish_paths(repo_root: pathlib.Path, paths: Sequence[str]) -> List[str]:
    out = []
    for rel in paths:
        if (repo_root / rel).exists():
            out.append(rel)
    return out


def scan_staged_diff_for_secrets(repo_root: pathlib.Path, paths: Sequence[str]) -> None:
    target_paths = _existing_publish_paths(repo_root, paths)
    cmd = ["diff", "--cached", "--"] + target_paths if target_paths else ["diff", "--cached"]
    res = _run_git(repo_root, cmd, check=True)
    if SECRET_RE.search(res.stdout or ""):
        raise RuntimeError("Potential secret or private marker detected in staged git diff; refusing to commit!")
    print("[ci-publish] Staged diff secret scan clean (0 secrets).")


def _stage_and_commit(repo_root: pathlib.Path, paths: Sequence[str], commit_msg: str) -> bool:
    target_paths = _existing_publish_paths(repo_root, paths)
    if not target_paths:
        print("[ci-publish] No publish paths exist; nothing to stage.")
        return False
    _run_git(repo_root, ["add", "--"] + target_paths, check=True)
    quiet = _run_git(repo_root, ["diff", "--cached", "--quiet"])
    if quiet.returncode == 0:
        print("[ci-publish] No content changes to commit.")
        return False
    scan_staged_diff_for_secrets(repo_root, target_paths)
    _run_git(repo_root, ["commit", "-m", commit_msg], check=True)
    return True


def _json_updated_at(path: pathlib.Path) -> str:
    if not path.exists():
        return ""
    try:
        doc = json.loads(path.read_text(encoding="utf-8-sig"))
        return str(doc.get("updatedAt") or "").strip()
    except Exception:
        return ""


def _snapshot_market_files(repo_root: pathlib.Path, snap_dir: pathlib.Path) -> List[tuple]:
    saved = []
    for rel in PRESERVABLE_MARKET_FILES:
        src = repo_root / rel
        if src.exists():
            dst = snap_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            saved.append((rel, dst, _json_updated_at(src)))
    return saved


def _restore_fresher_market_files(repo_root: pathlib.Path, saved: List[tuple]) -> int:
    restored = 0
    for rel, snap_p, snap_ts in saved:
        dst = repo_root / rel
        remote_ts = _json_updated_at(dst)
        if snap_ts and (not remote_ts or snap_ts > remote_ts):
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(snap_p, dst)
            restored += 1
            print(f"[ci-publish] Restored fresher {rel} ({snap_ts} > {remote_ts or 'NONE'}) before replay.")
    return restored


def publish_changes(
    repo_root: pathlib.Path,
    branch: str,
    remote: str,
    commit_msg: str,
    paths: Sequence[str] = DEFAULT_PUBLISH_PATHS,
    max_attempts: int = 5,
    backoff_base_sec: float = 2.0,
    replay_cmd: Optional[str] = None,
    preserve_market_sync: bool = False,
) -> dict:
    """
    Stage, secret-scan, commit, and push changes to `remote/branch` with fetch+rebase+conflict-replay.
    Raises RuntimeError if publishing fails after `max_attempts` (never exits silently on failed push).
    """
    committed = _stage_and_commit(repo_root, paths, commit_msg)
    if not committed:
        return {"ok": True, "committed": False, "pushed": False, "attempts": 0, "replays": 0}

    replays = 0
    last_err = ""
    with tempfile.TemporaryDirectory(prefix="ci_pub_snap_") as snap_td:
        snap_dir = pathlib.Path(snap_td)
        saved_market = _snapshot_market_files(repo_root, snap_dir) if preserve_market_sync else []

        for attempt in range(1, max_attempts + 1):
            fetch_res = _run_git(repo_root, ["fetch", remote, branch])
            if fetch_res.returncode != 0:
                last_err = f"git fetch failed: {(fetch_res.stderr or fetch_res.stdout).strip()}"
                print(f"[ci-publish] Attempt {attempt}/{max_attempts}: {last_err}", file=sys.stderr)
                if attempt < max_attempts:
                    time.sleep(backoff_base_sec * attempt)
                continue

            behind_res = _run_git(repo_root, ["rev-list", "--count", f"HEAD..{remote}/{branch}"])
            behind_cnt = int((behind_res.stdout or "0").strip() or "0") if behind_res.returncode == 0 else 0

            if behind_cnt > 0:
                print(f"[ci-publish] Attempt {attempt}/{max_attempts}: behind {remote}/{branch} by {behind_cnt} commit(s); rebasing...")
                reb_res = _run_git(repo_root, ["rebase", f"{remote}/{branch}"])
                if reb_res.returncode != 0:
                    _run_git(repo_root, ["rebase", "--abort"])
                    if not replay_cmd:
                        last_err = f"git rebase conflict and no --replay-cmd configured: {(reb_res.stderr or reb_res.stdout).strip()}"
                        print(f"[ci-publish] Attempt {attempt}/{max_attempts}: {last_err}", file=sys.stderr)
                        break
                    print(
                        f"[ci-publish] Attempt {attempt}/{max_attempts}: rebase conflict detected; "
                        f"resetting to {remote}/{branch} and replaying pipeline cleanly..."
                    )
                    _run_git(repo_root, ["reset", "--hard", f"{remote}/{branch}"], check=True)
                    if saved_market:
                        _restore_fresher_market_files(repo_root, saved_market)
                    rep_proc = subprocess.run(
                        replay_cmd,
                        cwd=str(repo_root),
                        shell=True,
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                    )
                    replays += 1
                    if rep_proc.returncode != 0:
                        tail_err = (rep_proc.stderr or rep_proc.stdout or "")[-600:]
                        raise RuntimeError(
                            f"Replay command failed after conflict reset (rc={rep_proc.returncode}): {tail_err}"
                        )
                    committed_after = _stage_and_commit(repo_root, paths, commit_msg)
                    if not committed_after:
                        print("[ci-publish] After conflict replay on latest remote HEAD, no net diff remained; done.")
                        return {"ok": True, "committed": False, "pushed": False, "attempts": attempt, "replays": replays}

            push_res = _run_git(repo_root, ["push", remote, f"HEAD:{branch}"])
            if push_res.returncode == 0:
                print(f"[ci-publish] Pushed cleanly to {remote}/{branch} on attempt {attempt} (replays={replays}).")
                return {"ok": True, "committed": True, "pushed": True, "attempts": attempt, "replays": replays}

            last_err = f"git push rejected: {(push_res.stderr or push_res.stdout).strip()}"
            print(f"[ci-publish] Attempt {attempt}/{max_attempts}: {last_err}", file=sys.stderr)
            if attempt < max_attempts:
                time.sleep(backoff_base_sec * attempt)

    raise RuntimeError(f"Failed to push observatory publish commit after {max_attempts} attempts: {last_err}")


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Conflict-safe, fail-closed CI git publisher")
    ap.add_argument("--repo-root", default=".", help="Git repository root")
    ap.add_argument("--branch", default="master", help="Target branch")
    ap.add_argument("--remote", default="origin", help="Target git remote")
    ap.add_argument("--message", required=True, help="Commit message")
    ap.add_argument("--max-attempts", type=int, default=5, help="Max fetch+rebase+push attempts")
    ap.add_argument("--backoff", type=float, default=2.5, help="Linear backoff base seconds")
    ap.add_argument("--replay-cmd", default="", help="Shell command to replay changes cleanly on rebase conflict")
    ap.add_argument("--preserve-market-sync", action="store_true", help="Preserve newer market/sectors bundles across conflict reset")
    args = ap.parse_args(argv)

    repo_root = pathlib.Path(args.repo_root).resolve()
    try:
        res = publish_changes(
            repo_root=repo_root,
            branch=args.branch,
            remote=args.remote,
            commit_msg=args.message,
            max_attempts=max(1, args.max_attempts),
            backoff_base_sec=max(0.0, args.backoff),
            replay_cmd=(args.replay_cmd.strip() or None),
            preserve_market_sync=bool(args.preserve_market_sync),
        )
        print(f"[ci-publish] Result: {json.dumps(res, ensure_ascii=False)}")
        return 0
    except Exception as exc:
        print(f"::error::[ci-publish] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
