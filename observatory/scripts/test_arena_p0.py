"""P0 regression tests for arena_engine contract gates, fill priority & skill fidelity."""

from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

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


class ArenaApplyDecisionsActiveBarsTests(unittest.TestCase):
    def _build_fixture(self, tp: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path, pathlib.Path, pathlib.Path, pathlib.Path]:
        m_p = tp / "market.json"
        s_p = tp / "sectors.json"
        st_p = tp / "state.json"
        ar_p = tp / "arena.json"
        ef_p = tp / "etf.json"
        ac_p = tp / "active_cn.json"

        m_p.write_text(
            json.dumps({"indices": {"883421": {"bars": [["2026-12-24", 1180.0, 1190.0, 1175.0, 1182.0, 100.0]]}}, "futuresSnap": []}),
            encoding="utf-8",
        )
        # 600377 absent from stockBars (NONE); 000333 stale at 2026-12-23
        s_p.write_text(
            json.dumps(
                {
                    "stockPool": [],
                    "stockBars": {
                        "000333": [["2026-12-23", 93.7, 94.99, 93.3, 94.68, 24.76]],
                    },
                }
            ),
            encoding="utf-8",
        )
        ef_p.write_text(json.dumps({"etfBars": {}}), encoding="utf-8")
        st_p.write_text(
            json.dumps(
                {
                    "seasonId": "test-s2",
                    "seasonStartDate": "2026-12-13",
                    "initialCapital": 200000.0,
                    "aiOrderLedger": [],
                    "rejectedAiOrders": [],
                    "markets": {
                        "cn": {
                            "lastSettledSession": "2026-12-24",
                            "nextTargetSession": "2026-12-25",
                            "poolSize": 10,
                            "benchmarkBase": 1182.0,
                            "benchmarkCurve": [],
                            "accounts": {
                                "turtle_m3": {
                                    "cash": 200000.0,
                                    "holdings": {},
                                    "pendingOrders": [],
                                    "trades": [],
                                    "equityCurve": [],
                                    "stats": {},
                                },
                                "minervini_m4": {
                                    "cash": 150000.0,
                                    "holdings": {
                                        "000333": {
                                            "code": "000333",
                                            "name": "美的集团",
                                            "sectorName": "白色家电",
                                            "direction": "long",
                                            "shares": 500,
                                            "mult": 1.0,
                                            "cost": 94.0,
                                            "price": 94.68,
                                            "stopPrice": 89.0,
                                            "initialStopPrice": 89.0,
                                            "stopUpdatedDate": "2026-12-23",
                                            "peakPrice": 95.0,
                                            "entryDate": "2026-12-23",
                                            "signalDate": "2026-12-22",
                                            "orderType": "NEXT_OPEN",
                                            "entryOrderInstruction": "",
                                            "marginLocked": 47000.0,
                                            "source": "规则",
                                            "verdict": "",
                                            "verdictDate": "2026-12-23",
                                            "todayPct": 0.0,
                                            "t1Trapped": False,
                                        }
                                    },
                                    "pendingOrders": [],
                                    "trades": [],
                                    "equityCurve": [],
                                    "stats": {},
                                },
                            },
                        },
                        "futures": {
                            "lastSettledSession": "2026-12-24_day",
                            "nextTargetSession": "2026-12-24_night",
                            "poolSize": 13,
                            "benchmarkCurve": [],
                            "accounts": {},
                        },
                    },
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        return m_p, s_p, st_p, ar_p, ef_p, ac_p

    def test_apply_arena_decisions_syncs_active_bars_and_repairs_names(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            m_p, s_p, st_p, ar_p, ef_p, ac_p = self._build_fixture(pathlib.Path(td))
            decisions = {
                "date": "2026-12-24",
                "orders": [
                    {
                        "market": "cn",
                        "playerId": "turtle_m3",
                        "action": "BUY",
                        "code": "600377",
                        "triggerPrice": 14.30,
                        "stopPrice": 13.60,
                        "verdict": "突破挂单测试",
                    },
                    {
                        "market": "cn",
                        "playerId": "minervini_m4",
                        "action": "BUY",
                        "code": "000333",
                        "triggerPrice": 95.50,
                        "stopPrice": 90.00,
                        "verdict": "VCP 挂单测试",
                    },
                ],
            }
            mocked_bars = {
                "600377": [["2026-12-24", 14.1, 14.35, 14.0, 14.2, 8.0]],
                "000333": [["2026-12-24", 94.3, 95.8, 94.0, 95.2, 19.0]],
            }
            mocked_names = {"600377": "宁沪高速", "000333": "美的集团"}

            with mock.patch.object(ae, "fetch_active_cn_stock_bars", return_value=(mocked_bars, mocked_names)) as m_fetch:
                ae.apply_arena_decisions(
                    decisions=decisions,
                    arena_json_path=ar_p,
                    market_json_path=m_p,
                    sectors_json_path=s_p,
                    state_json_path=st_p,
                    etf_cache_path=ef_p,
                    allow_network=True,
                    active_cn_cache_path=ac_p,
                )
            m_fetch.assert_called_once()
            st = json.loads(st_p.read_text(encoding="utf-8"))
            t_orders = st["markets"]["cn"]["accounts"]["turtle_m3"]["pendingOrders"]
            m_orders = st["markets"]["cn"]["accounts"]["minervini_m4"]["pendingOrders"]
            self.assertEqual(len(t_orders), 1)
            self.assertEqual(t_orders[0]["code"], "600377")
            self.assertEqual(t_orders[0]["name"], "宁沪高速")
            self.assertEqual(len(m_orders), 1)
            self.assertEqual(m_orders[0]["code"], "000333")
            self.assertEqual(m_orders[0]["name"], "美的集团")
            self.assertEqual(len(st["rejectedAiOrders"]), 0)

    def test_apply_arena_decisions_rejects_unfetchable_entry_to_prevent_orphan(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            m_p, s_p, st_p, ar_p, ef_p, ac_p = self._build_fixture(pathlib.Path(td))
            decisions = {
                "date": "2026-12-24",
                "orders": [
                    {
                        "market": "cn",
                        "playerId": "turtle_m3",
                        "action": "BUY",
                        "code": "600377",
                        "triggerPrice": 14.30,
                        "stopPrice": 13.60,
                        "verdict": "无法拉取行情测试",
                    },
                    {
                        "market": "cn",
                        "playerId": "minervini_m4",
                        "action": "SELL",
                        "code": "000333",
                        "triggerPrice": 94.50,
                        "stopPrice": 89.00,
                        "verdict": "平仓退出单不被误删",
                    },
                ],
            }
            with mock.patch.object(ae, "fetch_active_cn_stock_bars", return_value=({}, {})):
                ae.apply_arena_decisions(
                    decisions=decisions,
                    arena_json_path=ar_p,
                    market_json_path=m_p,
                    sectors_json_path=s_p,
                    state_json_path=st_p,
                    etf_cache_path=ef_p,
                    allow_network=True,
                    active_cn_cache_path=ac_p,
                )
            st = json.loads(st_p.read_text(encoding="utf-8"))
            self.assertEqual(st["markets"]["cn"]["accounts"]["turtle_m3"]["pendingOrders"], [])
            self.assertEqual(
                [x["code"] for x in st["aiOrderLedger"]],
                ["000333"],
            )
            self.assertEqual(
                [o["code"] for o in st["markets"]["cn"]["accounts"]["minervini_m4"]["pendingOrders"]],
                ["000333"],
            )
            self.assertEqual(len(st["rejectedAiOrders"]), 1)
            self.assertEqual(st["rejectedAiOrders"][0]["code"], "600377")
            self.assertIn("防孤儿", st["rejectedAiOrders"][0]["reason"])


class ArenaP0CrashAndGuardTests(unittest.TestCase):
    def test_futures_close_exit_does_not_raise_nameerror(self) -> None:
        accts = {
            pid: ae.AccountState(pid, "futures", {})
            for pid in ("genggui_1_0", "genggui_2_0", "genggui_3_0", "turtle_m3", "ema_band_m5")
        }
        for pid in ("ema_band_m5", "turtle_m3"):
            accts[pid].holdings["RB0"] = {
                "code": "RB0",
                "name": "螺纹钢主力",
                "sectorName": "黑色建材",
                "direction": "long",
                "shares": 1,
                "mult": 10.0,
                "cost": 3000.0,
                "price": 2950.0,
                "stopPrice": 2880.0,
                "entryDate": "2026-12-20_day",
                "marginLocked": 4200.0,
            }
        snaps = {
            "RB0": {
                "code": "RB0",
                "name": "螺纹钢主力",
                "sectorName": "黑色建材",
                "mult": 10.0,
                "c": 2912.34,
                "hi20": 3050.0,
                "lo20": 2900.0,
                "hi10": 3020.0,
                "lo10": 2940.0,
                "hi6": 3000.0,
                "lo6": 2945.0,
                "ema10": 2980.0,
                "ema20": 2970.0,
                "ma20": 2975.0,
                "atr20": 30.0,
                "wilderAtr20": 30.0,
                "ret20": -1.0,
            }
        }
        ae._generate_futures_pending_orders("2026-12-25_day", "2026-12-25_night", accts, snaps, [])
        for pid in ("ema_band_m5", "turtle_m3"):
            exits = [o for o in accts[pid].pending_orders if o.get("side") == "EXIT" and o.get("code") == "RB0"]
            self.assertEqual(len(exits), 1, f"{pid} should queue EXIT order for RB0")
            self.assertEqual(exits[0]["triggerPrice"], 2912.34)

    def test_pre_close_market_bundle_defers_cn_settlement(self) -> None:
        import datetime as dt

        base_dates = [f"2026-12-{d:02d}" for d in range(1, 26) if dt.date(2026, 12, d).weekday() < 5]
        # Build >= 35 trading bars ending on 2026-12-25
        cur = dt.date(2026, 10, 20)
        tdays = []
        while cur <= dt.date(2026, 12, 25):
            if cur.weekday() < 5:
                tdays.append(cur.isoformat())
            cur += dt.timedelta(days=1)
        self.assertGreaterEqual(len(tdays), 36)
        bars_idx = [[d, 1180.0, 1190.0, 1170.0, 1182.0, 100.0] for d in tdays]
        bars_stk = [[d, 10.0, 10.2, 9.8, 10.0, 1000.0] for d in tdays]
        bars_etf = [[d, 1.000, 1.020, 0.980, 1.000, 10000.0] for d in tdays]

        with tempfile.TemporaryDirectory() as td:
            tp = pathlib.Path(td)
            m_p, s_p, st_p, ar_p, ef_p, ac_p = tp / "m.json", tp / "s.json", tp / "st.json", tp / "ar.json", tp / "ef.json", tp / "ac.json"
            m_p.write_text(json.dumps({"updatedAt": "2026-12-25T14:56:19+08:00", "indices": {"883421": {"bars": bars_idx}}}), encoding="utf-8")
            s_p.write_text(json.dumps({"updatedAt": "2026-12-25T15:09:56+08:00", "stockPool": [{"code": "600519", "name": "贵州茅台", "sectorName": "白酒"}], "stockBars": {"600519": bars_stk}}), encoding="utf-8")
            ef_p.write_text(json.dumps({"etfBars": {"588000": bars_etf}}), encoding="utf-8")
            ac_p.write_text(json.dumps({"stockNames": {}, "stockBars": {}}), encoding="utf-8")
            prev_day = tdays[-2]
            st_p.write_text(
                json.dumps(
                    {
                        "seasonId": "test-guard",
                        "seasonStartDate": tdays[0],
                        "initialCapital": 200000.0,
                        "aiOrderLedger": [],
                        "rejectedAiOrders": [],
                        "markets": {
                            "cn": {
                                "lastSettledSession": prev_day,
                                "nextTargetSession": "2026-12-25",
                                "poolSize": 2,
                                "benchmarkBase": 1182.0,
                                "benchmarkCurve": [],
                                "accounts": {
                                    pid: {"cash": 200000.0, "holdings": {}, "pendingOrders": [], "trades": [], "equityCurve": [], "stats": {}}
                                    for pid in ("genggui_1_0", "genggui_2_0", "genggui_3_0", "turtle_m3", "minervini_m4", "ema_band_m5")
                                },
                            },
                            "futures": {
                                "lastSettledSession": "2026-12-24_night",
                                "nextTargetSession": "2026-12-25_day",
                                "poolSize": 13,
                                "benchmarkCurve": [],
                                "accounts": {},
                            },
                        },
                    }
                ),
                encoding="utf-8",
            )
            now_1510 = dt.datetime(2026, 12, 25, 15, 10, tzinfo=ae.BJ_TZ)
            ae.step_arena_forward(m_p, s_p, st_p, ar_p, ef_p, mode="cn", allow_network=False, now_bj=now_1510, active_cn_cache_path=ac_p)
            st_deferred = json.loads(st_p.read_text(encoding="utf-8"))
            self.assertEqual(st_deferred["markets"]["cn"]["lastSettledSession"], prev_day)

            m_p.write_text(json.dumps({"updatedAt": "2026-12-25T15:20:00+08:00", "indices": {"883421": {"bars": bars_idx}}}), encoding="utf-8")
            ae.step_arena_forward(m_p, s_p, st_p, ar_p, ef_p, mode="cn", allow_network=False, now_bj=now_1510, active_cn_cache_path=ac_p)
            st_settled = json.loads(st_p.read_text(encoding="utf-8"))
            self.assertEqual(st_settled["markets"]["cn"]["lastSettledSession"], "2026-12-25")

    def test_ai_cn_order_enrichment_preserves_regime_cap_wilder_n_and_chase_cap(self) -> None:
        import numpy as np

        accts = {
            pid: ae.AccountState(pid, "cn", {})
            for pid in ("genggui_1_0", "genggui_2_0", "genggui_3_0", "turtle_m3", "minervini_m4", "ema_band_m5")
        }
        snap = {
            "code": "600519",
            "name": "贵州茅台",
            "sectorName": "白酒",
            "assetType": "main_stock",
            "lotUnit": 100,
            "digits": 2,
            "c": 100.0,
            "suspended": False,
            "hi20": 102.0,
            "lo20": 92.0,
            "hi15": 101.0,
            "lo10": 94.0,
            "lo6": 96.0,
            "hi60": 105.0,
            "volRatio": 1.2,
            "ma20": 97.0,
            "ma50": 95.0,
            "ma50Up": True,
            "ema10": 99.0,
            "ema20": 97.5,
            "atr10": 2.0,
            "atr20": 2.5,
            "wilderAtr20": 2.8,
            "atr30": 3.0,
            "ret5": 2.0,
            "ret20": 5.0,
            "slowBullVeto": False,
        }
        reg = {"cap": 0.10, "label": "二档试错 ≤10%"}
        ai_orders = [
            {"playerId": pid, "action": "BUY", "code": "600519", "triggerPrice": 100.0, "stopPrice": 92.0, "weightPct": 18.0, "verdict": "test"}
            for pid in accts
        ]
        # Force minervini_m4 maxChasePrice over cap to verify clamping
        ai_orders[4]["maxChasePrice"] = 120.0
        ae._generate_cn_pending_orders("2026-12-25", "2026-12-28", accts, {"600519": snap}, reg, ai_orders)

        od2 = next(o for o in accts["genggui_2_0"].pending_orders if o["source"] == "AI")
        self.assertEqual(od2["sizing"], "regime_slot")
        self.assertEqual(od2["regimeCap"], 0.10)
        self.assertEqual(od2["slotPct"], 0.12)

        od3 = next(o for o in accts["genggui_3_0"].pending_orders if o["source"] == "AI")
        self.assertEqual(od3["sizing"], "avalon")
        self.assertEqual(od3["riskPct"], 0.01)
        self.assertEqual(od3["slotPct"], 0.15)

        od4 = next(o for o in accts["turtle_m3"].pending_orders if o["source"] == "AI")
        self.assertEqual(od4["sizing"], "turtle")
        self.assertEqual(od4["wilderN"], 2.8)

        od5 = next(o for o in accts["minervini_m4"].pending_orders if o["source"] == "AI")
        self.assertEqual(od5["maxChasePrice"], 105.0)

        od6 = next(o for o in accts["ema_band_m5"].pending_orders if o["source"] == "AI")
        self.assertEqual(od6["atr20Ref"], 2.5)
        self.assertEqual(od6["ema20Ref"], 97.5)

        # Also check apply_arena_decisions enriches orders identically
        with tempfile.TemporaryDirectory() as td:
            tp = pathlib.Path(td)
            m_p, s_p, st_p, ar_p, ef_p, ac_p = tp / "m.json", tp / "s.json", tp / "st.json", tp / "ar.json", tp / "ef.json", tp / "ac.json"
            bars = [[f"2026-11-{(i % 28) + 1:02d}", 1180.0, 1190.0, 1170.0, 1150.0, 100.0] for i in range(40)]
            s_bars = [[f"2026-11-{(i % 28) + 1:02d}", 99.0, 102.0, 96.0, 100.0, 1000.0] for i in range(40)]
            m_p.write_text(json.dumps({"indices": {"883421": {"bars": bars}}, "futuresSnap": []}), encoding="utf-8")
            s_p.write_text(json.dumps({"stockPool": [{"code": "600519", "name": "贵州茅台", "sectorName": "白酒", "close": 100.0}], "stockBars": {"600519": s_bars}}), encoding="utf-8")
            ef_p.write_text(json.dumps({"etfBars": {}}), encoding="utf-8")
            ac_p.write_text(json.dumps({"stockNames": {}, "stockBars": {}}), encoding="utf-8")
            st_p.write_text(
                json.dumps(
                    {
                        "seasonId": "test-enrich",
                        "seasonStartDate": "2026-12-13",
                        "initialCapital": 200000.0,
                        "aiOrderLedger": [],
                        "rejectedAiOrders": [],
                        "markets": {
                            "cn": {
                                "lastSettledSession": bars[-1][0],
                                "nextTargetSession": "2026-12-28",
                                "poolSize": 1,
                                "benchmarkBase": 1150.0,
                                "benchmarkCurve": [],
                                "accounts": {
                                    pid: {"cash": 200000.0, "holdings": {}, "pendingOrders": [], "trades": [], "equityCurve": [], "stats": {}}
                                    for pid in accts
                                },
                            },
                            "futures": {"lastSettledSession": "2026-12-25_day", "nextTargetSession": "2026-12-25_night", "poolSize": 13, "benchmarkCurve": [], "accounts": {}},
                        },
                    }
                ),
                encoding="utf-8",
            )
            ae.apply_arena_decisions(
                {
                    "date": bars[-1][0],
                    "orders": [
                        {"market": "cn", "playerId": "genggui_2_0", "action": "BUY", "code": "600519", "triggerPrice": 100.0, "stopPrice": 92.0, "weightPct": 18.0, "verdict": "v2"},
                        {"market": "cn", "playerId": "turtle_m3", "action": "BUY", "code": "600519", "triggerPrice": 100.0, "stopPrice": 92.0, "weightPct": 18.0, "verdict": "m3"},
                        {"market": "cn", "playerId": "minervini_m4", "action": "BUY", "code": "600519", "triggerPrice": 100.0, "stopPrice": 92.5, "maxChasePrice": 120.0, "weightPct": 18.0, "verdict": "m4"},
                        {"market": "cn", "playerId": "ema_band_m5", "action": "BUY", "code": "600519", "triggerPrice": 100.0, "stopPrice": 92.0, "weightPct": 18.0, "verdict": "m5"},
                    ],
                },
                arena_json_path=ar_p, market_json_path=m_p, sectors_json_path=s_p, state_json_path=st_p, etf_cache_path=ef_p, allow_network=False, active_cn_cache_path=ac_p,
            )
            st_out = json.loads(st_p.read_text(encoding="utf-8"))
            self.assertIn("regimeCap", st_out["markets"]["cn"]["accounts"]["genggui_2_0"]["pendingOrders"][0])
            self.assertGreater(st_out["markets"]["cn"]["accounts"]["turtle_m3"]["pendingOrders"][0]["wilderN"], 0)
            self.assertEqual(st_out["markets"]["cn"]["accounts"]["minervini_m4"]["pendingOrders"][0]["maxChasePrice"], 105.0)
            self.assertGreater(st_out["markets"]["cn"]["accounts"]["ema_band_m5"]["pendingOrders"][0]["atr20Ref"], 0)
            self.assertGreater(st_out["markets"]["cn"]["accounts"]["ema_band_m5"]["pendingOrders"][0]["ema20Ref"], 0)


if __name__ == "__main__":
    unittest.main()
