"""Tests for pluggable arena StrategyPlugin registry, attribution & CI pipeline order."""

from __future__ import annotations

import pathlib
import sys
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from arena_plugins import PLUGIN_REGISTRY


class ArenaPluginsTests(unittest.TestCase):
    def test_all_six_players_registered_in_plugin_registry(self) -> None:
        expected = {"genggui_1_0", "genggui_2_0", "genggui_3_0", "turtle_m3", "minervini_m4", "ema_band_m5"}
        self.assertEqual(set(PLUGIN_REGISTRY.keys()), expected)

    def test_arena_engine_has_no_business_pid_branches(self) -> None:
        src = (SCRIPT_DIR / "arena_engine.py").read_text(encoding="utf-8")
        self.assertEqual(src.count('if pid == "'), 0)
        self.assertEqual(src.count('elif pid == "'), 0)


class ArenaAttributionAndOrderTests(unittest.TestCase):
    def test_source_attribution_splits_rule_and_ai_trades(self) -> None:
        import weekly_audit as wa
        trades = [
            {"side": "EXIT", "source": "规则", "pnl": 1000.0},
            {"side": "EXIT", "source": "规则", "pnl": -200.0},
            {"side": "EXIT", "source": "AI", "pnl": -500.0},
        ]
        attr = wa.compute_source_attribution(trades)
        self.assertEqual(attr["规则"]["count"], 2)
        self.assertEqual(attr["规则"]["totalPnl"], 800.0)
        self.assertEqual(attr["AI"]["count"], 1)
        self.assertEqual(attr["AI"]["totalPnl"], -500.0)

    def test_daily_update_locks_pipeline_order(self) -> None:
        import daily_update as du
        self.assertEqual(
            du.PIPELINE_ORDER,
            ("step_arena_forward", "weekly_audit", "skill_autobrain"),
        )


if __name__ == "__main__":
    unittest.main()
