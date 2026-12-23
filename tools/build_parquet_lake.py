#!/usr/bin/env python3
"""Optional local Parquet lake builder & reader (falls back cleanly when duckdb/pyarrow/akshare are absent)."""

from __future__ import annotations

import argparse
import pathlib
import re
from typing import Any, Dict, List, Optional

SAFE_SEG_RE = re.compile(r"[^a-z0-9._-]+")


def _safe(seg: str) -> str:
    return SAFE_SEG_RE.sub("", str(seg or "").strip().lower())


def lake_file_path(root: pathlib.Path, market: str, period: str, symbol: str) -> pathlib.Path:
    return pathlib.Path(root) / _safe(market) / _safe(period) / f"{_safe(symbol)}.parquet"


def query_lake_bars(
    root: pathlib.Path,
    market: str,
    period: str,
    symbol: str,
    beg: str = "",
    end: str = "",
) -> Optional[List[Dict[str, Any]]]:
    fp = lake_file_path(root, market, period, symbol)
    if not fp.exists():
        return None
    try:
        import duckdb  # type: ignore
    except ImportError:
        return None
    con = duckdb.connect(database=":memory:")
    clauses = ["1=1"]
    params: List[Any] = []
    if beg:
        clauses.append("date >= ?")
        params.append(beg)
    if end:
        clauses.append("date <= ?")
        params.append(end)
    sql = (
        "SELECT date, open, high, low, close, volume, settlement "
        f"FROM read_parquet('{fp.as_posix()}') "
        f"WHERE {' AND '.join(clauses)} ORDER BY date ASC"
    )
    rows = con.execute(sql, params).fetchall()
    cols = ["date", "open", "high", "low", "close", "volume", "settlement"]
    return [dict(zip(cols, r)) for r in rows]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="data_lake")
    ap.add_argument("--market", default="futures")
    ap.add_argument("--period", default="60m")
    ap.add_argument("--symbols", required=True)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    root = pathlib.Path(args.root)
    for sym in [s.strip() for s in args.symbols.split(",") if s.strip()]:
        fp = lake_file_path(root, args.market, args.period, sym)
        if args.dry_run:
            print(f"[dry-run] target={fp}")
            continue
        try:
            import akshare as ak  # type: ignore
            import duckdb  # type: ignore
        except ImportError as exc:
            raise SystemExit(f"Optional dependency missing ({exc}); install akshare and duckdb to populate lake.")
        _ = (ak, duckdb)
        print(f"[lake] ready for {fp} (use repository fetch adapters to serialize bars)")


if __name__ == "__main__":
    main()
