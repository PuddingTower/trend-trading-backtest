"""
一条命令启动：python start.py

做三件事，省掉新机器上手动折腾的顺序问题
  1. 起本地服务器（ES module 必须走 http://，双击 HTML 打不开）
  2. 夹具缺失时自动补抓 —— 之前必须先开一个终端跑服务器、再开一个终端跑
     fetch_fixtures.py，顺序错了就连不上，这不算开箱即用
  3. 打开浏览器

可选参数：
  --port N      换端口（默认 8080）
  --no-fixtures 跳过抓夹具（纯手动复盘用）
  --no-browser  不开浏览器
"""
import argparse
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def port_is_free(port):
    """Check whether TCP port is free to bind on both loopback and wildcard interfaces."""
    for host in ("127.0.0.1", ""):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as binder:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                try:
                    binder.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                except OSError:
                    pass
            try:
                binder.bind((host, port))
            except OSError:
                return False
    return True


def pick_port(preferred):
    if port_is_free(preferred):
        return preferred
    for p in range(preferred + 1, min(preferred + 40, 65535)):
        if port_is_free(p):
            print(f"  端口 {preferred} 被占用，改用 {p}")
            return p
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("", 0))
            ephemeral = s.getsockname()[1]
            print(f"  端口 {preferred} 及邻近端口被占用/保留，改用系统分配端口 {ephemeral}")
            return ephemeral
        except OSError:
            pass
    print(f"  {preferred}~{preferred+39} 全被占用；可能已有一个实例在跑，直接用 {preferred}")
    return preferred


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="一条命令启动烛台簿本地服务器与行情夹具")
    ap.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("TREND_PORT", "8080")),
        help="首选监听端口（默认 8080）",
    )
    ap.add_argument("--no-fixtures", action="store_true", help="跳过首次抓夹具（纯手动复盘用）")
    ap.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    return ap.parse_args(argv)


def main(argv=None):
    opts = parse_args(argv)
    want_fixtures = not opts.no_fixtures
    want_browser = (not opts.no_browser) and (
        str(os.environ.get("TREND_NO_BROWSER", "")).strip().lower() not in ("1", "true", "yes")
    )

    import run_local_server as server

    port = pick_port(opts.port)
    httpd = None
    last_err = None
    for cand_port in range(port, port + 20):
        try:
            httpd = server.LocalServer(("", cand_port), server.Handler)
            port = cand_port
            break
        except OSError as exc:
            last_err = exc
    if httpd is None:
        raise RuntimeError(f"无法绑定端口 {opts.port}~{port + 19}：{last_err}")

    os.environ["TREND_PORT"] = str(port)
    os.environ["TREND_BASE"] = f"http://localhost:{port}"
    url = f"http://localhost:{port}/index.html"

    print("=== 烛台簿 · Candle Ledger（期货 / A股 双工作台）===")
    print(f"  门户 {url}")
    lan = server.lan_ip()
    if lan:
        print(f"  平板/手机 http://{lan}:{port}/index.html  （同一 Wi-Fi 下的 iPad 用这个）")
    print("  期货工作台 /futures.html · A股工作台 /ashare.html")
    print("  接口 /api/kline  /api/lake/kline  /api/resolve  /api/ocr  /api/health")

    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    # 等自己可访问后再抓夹具（抓取脚本走的就是这个服务）
    ready = False
    for _ in range(40):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2) as resp:
                if resp.status == 200:
                    ready = True
                    break
        except Exception:
            time.sleep(0.25)
    if not ready:
        httpd.shutdown()
        httpd.server_close()
        raise RuntimeError(f"本地服务器启动超时（127.0.0.1:{port}/api/health 不可达）")
    print("  本地服务器已就绪", flush=True)

    if want_fixtures and not os.path.exists(os.path.join(HERE, "fixtures", "index.json")):
        print("  首次运行：正在抓取真实K线夹具（约 17 个品种，十几秒）…")
        try:
            import tools.fetch_fixtures as ff
            rc = ff.main()
            print("  夹具就绪" if rc == 0 else "  部分夹具抓取失败，回测仍可用在线通道")
        except Exception as exc:
            print(f"  夹具抓取失败（{exc}）；不影响手动复盘，回测需先跑 tools/fetch_fixtures.py")
    elif want_fixtures:
        print("  夹具已存在，跳过抓取")

    if want_browser:
        try:
            webbrowser.open(url)
        except Exception:
            print(f"  请手动打开：{url}")

    print("  Ctrl+C 退出\n", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        httpd.shutdown()
        httpd.server_close()
        print("\n已停止。")


if __name__ == "__main__":
    main()
