#!/usr/bin/env python3
"""
生成耿鬼趋势观测台 PWA 图标集 (assets/pwa/*.png)
采用 2048x2048 4x 超采样渲染后 Lanczos 缩放到 iPadOS / iOS / Android / 桌面所需尺寸。
使用全出血深色底色 (#0F172A)，由 iPadOS 原生超椭圆遮罩裁切，避免圆角双层边框。
"""
import pathlib
from PIL import Image, ImageDraw

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT_DIR = REPO_ROOT / "assets" / "pwa"


def render_icon(size: int, maskable: bool = False) -> Image.Image:
    S = 2048
    img = Image.new("RGB", (S, S), (15, 23, 42))
    draw = ImageDraw.Draw(img)

    pad = int(S * (0.175 if maskable else 0.125))
    left, right, top, bottom = pad, S - pad, pad, S - pad
    W, H = right - left, bottom - top

    for gy_r in (0.28, 0.72):
        gy = int(top + H * gy_r)
        draw.line([(int(left + W * 0.03), gy), (int(right - W * 0.03), gy)], fill=(30, 41, 59), width=8)

    box_y = int(top + H * 0.445)
    x_start = int(left + W * 0.03)
    x_end = int(right - W * 0.03)
    span = x_end - x_start
    n_dashes = 11
    ratio_gap = 0.62
    dash_w = span / (n_dashes + (n_dashes - 1) * ratio_gap)
    gap_w = dash_w * ratio_gap
    for d_i in range(n_dashes):
        dx1 = int(round(x_start + d_i * (dash_w + gap_w)))
        dx2 = int(round(dx1 + dash_w))
        draw.line([(dx1, box_y), (dx2, box_y)], fill=(20, 184, 166), width=16)

    candles = [
        (0.155, 0.34, 0.43, 0.67, 0.76, (15, 118, 110), (45, 212, 191)),
        (0.385, 0.47, 0.54, 0.72, 0.80, (15, 118, 110), (45, 212, 191)),
        (0.615, 0.40, 0.46, 0.63, 0.70, (13, 91, 82), (232, 176, 75)),
        (0.845, 0.13, 0.20, 0.53, 0.60, (220, 38, 38), (248, 113, 113)),
    ]

    bw = int(W * 0.14)
    wick_w = 24
    border_w = 14

    for cx_r, wt_r, bt_r, bb_r, wb_r, fill_c, stroke_c in candles:
        cx = int(left + W * cx_r)
        wt = int(top + H * wt_r)
        bt = int(top + H * bt_r)
        bb = int(top + H * bb_r)
        wb = int(top + H * wb_r)
        draw.line([(cx, wt), (cx, bt)], fill=stroke_c, width=wick_w)
        draw.line([(cx, bb), (cx, wb)], fill=stroke_c, width=wick_w)
        r_cap = wick_w // 2
        draw.ellipse([cx - r_cap, wt - r_cap, cx + r_cap, wt + r_cap], fill=stroke_c)
        draw.ellipse([cx - r_cap, wb - r_cap, cx + r_cap, wb + r_cap], fill=stroke_c)
        draw.rounded_rectangle(
            [cx - bw // 2, bt, cx + bw // 2, bb],
            radius=int(bw * 0.22),
            fill=fill_c,
            outline=stroke_c,
            width=border_w,
        )

    p1 = (int(left + W * 0.04), int(top + H * 0.20))
    p2 = (int(left + W * 0.96), int(top + H * 0.58))
    draw.line([p1, p2], fill=(15, 23, 42), width=46)
    draw.line([p1, p2], fill=(192, 132, 252), width=28)
    for px, py in (p1, p2):
        draw.ellipse([px - 14, py - 14, px + 14, py + 14], fill=(192, 132, 252))

    ix = int(left + W * 0.845)
    t_line = (0.845 - 0.04) / (0.96 - 0.04)
    iy = int(p1[1] + t_line * (p2[1] - p1[1]))
    draw.ellipse([ix - 36, iy - 36, ix + 36, iy + 36], fill=(15, 23, 42))
    draw.ellipse([ix - 23, iy - 23, ix + 23, iy + 23], fill=(232, 176, 75))

    return img.resize((size, size), Image.Resampling.LANCZOS)


def render_ledger_icon(size: int, maskable: bool = False) -> Image.Image:
    """
    烛台簿 · Candle Ledger 主中枢 PWA 图标：
    全出血深蓝夜色 (#0F172A)，居中高对比度翡翠实心烛体 (#0D5B52) + 琥珀金框/上下影线 (#E8B04B)
    与账本双横线 (#D7E6E0)，与耿鬼趋势观测台的紫线大阳线图标一眼可辨。
    """
    S = 2048
    img = Image.new("RGB", (S, S), (15, 23, 42))
    draw = ImageDraw.Draw(img)

    pad = int(S * (0.18 if maskable else 0.125))
    left, right, top, bottom = pad, S - pad, pad, S - pad
    W, H = right - left, bottom - top
    cx = (left + right) // 2

    # 极细坐标底纹线（账本刻度）
    for gy_r in (0.28, 0.50, 0.72):
        gy = int(top + H * gy_r)
        draw.line([(int(left + W * 0.08), gy), (int(right - W * 0.08), gy)], fill=(30, 41, 59), width=10)

    # 外框微弱账本边界（仅非 maskable 时呈现轻量刻度角标，避免双层圆角）
    body_w = int(W * 0.42)
    body_top = int(top + H * 0.25)
    body_bot = int(top + H * 0.75)
    wick_top = int(top + H * 0.09)
    wick_bot = int(top + H * 0.91)
    wick_w = 56
    r_cap = wick_w // 2

    # 上下影线（暖琥珀金 #E8B04B）
    gold = (232, 176, 75)
    teal = (13, 91, 82)
    teal_hi = (20, 184, 166)
    ledger_ink = (215, 230, 224)

    draw.line([(cx, wick_top), (cx, body_top)], fill=gold, width=wick_w)
    draw.line([(cx, body_bot), (cx, wick_bot)], fill=gold, width=wick_w)
    draw.ellipse([cx - r_cap, wick_top - r_cap, cx + r_cap, wick_top + r_cap], fill=gold)
    draw.ellipse([cx - r_cap, wick_bot - r_cap, cx + r_cap, wick_bot + r_cap], fill=gold)

    # 烛台实体
    bx1 = cx - body_w // 2
    bx2 = cx + body_w // 2
    draw.rounded_rectangle(
        [bx1, body_top, bx2, body_bot],
        radius=int(body_w * 0.20),
        fill=teal,
        outline=gold,
        width=48,
    )

    # 烛体内账本双横线（对称刻度）
    bar_x1 = bx1 + int(body_w * 0.23)
    bar_x2 = bx2 - int(body_w * 0.23)
    bar_w = 34
    r_bar = bar_w // 2
    for by_r in (0.43, 0.57):
        by = int(top + H * by_r)
        draw.line([(bar_x1, by), (bar_x2, by)], fill=ledger_ink, width=bar_w)
        draw.ellipse([bar_x1 - r_bar, by - r_bar, bar_x1 + r_bar, by + r_bar], fill=ledger_ink)
        draw.ellipse([bar_x2 - r_bar, by - r_bar, bar_x2 + r_bar, by + r_bar], fill=ledger_ink)

    # 右上角实时同步高亮点（翡翠青 #14B8A6，呼应全自动更新）
    dot_x = int(right - W * 0.14)
    dot_y = int(top + H * 0.16)
    draw.ellipse([dot_x - 42, dot_y - 42, dot_x + 42, dot_y + 42], fill=(15, 23, 42))
    draw.ellipse([dot_x - 28, dot_y - 28, dot_x + 28, dot_y + 28], fill=teal_hi)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    specs = [
        ("genggui-apple-touch-icon.png", 180, False, render_icon),
        ("genggui-icon-167.png", 167, False, render_icon),
        ("genggui-icon-152.png", 152, False, render_icon),
        ("genggui-icon-192.png", 192, False, render_icon),
        ("genggui-icon-512.png", 512, False, render_icon),
        ("genggui-icon-maskable-512.png", 512, True, render_icon),
        ("ledger-apple-touch-icon.png", 180, False, render_ledger_icon),
        ("ledger-icon-167.png", 167, False, render_ledger_icon),
        ("ledger-icon-152.png", 152, False, render_ledger_icon),
        ("ledger-icon-192.png", 192, False, render_ledger_icon),
        ("ledger-icon-512.png", 512, False, render_ledger_icon),
        ("ledger-icon-maskable-512.png", 512, True, render_ledger_icon),
    ]
    for fname, sz, is_mask, renderer in specs:
        im = renderer(sz, maskable=is_mask)
        p = OUT_DIR / fname
        im.save(p, format="PNG", optimize=True)
        print(f"[pwa-icons] {p.relative_to(REPO_ROOT)} ({sz}x{sz}, {p.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
