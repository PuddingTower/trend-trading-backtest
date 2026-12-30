#!/usr/bin/env python3
"""
Regression tests for CI/CD, Observatory auto-publish, split-brain prevention,
sectors scanner circuit-breakers, conflict-safe git publish, UZI shard staging,
and Bilibili Windows long-path/timeout hardening.
"""

import ast
import datetime as dt
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import bili_agent_toolkit as bat
import ci_git_publish as cgp
import daily_update as du
import health_watchdog as hw
import sectors_scanner as ss
import skill_autobrain as sab
import stage_pages_site as sps


def _sample_bars(end_date: str, n: int = 45, base_price: float = 10.0) -> list:
    d0 = dt.date.fromisoformat(end_date) - dt.timedelta(days=n + 20)
    out = []
    cur = d0
    p = base_price
    while len(out) < n:
        if cur.weekday() < 5:
            o = round(p, 2)
            c = round(p * 1.003, 2)
            h = round(max(o, c) * 1.01, 2)
            l = round(min(o, c) * 0.99, 2)
            out.append([cur.isoformat(), o, h, l, c, 120.5])
            p = c
        cur += dt.timedelta(days=1)
    # Pin final bar date explicitly
    out[-1][0] = end_date
    return out


class TestSplitBrainProtection(unittest.TestCase):
    """Regression for GitHub Actions run 52198996969 (zero_split_brain failure)."""

    def test_preopen_arena_decisions_only_does_not_advance_portal_trade_date(self):
        with tempfile.TemporaryDirectory(prefix="obs_split_") as td:
            tmp = pathlib.Path(td)
            mkt_p = tmp / "market_bundle.json"
            rev_p = tmp / "reviews_bundle.json"
            por_p = tmp / "portal_bundle.json"
            sec_p = tmp / "sectors_bundle.json"
            payload_p = tmp / "incoming.json"

            mkt_p.write_text(
                json.dumps({"indices": {"883421": {"bars": [["2026-12-25", 100, 102, 99, 101, 10]]}}}),
                encoding="utf-8",
            )
            rev_p.write_text(
                json.dumps(
                    {
                        "updatedAt": "2026-12-25T20:00:00+08:00",
                        "milestoneDates": [{"date": "2026-12-25", "label": "12-25 收盘复盘"}],
                        "eveningReviews": {},
                        "subagentOpinions": {"2026-12-25": {"sys1": {}, "sys2": {}, "sys3": {}}},
                    }
                ),
                encoding="utf-8",
            )
            por_p.write_text(
                json.dumps(
                    {
                        "version": "1.0",
                        "tradeDate": "2026-12-25",
                        "updatedAt": "2026-12-25T20:00:00+08:00",
                        "headline": "2026-12-25 收盘简报",
                    }
                ),
                encoding="utf-8",
            )
            sec_p.write_text(json.dumps({"tradeDate": "2026-12-25", "sectors": []}), encoding="utf-8")

            # Exact payload shape from failed run 52198996969 (09:00 CST pre-open)
            payload_p.write_text(
                json.dumps(
                    {
                        "date": "2026-12-28",
                        "arenaMode": "futures_day_pre",
                        "arenaDecisions": {"futures": {"genggui_1_0": {"orders": [], "note": "观望"}}},
                    }
                ),
                encoding="utf-8",
            )

            fake_watchdog = mock.MagicMock()
            fake_watchdog.get_watermark_catchup_needs.return_value = {
                "marketBehind": False,
                "marketPreCloseIntraday": False,
                "cnArenaBehind": False,
                "futArenaBehind": False,
            }

            with (
                mock.patch.object(du, "MARKET_JSON", mkt_p),
                mock.patch.object(du, "REVIEWS_JSON", rev_p),
                mock.patch.object(du, "PORTAL_JSON", por_p),
                mock.patch.object(du, "SECTORS_JSON", sec_p),
                mock.patch.object(du, "_load_health_watchdog", return_value=fake_watchdog),
                mock.patch.object(du, "sync_arena_data") as mock_sync_arena,
                mock.patch.object(du, "_apply_arena_decisions") as mock_apply_dec,
            ):
                du.apply_daily_review(str(payload_p))

            mock_sync_arena.assert_called_once_with(fetch_futures=True, mode="futures_day_pre")
            mock_apply_dec.assert_called_once()
            portal_after = json.loads(por_p.read_text(encoding="utf-8"))
            rev_after = json.loads(rev_p.read_text(encoding="utf-8"))
            self.assertEqual(portal_after["tradeDate"], "2026-12-25")
            self.assertEqual(portal_after["headline"], "2026-12-25 收盘简报")
            self.assertEqual(rev_after["milestoneDates"][0]["date"], "2026-12-25")

    def test_portal_and_opinions_clamped_to_latest_market_date(self):
        with tempfile.TemporaryDirectory(prefix="obs_clamp_") as td:
            tmp = pathlib.Path(td)
            mkt_p = tmp / "market_bundle.json"
            rev_p = tmp / "reviews_bundle.json"
            por_p = tmp / "portal_bundle.json"
            sec_p = tmp / "sectors_bundle.json"
            vid_p = tmp / "videos_digest.json"
            payload_p = tmp / "incoming.json"

            mkt_p.write_text(
                json.dumps({"indices": {"883421": {"bars": [["2026-12-25", 100, 102, 99, 101, 10]]}}}),
                encoding="utf-8",
            )
            rev_p.write_text(
                json.dumps({"milestoneDates": [], "eveningReviews": {}, "subagentOpinions": {}}),
                encoding="utf-8",
            )
            por_p.write_text(json.dumps({"version": "1.0", "tradeDate": "2026-12-25"}), encoding="utf-8")
            sec_p.write_text(json.dumps({"tradeDate": "2026-12-25", "sectors": []}), encoding="utf-8")
            vid_p.write_text(json.dumps({"episodes": [], "seriesOverview": []}), encoding="utf-8")
            payload_p.write_text(
                json.dumps(
                    {
                        "date": "2026-12-28",
                        "subagentOpinions": {"sys1": {"stance": "偏防守"}},
                        "portalBrief": {"headline": "早盘简报"},
                    }
                ),
                encoding="utf-8",
            )

            fake_watchdog = mock.MagicMock()
            fake_watchdog.get_watermark_catchup_needs.return_value = {
                "marketBehind": False,
                "marketPreCloseIntraday": False,
                "cnArenaBehind": False,
                "futArenaBehind": False,
            }

            with (
                mock.patch.object(du, "MARKET_JSON", mkt_p),
                mock.patch.object(du, "REVIEWS_JSON", rev_p),
                mock.patch.object(du, "PORTAL_JSON", por_p),
                mock.patch.object(du, "SECTORS_JSON", sec_p),
                mock.patch.object(du, "VIDEOS_DIGEST_JSON", vid_p),
                mock.patch.object(du, "_load_health_watchdog", return_value=fake_watchdog),
            ):
                du.apply_daily_review(str(payload_p))

            portal_after = json.loads(por_p.read_text(encoding="utf-8"))
            rev_after = json.loads(rev_p.read_text(encoding="utf-8"))
            self.assertEqual(portal_after["tradeDate"], "2026-12-25")
            self.assertEqual(portal_after["headline"], "早盘简报")
            self.assertIn("2026-12-25", rev_after["subagentOpinions"])
            self.assertNotIn("2026-12-28", rev_after["subagentOpinions"])

    def test_autobrain_self_heals_portal_ahead_of_market(self):
        with tempfile.TemporaryDirectory(prefix="obs_brain_") as td:
            tmp = pathlib.Path(td)
            mkt_p = tmp / "market_bundle.json"
            sec_p = tmp / "sectors_bundle.json"
            rev_p = tmp / "reviews_bundle.json"
            por_p = tmp / "portal_bundle.json"
            arena_p = tmp / "arena_bundle.json"
            state_p = tmp / "arena_state.json"
            vid_p = tmp / "videos_digest.json"

            mkt_p.write_text(
                json.dumps({"indices": {"883421": {"bars": [["2026-12-25", 100, 102, 99, 101, 10]]}}}),
                encoding="utf-8",
            )
            sec_p.write_text(json.dumps({"tradeDate": "2026-12-25", "sectors": [], "broadGate": {}}), encoding="utf-8")
            rev_p.write_text(
                json.dumps({"subagentOpinions": {"2026-12-25": {"sys1": {}}}, "milestoneDates": []}),
                encoding="utf-8",
            )
            por_p.write_text(
                json.dumps({"version": "1.0", "tradeDate": "2026-12-28", "headline": "人工撰写头条"}),
                encoding="utf-8",
            )
            arena_p.write_text(json.dumps({"markets": {}}), encoding="utf-8")
            state_p.write_text(json.dumps({"markets": {}}), encoding="utf-8")
            vid_p.write_text(json.dumps({"episodes": []}), encoding="utf-8")

            with (
                mock.patch.object(sab, "MARKET_JSON", mkt_p),
                mock.patch.object(sab, "SECTORS_JSON", sec_p),
                mock.patch.object(sab, "REVIEWS_JSON", rev_p),
                mock.patch.object(sab, "PORTAL_JSON", por_p),
                mock.patch.object(sab, "ARENA_JSON", arena_p),
                mock.patch.object(sab, "ARENA_STATE_JSON", state_p),
                mock.patch.object(sab, "VIDEOS_DIGEST_JSON", vid_p),
                mock.patch.object(sab, "refresh_arena_notes_if_stale", return_value=0),
                mock.patch.object(sab, "build_gemini_task_brief", return_value={"ok": True}),
            ):
                summary = sab.ensure_fresh_brain(allow_network=False, force=False)

            portal_after = json.loads(por_p.read_text(encoding="utf-8"))
            self.assertEqual(summary["targetDate"], "2026-12-25")
            self.assertTrue(summary["portalRefreshed"])
            self.assertEqual(portal_after["tradeDate"], "2026-12-25")
            self.assertEqual(portal_after["headline"], "人工撰写头条")


class TestWatchdogPostCloseFreshness(unittest.TestCase):
    """Regression for run 52313913635 redundant post-close --sync-market."""

    def _run_catchup(self, now_dt: dt.datetime, aligned_sectors: int, market_updated_at: str) -> dict:
        with tempfile.TemporaryDirectory(prefix="obs_wd_") as td:
            tmp = pathlib.Path(td)
            mkt_p = tmp / "market_bundle.json"
            sec_p = tmp / "sectors_bundle.json"
            state_p = tmp / "arena_state.json"

            mkt_p.write_text(
                json.dumps(
                    {
                        "updatedAt": market_updated_at,
                        "indices": {"883421": {"bars": [["2026-12-28", 100, 102, 99, 101, 10]]}},
                    }
                ),
                encoding="utf-8",
            )
            sectors = [
                {"code": f"881{100 + i}", "date": "2026-12-28" if i < aligned_sectors else "2026-12-25"}
                for i in range(90)
            ]
            sec_p.write_text(
                json.dumps({"tradeDate": "2026-12-28", "updatedAt": market_updated_at, "sectors": sectors}),
                encoding="utf-8",
            )
            state_p.write_text(
                json.dumps(
                    {
                        "markets": {
                            "cn": {"lastSettledSession": "2026-12-28"},
                            "futures": {"lastSettledSession": "2026-12-28"},
                        }
                    }
                ),
                encoding="utf-8",
            )
            return hw.get_watermark_catchup_needs(
                now=now_dt,
                arena_state_path=state_p,
                market_path=mkt_p,
                sectors_path=sec_p,
            )

    def test_post_close_fresh_evening_skips_redundant_sync(self):
        bj = dt.timezone(dt.timedelta(hours=8))
        res = self._run_catchup(
            dt.datetime(2026, 12, 28, 22, 20, tzinfo=bj),
            aligned_sectors=88,
            market_updated_at="2026-12-28T16:10:00+08:00",
        )
        self.assertTrue(res["postCloseMarketFresh"])
        self.assertFalse(res["needMarketSync"])
        self.assertEqual(res["sectorsTotalCount"], 90)
        self.assertEqual(res["sectorsAlignedCount"], 88)

    def test_intraday_is_never_marked_post_close_fresh(self):
        bj = dt.timezone(dt.timedelta(hours=8))
        res = self._run_catchup(
            dt.datetime(2026, 12, 28, 11, 0, tzinfo=bj),
            aligned_sectors=90,
            market_updated_at="2026-12-28T10:55:00+08:00",
        )
        self.assertFalse(res["postCloseMarketFresh"])

    def test_insufficient_aligned_sectors_not_post_close_fresh(self):
        bj = dt.timezone(dt.timedelta(hours=8))
        res = self._run_catchup(
            dt.datetime(2026, 12, 28, 22, 20, tzinfo=bj),
            aligned_sectors=80,
            market_updated_at="2026-12-28T16:10:00+08:00",
        )
        self.assertFalse(res["postCloseMarketFresh"])
        self.assertEqual(res["sectorsAlignedCount"], 80)


class TestSectorsScannerResilience(unittest.TestCase):
    """Regression for run 51671786569 (853s timeout storm) and 51044070869 (CDN date regression)."""

    def tearDown(self):
        ss._reset_circuit_breakers()

    def test_proxy_qq_circuit_breaker_opens_after_threshold(self):
        ss._reset_circuit_breakers()
        called_urls = []

        def fake_http_get(url, **kwargs):
            called_urls.append(url)
            return ""

        fake_bars = _sample_bars("2026-12-28", n=50)
        with (
            mock.patch.object(ss, "_http_get_text", side_effect=fake_http_get),
            mock.patch.object(ss, "_fetch_ths_stock_qfq_fallback", return_value=fake_bars) as mock_ths,
        ):
            for i in range(8):
                _, bars = ss.fetch_tencent_stock_qfq(f"60000{i}", count=100)
                self.assertEqual(len(bars), 50)

        ifzq_calls = [u for u in called_urls if "web.ifzq.gtimg.cn" in u]
        proxy_calls = [u for u in called_urls if "proxy.finance.qq.com" in u]
        self.assertEqual(len(ifzq_calls), 1)
        self.assertEqual(len(proxy_calls), ss._PROXY_QQ_FAIL_THRESHOLD)
        self.assertEqual(mock_ths.call_count, 8)
        self.assertTrue(ss._PROXY_QQ_CIRCUIT_OPEN)

    def test_fetch_ths_industry_bars_skips_year_files_when_last_js_fails(self):
        requested_paths = []

        def fake_ths_line(rel_path, **kwargs):
            requested_paths.append(rel_path)
            return ""

        with mock.patch.object(ss, "_http_get_ths_line", side_effect=fake_ths_line):
            bars = ss.fetch_ths_industry_bars("881121")

        self.assertEqual(bars, [])
        self.assertEqual(requested_paths, ["line/48_881121/01/last.js", "line/48_881121/01/today.js"])

    def test_merge_bars_by_date_preserves_newer_cached_date(self):
        cached = _sample_bars("2026-12-28", n=40, base_price=100.0)
        stale_live = cached[:-1]
        merged = ss._merge_bars_by_date(cached, stale_live)
        self.assertEqual(merged[-1][0], "2026-12-28")
        self.assertEqual(len(merged), 40)

    def test_ths_d_403_circuit_breaker_and_q_detail_incremental_sync(self):
        """Regression for 2026-12-29 overseas d.10jqka 11-request 403 quota & Google-Agent block."""
        ss._reset_circuit_breakers()
        cached = _sample_bars("2026-12-28", n=40, base_price=1000.0)
        prev_close = cached[-1][4]
        sample_html = (
            '<div class="board-hq">'
            '<div class="board-xj"><span>1188.50</span></div>'
            '<div class="board-infos">'
            '<dl><dt>今开</dt><dd>1170.20</dd></dl>'
            '<dl><dt>最高</dt><dd class="c-rise">1195.80</dd></dl>'
            '<dl><dt>最低</dt><dd class="c-fall">1166.10</dd></dl>'
            f'<dl><dt>昨收</dt><dd>{prev_close:.2f}</dd></dl>'
            '<dl><dt>成交额(亿)</dt><dd>642.35</dd></dl>'
            '</div></div>'
            '<table class="m-table"><tbody>'
            '<tr><td>1</td><td><a href="#">688981</a></td><td><a href="#">中芯国际</a></td>'
            '<td>95.20</td><td>+4.15%</td><td>+3.80</td><td>0.1</td><td>2.3</td><td>1.4</td><td>5.0</td>'
            '<td>82.50亿</td><td>19.8亿</td><td>1880亿</td><td>90.1</td></tr>'
            '<tr><td>2</td><td><a href="#">603501</a></td><td><a href="#">韦尔股份</a></td>'
            '<td>112.40</td><td>+2.30%</td><td>+2.52</td><td>0.1</td><td>1.8</td><td>1.2</td><td>3.4</td>'
            '<td>41.20亿</td><td>12.1亿</td><td>1360亿</td><td>45.2</td></tr>'
            '</tbody></table>'
        )
        bj = dt.timezone(dt.timedelta(hours=8))
        fake_now = dt.datetime(2026, 12, 29, 15, 25, tzinfo=bj)
        tc = ss._load_trading_calendar()

        ss._ACTIVE_CACHED_SECTOR_BARS = {"881121": cached}
        ss._ACTIVE_TARGET_DATE = "2026-12-29"
        with (
            mock.patch.object(tc, "now_bj", return_value=fake_now),
            mock.patch.object(ss, "_http_get_text", return_value=sample_html) as mock_get,
            mock.patch.object(ss, "_http_get_ths_line") as mock_d_line,
        ):
            bars = ss.fetch_ths_industry_bars("881121")

        self.assertEqual(len(bars), 41)
        self.assertEqual(bars[-1], ["2026-12-29", 1170.2, 1195.8, 1166.1, 1188.5, 642.35])
        # Warm cache resolved via q.10jqka without burning d.10jqka quota
        mock_d_line.assert_not_called()
        mock_get.assert_called_once()
        self.assertIn("q.10jqka.com.cn/thshy/detail/code/881121/", mock_get.call_args[0][0])
        self.assertEqual(len(ss._THS_Q_CONSTITUENTS_CACHE.get("881121") or []), 2)

        # Constituent lookup reuses cached q.10jqka items when d.10jqka circuit is open
        ss._THS_D_CIRCUIT_OPEN = True
        picks = ss.fetch_sector_constituents("881121", include_losers=False)
        self.assertEqual({p["code"] for p in picks}, {"688981", "603501"})

    def test_ths_d_circuit_breaker_opens_after_three_403s_and_uses_browser_ua(self):
        ss._reset_circuit_breakers()
        seen_uas = []
        call_count = 0

        class _FakeResp:
            status_code = 403
            text = "<h1>Nginx forbidden.</h1>"
            content = b"<h1>Nginx forbidden.</h1>"

        class _FakeSess:
            def __init__(self):
                self.headers = {}

            def get(self, url, headers=None, timeout=None):
                nonlocal call_count
                call_count += 1
                seen_uas.append((headers or {}).get("User-Agent", ""))
                return _FakeResp()

        with (
            mock.patch.object(ss.requests, "Session", side_effect=_FakeSess),
            mock.patch.object(ss.time, "sleep", return_value=None),
        ):
            for i in range(6):
                res = ss._http_get_text(f"https://d.10jqka.com.cn/v6/line/48_88110{i}/01/today.js", pace_sec=0.0)
                self.assertEqual(res, "")

        self.assertTrue(ss._THS_D_CIRCUIT_OPEN)
        self.assertEqual(call_count, ss._THS_D_FAIL_THRESHOLD)
        self.assertTrue(all("Chrome/" in ua and "Google-Agent" not in ua for ua in seen_uas))

    def test_seed_constituent_baskets_cover_all_90_default_industries(self):
        seed_map = ss._load_sector_constituents_seed()
        self.assertEqual(set(seed_map.keys()), set(ss.DEFAULT_THS_INDUSTRIES.keys()))
        for sec_code, pairs in seed_map.items():
            self.assertGreaterEqual(len(pairs), 5, f"Sector {sec_code} has too few seed stocks")
            for sc, sn in pairs:
                self.assertTrue(ss._is_valid_ashare_stock(sc, sn), f"Invalid stock {sc} {sn} in {sec_code}")

    def test_bulk_2page_thshy_and_zero_10jqka_tencent_failover_hydrate_all_sectors(self):
        """Regression for run 52486143158: Azure US 17-request *.10jqka.com.cn cap & full 403 failover."""
        bj = dt.timezone(dt.timedelta(hours=8))
        fake_now = dt.datetime(2026, 12, 29, 15, 35, tzinfo=bj)
        tc = ss._load_trading_calendar()

        sec_codes = sorted(ss.DEFAULT_THS_INDUSTRIES.keys())[:12]
        cached_map = {c: _sample_bars("2026-12-28", n=40, base_price=1000.0 + idx * 10) for idx, c in enumerate(sec_codes)}
        seed_fake = {
            c: [
                (f"60{idx:02d}01", f"龙头股{idx}A"),
                (f"60{idx:02d}02", f"权重股{idx}B"),
                (f"00{idx:02d}03", f"回踩股{idx}C"),
                (f"300{idx:02d}4", f"弹性股{idx}D"),
                (f"688{idx:02d}5", f"科创股{idx}E"),
            ]
            for idx, c in enumerate(sec_codes)
        }

        def _make_qt_response(url: str) -> str:
            syms = url.split("q=", 1)[1].split(",")
            lines = []
            for s in syms:
                code = s[2:]
                is_loser = code.endswith(("3", "5"))
                pc = 20.00
                c_now = 19.40 if is_loser else 20.60
                o_now = 19.95
                h_now = 20.10 if is_loser else 20.88
                l_now = 19.25 if is_loser else 19.85
                chg = -3.00 if is_loser else 3.00
                fields = ["0"] * 45
                fields[1] = f"测试{code}"
                fields[2] = code
                fields[3] = f"{c_now:.2f}"
                fields[4] = f"{pc:.2f}"
                fields[5] = f"{o_now:.2f}"
                fields[30] = "20261229153000"
                fields[32] = f"{chg:.2f}"
                fields[33] = f"{h_now:.2f}"
                fields[34] = f"{l_now:.2f}"
                fields[37] = "35000"
                lines.append(f'v_{s}="' + "~".join(fields) + '";')
            return "\n".join(lines)

        rows_html = []
        for idx, c in enumerate(sec_codes, 1):
            nm = ss.DEFAULT_THS_INDUSTRIES[c]
            lc = seed_fake[c][0][0]
            rows_html.append(
                f'<tr><td>{idx}</td><td><a href="http://q.10jqka.com.cn/thshy/detail/code/{c}/">{nm}</a></td>'
                f"<td>2.50</td><td>1200.0</td><td>{310.5 + idx:.2f}</td><td>8.1</td><td>40</td><td>10</td><td>15.2</td>"
                f'<td><a href="http://stockpage.10jqka.com.cn/{lc}/">测试{lc}</a></td><td>20.60</td><td>3.00</td></tr>'
            )
        thshy_page1 = "<table><tbody>" + "".join(rows_html[:6]) + "</tbody></table>"
        thshy_page2 = "<table><tbody>" + "".join(rows_html[6:]) + "</tbody></table>"

        # Case A: 2-page thshy overview + Tencent batch quotes -> <= 2 requests to *.10jqka.com.cn across 12 sectors!
        ss._reset_circuit_breakers()
        ths_urls_a = []

        def fake_get_a(url: str, **kwargs) -> str:
            if "10jqka.com.cn" in url:
                ths_urls_a.append(url)
                if "page/1/" in url:
                    return thshy_page1
                if "page/2/" in url:
                    return thshy_page2
                return ""
            if "qt.gtimg.cn" in url:
                return _make_qt_response(url)
            return ""

        with (
            mock.patch.object(tc, "now_bj", return_value=fake_now),
            mock.patch.object(ss, "_load_sector_constituents_seed", return_value=seed_fake),
            mock.patch.object(ss, "_http_get_text", side_effect=fake_get_a),
        ):
            ss.discover_ths_industries()
            ss._ACTIVE_CACHED_SECTOR_BARS = cached_map
            ss._ACTIVE_TARGET_DATE = "2026-12-29"
            for idx, c in enumerate(sec_codes, 1):
                bars = ss.fetch_ths_industry_bars(c)
                self.assertEqual(bars[-1][0], "2026-12-29")
                expected_c = round(cached_map[c][-1][4] * 1.025, 2)
                self.assertEqual(bars[-1][4], expected_c)
                self.assertEqual(bars[-1][5], round(310.5 + idx, 2))
            # Both include_losers=False and include_losers=True resolve with 0 d.10jqka blockrank requests
            gainers_pick = ss.fetch_sector_constituents(sec_codes[0], include_losers=False)
            losers_pick = ss.fetch_sector_constituents(sec_codes[0], include_losers=True)
            self.assertEqual(len(gainers_pick), 5)
            self.assertEqual(len(losers_pick), 5)
            self.assertEqual(len(ths_urls_a), 2)

        # Case B: *.10jqka.com.cn completely blocked (403 -> returns "") -> 100% Tencent constituent basket failover!
        ss._reset_circuit_breakers()
        ths_urls_b = []

        def fake_get_b(url: str, **kwargs) -> str:
            if "10jqka.com.cn" in url:
                ths_urls_b.append(url)
                ss._THS_Q_CIRCUIT_OPEN = True
                ss._THS_D_CIRCUIT_OPEN = True
                return ""
            if "qt.gtimg.cn" in url:
                return _make_qt_response(url)
            return ""

        with (
            mock.patch.object(tc, "now_bj", return_value=fake_now),
            mock.patch.object(ss, "_load_sector_constituents_seed", return_value=seed_fake),
            mock.patch.object(ss, "_http_get_text", side_effect=fake_get_b),
        ):
            ss._ACTIVE_CACHED_SECTOR_BARS = cached_map
            ss._ACTIVE_TARGET_DATE = "2026-12-29"
            for c in sec_codes:
                bars = ss.fetch_ths_industry_bars(c)
                self.assertEqual(bars[-1][0], "2026-12-29")
                self.assertGreater(bars[-1][2], bars[-1][3])
            self.assertLessEqual(len(ths_urls_b), 1)


class TestWatchdogUpstreamSectorLagClassification(unittest.TestCase):
    """Regression for 2026-12-29 runs 52429596133..52478265284 upstreamOnlyFailure deadlock."""

    def _audit_with_dates(self, mkt_d: str, sec_d: str, por_d: str, rev_d: str) -> dict:
        bj = dt.timezone(dt.timedelta(hours=8))
        fake_now = dt.datetime(2026, 12, 29, 16, 10, tzinfo=bj)
        with tempfile.TemporaryDirectory(prefix="obs_hw_lag_") as td:
            tmp = pathlib.Path(td)
            mkt_p = tmp / "market_bundle.json"
            sec_p = tmp / "sectors_bundle.json"
            sec_idx_p = tmp / "sectors_index.json"
            por_p = tmp / "portal_bundle.json"
            snap_p = tmp / "portal_snapshot.json"
            rev_p = tmp / "reviews_bundle.json"
            state_p = tmp / "arena_state.json"
            abun_p = tmp / "arena_bundle.json"
            etf_p = tmp / "arena_etf_bars.json"
            act_p = tmp / "arena_cn_active_bars.json"
            brief_p = tmp / "gemini_task_brief.json"
            health_p = tmp / "health_status.json"

            bars_m = _sample_bars(mkt_d, n=40, base_price=1200.0)
            indices = {
                k: {"bars": bars_m}
                for k in ("883421", "883957", "sh000001", "sz399635", "sh000681", "sh000979", "comm_fut")
            }
            mkt_p.write_text(json.dumps({"indices": indices}), encoding="utf-8")
            sec_list = [{"code": f"881{100 + i}", "date": sec_d} for i in range(90)]
            sec_bars = {f"881{100 + i}": _sample_bars(sec_d, n=40, base_price=1000.0) for i in range(90)}
            sec_p.write_text(
                json.dumps({"tradeDate": sec_d, "sectors": sec_list, "sectorBars": sec_bars, "stockBars": {}}),
                encoding="utf-8",
            )
            sec_idx_p.write_text("{" + '"pad":"' + ("x" * 1200) + '"}', encoding="utf-8")
            por_p.write_text(json.dumps({"tradeDate": por_d}), encoding="utf-8")
            snap_p.write_text("{" + '"pad":"' + ("x" * 1200) + '"}', encoding="utf-8")
            rev_p.write_text(json.dumps({"subagentOpinions": {rev_d: {"sys1": {}}}}), encoding="utf-8")
            state_p.write_text(
                json.dumps(
                    {
                        "markets": {
                            "cn": {"lastSettledSession": mkt_d, "accounts": {}},
                            "futures": {"lastSettledSession": mkt_d, "accounts": {}},
                        }
                    }
                ),
                encoding="utf-8",
            )
            cn_players = [{"id": f"cn_{i}", "equity": 100000.0, "cash": 100000.0, "marketValue": 0.0} for i in range(6)]
            fut_players = [{"id": f"fut_{i}", "equity": 100000.0, "cash": 100000.0, "marketValue": 0.0} for i in range(5)]
            abun_p.write_text(
                json.dumps({"markets": {"cn": {"players": cn_players}, "futures": {"players": fut_players}}}),
                encoding="utf-8",
            )
            etf_p.write_text(json.dumps({"bars": {}}), encoding="utf-8")
            act_p.write_text(json.dumps({"stockBars": {}}), encoding="utf-8")
            brief_p.write_text(json.dumps({"ok": True}), encoding="utf-8")

            with (
                mock.patch.object(hw, "MARKET_JSON", mkt_p),
                mock.patch.object(hw, "SECTORS_JSON", sec_p),
                mock.patch.object(hw, "SECTORS_INDEX_JSON", sec_idx_p),
                mock.patch.object(hw, "PORTAL_JSON", por_p),
                mock.patch.object(hw, "PORTAL_SNAPSHOT_JSON", snap_p),
                mock.patch.object(hw, "REVIEWS_JSON", rev_p),
                mock.patch.object(hw, "ARENA_STATE_JSON", state_p),
                mock.patch.object(hw, "ARENA_BUNDLE_JSON", abun_p),
                mock.patch.object(hw, "ARENA_ETF_JSON", etf_p),
                mock.patch.object(hw, "ARENA_ACTIVE_CN_JSON", act_p),
                mock.patch.object(hw, "GEMINI_BRIEF_JSON", brief_p),
                mock.patch.object(hw, "HEALTH_JSON", health_p),
            ):
                return hw.run_health_audit(now=fake_now, write_status=False, ci_mode=True)

    def test_sectors_lag_behind_market_marks_upstream_only_while_blocking_publish(self):
        doc = self._audit_with_dates("2026-12-29", "2026-12-28", "2026-12-29", "2026-12-29")
        self.assertFalse(doc["allPassed"])
        # Split-brain must STILL keep integrityPassed=False so data is never published!
        self.assertFalse(doc["integrityPassed"])
        # Yet upstreamOnlyFailure must be True so CI runs 25s recovery and defers scheduled ticks cleanly.
        self.assertTrue(doc["upstreamOnlyFailure"])
        failed_ids = {s.split(":", 1)[0] for s in doc["failedChecks"]}
        self.assertEqual(failed_ids, {"sectors_aligned", "zero_split_brain"})

    def test_genuine_portal_split_brain_is_never_marked_upstream_only(self):
        doc = self._audit_with_dates("2026-12-29", "2026-12-29", "2026-12-28", "2026-12-29")
        self.assertFalse(doc["allPassed"])
        self.assertFalse(doc["integrityPassed"])
        self.assertFalse(doc["upstreamOnlyFailure"])


class TestCiGitPublish(unittest.TestCase):
    """End-to-end real git tests for conflict-safe, fail-closed CI git publisher."""

    def _git(self, cwd: pathlib.Path, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["git", *args],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )

    def _init_bare_and_clones(self, base: pathlib.Path):
        bare = base / "remote.git"
        a = base / "clone_a"
        b = base / "clone_b"
        self._git(base, "init", "--bare", str(bare))
        self._git(base, "clone", str(bare), str(a))
        for repo in (a,):
            self._git(repo, "config", "user.name", "Test Bot")
            self._git(repo, "config", "user.email", "bot@example.com")
        self._git(a, "checkout", "-b", "master")
        data_dir = a / "observatory" / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        (data_dir / "portal_bundle.json").write_text(
            json.dumps({"tradeDate": "2026-12-25", "v": 1}), encoding="utf-8"
        )
        (data_dir / "market_bundle.json").write_text(
            json.dumps({"updatedAt": "2026-12-25T16:00:00+08:00", "v": 1}), encoding="utf-8"
        )
        self._git(a, "add", ".")
        self._git(a, "commit", "-m", "init")
        self._git(a, "push", "-u", "origin", "master")

        self._git(base, "clone", "-b", "master", str(bare), str(b))
        self._git(b, "config", "user.name", "Test Bot B")
        self._git(b, "config", "user.email", "botb@example.com")
        return bare, a, b

    def test_clean_push_and_non_ff_rebase_and_conflict_replay(self):
        with tempfile.TemporaryDirectory(prefix="ci_pub_", ignore_cleanup_errors=True) as td:
            base = pathlib.Path(td)
            _, a, b = self._init_bare_and_clones(base)

            # 1) Clean fast-forward push from clone_a
            (a / "observatory" / "data" / "portal_bundle.json").write_text(
                json.dumps({"tradeDate": "2026-12-26", "v": 2}), encoding="utf-8"
            )
            r1 = cgp.publish_changes(
                repo_root=a, branch="master", remote="origin", commit_msg="a: update 1", backoff_base_sec=0.0
            )
            self.assertTrue(r1["pushed"])
            self.assertEqual(r1["replays"], 0)

            # 2) Non-FF conflict on same JSON file from clone_b -> abort -> reset -> preserve market -> replay -> push
            (b / "observatory" / "data" / "portal_bundle.json").write_text(
                json.dumps({"tradeDate": "2026-12-27", "v": 99}), encoding="utf-8"
            )
            (b / "observatory" / "data" / "market_bundle.json").write_text(
                json.dumps({"updatedAt": "2026-12-28T16:30:00+08:00", "v": 777}), encoding="utf-8"
            )
            replay_script = base / "replay_step.py"
            replay_script.write_text(
                "import json, pathlib\n"
                "p = pathlib.Path('observatory/data/portal_bundle.json')\n"
                "m = json.loads(pathlib.Path('observatory/data/market_bundle.json').read_text(encoding='utf-8'))\n"
                "d = json.loads(p.read_text(encoding='utf-8'))\n"
                "d['replayed'] = True\n"
                "d['marketV'] = m.get('v')\n"
                "p.write_text(json.dumps(d), encoding='utf-8')\n",
                encoding="utf-8",
            )
            replay_cmd = f'"{sys.executable}" "{replay_script}"'
            r2 = cgp.publish_changes(
                repo_root=b,
                branch="master",
                remote="origin",
                commit_msg="b: conflict replay",
                backoff_base_sec=0.0,
                replay_cmd=replay_cmd,
                preserve_market_sync=True,
            )
            self.assertTrue(r2["pushed"])
            self.assertEqual(r2["replays"], 1)

            # Verify remote received both preserved fresher market_bundle and replayed portal_bundle
            self._git(a, "pull", "--rebase", "origin", "master")
            portal_final = json.loads((a / "observatory" / "data" / "portal_bundle.json").read_text(encoding="utf-8"))
            market_final = json.loads((a / "observatory" / "data" / "market_bundle.json").read_text(encoding="utf-8"))
            self.assertTrue(portal_final.get("replayed"))
            self.assertEqual(portal_final.get("marketV"), 777)
            self.assertEqual(market_final.get("v"), 777)

    def test_secret_scan_fails_closed(self):
        with tempfile.TemporaryDirectory(prefix="ci_sec_", ignore_cleanup_errors=True) as td:
            base = pathlib.Path(td)
            _, a, _ = self._init_bare_and_clones(base)
            fake_tok = "ghp_" + "A" * 30
            (a / "observatory" / "data" / "portal_bundle.json").write_text(
                json.dumps({"leaked": fake_tok}), encoding="utf-8"
            )
            with self.assertRaises(RuntimeError):
                cgp.publish_changes(
                    repo_root=a, branch="master", remote="origin", commit_msg="should fail", backoff_base_sec=0.0
                )

    def test_failed_push_exits_nonzero_never_silent_zero(self):
        with tempfile.TemporaryDirectory(prefix="ci_fail_", ignore_cleanup_errors=True) as td:
            base = pathlib.Path(td)
            _, a, _ = self._init_bare_and_clones(base)
            (a / "observatory" / "data" / "portal_bundle.json").write_text(
                json.dumps({"tradeDate": "2026-12-28", "v": 42}), encoding="utf-8"
            )
            # Point remote to non-existent path so fetch/push deterministically fail
            self._git(a, "remote", "set-url", "origin", str(base / "does_not_exist.git"))
            rc = cgp.main(
                [
                    "--repo-root",
                    str(a),
                    "--branch",
                    "master",
                    "--remote",
                    "origin",
                    "--message",
                    "fail test",
                    "--max-attempts",
                    "2",
                    "--backoff",
                    "0",
                ]
            )
            self.assertEqual(rc, 1)


class TestStagePagesAndUziBackfill(unittest.TestCase):
    """Regression for Board #7/#9: missing UZI stock shards (e.g. 601169.json) in staged Pages."""

    def test_backfill_uzi_chunks_local_and_network_without_dirtying_source(self):
        with tempfile.TemporaryDirectory(prefix="obs_uzi_") as td:
            tmp = pathlib.Path(td)
            src_data = tmp / "src_data"
            out_dir = tmp / "staged_site"
            (src_data / "bars_chunks").mkdir(parents=True)
            (out_dir / "observatory" / "data" / "bars_chunks").mkdir(parents=True)

            bars_601169 = _sample_bars("2026-12-28", n=60, base_price=5.5)
            bars_002460 = _sample_bars("2026-12-28", n=60, base_price=32.0)

            (src_data / "uzi_overlay.json").write_text(
                json.dumps(
                    {
                        "runs": [
                            {
                                "tradeDate": "2026-12-28",
                                "items": [
                                    {"code": "601169", "name": "北京银行", "light": "green", "close": 5.88},
                                    {"code": "002460", "name": "赣锋锂业", "light": "yellow", "close": 34.1},
                                ],
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (src_data / "arena_cn_active_bars.json").write_text(
                json.dumps({"stockBars": {"601169": bars_601169}}),
                encoding="utf-8",
            )

            # 1) Offline backfill resolves 601169 from arena_cn_active_bars.json
            w_offline = sps.backfill_uzi_chunks_for_staged_site(out_dir, data_dir=src_data, allow_network=False)
            self.assertEqual(w_offline, 1)
            c_601169 = out_dir / "observatory" / "data" / "bars_chunks" / "601169.json"
            self.assertTrue(c_601169.exists())
            obj_601169 = json.loads(c_601169.read_text(encoding="utf-8"))
            self.assertEqual(obj_601169["version"], "2.0")
            self.assertEqual(obj_601169["code"], "601169")
            self.assertEqual(len(obj_601169["bars"]), 60)
            self.assertIn("box20", obj_601169["detail"])
            # Source repo bars_chunks MUST stay clean (1-to-1 contract with sectors_bundle.json)
            self.assertFalse((src_data / "bars_chunks" / "601169.json").exists())

            # 2) Network backfill resolves remaining 002460 via sectors_scanner.fetch_tencent_stock_qfq
            with mock.patch.object(ss, "fetch_tencent_stock_qfq", return_value=("赣锋锂业", bars_002460)):
                w_net = sps.backfill_uzi_chunks_for_staged_site(out_dir, data_dir=src_data, allow_network=True)
            self.assertEqual(w_net, 1)
            c_002460 = out_dir / "observatory" / "data" / "bars_chunks" / "002460.json"
            self.assertTrue(c_002460.exists())
            obj_002460 = json.loads(c_002460.read_text(encoding="utf-8"))
            self.assertEqual(obj_002460["code"], "002460")
            self.assertEqual(len(obj_002460["bars"]), 60)


class TestBiliToolkitHardening(unittest.TestCase):
    """Regression for Windows WinError 206 long-path and ffmpeg timeout hang."""

    def test_extract_keyframes_uses_short_temp_dir_and_handles_timeout(self):
        with tempfile.TemporaryDirectory(prefix="bili_test_") as td:
            out_dir = pathlib.Path(td) / ("nested_dir_" * 6)
            out_dir.mkdir(parents=True, exist_ok=True)
            video_p = pathlib.Path(td) / "dummy.mp4"
            video_p.write_bytes(b"0")

            seen_cmds = []

            def fake_run(cmd, **kwargs):
                seen_cmds.append((cmd, kwargs))
                raise subprocess.TimeoutExpired(cmd=cmd, timeout=90)

            with mock.patch.object(bat.subprocess, "run", side_effect=fake_run):
                saved, ts = bat._extract_keyframes_from_video_hd(video_p, out_dir, max_frames=4)

            self.assertEqual(saved, [])
            self.assertEqual(ts, [])
            self.assertFalse((out_dir / "_raw_samples").exists())
            self.assertEqual(len(seen_cmds), 1)
            cmd, kwargs = seen_cmds[0]
            self.assertEqual(kwargs.get("timeout"), 90)
            self.assertNotIn("_raw_samples", cmd[-1])
            self.assertIn("bili_kf_", cmd[-1])

    def test_merge_transcript_segments_compacts_short_vad_chunks(self):
        raw = [
            (0.4, "大家下午好，"),
            (4.2, "今天周二复盘。"),
            (12.0, "全A维持震荡。"),
            (25.5, "再看期货和实盘。"),
            (31.0, "注意箱体下沿止损。"),
        ]
        merged = bat._merge_transcript_segments(raw, max_span_sec=20.0, max_chars=120)
        self.assertEqual(len(merged), 2)
        self.assertTrue(merged[0].startswith("[00:00] "))
        self.assertIn("全A维持震荡。", merged[0])
        self.assertTrue(merged[1].startswith("[00:26] "))
        self.assertIn("注意箱体下沿止损。", merged[1])

    def test_stage_bili_cache_reuses_valid_and_invalidates_degraded_pack(self):
        with tempfile.TemporaryDirectory(prefix="bili_cache_test_") as td:
            root = pathlib.Path(td)
            src_dir = root / "src"
            cache_dir = root / "cache" / "BV1TEST"
            dst_ok = root / "dst_ok"
            dst_bad = root / "dst_bad"
            for d in (src_dir, dst_ok, dst_bad):
                d.mkdir(parents=True, exist_ok=True)

            kf1 = src_dir / "kf_01.jpg"
            kf1.write_bytes(b"\xff\xd8" + b"a" * 300)
            (src_dir / "audio.m4a").write_bytes(b"0" * 2048)
            (src_dir / "transcript.txt").write_text("[00:00] 测试转写\n", encoding="utf-8")

            raw_manifest = {
                "bvid": "BV1TEST",
                "title": "测试复盘",
                "has_ffmpeg": True,
                "stream_coverage_sec": 600.0,
                "modality": "full_audio_and_hd_frames",
                "audio_file": "audio.m4a",
                "transcript_file": "transcript.txt",
                "transcript_source": "sherpa_sensevoice_int8",
                "subtitles": ["[00:00] 测试转写"],
                "saved_keyframes": [str(kf1)],
            }
            sps._save_cached_bili_pack(cache_dir, src_dir, raw_manifest)

            with mock.patch.object(sps.shutil, "which", return_value="/usr/bin/ffmpeg"):
                hit = sps._restore_cached_bili_pack(
                    cache_dir, dst_ok, require_audio_if_ffmpeg=True, require_asr=True
                )
            self.assertIsNotNone(hit)
            self.assertTrue((dst_ok / "audio.m4a").exists())
            self.assertTrue((dst_ok / "transcript.txt").exists())
            self.assertTrue((dst_ok / "kf_01.jpg").exists())
            self.assertEqual(hit["saved_keyframes"], [str(dst_ok / "kf_01.jpg")])

            # Degraded cache (missing ffmpeg/audio) must be invalidated once ffmpeg is available
            degraded_cache = root / "cache" / "BV1OLD"
            degraded_manifest = dict(raw_manifest, bvid="BV1OLD", has_ffmpeg=False, audio_file="", subtitles=[])
            sps._save_cached_bili_pack(degraded_cache, src_dir, degraded_manifest)
            with mock.patch.object(sps.shutil, "which", return_value="/usr/bin/ffmpeg"):
                miss = sps._restore_cached_bili_pack(
                    degraded_cache, dst_bad, require_audio_if_ffmpeg=True, require_asr=True
                )
            self.assertIsNone(miss)

            # Audio present but subtitles empty must be invalidated when ASR is required
            no_asr_cache = root / "cache" / "BV1NOASR"
            no_asr_manifest = dict(raw_manifest, bvid="BV1NOASR", transcript_file="", subtitles=[])
            sps._save_cached_bili_pack(no_asr_cache, src_dir, no_asr_manifest)
            with mock.patch.object(sps.shutil, "which", return_value="/usr/bin/ffmpeg"):
                miss_asr = sps._restore_cached_bili_pack(
                    no_asr_cache, dst_bad, require_audio_if_ffmpeg=True, require_asr=True
                )
            self.assertIsNone(miss_asr)

    def test_merge_video_digest_deduplicates_train_series_by_bvid(self):
        with tempfile.TemporaryDirectory(prefix="vd_train_test_") as td:
            vd_path = pathlib.Path(td) / "videos_digest.json"
            initial = {
                "version": "1.0",
                "updatedAt": "",
                "totalCount": 2,
                "seriesOverview": [
                    {"key": "daily", "label": "每日复盘", "count": 1},
                    {"key": "train", "label": "实战盲训", "count": 1},
                ],
                "episodes": [
                    {
                        "id": "daily_2026-12-28_BV1DAILY",
                        "series": "daily",
                        "seriesLabel": "每日复盘",
                        "date": "2026-12-28",
                        "bvid": "BV1DAILY",
                        "title": "每日复盘",
                    },
                    {
                        "id": "train_2026-12-28_BV1TRAIN",
                        "series": "train",
                        "seriesLabel": "每日训练",
                        "status": "indexed",
                        "date": "2026-12-28",
                        "bvid": "BV1TRAIN",
                        "title": "旧索引",
                    },
                ],
            }
            vd_path.write_text(json.dumps(initial, ensure_ascii=False), encoding="utf-8")
            payload = {
                "videoDigest": [
                    {
                        "series": "train",
                        "date": "2026-12-29",
                        "bvid": "BV1TRAIN",
                        "title": "盲训精读",
                        "summary": "已精读完成",
                        "takeaways": ["要点1"],
                    }
                ]
            }
            with mock.patch.object(du, "VIDEOS_DIGEST_JSON", vd_path):
                du._merge_video_digest("2026-12-29", payload, {})
            after = json.loads(vd_path.read_text(encoding="utf-8"))
            train_eps = [e for e in after["episodes"] if e.get("series") == "train"]
            self.assertEqual(len(train_eps), 1)
            self.assertEqual(train_eps[0]["bvid"], "BV1TRAIN")
            self.assertEqual(train_eps[0]["summary"], "已精读完成")
            self.assertNotIn("status", train_eps[0])

    def test_merge_portal_brief_preserves_newer_trade_date_on_backfill(self):
        with tempfile.TemporaryDirectory(prefix="portal_backfill_test_") as td:
            root = pathlib.Path(td)
            portal_p = root / "portal_bundle.json"
            market_p = root / "market_bundle.json"
            portal_p.write_text(
                json.dumps({"version": "1.0", "tradeDate": "2026-12-30", "headline": "今日播报"}, ensure_ascii=False),
                encoding="utf-8",
            )
            market_p.write_text(
                json.dumps({"indices": {"883421": {"bars": [["2026-12-30", 1, 2, 1, 1.5, 100]]}}}),
                encoding="utf-8",
            )
            with (
                mock.patch.object(du, "PORTAL_JSON", portal_p),
                mock.patch.object(du, "MARKET_JSON", market_p),
            ):
                du._merge_portal_brief("2026-12-28", None, {"subagentOpinions": {}})
            after = json.loads(portal_p.read_text(encoding="utf-8"))
            self.assertEqual(after["tradeDate"], "2026-12-30")
            self.assertEqual(after["headline"], "今日播报")


class TestWorkflowAndPython311Contracts(unittest.TestCase):
    """Verify workflow contracts and Python 3.11 syntax compatibility across all scripts."""

    def test_python311_no_backslash_inside_fstring_expressions(self):
        py_files = sorted(SCRIPT_DIR.glob("*.py"))
        self.assertGreaterEqual(len(py_files), 10)
        for p in py_files:
            src = p.read_text(encoding="utf-8")
            tree = ast.parse(src, filename=str(p))
            for node in ast.walk(tree):
                if isinstance(node, ast.JoinedStr):
                    for val in node.values:
                        if isinstance(val, ast.FormattedValue):
                            seg = ast.get_source_segment(src, val) or ""
                            self.assertNotIn(
                                "\\",
                                seg,
                                f"Python 3.11 incompatible backslash in f-string expression in {p.name}: {seg}",
                            )

    def test_workflows_have_hardened_ci_and_publish_guards(self):
        wf_dir = REPO_ROOT / ".github" / "workflows"
        ci_txt = (wf_dir / "ci.yml").read_text(encoding="utf-8")
        pages_txt = (wf_dir / "pages.yml").read_text(encoding="utf-8")
        pub_txt = (wf_dir / "genggui-publish.yml").read_text(encoding="utf-8")

        # Optional YAML parse if PyYAML is available
        try:
            import yaml

            for name, content in (("ci.yml", ci_txt), ("pages.yml", pages_txt), ("genggui-publish.yml", pub_txt)):
                parsed = yaml.safe_load(content)
                self.assertIsInstance(parsed, dict, f"{name} did not parse as YAML mapping")
                self.assertIn("jobs", parsed, f"{name} missing jobs")
        except ImportError:
            pass

        # ci.yml checks
        self.assertIn("unittest discover -s observatory/scripts", ci_txt)
        self.assertIn("unittest discover -s tests", ci_txt)
        self.assertIn("TREND_NO_BROWSER=1", ci_txt)
        self.assertIn("/api/lake/kline", ci_txt)

        # pages.yml contracts (v2Phase4 + onlinePages + deployment hardening)
        self.assertIn("actions/setup-node@v4", pages_txt)
        self.assertIn("npm ci", pages_txt)
        self.assertIn("npm run build", pages_txt)
        self.assertIn("stage_pages_site.py --out _site --require-visual-cards", pages_txt)
        self.assertIn("install -y --no-install-recommends ffmpeg", pages_txt)
        self.assertIn("sherpa-onnx", pages_txt)
        self.assertIn("--enable-asr --bili-cache-dir", pages_txt)
        self.assertIn("observatory/data/sectors_index.json", pages_txt)
        self.assertNotIn("tailwindcss-3.4.17.js", pages_txt)
        self.assertIn("bili_pending/index.json", pages_txt)

        # genggui-publish.yml contracts & concurrency/push fixes
        self.assertIn("cron: '8 * * * 1-5'", pub_txt)
        self.assertIn("observatory-review-{0}", pub_txt)
        self.assertIn("ci_git_publish.py", pub_txt)
        self.assertIn("--preserve-market-sync", pub_txt)
        self.assertIn("postCloseMarketFresh", pub_txt)
        self.assertIn("install -y --no-install-recommends ffmpeg", pub_txt)
        self.assertIn("sherpa-onnx", pub_txt)
        self.assertIn("--enable-asr --bili-cache-dir", pub_txt)
        self.assertIn("npm run build", pub_txt)
        self.assertIn("observatory/data/sectors_index.json", pub_txt)
        self.assertIn("observatory/data/bars_chunks", pub_txt)
        self.assertNotIn("tailwindcss-3.4.17.js", pub_txt)
        self.assertNotIn("for attempt in 1 2 3; do", pub_txt)
        # Ensure `group: pages` concurrency is attached to deploy_pages job, not top-level workflow
        top_section = pub_txt.split("\njobs:", 1)[0]
        self.assertNotIn("group: pages", top_section)


if __name__ == "__main__":
    unittest.main()
