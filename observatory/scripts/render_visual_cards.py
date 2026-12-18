#!/usr/bin/env python3
"""
临界 B 点多模态 K 线形态视觉二审出图脚本 (Visual Chart Card Renderer · A2.1)
================================================================================
用法：
  python observatory/scripts/render_visual_cards.py --out-dir /tmp/visual_cards
  python observatory/scripts/render_visual_cards.py --codes 601816,600919 --out-dir /tmp/visual_cards

设计铁律：
  1. 仅在本地或 Gemini 沙箱临时目录生成 PNG 供 Carbon 原生多模态看图评审，
     严禁把 PNG 图片或 base64 写进 git 仓库或 Google Docs JSON payload。
  2. 仅依赖标准库 + matplotlib + numpy（不要求 mplfinance），图内标注使用清晰 ASCII
     避免 Linux 云端沙箱缺少 CJK 字体产生方块乱码。
  3. 严格复用 sectors_bundle.json 真实日K 与 1.0 高压线 / 2.0 均线 / 3.0 20日箱体参数。
"""

import argparse
import datetime as dt
import json
import math
import pathlib
import sys
from typing import Any, Dict, List, Tuple

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle
import numpy as np

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DATA_DIR = SCRIPT_DIR.parent / "data"
SECTORS_JSON = DATA_DIR / "sectors_bundle.json"
REVIEWS_JSON = DATA_DIR / "reviews_bundle.json"
PORTAL_JSON = DATA_DIR / "portal_bundle.json"

BG_COLOR = "#101215"
PANEL_COLOR = "#171A1F"
GRID_COLOR = "#272B33"
TEXT_COLOR = "#F0EEE9"
MUTED_COLOR = "#9BA1AD"
UP_COLOR = "#F16359"      # A股红涨
DOWN_COLOR = "#34C7A9"    # A股绿跌
MA5_COLOR = "#F59E0B"
MA20_COLOR = "#60A5FA"
MA60_COLOR = "#C084FC"
PLINE_COLOR = "#FB7185"
BOX_COLOR = "#38BDF8"
TRIG_COLOR = "#2EC4A6"
STOP_COLOR = "#EF4444"
TARGET_COLOR = "#FBBF24"


def _read_json(path: pathlib.Path, default: Any = None) -> Any:
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _sma(vals: List[float], window: int) -> List[float]:
    out = [float("nan")] * len(vals)
    if window <= 0:
        return out
    csum = 0.0
    for i, v in enumerate(vals):
        csum += v
        if i >= window:
            csum -= vals[i - window]
        if i >= window - 1:
            out[i] = csum / window
    return out


def _aggregate_weekly(bars: List[list]) -> List[list]:
    """将真实日K按 ISO 自然周聚合为周K，不做任何插值。"""
    weeks: Dict[Tuple[int, int], list] = {}
    order: List[Tuple[int, int]] = []
    for b in bars:
        try:
            d = dt.date.fromisoformat(str(b[0])[:10])
        except ValueError:
            continue
        key = (d.isocalendar()[0], d.isocalendar()[1])
        o, h, l, c = float(b[1]), float(b[2]), float(b[3]), float(b[4])
        v = float(b[5]) if len(b) > 5 else 0.0
        if key not in weeks:
            weeks[key] = [str(b[0])[:10], o, h, l, c, v]
            order.append(key)
        else:
            w = weeks[key]
            w[0] = str(b[0])[:10]
            w[2] = max(w[2], h)
            w[3] = min(w[3], l)
            w[4] = c
            w[5] += v
    return [weeks[k] for k in order]


def _draw_candles(ax, bars: List[list], width: float = 0.62):
    for i, b in enumerate(bars):
        o, h, l, c = float(b[1]), float(b[2]), float(b[3]), float(b[4])
        col = UP_COLOR if c >= o else DOWN_COLOR
        ax.plot([i, i], [l, h], color=col, linewidth=1.0, zorder=2)
        body_lo = min(o, c)
        body_h = max(abs(c - o), (h - l) * 0.03, 1e-4)
        rect = Rectangle(
            (i - width / 2.0, body_lo),
            width,
            body_h,
            facecolor=col if c < o else PANEL_COLOR,
            edgecolor=col,
            linewidth=1.1,
            zorder=3,
        )
        ax.add_patch(rect)


def render_stock_card(stock: dict, bars: List[list], out_path: pathlib.Path) -> dict:
    if len(bars) < 25:
        raise ValueError(f"Too few bars for {stock.get('code')}: {len(bars)}")

    daily = bars[-90:]
    weekly = _aggregate_weekly(bars)
    dates = [str(b[0])[:10] for b in daily]
    closes = [float(b[4]) for b in daily]
    vols = [float(b[5]) if len(b) > 5 else 0.0 for b in daily]

    ma5 = _sma(closes, 5)
    ma20 = _sma(closes, 20)
    ma60 = _sma(closes, 60)
    vol_ma20 = _sma(vols, 20)

    fig = plt.figure(figsize=(14, 7.6), dpi=130, facecolor=BG_COLOR)
    gs = fig.add_gridspec(2, 2, width_ratios=[3.2, 1.2], height_ratios=[3.1, 1.0], hspace=0.06, wspace=0.14)
    ax_p = fig.add_subplot(gs[0, 0], facecolor=PANEL_COLOR)
    ax_v = fig.add_subplot(gs[1, 0], sharex=ax_p, facecolor=PANEL_COLOR)
    ax_w = fig.add_subplot(gs[:, 1], facecolor=PANEL_COLOR)

    for ax in (ax_p, ax_v, ax_w):
        ax.tick_params(colors=MUTED_COLOR, labelsize=8.5)
        for sp in ax.spines.values():
            sp.set_color(GRID_COLOR)
        ax.grid(True, color=GRID_COLOR, linestyle=":", linewidth=0.6, alpha=0.8)

    # 1. 日线蜡烛 + 均线
    _draw_candles(ax_p, daily)
    xs = np.arange(len(daily))
    ax_p.plot(xs, ma5, color=MA5_COLOR, linewidth=1.1, label="MA5", zorder=4)
    ax_p.plot(xs, ma20, color=MA20_COLOR, linewidth=1.3, label="MA20", zorder=4)
    ax_p.plot(xs, ma60, color=MA60_COLOR, linewidth=1.3, label="MA60", zorder=4)

    # 2. 3.0 20日水平箱体（末 20 根）
    box20 = stock.get("box20") or []
    lo20 = float(stock.get("lo20") or (box20[0] if len(box20) == 2 else 0) or 0)
    hi20 = float(stock.get("hi20") or (box20[1] if len(box20) == 2 else 0) or 0)
    if lo20 > 0 and hi20 > lo20:
        x_start = max(0, len(daily) - 21)
        x_end = len(daily) - 1
        mid20 = (lo20 + hi20) / 2.0
        ax_p.fill_between([x_start, x_end], lo20, hi20, color=BOX_COLOR, alpha=0.08, zorder=1)
        ax_p.plot([x_start, x_end], [hi20, hi20], color=BOX_COLOR, linestyle="-", linewidth=1.1, alpha=0.85, label=f"Box20 [{lo20:.2f},{hi20:.2f}]")
        ax_p.plot([x_start, x_end], [lo20, lo20], color=BOX_COLOR, linestyle="-", linewidth=1.0, alpha=0.75)
        ax_p.plot([x_start, x_end], [mid20, mid20], color=BOX_COLOR, linestyle=":", linewidth=0.9, alpha=0.75)

    # 3. 1.0 对数高压线
    pl = stock.get("pLine") or {}
    d1, h1 = str(pl.get("d1") or ""), pl.get("h1")
    d2, h2 = str(pl.get("d2") or ""), pl.get("h2")
    if d1 in dates and d2 in dates and h1 and h2 and float(h1) > 0 and float(h2) > 0:
        i1, i2 = dates.index(d1), dates.index(d2)
        if i2 > i1:
            slope = (math.log(float(h2)) - math.log(float(h1))) / (i2 - i1)
            px = np.arange(i1, len(daily))
            py = [math.exp(math.log(float(h1)) + slope * (x - i1)) for x in px]
            ax_p.plot(px, py, color=PLINE_COLOR, linestyle="--", linewidth=1.35, label=f"1.0 LogLine (proj={py[-1]:.2f})", zorder=5)

    # 4. Trigger / Stop / Target 水平关键位
    trig = float(stock.get("triggerPrice") or 0)
    stop_p = float(stock.get("stopPrice") or 0)
    tgt_p = float(stock.get("targetPrice") or 0)
    if trig > 0:
        ax_p.axhline(trig, color=TRIG_COLOR, linestyle="-.", linewidth=1.1, alpha=0.9, label=f"Trigger {trig:.2f}")
    if stop_p > 0:
        ax_p.axhline(stop_p, color=STOP_COLOR, linestyle="--", linewidth=1.2, alpha=0.9, label=f"Stop {stop_p:.2f} (-{float(stock.get('stopPct') or 0):.1f}%)")
    if tgt_p > 0:
        # 仅当目标位离现价不超过 45% 时绘制，防止过度压缩 K 线可视高度
        last_c = closes[-1]
        if last_c > 0 and tgt_p <= last_c * 1.45:
            ax_p.axhline(tgt_p, color=TARGET_COLOR, linestyle=":", linewidth=1.0, alpha=0.85, label=f"Target {tgt_p:.2f}")

    # 标注最近 5 根中长上影线比例（帮助视觉模型快速确认避雷针）
    upper_wick_ratios = []
    for b in daily[-5:]:
        o, h, l, c = float(b[1]), float(b[2]), float(b[3]), float(b[4])
        rng = max(h - l, 1e-6)
        uw = (h - max(o, c)) / rng
        upper_wick_ratios.append(round(uw * 100.0, 1))

    ax_p.set_xlim(-1, len(daily) + 2)
    ax_p.legend(loc="upper left", fontsize=7.5, facecolor=BG_COLOR, edgecolor=GRID_COLOR, labelcolor=TEXT_COLOR, ncol=2)
    plt.setp(ax_p.get_xticklabels(), visible=False)

    # 5. 成交量面板
    v_cols = [UP_COLOR if float(b[4]) >= float(b[1]) else DOWN_COLOR for b in daily]
    ax_v.bar(xs, vols, color=v_cols, width=0.62, alpha=0.8, zorder=2)
    ax_v.plot(xs, vol_ma20, color=MA5_COLOR, linewidth=1.1, label="VolMA20", zorder=3)
    ax_v.set_ylabel("Vol", color=MUTED_COLOR, fontsize=8.5)
    tick_step = max(1, len(daily) // 8)
    tick_idx = list(range(0, len(daily), tick_step))
    if (len(daily) - 1) not in tick_idx:
        if tick_idx and (len(daily) - 1) - tick_idx[-1] < max(4, tick_step // 2):
            tick_idx[-1] = len(daily) - 1
        else:
            tick_idx.append(len(daily) - 1)
    ax_v.set_xticks(tick_idx)
    ax_v.set_xticklabels([dates[i][5:] for i in tick_idx], rotation=0, fontsize=8)

    # 6. 右侧周线面板
    if len(weekly) >= 4:
        _draw_candles(ax_w, weekly, width=0.58)
        w_closes = [float(b[4]) for b in weekly]
        w_ma10 = _sma(w_closes, 10)
        wxs = np.arange(len(weekly))
        ax_w.plot(wxs, w_ma10, color=MA20_COLOR, linewidth=1.3, label="W-MA10", zorder=4)
        if trig > 0:
            ax_w.axhline(trig, color=TRIG_COLOR, linestyle="-.", linewidth=0.9, alpha=0.8)
        if stop_p > 0:
            ax_w.axhline(stop_p, color=STOP_COLOR, linestyle="--", linewidth=0.9, alpha=0.8)
        ax_w.set_title(f"Weekly ({len(weekly)}w)", color=TEXT_COLOR, fontsize=10, pad=6)
        w_step = max(1, len(weekly) // 4)
        w_ticks = list(range(0, len(weekly), w_step))
        ax_w.set_xticks(w_ticks)
        ax_w.set_xticklabels([weekly[i][0][2:7] for i in w_ticks], fontsize=7.5)
        ax_w.legend(loc="upper left", fontsize=7.5, facecolor=BG_COLOR, edgecolor=GRID_COLOR, labelcolor=TEXT_COLOR)

    code = str(stock.get("code") or "")
    sig = str(stock.get("signal") or "")
    cell = stock.get("cellNo") or stock.get("sectorCellNo") or 0
    close_p = float(stock.get("close") or closes[-1])
    chg = float(stock.get("chgPct") or 0)
    rr = float(stock.get("spaceRR") or 0)
    vr = float(stock.get("volRatio") or 0)
    box_w_pct = ((hi20 - lo20) / lo20 * 100.0) if (lo20 > 0 and hi20 > lo20) else 0.0

    title = (
        f"{code} | {sig} | Cell #{cell} | Close {close_p:.2f} ({chg:+.2f}%) | "
        f"Trig {trig:.2f} | Stop {stop_p:.2f} (-{float(stock.get('stopPct') or 0):.1f}%) | "
        f"RR {rr:.2f}:1 | VolRatio {vr:.2f}x | Box20W {box_w_pct:.1f}%"
    )
    fig.suptitle(title, color=TEXT_COLOR, fontsize=11.5, fontweight="bold", y=0.97)
    fig.text(
        0.015, 0.012,
        f"Date: {dates[-1]} | Last 5d UpperWick%: {upper_wick_ratios} | 1.0 LogLine Dist: {pl.get('distPct', '--')}% | Pure Technical Visual Review Card (NO target-price bias)",
        color=MUTED_COLOR, fontsize=8,
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out_path, dpi=130, facecolor=BG_COLOR, bbox_inches="tight")
    plt.close(fig)

    return {
        "code": code,
        "name": str(stock.get("name") or code),
        "signal": sig,
        "tradeDate": dates[-1],
        "imagePath": str(out_path.resolve()),
        "bytes": out_path.stat().st_size,
        "boxWidthPct": round(box_w_pct, 2),
        "last5dUpperWickPct": upper_wick_ratios,
        "close": close_p,
        "triggerPrice": trig,
        "stopPrice": stop_p,
        "spaceRR": rr,
    }


def render_all_shard_cards(
    out_dir: pathlib.Path,
    min_rr: float = 2.0,
    max_cards: int = 40,
) -> dict:
    """为当日 core / ext1 / ext2 / lowrr 全部候选预渲染 K 线卡片与 manifest.json（仅供 Pages 产物，不入 git）。"""
    sectors_obj = _read_json(SECTORS_JSON, {}) or {}
    reviews_obj = _read_json(REVIEWS_JSON, {}) or {}
    portal_obj = _read_json(PORTAL_JSON, {}) or {}

    pool_by_code = {str(s.get("code") or "").strip(): s for s in (sectors_obj.get("stockPool") or [])}
    stock_bars = sectors_obj.get("stockBars") or {}

    shards_json = DATA_DIR / "uzi_shards.json"
    codes: List[str] = []
    if shards_json.exists():
        sh_doc = _read_json(shards_json, {}) or {}
        codes = [str(c).strip() for c in (sh_doc.get("allCodes") or []) if str(c).strip()]

    if not codes:
        if str(SCRIPT_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPT_DIR))
        import uzi_selector
        seen = set()
        for shard_name in ("core", "ext1", "ext2", "lowrr"):
            sh = uzi_selector.select_shard(
                shard_name,
                sectors_obj,
                reviews_obj,
                portal_obj,
                skip_done=False,
                min_rr=min_rr,
            )
            for t in sh.get("targets") or []:
                c = str(t.get("code") or "").strip()
                if c and c not in seen:
                    seen.add(c)
                    codes.append(c)

    targets = [pool_by_code[c] for c in codes if c in pool_by_code]
    cards = []
    for st in targets[:max_cards]:
        code = str(st["code"])
        bars = stock_bars.get(code) or []
        if len(bars) < 25:
            continue
        png_path = out_dir / f"card_{code}.png"
        card = render_stock_card(st, bars, png_path)
        card["fileName"] = f"card_{code}.png"
        cards.append(card)

    manifest = {
        "generatedAt": dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds"),
        "tradeDate": sectors_obj.get("tradeDate") or "",
        "count": len(cards),
        "cards": cards,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    m_path = out_dir / "manifest.json"
    m_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    return manifest


def main():
    ap = argparse.ArgumentParser(description="生成临界 B 点多模态 K 线形态视觉二审高清卡片")
    ap.add_argument("--out-dir", default="/tmp/visual_cards", help="临时 PNG 输出目录（严禁指向仓库内目录）")
    ap.add_argument("--codes", default="", help="指定逗号分隔代码；留空时自动读取 uzi_selector --select 候选")
    ap.add_argument("--all-shards", action="store_true", help="渲染当日 core/ext1/ext2/lowrr 全部分片候选卡片")
    ap.add_argument("--max-candidates", type=int, default=5, help="最多渲染标的数（默认 5；--all-shards 下默认 40）")
    ap.add_argument("--min-rr", type=float, default=2.0, help="与 uzi_selector 一致的最低盈亏比")
    args = ap.parse_args()

    out_dir = pathlib.Path(args.out_dir)
    if args.all_shards:
        limit = args.max_candidates if args.max_candidates != 5 else 40
        manifest = render_all_shard_cards(out_dir, min_rr=args.min_rr, max_cards=limit)
        print(f"[visual-cards] Rendered {manifest['count']} all-shard chart cards -> {out_dir}")
        return
    sectors_obj = _read_json(SECTORS_JSON, {}) or {}
    reviews_obj = _read_json(REVIEWS_JSON, {}) or {}
    portal_obj = _read_json(PORTAL_JSON, {}) or {}

    pool_by_code = {str(s.get("code") or "").strip(): s for s in (sectors_obj.get("stockPool") or [])}
    stock_bars = sectors_obj.get("stockBars") or {}

    if args.codes.strip():
        codes = [c.strip() for c in args.codes.split(",") if c.strip()]
        targets = [pool_by_code[c] for c in codes if c in pool_by_code]
    else:
        if str(SCRIPT_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPT_DIR))
        import uzi_selector
        sel = uzi_selector.select_candidates(sectors_obj, reviews_obj, portal_obj, args.max_candidates, args.min_rr)
        targets = [pool_by_code[c["code"]] for c in (sel.get("candidates") or []) if c.get("code") in pool_by_code]

    cards = []
    for st in targets[: args.max_candidates]:
        code = str(st["code"])
        bars = stock_bars.get(code) or []
        if len(bars) < 25:
            continue
        png_path = out_dir / f"card_{code}.png"
        cards.append(render_stock_card(st, bars, png_path))

    manifest = {
        "generatedAt": dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds"),
        "tradeDate": sectors_obj.get("tradeDate") or "",
        "count": len(cards),
        "cards": cards,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    m_path = out_dir / "manifest.json"
    m_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"[visual-cards] Rendered {len(cards)} chart cards -> {out_dir} (manifest: {m_path})")


if __name__ == "__main__":
    main()
