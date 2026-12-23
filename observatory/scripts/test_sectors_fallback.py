"""Deterministic regression tests for sectors_scanner cache fallback & today.js units."""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

if "requests" not in sys.modules:  # pragma: no cover - allow running without pip deps
    req_stub = types.ModuleType("requests")

    class _DummySession:
        def __init__(self):
            self.headers = {}

        def get(self, *args, **kwargs):
            raise RuntimeError("Network access blocked in offline unit test")

    req_stub.Session = _DummySession
    sys.modules["requests"] = req_stub

import sectors_scanner as ss


def _make_bars(count: int, end_date: dt.date, base_close: float = 1000.0) -> list:
    bars = []
    start_date = end_date - dt.timedelta(days=count - 1)
    for idx in range(count):
        cur = start_date + dt.timedelta(days=idx)
        c = round(base_close + idx * 1.2, 2)
        bars.append([cur.isoformat(), round(c - 2.0, 2), round(c + 3.0, 2), round(c - 4.0, 2), c, 52.34])
    return bars


class SectorsFallbackTests(unittest.TestCase):
    def test_today_only_uses_amount(self) -> None:
        today_payload = (
            'quotebridge_v4_line_48_881102_01_today({"48_881102":{"1":"20261216",'
            '"7":"3850.00","8":"3900.00","9":"3820.00","11":"3880.00",'
            '"13":"1200000000","19":"4845000000"}})'
        )

        def fake_get(url: str, **_kwargs) -> str:
            if url.endswith("/today.js"):
                return today_payload
            return ""

        with mock.patch.object(ss, "_http_get_text", side_effect=fake_get):
            bars = ss.fetch_ths_industry_bars("881102")

        self.assertEqual(len(bars), 1)
        self.assertEqual(bars[0][0], "2026-12-16")
        self.assertAlmostEqual(bars[0][5], 48.45, places=2)

    def test_merge_bars_by_date(self) -> None:
        base = [
            ["2026-12-14", 10.0, 11.0, 9.5, 10.5, 20.0],
            ["2026-12-15", 10.5, 11.5, 10.0, 11.0, 25.0],
        ]
        patch = [
            ["2026-12-15", 10.5, 11.8, 10.0, 11.2, 26.5],
            ["2026-12-16", 11.2, 12.0, 11.0, 11.9, 31.0],
        ]
        merged = ss._merge_bars_by_date(base, patch)
        self.assertEqual([b[0] for b in merged], ["2026-12-14", "2026-12-15", "2026-12-16"])
        self.assertAlmostEqual(merged[1][4], 11.2, places=2)
        self.assertAlmostEqual(merged[1][5], 26.5, places=2)
        self.assertAlmostEqual(merged[2][5], 31.0, places=2)

    def test_run_full_sync_preserves_90_sectors_on_partial_failure(self) -> None:
        industries = dict(sorted(ss.DEFAULT_THS_INDUSTRIES.items()))
        self.assertEqual(len(industries), 90)
        codes = list(industries.keys())
        zero_bar_codes = set(codes[:2])
        today_only_codes = set(codes[2:4])

        prev_end = dt.date(2026, 12, 15)
        curr_end = dt.date(2026, 12, 16)
        cached_bars = {code: _make_bars(60, prev_end, 1000.0 + i * 5) for i, code in enumerate(codes)}
        live_full_bars = {code: _make_bars(60, curr_end, 1000.0 + i * 5) for i, code in enumerate(codes)}
        live_today_bars = {
            code: [[curr_end.isoformat(), 1090.0, 1110.0, 1085.0, 1105.0, 88.88]]
            for code in today_only_codes
        }

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            out_json = tmp_dir / "sectors_bundle.json"
            market_json = tmp_dir / "market_bundle.json"
            reviews_json = tmp_dir / "reviews_bundle.json"

            out_json.write_text(
                json.dumps({"sectorBars": cached_bars}, ensure_ascii=False),
                encoding="utf-8",
            )
            market_json.write_text(
                json.dumps({"indices": {"883421": {"bars": _make_bars(100, curr_end, 1200.0)}}}, ensure_ascii=False),
                encoding="utf-8",
            )
            reviews_json.write_text(json.dumps({"eveningReviews": {}}, ensure_ascii=False), encoding="utf-8")

            def fake_fetch_bars(code: str) -> list:
                if code in zero_bar_codes:
                    return []
                if code in today_only_codes:
                    return live_today_bars[code]
                return live_full_bars[code]

            with (
                mock.patch.object(ss, "discover_ths_industries", return_value=industries),
                mock.patch.object(ss, "fetch_ths_industry_bars", side_effect=fake_fetch_bars),
                mock.patch.object(ss, "fetch_sector_constituents", return_value=[]),
                mock.patch.object(ss.time, "sleep", return_value=None),
            ):
                bundle = ss.run_full_sync(
                    out_json_path=out_json,
                    market_json_path=market_json,
                    reviews_json_path=reviews_json,
                    max_workers=4,
                )

            self.assertEqual(len(bundle["sectors"]), 90)
            self.assertEqual(len(bundle["sectorBars"]), 90)

            idx_path = tmp_dir / "sectors_index.json"
            self.assertTrue(idx_path.exists())
            idx_raw = idx_path.read_bytes()
            self.assertLess(len(idx_raw), 20480)
            idx_obj = json.loads(idx_raw.decode("utf-8"))
            self.assertEqual(len(idx_obj["sectors"]), 90)

            chunk_files = list((tmp_dir / "bars_chunks").glob("*.json"))
            self.assertEqual(len(chunk_files), 90)

            for code in today_only_codes:
                bars = bundle["sectorBars"][code]
                self.assertEqual(bars[-1][0], curr_end.isoformat())
                self.assertAlmostEqual(bars[-1][5], 88.88, places=2)

            for code in zero_bar_codes:
                bars = bundle["sectorBars"][code]
                self.assertEqual(bars[-1][0], prev_end.isoformat())

    def test_stale_today_js_sector_is_retried_and_upgraded(self) -> None:
        industries = dict(sorted(ss.DEFAULT_THS_INDUSTRIES.items()))
        codes = list(industries.keys())
        stale_code = codes[0]
        prev_end = dt.date(2026, 12, 15)
        curr_end = dt.date(2026, 12, 16)
        stale_bars = _make_bars(60, prev_end, 1000.0)
        fresh_bars = _make_bars(60, curr_end, 1000.0)
        attempts: dict[str, int] = {}

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            out_json = tmp_dir / "sectors_bundle.json"
            market_json = tmp_dir / "market_bundle.json"
            reviews_json = tmp_dir / "reviews_bundle.json"
            market_json.write_text(
                json.dumps({"indices": {"883421": {"bars": _make_bars(100, curr_end, 1200.0)}}}, ensure_ascii=False),
                encoding="utf-8",
            )
            reviews_json.write_text(json.dumps({"eveningReviews": {}}, ensure_ascii=False), encoding="utf-8")

            def fake_fetch_bars(code: str) -> list:
                attempts[code] = attempts.get(code, 0) + 1
                if code == stale_code and attempts[code] == 1:
                    return stale_bars
                return fresh_bars

            with (
                mock.patch.object(ss, "discover_ths_industries", return_value=industries),
                mock.patch.object(ss, "fetch_ths_industry_bars", side_effect=fake_fetch_bars),
                mock.patch.object(ss, "fetch_sector_constituents", return_value=[]),
                mock.patch.object(ss.time, "sleep", return_value=None),
            ):
                bundle = ss.run_full_sync(
                    out_json_path=out_json,
                    market_json_path=market_json,
                    reviews_json_path=reviews_json,
                    max_workers=4,
                )

            self.assertGreaterEqual(attempts[stale_code], 2)
            self.assertEqual(bundle["sectorBars"][stale_code][-1][0], curr_end.isoformat())

    def test_export_shards_stays_under_19500_bytes_with_90_sectors_and_44_stocks(self) -> None:
        industries = sorted(ss.DEFAULT_THS_INDUSTRIES.items())
        sectors = [
            {
                "code": code,
                "name": name,
                "close": 1234.5678,
                "chgPct": 1.2345,
                "cellNo": 5,
                "score": 88.888,
                "pLine": {"exited": True},
                "spaceRR": 2.3456,
                "signalStockCount": 1,
                "videoMention": {"mentioned": True},
            }
            for code, name in industries
        ]
        stock_pool = [
            {
                "code": f"60{i:04d}",
                "name": f"测试股{i:02d}",
                "sectorCode": industries[i % 90][0],
                "signal": "PRE_B",
                "close": 12.3456,
                "chgPct": 3.4567,
                "cellNo": 6,
                "triggerPrice": 12.6789,
                "stopPrice": 11.4567,
                "stopPct": -7.8912,
                "spaceRR": 2.5678,
            }
            for i in range(44)
        ]
        bundle = {
            "tradeDate": "2026-12-23",
            "updatedAt": "2026-12-23T15:30:00+08:00",
            "broadGate": {
                "code": "883421",
                "name": "同花顺全A(沪深)",
                "date": "2026-12-23",
                "close": 1200.5,
                "chgPct": -0.5,
                "ma20": 1190.2,
                "ma60": 1170.8,
                "pLineProj": 1215.4,
                "distToPLinePct": -1.23,
                "underPressure": True,
                "posCap": "30%–50% 试探观察",
                "posture": "全A压制于对数高压线下方，严控总仓位，仅关注双临界突破与强势逆势行业龙头。",
            },
            "summary": {
                "totalSectors": 90,
                "upCount": 30,
                "downCount": 58,
                "flatCount": 2,
                "exitedPLineCount": 20,
                "boxBreakoutCount": 5,
                "boxBreakdownCount": 12,
                "videoMentionCount": 4,
                "alignedVideo": {"date": "2026-12-22", "bvid": "BV1xx411c7mD", "title": "测试复盘标题"},
                "gridCounts": {str(i): 10 for i in range(1, 10)},
                "signalCounts": {"B1": 11, "B2": 11, "PRE_B": 11, "S": 11, "total": 44},
            },
            "signalMeta": ss.SIGNAL_META,
            "sectors": sectors,
            "stockPool": stock_pool,
            "sectorBars": {s["code"]: [] for s in sectors},
            "stockBars": {x["code"]: [] for x in stock_pool},
        }
        with tempfile.TemporaryDirectory() as tmp:
            res = ss.export_sectors_sharded_assets(bundle, pathlib.Path(tmp))
            self.assertLess(res["indexBytes"], 19500)
            idx_obj = json.loads((pathlib.Path(tmp) / "sectors_index.json").read_text(encoding="utf-8"))
            self.assertEqual(len(idx_obj["sectors"]), 90)
            self.assertEqual(len(idx_obj["stockPool"]), 44)
            self.assertNotIn("signalMeta", idx_obj)
            self.assertNotIn("alignedVideo", idx_obj["summary"])


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(SectorsFallbackTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() else 1)
