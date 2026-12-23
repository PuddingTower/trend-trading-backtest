"""Tests for optional Parquet lake path mapping and graceful fallback without pip deps."""

from __future__ import annotations

import pathlib
import sys
import tempfile
import unittest

TOOLS_DIR = pathlib.Path(__file__).resolve().parent.parent.parent / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import build_parquet_lake as bpl


class ParquetLakeTests(unittest.TestCase):
    def test_lake_file_path_normalizes_market_period_symbol(self) -> None:
        p = bpl.lake_file_path(pathlib.Path("data_lake"), "FUTURES", "60M", "RB0")
        self.assertEqual(p.parts[-4:], ("data_lake", "futures", "60m", "rb0.parquet"))

    def test_query_lake_bars_returns_none_when_file_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            res = bpl.query_lake_bars(pathlib.Path(td), "ashare", "daily", "600519")
            self.assertIsNone(res)


if __name__ == "__main__":
    unittest.main()
