"""P0 regression tests for double-entry accounting audit and UZI counterfactual logic."""

from __future__ import annotations

import csv
import pathlib
import sys
import tempfile
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import uzi_selector as us
import weekly_audit as wa


class WeeklyAuditP0Tests(unittest.TestCase):
    def test_cn_reconciliation_detects_equity_mismatch(self) -> None:
        acct = {
            "cash": 100000.0,
            "holdings": {
                "600519": {"shares": 100, "price": 1500.0},
            },
        }
        ok, diff, errs = wa.reconcile_account_from_holdings("cn", acct, 250000.0)
        self.assertTrue(ok)
        self.assertEqual(diff, 0.0)
        self.assertEqual(errs, [])

        ok_bad, diff_bad, errs_bad = wa.reconcile_account_from_holdings("cn", acct, 255000.0)
        self.assertFalse(ok_bad)
        self.assertEqual(diff_bad, 5000.0)
        self.assertEqual(len(errs_bad), 1)

    def test_futures_reconciliation_checks_margin_plus_floating_pnl(self) -> None:
        acct = {
            "cash": 150000.0,
            "holdings": {
                "RB0": {
                    "direction": "short",
                    "shares": 2,
                    "mult": 10.0,
                    "costPrice": 3000.0,
                    "price": 2950.0,
                    "marginLocked": 8400.0,
                }
            },
        }
        ok, diff, errs = wa.reconcile_account_from_holdings("futures", acct, 159400.0)
        self.assertTrue(ok)
        self.assertEqual(diff, 0.0)
        self.assertEqual(errs, [])

        ok_bad, diff_bad, _ = wa.reconcile_account_from_holdings("futures", acct, 150000.0)
        self.assertFalse(ok_bad)
        self.assertEqual(diff_bad, 9400.0)

        acct_live_key = {
            "cash": 150000.0,
            "holdings": {
                "HC0": {
                    "direction": "short",
                    "shares": 3,
                    "mult": 10.0,
                    "cost": 3109.0,
                    "price": 3108.0,
                    "marginLocked": 13057.8,
                }
            },
        }
        ok_live, diff_live, errs_live = wa.reconcile_account_from_holdings("futures", acct_live_key, 163087.8)
        self.assertTrue(ok_live, f"errors={errs_live}")
        self.assertEqual(diff_live, 0.0)

    def test_uzi_status_does_not_mask_negative_alpha_as_neutral_when_red_empty(self) -> None:
        status, label = wa.classify_uzi_sample_status(
            matured_5d_total=5,
            g_top2={"matured5d": 4, "avgRet5d": -1.55},
            g_red={"matured5d": 0, "avgRet5d": None},
            g_non_top2={"matured5d": 4, "avgRet5d": 2.19},
        )
        self.assertEqual(status, "negative_drag_nontop2")
        self.assertIn("否决组样本未成熟", label)

    def test_uzi_status_accumulating_when_groups_below_min(self) -> None:
        status, _ = wa.classify_uzi_sample_status(
            matured_5d_total=6,
            g_top2={"matured5d": 2, "avgRet5d": 1.0},
            g_red={"matured5d": 1, "avgRet5d": -2.0},
            g_non_top2={"matured5d": 4, "avgRet5d": 0.5},
        )
        self.assertEqual(status, "accumulating")

    def test_load_shadow_summary_exports_v2_fields(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td) / "shadow.csv"
            with p.open("w", encoding="utf-8", newline="") as f:
                w = csv.DictWriter(
                    f,
                    fieldnames=[
                        "trade_date", "bucket", "versus_rank",
                        "ret_5d_pct", "ret_10d_pct", "ret_20d_pct",
                        "stop_hit_5d", "stop_hit_10d",
                    ],
                )
                w.writeheader()
                w.writerow({"trade_date": "2026-12-10", "bucket": "top2_green", "versus_rank": "1", "ret_5d_pct": "2.5", "stop_hit_5d": "0"})
                w.writerow({"trade_date": "2026-12-11", "bucket": "top2_green", "versus_rank": "2", "ret_5d_pct": "-1.5", "stop_hit_5d": "1"})
            summary = us.load_shadow_summary(p)
            g = summary["groups"]["top2_green"]
            self.assertEqual(g["matured5d"], 2)
            self.assertEqual(g["winRate5dPct"], 50.0)
            self.assertEqual(g["avgRet5dPct"], 0.5)
            self.assertEqual(g["avgRet5d"], 0.5)
            self.assertEqual(g["stopHitRatePct"], 50.0)
            self.assertEqual(g["stopHitRate5d"], 50.0)

    def test_source_attribution_tracks_entry_source_for_arena_trades(self) -> None:
        trades = [
            {"action": "BUY", "code": "000888", "source": "AI", "shares": 1000, "price": 15.0, "fee": 5.0},
            {"action": "SELL", "code": "000888", "source": "纪律", "shares": 1000, "price": 16.5, "fee": 12.0},
            {"action": "SHORT", "code": "TA0", "source": "规则", "shares": 2, "price": 5690.0, "fee": 5.69},
            {"action": "COVER", "code": "TA0", "source": "纪律", "shares": 2, "price": 5974.5, "fee": 5.97},
            {"action": "BUY", "code": "600001", "source": "AI", "shares": 100, "price": 10.0, "fee": 5.0},
            {"action": "SELL", "code": "600001", "source": "纪律", "entrySource": "AI", "shares": 100, "price": 9.0, "fee": 5.0, "pnlCash": -105.0},
        ]
        attr = wa.compute_source_attribution(trades)
        self.assertEqual(attr["AI"]["count"], 2)
        self.assertEqual(attr["AI"]["winRatePct"], 50.0)
        # 1500 - 12 - 5 = 1483.0; plus -105.0 = 1378.0
        self.assertEqual(attr["AI"]["totalPnl"], 1378.0)
        self.assertEqual(attr["规则"]["count"], 1)
        self.assertEqual(attr["规则"]["winRatePct"], 0.0)
        # short TA0 (mult=5): -(5974.5 - 5690) * 2 * 5 - 5.97 - 5.69 = -2845 - 11.66 = -2856.66
        self.assertEqual(attr["规则"]["totalPnl"], -2856.66)


if __name__ == "__main__":
    unittest.main()
