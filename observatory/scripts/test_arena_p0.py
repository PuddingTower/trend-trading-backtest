"""P0 regression tests for arena_engine contract gates, fill priority & skill fidelity."""

from __future__ import annotations

import json
import pathlib
import sys
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import arena_engine as ae


class ArenaP0ContractTests(unittest.TestCase):
    def test_contract_blocks_short_for_long_only_player(self) -> None:
        ok, reason = ae.validate_order_against_player_contract(
            "genggui_1_0", "futures", "SHORT", {"code": "RB0"}
        )
        self.assertFalse(ok)
        self.assertIn("仅做多", reason)

    def test_contract_allows_short_for_bidirectional_player(self) -> None:
        ok, reason = ae.validate_order_against_player_contract(
            "genggui_2_0", "futures", "SHORT", {"code": "RB0"}
        )
        self.assertTrue(ok)
        self.assertEqual(reason, "")

    def test_contract_blocks_cn_short_for_any_player(self) -> None:
        ok, reason = ae.validate_order_against_player_contract(
            "turtle_m3", "cn", "SHORT", {"code": "600519"}
        )
        self.assertFalse(ok)
        self.assertIn("禁止做空", reason)

    def test_contract_blocks_disallowed_market(self) -> None:
        ok, reason = ae.validate_order_against_player_contract(
            "genggui_1_0", "crypto", "BUY", {"code": "BTCUSDT"}
        )
        self.assertFalse(ok)
        self.assertIn("未授权市场", reason)

    def test_native_sizing_preserved(self) -> None:
        self.assertEqual(ae.resolve_player_native_sizing("genggui_3_0", "cn"), "avalon")
        self.assertEqual(ae.resolve_player_native_sizing("turtle_m3", "futures"), "turtle")
        self.assertEqual(ae.resolve_player_native_sizing("genggui_2_0", "cn"), "regime_slot")
        self.assertEqual(ae.resolve_player_native_sizing("genggui_1_0", "cn"), "slot")

    def test_arena_state_has_no_illegal_genggui_1_0_short_orders(self) -> None:
        state_path = REPO_ROOT / "observatory" / "data" / "arena_state.json"
        state = json.loads(state_path.read_text(encoding="utf-8"))
        for rec in state.get("aiOrderLedger") or []:
            if rec.get("playerId") == "genggui_1_0" and rec.get("market") == "futures":
                self.assertNotEqual(
                    str(rec.get("action") or "").upper(),
                    "SHORT",
                    f"发现历史违规空单: {rec}",
                )
        for mk, mobj in (state.get("markets") or {}).items():
            for pid, acct in (mobj.get("accounts") or {}).items():
                for od in acct.get("pendingOrders") or []:
                    if mk == "futures" and od.get("direction") == "short":
                        self.assertTrue(
                            bool(ae.PLAYER_META_BY_ID[pid].get("bidirectionalFutures")),
                            f"{pid} 挂单含违规空单: {od}",
                        )

    def test_sanitize_player_contract_violations_moves_legacy_short_to_rejected(self) -> None:
        state = {
            "aiOrderLedger": [
                {
                    "signalDate": "2026-12-18_day",
                    "market": "futures",
                    "playerId": "genggui_1_0",
                    "action": "SHORT",
                    "code": "RB0",
                },
                {
                    "signalDate": "2026-12-18_day",
                    "market": "futures",
                    "playerId": "genggui_2_0",
                    "action": "SHORT",
                    "code": "RB0",
                },
            ],
            "rejectedAiOrders": [],
            "markets": {
                "futures": {
                    "accounts": {
                        "genggui_1_0": {
                            "pendingOrders": [
                                {"side": "ENTRY", "direction": "short", "code": "RB0"},
                                {"side": "ENTRY", "direction": "long", "code": "AU0"},
                            ]
                        }
                    }
                }
            },
        }
        cleaned = ae.sanitize_player_contract_violations(state)
        self.assertEqual(cleaned, 2)
        self.assertEqual(len(state["aiOrderLedger"]), 1)
        self.assertEqual(state["aiOrderLedger"][0]["playerId"], "genggui_2_0")
        self.assertEqual(len(state["rejectedAiOrders"]), 1)
        self.assertEqual(state["rejectedAiOrders"][0]["code"], "RB0")
        self.assertIn("历史清理", state["rejectedAiOrders"][0]["reason"])
        p_orders = state["markets"]["futures"]["accounts"]["genggui_1_0"]["pendingOrders"]
        self.assertEqual([o["code"] for o in p_orders], ["AU0"])


class ArenaP0IntradayFillTests(unittest.TestCase):
    def test_t0_stop_detects_intraday_breach_even_if_close_recovers(self) -> None:
        sub_bars = [
            {"o": 3000.0, "h": 3040.0, "l": 2995.0, "c": 3035.0},
            {"o": 3035.0, "h": 3038.0, "l": 2940.0, "c": 3010.0},
            {"o": 3010.0, "h": 3050.0, "l": 3005.0, "c": 3045.0},
        ]
        hit, exit_px = ae.evaluate_futures_t0_stop_from_subbars(
            sub_bars, is_long=True, trigger_price=3020.0, stop_price=2960.0,
            fill_price=3020.0, fallback_bar={"o": 3000.0, "h": 3050.0, "l": 2940.0, "c": 3045.0},
        )
        self.assertTrue(hit)
        self.assertEqual(exit_px, 2960.0)

    def test_t0_stop_short_gap_above_stop_uses_worse_open(self) -> None:
        sub_bars = [
            {"o": 3010.0, "h": 3015.0, "l": 2980.0, "c": 2990.0},
            {"o": 3070.0, "h": 3080.0, "l": 3060.0, "c": 3065.0},
        ]
        hit, exit_px = ae.evaluate_futures_t0_stop_from_subbars(
            sub_bars, is_long=False, trigger_price=2990.0, stop_price=3050.0,
            fill_price=2990.0, fallback_bar={"o": 3010.0, "h": 3080.0, "l": 2980.0, "c": 3065.0},
        )
        self.assertTrue(hit)
        self.assertEqual(exit_px, 3070.0)

    def test_t0_stop_fallback_uses_session_low_high(self) -> None:
        hit, exit_px = ae.evaluate_futures_t0_stop_from_subbars(
            [], is_long=True, trigger_price=3020.0, stop_price=2960.0,
            fill_price=3020.0, fallback_bar={"open": 3000.0, "high": 3050.0, "low": 2955.0, "close": 3030.0},
        )
        self.assertTrue(hit)
        self.assertEqual(exit_px, 2960.0)

    def test_cn_fill_priority_next_open_then_gap_trigger_then_intraday(self) -> None:
        orders = [
            {"side": "ENTRY", "orderType": "STOP_BREAKOUT", "code": "600001", "triggerPrice": 10.50},
            {"side": "ENTRY", "orderType": "STOP_BREAKOUT", "code": "600002", "triggerPrice": 9.80},
            {"side": "ENTRY", "orderType": "NEXT_OPEN", "code": "600003", "triggerPrice": 20.00},
        ]
        ordered = ae.sort_cn_pending_orders_by_fill_priority(
            orders, {"600001": 10.00, "600002": 10.00, "600003": 20.00}
        )
        self.assertEqual([o["code"] for o in ordered], ["600003", "600002", "600001"])


class ArenaP0FidelityAndSkillPathTests(unittest.TestCase):
    def test_proxy_players_declare_honest_fidelity_tags(self) -> None:
        self.assertIn("代理版", ae.PLAYER_META_BY_ID["ema_band_m5"].get("fidelityTag", ""))
        self.assertIn("VCP-Lite", ae.PLAYER_META_BY_ID["minervini_m4"].get("fidelityTag", ""))
        self.assertIn("精简版", ae.PLAYER_META_BY_ID["turtle_m3"].get("fidelityTag", ""))
        for pid, meta in ae.PLAYER_META_BY_ID.items():
            self.assertTrue(bool(meta.get("fidelityTag")), f"{pid} 缺少 fidelityTag")

    def test_skill_markdowns_contain_no_external_windows_abs_paths(self) -> None:
        skills_dir = REPO_ROOT / "observatory" / "skills"
        for md in skills_dir.glob("trend-*/SKILL.md"):
            text = md.read_text(encoding="utf-8")
            self.assertNotIn(
                r"C:\金融学习\docs",
                text,
                f"{md} 仍包含工作区外硬编码绝对路径",
            )


if __name__ == "__main__":
    unittest.main()
