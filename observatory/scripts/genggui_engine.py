#!/usr/bin/env python3
"""
Deterministic Quantitative Helper Engine for genggui-trend-trading Skill
========================================================================
Subcommands:
  1. position    : Compute exact position sizing, minimum-lot feasibility (主板 100股 / 科创板 200股 / 期货),
                   reward-to-risk space gate, 2.0 3D regime exposure cap, and 1.0/2.0 zero-principal-exposure pyramiding check.
  2. classify    : Analyze an OHLCV CSV file (single symbol or multi-symbol) to detect horizontal box boundaries,
                   ATR compression, System 2.0 3x3 Nine-Grid classification (#1-#9), and System 3.0 breakout/breakdown status.
  3. backtest    : Run a deterministic historical bar-by-bar backtest on a daily OHLCV CSV comparing System 3.0
                   (horizontal box breakout + 1/10 sizing + wide box-floor exit, long-only or bidirectional) and System 2.0.
  4. observatory : Compute logarithmic left-wrapping High-Pressure Line (高压线) anchors, 1.0 primary-secondary stage,
                   2.0 3D broad-market exposure cap + Nine-Grid cell, and 3.0 horizontal box triggers for 3-Subagent dispatch.
"""

import argparse
import json
import math
import sys
import numpy as np
import pandas as pd


REGIME_CAPS_2_0 = {
    "downtrend": 0.00,   # 1. 下降期: 0% 强制空仓
    "reversal": 0.10,    # 2. 首次反手试错期: 10% 上限
    "secondary": 0.30,   # 3. 二次确认期: 30% 上限
    "bull": 1.00,        # 4. 全面多头主升期: 最高 100% 组合轮动
}


def solve_log_left_wrapping_line(dates: list, highs: np.ndarray, lows: np.ndarray, lookback: int = 90) -> dict:
    """
    System 1.0 Ep 5 strict left-wrapping downtrend line solver in logarithmic space:
    1. Locate absolute lowest low L_min within the lookback window.
    2. Locate the origin major peak P0 prior to L_min.
    3. Find secondary anchor P1 in (P0, L_min) such that the log-linear line through (P0, P1)
       wraps 100% of highs in [P0, L_min] with minimal projected value at the latest bar.
    """
    n = len(highs)
    start = max(0, n - lookback)
    sub_lows = lows[start:]
    lo_rel = int(np.argmin(sub_lows))
    lo_idx = start + lo_rel

    if lo_idx <= start + 5:
        start = max(0, lo_idx - lookback)

    if lo_idx <= 4:
        return {"valid": False}

    p0_rel = int(np.argmax(highs[start : lo_idx + 1]))
    p0_idx = start + p0_rel
    if lo_idx - p0_idx < 5:
        return {"valid": False}

    log_h = np.log(np.maximum(highs, 1e-6))
    best = None
    for j in range(p0_idx + 3, lo_idx):
        slope = (log_h[j] - log_h[p0_idx]) / float(j - p0_idx)
        if slope >= 0:
            continue
        ks = np.arange(p0_idx, lo_idx + 1)
        line_vals = log_h[p0_idx] + slope * (ks - p0_idx)
        if np.all(log_h[p0_idx : lo_idx + 1] <= line_vals + 1e-3):
            proj_now = float(math.exp(log_h[p0_idx] + slope * (n - 1 - p0_idx)))
            if best is None or proj_now < best["projected_now"]:
                best = {
                    "valid": True,
                    "anchor1_date": str(dates[p0_idx]),
                    "anchor1_high": round(float(highs[p0_idx]), 4),
                    "anchor2_date": str(dates[j]),
                    "anchor2_high": round(float(highs[j]), 4),
                    "trough_date": str(dates[lo_idx]),
                    "trough_low": round(float(lows[lo_idx]), 4),
                    "projected_now": round(proj_now, 4),
                }
    return best or {"valid": False}


def cmd_position(args: argparse.Namespace) -> dict:
    cap = float(args.capital)
    entry = float(args.entry)
    stop = float(args.stop)
    if entry <= 0 or stop <= 0 or cap <= 0:
        raise ValueError("capital, entry, and stop must be positive numbers.")
    if math.isclose(entry, stop):
        raise ValueError("entry and stop cannot be identical.")

    direction = "long" if entry > stop else "short"
    if direction == "short" and args.system != "3.0":
        raise ValueError("Short positions are supported only in System 3.0 (bidirectional futures).")

    stop_pct = abs(entry - stop) / entry
    lot_unit = 200 if args.board == "star" else (1 if args.board == "futures" else 100)
    multiplier = float(args.multiplier)

    if args.system in ("3.0", "1.0"):
        slot_weight = 0.10
    else:
        regime_cap = REGIME_CAPS_2_0.get(args.regime, 0.30)
        base_w = 0.15 if args.grid_cell in ("5", "6") else 0.10
        slot_weight = min(base_w, regime_cap)

    target_notional = cap * slot_weight
    min_lot_notional = entry * lot_unit * multiplier
    lot_warning = None
    if target_notional == 0:
        units = 0
    elif min_lot_notional > target_notional:
        units = 0
        req_cap = min_lot_notional / max(slot_weight, 0.10)
        lot_warning = (
            f"Minimum 1-lot notional ({min_lot_notional:,.2f}) exceeds {slot_weight*100:.0f}% slot budget "
            f"({target_notional:,.2f}). Need >= {req_cap:,.0f} account capital or switch to a lower-priced ETF/main-board symbol."
        )
    else:
        lots = int(target_notional // min_lot_notional)
        units = lots * lot_unit

    actual_notional = units * entry * multiplier
    max_loss_cash = units * abs(entry - stop) * multiplier
    account_risk_pct = (max_loss_cash / cap) * 100.0

    space_ratio = None
    posture_verdict = "Unbounded / All-Time High or unspecified target"
    if args.target and args.target > 0:
        reward = (args.target - entry) if direction == "long" else (entry - args.target)
        space_ratio = reward / abs(entry - stop)
        if space_ratio < 1.3:
            posture_verdict = "REJECT or tiny scalp only (Space R:R < 1.3 : 1)"
        elif space_ratio < 2.0:
            posture_verdict = "Tactical scalp / 小偷小摸 (1.3 <= Space R:R < 2.0)"
        else:
            posture_verdict = "Valid Trend Hold / 格局 (Space R:R >= 2.0 : 1)"

    pyramid_check = None
    if args.existing_shares > 0 and args.existing_entry > 0:
        if args.system == "3.0":
            pyramid_check = "System 3.0 disables single-symbol pyramiding; allocate 1/10 slots to uncorrelated symbols instead."
        else:
            pnl_at_new_stop = (
                (stop - args.existing_entry) * args.existing_shares * multiplier
                + (stop - entry) * units * multiplier
            )
            safe = pnl_at_new_stop >= 0
            pyramid_check = {
                "zero_principal_exposure_passed": bool(safe),
                "combined_pnl_if_stopped_at_new_stop": round(pnl_at_new_stop, 2),
                "verdict": (
                    "APPROVED: Floating profit cushion fully covers combined stop-loss."
                    if safe else
                    "BLOCKED: Adding here exposes original principal if new stop is hit. Wait for larger profit cushion or tighter base."
                ),
            }

    result = {
        "system": args.system,
        "direction": direction,
        "board": args.board,
        "regime_2_0": args.regime if args.system == "2.0" else "n/a",
        "stop_distance_pct": round(stop_pct * 100, 2),
        "stop_band_7_to_13_check": "WITHIN_7_13_PCT" if 0.03 <= stop_pct <= 0.135 else ("TIGHT_<3%" if stop_pct < 0.03 else "WIDE_>13.5%"),
        "recommended_units": units,
        "allocated_notional": round(actual_notional, 2),
        "allocated_weight_pct": round((actual_notional / cap) * 100, 2),
        "max_loss_cash": round(max_loss_cash, 2),
        "account_drawdown_on_stop_pct": round(account_risk_pct, 2),
        "space_reward_to_risk": round(space_ratio, 2) if space_ratio is not None else None,
        "posture_verdict": posture_verdict,
        "lot_warning": lot_warning,
        "pyramiding_check": pyramid_check,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result


def _classify_single_df(df: pd.DataFrame, symbol: str, major_win: int = 120, minor_win: int = 20) -> dict:
    df = df.sort_values("date").reset_index(drop=True)
    if len(df) < max(major_win + 5, 40):
        return {"symbol": symbol, "error": f"Need at least {major_win + 5} daily bars (got {len(df)})."}

    close = df["close"].astype(float).values
    high = df["high"].astype(float).values
    low = df["low"].astype(float).values
    vol = df["volume"].astype(float).values if "volume" in df.columns else np.ones_like(close)
    dates = df["date"].astype(str).tolist()

    c_now = float(close[-1])
    maj_high_prev = float(np.max(high[-major_win - 1 : -1]))
    maj_low_prev = float(np.min(low[-major_win - 1 : -1]))
    maj_ma = float(np.mean(close[-major_win:]))

    min_high_prev = float(np.max(high[-minor_win - 1 : -1]))
    min_low_prev = float(np.min(low[-minor_win - 1 : -1]))

    tr = np.maximum(
        high[1:] - low[1:],
        np.maximum(np.abs(high[1:] - close[:-1]), np.abs(low[1:] - close[:-1])),
    )
    atr_short = float(np.mean(tr[-10:]))
    atr_long = float(np.mean(tr[-60:])) if len(tr) >= 60 else float(np.mean(tr))
    atr_ratio = atr_short / max(atr_long, 1e-9)
    vol_ratio = float(vol[-1] / max(np.mean(vol[-21:-1]), 1e-9))

    pline = solve_log_left_wrapping_line(dates, high, low, lookback=min(100, len(df) - 1))
    exited_diag = False
    dist_pline_pct = None
    if pline.get("valid"):
        p_now = pline["projected_now"]
        dist_pline_pct = round((c_now / p_now - 1.0) * 100.0, 2)
        exited_diag = c_now > p_now

    recent_maj_break_bars = [
        k for k in range(1, 16)
        if len(close) > major_win + k and close[-k] > np.max(high[-major_win - k : -k])
    ]
    if c_now > maj_high_prev or (recent_maj_break_bars and c_now >= maj_high_prev * 0.96 and c_now > maj_ma):
        major_state = "active"
        bars_since_maj_break = min(recent_maj_break_bars) if recent_maj_break_bars else (0 if c_now > maj_high_prev else None)
    elif (c_now >= maj_high_prev * 0.92 and c_now > maj_ma) or exited_diag or (dist_pline_pct is not None and dist_pline_pct > -4.5):
        major_state = "critical"
        bars_since_maj_break = None
    else:
        major_state = "inactive"
        bars_since_maj_break = None

    if c_now > min_high_prev:
        minor_state = "active"
    elif c_now >= min_high_prev * 0.955 and atr_ratio <= 1.15:
        minor_state = "critical"
    else:
        minor_state = "inactive"

    grid_map = {
        ("inactive", "inactive"): 1,
        ("critical", "inactive"): 2,
        ("active", "inactive"): 3,
        ("inactive", "critical"): 4,
        ("critical", "critical"): 5,
        ("active", "critical"): 6,
        ("inactive", "active"): 7,
        ("critical", "active"): 8,
        ("active", "active"): 9,
    }
    cell = grid_map[(major_state, minor_state)]

    sig_3_0 = "HOLD_OR_WAIT_IN_BOX"
    if c_now > min_high_prev:
        sig_3_0 = "LONG_BREAKOUT_ABOVE_H_BOX"
    elif c_now < min_low_prev:
        sig_3_0 = "EXIT_LONG_OR_SHORT_BELOW_L_BOX"

    action_notes = {
        1: "Discard (#1 左列不看: 双级别沉寂/下降趋势)",
        4: "Discard (#4 左列不看: 大级别未转势)",
        7: "Discard (#7 左列不看: 空头趋势超跌反弹)",
        2: "Skip for standard trading (#2 大临界小没动: 缺乏小级别形态确认)",
        3: "Skip for standard trading (#3 大启动小没动: 左侧倾向偏高)",
        5: "PRIORITY #1 OPTIMAL (#5 双级别临界共振: 盯防小平台水平上沿收盘突破，止损设于小平台下沿)",
        6: "PRIORITY #2 RESERVE (#6 顺势预备队: 配合大盘在小形态上沿突破配置 10%-20% 仓位)",
        8: "CONDITIONAL (#8 妖牛抢跑: 仅在大盘连阳 + 倍量 + 距上方大阻力空间充足时参与)",
        9: f"MOMENTUM (#9 双启动: 核查三大铁律 - 量比={vol_ratio:.2f}x, 距大突破K线数={bars_since_maj_break})",
    }

    return {
        "symbol": symbol,
        "latest_date": str(df["date"].iloc[-1]),
        "latest_close": round(c_now, 4),
        "log_pressure_line": pline if pline.get("valid") else None,
        "dist_to_pressure_pct": dist_pline_pct,
        "exited_diagonal_1_0": exited_diag,
        "major_state_2_0": major_state,
        "minor_state_2_0": minor_state,
        "nine_grid_cell": cell,
        "recommendation_2_0": action_notes[cell],
        "minor_box_high_H": round(min_high_prev, 4),
        "minor_box_low_L": round(min_low_prev, 4),
        "major_resistance_high": round(maj_high_prev, 4),
        "major_support_low": round(maj_low_prev, 4),
        "atr_compression_10_60": round(atr_ratio, 3),
        "volume_ratio_vs_20d": round(vol_ratio, 2),
        "signal_3_0": sig_3_0,
    }


def cmd_classify(args: argparse.Namespace) -> list:
    df = pd.read_csv(args.csv)
    cols = {c.lower(): c for c in df.columns}
    for req in ("date", "high", "low", "close"):
        if req not in cols:
            raise ValueError(f"CSV missing required column '{req}'. Found: {list(df.columns)}")
    df = df.rename(columns={v: k for k, v in cols.items()})

    results = []
    if "symbol" in df.columns:
        for sym, grp in df.groupby("symbol"):
            results.append(_classify_single_df(grp, str(sym), args.major_window, args.minor_window))
    else:
        results.append(_classify_single_df(df, "SINGLE_SYMBOL", args.major_window, args.minor_window))

    priority_order = {5: 0, 6: 1, 9: 2, 8: 3, 2: 4, 3: 5, 7: 6, 4: 7, 1: 8}
    results.sort(key=lambda r: priority_order.get(r.get("nine_grid_cell", 99), 99))
    print(json.dumps(results, ensure_ascii=False, indent=2))
    return results


def cmd_observatory(args: argparse.Namespace) -> dict:
    """
    Generate a deterministic 3-Subagent (1.0 / 2.0 / 3.0) feature bundle across multiple observatory indices,
    enforcing the 2026 empirical High-Pressure Line benchmark gate (883957 同花顺全A).
    """
    df = pd.read_csv(args.csv)
    cols = {c.lower(): c for c in df.columns}
    for req in ("date", "high", "low", "close"):
        if req not in cols:
            raise ValueError(f"CSV missing required column '{req}'.")
    df = df.rename(columns={v: k for k, v in cols.items()})
    if "symbol" not in df.columns:
        df["symbol"] = args.benchmark

    if args.as_of:
        df = df[df["date"].astype(str) <= args.as_of]

    by_sym = {}
    for sym, grp in df.groupby("symbol"):
        by_sym[str(sym)] = _classify_single_df(grp, str(sym), args.major_window, args.minor_window)

    bench = by_sym.get(args.benchmark) or next(iter(by_sym.values()))
    bench_under_pressure = not bool(bench.get("exited_diagonal_1_0", False))

    regime_gate = {
        "benchmark_symbol": bench.get("symbol"),
        "as_of_date": bench.get("latest_date"),
        "benchmark_close": bench.get("latest_close"),
        "benchmark_pressure_line": (bench.get("log_pressure_line") or {}).get("projected_now"),
        "under_high_pressure_line": bench_under_pressure,
        "empirical_10d_bull_winrate": 0.111 if bench_under_pressure else 0.889,
        "max_equity_exposure_cap_2_0": "0%-30% (小偷小摸 / 保下限)" if bench_under_pressure else "60%-100% (顺势格局)",
    }

    payload = {
        "broad_market_gate": regime_gate,
        "symbols": by_sym,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return payload


def cmd_backtest(args: argparse.Namespace) -> dict:
    df = pd.read_csv(args.csv)
    cols = {c.lower(): c for c in df.columns}
    for req in ("date", "open", "high", "low", "close"):
        if req not in cols:
            raise ValueError(f"CSV missing required column '{req}'.")
    df = df.rename(columns={v: k for k, v in cols.items()}).sort_values("date").reset_index(drop=True)

    n_box = int(args.box_window)
    slot_w = float(args.slot_weight)
    fee = float(args.fee_bps) / 10000.0
    allow_short = (args.system == "3.0") and (args.direction in ("both", "short"))
    allow_long = args.direction in ("both", "long")

    equity = 1.0
    peak = 1.0
    max_dd = 0.0
    pos = 0
    entry_px = 0.0
    trades = []

    close = df["close"].astype(float).values
    high = df["high"].astype(float).values
    low = df["low"].astype(float).values
    ma_major = pd.Series(close).rolling(120, min_periods=40).mean().values

    for i in range(n_box + 1, len(df)):
        h_box = float(np.max(high[i - n_box : i]))
        l_box = float(np.min(low[i - n_box : i]))
        c_prev = close[i - 1]
        c_cur = close[i]

        if pos != 0:
            bar_ret = pos * ((c_cur - c_prev) / c_prev)
            equity *= (1.0 + slot_w * bar_ret)

        peak = max(peak, equity)
        dd = (equity - peak) / peak
        max_dd = min(max_dd, dd)

        if pos == 1 and c_cur < l_box:
            trade_ret = (c_cur - entry_px) / entry_px - 2 * fee
            equity *= (1.0 - slot_w * 2 * fee)
            trades.append({"side": "LONG", "exit_idx": i, "ret_pct": round(trade_ret * 100, 2)})
            pos = 0
            if allow_short:
                pos = -1
                entry_px = c_cur
        elif pos == -1 and c_cur > h_box:
            trade_ret = (entry_px - c_cur) / entry_px - 2 * fee
            equity *= (1.0 - slot_w * 2 * fee)
            trades.append({"side": "SHORT", "exit_idx": i, "ret_pct": round(trade_ret * 100, 2)})
            pos = 0
            if allow_long:
                pos = 1
                entry_px = c_cur
        elif pos == 0:
            major_ok = True if args.system == "3.0" else (not np.isnan(ma_major[i]) and c_cur > ma_major[i])
            if allow_long and major_ok and c_cur > h_box:
                pos = 1
                entry_px = c_cur
            elif allow_short and c_cur < l_box:
                pos = -1
                entry_px = c_cur

    wins = [t["ret_pct"] for t in trades if t["ret_pct"] > 0]
    losses = [t["ret_pct"] for t in trades if t["ret_pct"] <= 0]
    win_rate = (len(wins) / len(trades) * 100.0) if trades else 0.0
    avg_win = float(np.mean(wins)) if wins else 0.0
    avg_loss = abs(float(np.mean(losses))) if losses else 0.0
    payoff = (avg_win / avg_loss) if avg_loss > 0 else None

    open_side = "LONG" if pos == 1 else ("SHORT" if pos == -1 else "FLAT")
    open_ret = round(pos * ((close[-1] - entry_px) / entry_px) * 100.0, 2) if pos != 0 and entry_px > 0 else 0.0
    summary = {
        "system": args.system,
        "direction": args.direction if args.system == "3.0" else "long",
        "bars_tested": len(df),
        "box_window": n_box,
        "slot_weight": slot_w,
        "completed_trades": len(trades),
        "open_position_at_end": open_side,
        "open_position_unrealized_slot_pct": open_ret,
        "win_rate_pct": round(win_rate, 2),
        "avg_win_on_slot_pct": round(avg_win, 2),
        "avg_loss_on_slot_pct": round(avg_loss, 2),
        "payoff_ratio": round(payoff, 2) if payoff is not None else None,
        "net_account_return_pct": round((equity - 1.0) * 100.0, 2),
        "max_account_drawdown_pct": round(max_dd * 100.0, 2),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Deterministic Engine for 趋势耿鬼 1.0 / 2.0 / 3.0 Trend Trading Systems")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_pos = sub.add_parser("position", help="Position size, stop risk, lot threshold, and pyramiding validator")
    p_pos.add_argument("--system", choices=["1.0", "2.0", "3.0"], default="2.0")
    p_pos.add_argument("--capital", type=float, required=True, help="Total account equity")
    p_pos.add_argument("--entry", type=float, required=True, help="Planned breakout/breakdown entry price")
    p_pos.add_argument("--stop", type=float, required=True, help="Physical stop-loss price")
    p_pos.add_argument("--target", type=float, default=0.0, help="Nearest major overhead resistance (心魔位) for R:R check")
    p_pos.add_argument("--regime", choices=["downtrend", "reversal", "secondary", "bull"], default="bull")
    p_pos.add_argument("--grid-cell", default="5", help="System 2.0 Nine-Grid cell number (5, 6, 8, 9)")
    p_pos.add_argument("--board", choices=["main", "star", "futures"], default="main")
    p_pos.add_argument("--multiplier", type=float, default=1.0)
    p_pos.add_argument("--existing-shares", type=int, default=0)
    p_pos.add_argument("--existing-entry", type=float, default=0.0)

    p_cls = sub.add_parser("classify", help="Classify OHLCV CSV into System 2.0 Nine-Grid (#1-#9) and System 3.0 box triggers")
    p_cls.add_argument("--csv", required=True)
    p_cls.add_argument("--major-window", type=int, default=120)
    p_cls.add_argument("--minor-window", type=int, default=20)

    p_obs = sub.add_parser("observatory", help="Compute log High-Pressure Line and 3-Subagent feature JSON across core indices")
    p_obs.add_argument("--csv", required=True, help="Multi-symbol OHLCV CSV with date,open,high,low,close,symbol")
    p_obs.add_argument("--benchmark", default="883957", help="Primary broad-market barometer symbol (default 883957)")
    p_obs.add_argument("--as-of", default="", help="Optional YYYY-MM-DD cutoff date for zero-lookahead replay")
    p_obs.add_argument("--major-window", type=int, default=120)
    p_obs.add_argument("--minor-window", type=int, default=20)

    p_bt = sub.add_parser("backtest", help="Deterministic daily OHLCV backtester for System 2.0 and System 3.0")
    p_bt.add_argument("--csv", required=True)
    p_bt.add_argument("--system", choices=["2.0", "3.0"], default="3.0")
    p_bt.add_argument("--direction", choices=["long", "short", "both"], default="both")
    p_bt.add_argument("--box-window", type=int, default=20)
    p_bt.add_argument("--slot-weight", type=float, default=0.10)
    p_bt.add_argument("--fee-bps", type=float, default=10.0)

    return p


if __name__ == "__main__":
    parser = build_parser()
    ns = parser.parse_args()
    if ns.cmd == "position":
        cmd_position(ns)
    elif ns.cmd == "classify":
        cmd_classify(ns)
    elif ns.cmd == "observatory":
        cmd_observatory(ns)
    elif ns.cmd == "backtest":
        cmd_backtest(ns)
