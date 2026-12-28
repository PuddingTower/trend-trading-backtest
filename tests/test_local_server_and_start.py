#!/usr/bin/env python3
"""
Regression tests for run_local_server.py and start.py runtime reliability.
"""

import json
import os
import pathlib
import socket
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import run_local_server as rls
import start as launcher


def _http_req(url: str, method: str = "GET", data: bytes = None, headers: dict = None):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read()


class TestLocalServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = rls.LocalServer(("127.0.0.1", 0), rls.Handler)
        cls.port = cls.httpd.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=3)

    def test_health_and_static_js_mime_and_options(self):
        code, hdrs, body = _http_req(f"{self.base}/api/health")
        self.assertEqual(code, 200)
        obj = json.loads(body.decode("utf-8"))
        self.assertTrue(obj["ok"])
        self.assertEqual(hdrs.get("access-control-allow-origin"), "*")

        code_root, _, body_root = _http_req(f"{self.base}/")
        self.assertEqual(code_root, 200)
        self.assertGreater(len(body_root), 300)

        code_js, hdrs_js, _ = _http_req(f"{self.base}/src/core/backtestEngine.js")
        self.assertEqual(code_js, 200)
        ctype = (hdrs_js.get("content-type") or "").lower()
        self.assertIn("javascript", ctype)

        code_opt, hdrs_opt, _ = _http_req(f"{self.base}/api/kline", method="OPTIONS")
        self.assertEqual(code_opt, 204)
        self.assertEqual(hdrs_opt.get("access-control-allow-origin"), "*")

    def test_kline_missing_secid_returns_400(self):
        code, _, body = _http_req(f"{self.base}/api/kline")
        self.assertEqual(code, 400)
        obj = json.loads(body.decode("utf-8"))
        self.assertFalse(obj["ok"])

    def test_kline_falls_back_across_hosts_when_first_returns_null_data(self):
        calls = []

        def fake_http_get(url, referer=None, timeout=15, accept=None):
            calls.append(url)
            if "push2his.eastmoney.com" in url:
                return json.dumps({"rc": 100, "data": None})
            return json.dumps(
                {
                    "rc": 0,
                    "data": {
                        "name": "螺纹钢主连",
                        "decimal": 0,
                        "dktotal": 1,
                        "klines": ["2026-12-28,3300,3320,3340,3290,10000,33000000,1.5,0.61"],
                    },
                }
            )

        with mock.patch.object(rls, "http_get", side_effect=fake_http_get):
            code, _, body = _http_req(f"{self.base}/api/kline?secid=113.rbm&count=3")

        self.assertEqual(code, 200)
        self.assertEqual(len(calls), 2)
        obj = json.loads(body.decode("utf-8"))
        self.assertTrue(obj["ok"])
        self.assertEqual(obj["count"], 1)
        self.assertEqual(obj["bars"][0]["open"], 3300.0)
        self.assertEqual(obj["bars"][0]["close"], 3320.0)
        self.assertEqual(obj["bars"][0]["high"], 3340.0)
        self.assertEqual(obj["bars"][0]["low"], 3290.0)

    def test_kline_all_hosts_null_data_returns_502_not_empty_200(self):
        with mock.patch.object(rls, "http_get", return_value=json.dumps({"rc": 100, "data": None})):
            code, _, body = _http_req(f"{self.base}/api/kline?secid=113.rbm&count=3")

        self.assertEqual(code, 502)
        obj = json.loads(body.decode("utf-8"))
        self.assertFalse(obj["ok"])
        self.assertIn("data=null", obj["error"])

    def test_lake_kline_resolves_relative_to_directory_not_cwd(self):
        orig_cwd = os.getcwd()
        with tempfile.TemporaryDirectory(prefix="lake_cwd_") as td:
            try:
                os.chdir(td)
                code, _, body = _http_req(f"{self.base}/api/lake/kline?market=ashare&period=daily&symbol=000000")
            finally:
                os.chdir(orig_cwd)
        self.assertEqual(code, 404)
        obj = json.loads(body.decode("utf-8"))
        self.assertFalse(obj["ok"])
        self.assertEqual(obj.get("fallback"), "api/kline")

    def test_ocr_rejects_invalid_content_length_cleanly(self):
        with mock.patch.object(rls, "get_ocr", return_value=(lambda b: ([], None), None)):
            code, _, body = _http_req(
                f"{self.base}/api/ocr",
                method="POST",
                data=b"abc",
                headers={"Content-Length": "not-an-int"},
            )
        self.assertEqual(code, 400)
        obj = json.loads(body.decode("utf-8"))
        self.assertFalse(obj["ok"])

    def test_missing_bars_chunk_serves_on_the_fly_fallback(self):
        with tempfile.TemporaryDirectory(prefix="srv_chunk_") as td:
            tmp = pathlib.Path(td)
            data_dir = tmp / "observatory" / "data"
            (data_dir / "bars_chunks").mkdir(parents=True)
            bars = [
                [f"2026-12-{10 + i:02d}", 10.0 + i * 0.1, 10.5 + i * 0.1, 9.8 + i * 0.1, 10.2 + i * 0.1, 100.0]
                for i in range(18)
            ]
            (data_dir / "arena_cn_active_bars.json").write_text(
                json.dumps({"stockBars": {"999888": bars}}),
                encoding="utf-8",
            )
            (data_dir / "uzi_overlay.json").write_text(
                json.dumps({"runs": [{"tradeDate": "2026-12-27", "items": [{"code": "999888", "name": "测试标的"}]}]}),
                encoding="utf-8",
            )
            with mock.patch.object(rls, "DIRECTORY", str(tmp)):
                code, _, body = _http_req(f"{self.base}/observatory/data/bars_chunks/999888.json")
            self.assertEqual(code, 200)
            obj = json.loads(body.decode("utf-8"))
            self.assertEqual(obj["version"], "2.0")
            self.assertEqual(obj["code"], "999888")
            self.assertEqual(len(obj["bars"]), 18)
            self.assertEqual(obj["detail"]["name"], "测试标的")

    def test_missing_uzi_bars_chunk_fetches_live_qfq_when_not_in_local_cache(self):
        with tempfile.TemporaryDirectory(prefix="srv_uzi_live_") as td:
            tmp = pathlib.Path(td)
            data_dir = tmp / "observatory" / "data"
            (data_dir / "bars_chunks").mkdir(parents=True)
            (data_dir / "uzi_overlay.json").write_text(
                json.dumps({"runs": [{"tradeDate": "2026-12-28", "items": [{"code": "601169", "name": "北京银行"}]}]}),
                encoding="utf-8",
            )
            fake_rows = [
                [f"2026-12-{10 + i:02d}", "5.50", "5.65", "5.70", "5.45", "100000"]
                for i in range(18)
            ]
            fake_tx = json.dumps({"data": {"sh601169": {"qfqday": fake_rows}}})
            with (
                mock.patch.object(rls, "DIRECTORY", str(tmp)),
                mock.patch.object(rls, "_chunk_fallback_cache", {}),
                mock.patch.object(rls, "http_get", return_value=fake_tx),
            ):
                code, _, body = _http_req(f"{self.base}/observatory/data/bars_chunks/601169.json")
            self.assertEqual(code, 200)
            obj = json.loads(body.decode("utf-8"))
            self.assertEqual(obj["code"], "601169")
            self.assertEqual(obj["detail"]["name"], "北京银行")
            self.assertEqual(len(obj["bars"]), 18)


class TestStartLauncher(unittest.TestCase):
    def test_parse_args(self):
        opts = launcher.parse_args(["--port", "9099", "--no-fixtures", "--no-browser"])
        self.assertEqual(opts.port, 9099)
        self.assertTrue(opts.no_fixtures)
        self.assertTrue(opts.no_browser)

    def test_port_is_free_and_pick_port_skip_occupied_socket(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
            srv.bind(("127.0.0.1", 0))
            srv.listen(1)
            busy_port = srv.getsockname()[1]
            self.assertFalse(launcher.port_is_free(busy_port))
            picked = launcher.pick_port(busy_port)
            self.assertNotEqual(picked, busy_port)
            self.assertTrue(launcher.port_is_free(picked))


if __name__ == "__main__":
    unittest.main()
