#!/usr/bin/env python3
"""
Deterministic Quantitative Helper Engine for genggui-trend-trading Skill (v2.0)
===============================================================================
Upgraded from the full 32-episode empirical synthesis (1.0 + 2.0 + 3.0/Avalon + S0-S5 Blind Training).

Subcommands (100% backward-compatible + v2.0 enhancements):
 1. position     : Exact position sizing (slot mode + Avalon 3.0 1%-2% dynamic-equity stop-sized mode),
                   minimum-lot feasibility (主板 100股 / 科创板 200股拒单校验 / 期货乘数), reward-to-risk space gate
                   (1.0 >=30% box space & 2.0 >=2:1 gate), 2.0 4-tier market valve, 1.0/2.0 zero-principal-exposure
                   pyramiding invariant, and EP03 MATLAB log-geometric growth rate g(f) volatility-drag check.
 2. classify     : Analyze OHLCV CSV (single or multi-symbol) for logarithmic left-wrapping High-Pressure Line,
                   horizontal box boundaries [L_box, H_box], ATR compression, System 1.0 slow-bull routine
                   drawdown (>25%) one-vote veto, System 2.0 3x3 Nine-Grid (#1-#9), and System 3.0 triggers.
 3. backtest     : Historical bar-by-bar backtester comparing System 3.0 (horizontal box + 1/10 or Avalon 1%
                   stop-sized + >=6-bar secondary box / wide floor exit, long-only or bidirectional) and System 2.0.
 4. observatory  : Multi-index 3-Subagent deterministic feature bundle enforcing Tonghuashun All-A (883421/883957)
                   High-Pressure Line gate, System 1.0 A-share Panorama 4D breadth filter, and slow-bull vetoes.
 5. audit-trades : Deterministic S0-S5 blind-training / live ledger auditor checking the Five Fatal Violations
                   (V1-V5), consecutive-loss survival math, and 100-300 trade graduation statistical thresholds.
"""

import argparse
import json
import math
import pathlib
import sys
import numpy as np
import pandas as pd


REGIME_CAPS_2_0 = {
   "downtrend": 0.00,   # 第一档 · 下降期: 0% 强制空仓 (或账户二次破位封号)
   "reversal": 0.10,    # 第二档 · 首次反手试错期: 10% 上限 (小偷小摸)
   "secondary": 0.30,   # 第三档 · 二次确认期 / 高压线下反弹: 30% 上限 (禁死格局)
   "bull": 1.00,        # 第四档 · 全面多头主升共振期: 最高 100% 九宫格跨板块轮动
}

PANORAMA_BUCKET_VERDICTS = {
   "+2%~+7%": ("STRONG_BULL", True, "极强多头盘面（众数 +2%~+7%），积极顺势做多"),
   "0%~+2%": ("PASS_NORMAL", True, "中等及格盘面（众数 0%~+2%），可正常执行右侧突破"),
   "0%~-2%": ("WEAK_CAUTION", True, "偏弱盘面（众数 0%~-2%），警惕指数假突破，仅双强共振轻仓试错"),
   "-2%~-4%": ("HARD_BUY_BAN", False, "硬性禁买区（众数 -2%~-4%）：严禁开任何新仓，走坏持仓立即卖出"),
   "-4%~-7%": ("CRASH_ALERT_TRIM", False, "C/B级崩盘高危区（众数 -4%~-7%）：百股/千股跌停前兆，严禁开仓并主动减仓锁利"),
   "-7%~-10%": ("THOUSAND_LIMIT_DOWN", False, "A/B级千股跌停灾难现场（众数 -7%~-10%）：强制 0% 空仓避险"),
}


def evaluate_panorama_4d_gate(
   limit_down_count: int = 5,
   dist_mode_bucket: str = "0%~+2%",
   prev_limit_up_premium: float = 2.5,
   intraday_vol_confirmed: bool = True,
) -> dict:
   """System 1.0 EP10 & System 2.0 EP06 Tonghuashun A-Share Panorama 4D breadth filter."""
   bucket_key = dist_mode_bucket.strip().replace(" ", "")
   if bucket_key not in PANORAMA_BUCKET_VERDICTS:
       # Fuzzy match common inputs
       if "-7" in bucket_key and "-10" in bucket_key:
           bucket_key = "-7%~-10%"
       elif "-4" in bucket_key:
           bucket_key = "-4%~-7%"
       elif "-2" in bucket_key and "0" not in bucket_key:
           bucket_key = "-2%~-4%"
       elif "-2" in bucket_key and "0" in bucket_key:
           bucket_key = "0%~-2%"
       elif "+7" in bucket_key or "2%~7%" in bucket_key:
           bucket_key = "+2%~+7%"
       else:
           bucket_key = "0%~+2%"

   b_code, b_allow, b_desc = PANORAMA_BUCKET_VERDICTS[bucket_key]
   ld_ok = int(limit_down_count) <= 10
   prem_ok = float(prev_limit_up_premium) > 0.0
   allow_new_long = bool(b_allow and ld_ok and intraday_vol_confirmed)

   reasons = [b_desc]
   if not ld_ok:
       reasons.append(f"跌停家数 {limit_down_count} > 10 家安全红线（严禁追高开新仓）")
   else:
       reasons.append(f"跌停家数 {limit_down_count} <= 10 家（安全）")
   if not prem_ok:
       reasons.append(f"昨日涨停溢价 {prev_limit_up_premium:.2f}% <= 0%（昨板今埋，追突破易吃面）")
   if not intraday_vol_confirmed:
       reasons.append("未通过 5m/30m 开盘真实量柱对比或分时『成交对比』蓝穿黄正开口确认（EP10 15:44 禁用日线虚拟量）")

   return {
       "allow_new_long": allow_new_long,
       "limit_down_count": int(limit_down_count),
       "limit_down_le_10_ok": ld_ok,
       "dist_mode_bucket": bucket_key,
       "dist_regime_code": b_code,
       "prev_limit_up_premium_pct": round(float(prev_limit_up_premium), 2),
       "intraday_real_volume_confirmed": bool(intraday_vol_confirmed),
       "summary": " | ".join(reasons),
   }


def compute_matlab_geometric_growth(f: float, win_rate: float, payoff_ratio: float, stop_loss_frac: float) -> dict:
   """
   System 3.0 EP03 MATLAB fate Monte Carlo compounding physics:
     Single trade random return X (per unit allocated slot):
       P(X = +r * b) = p,  P(X = -b) = 1 - p,  where b = stop_loss_frac.
     Exact log-geometric growth: g_exact(f) = p * ln(1 + f * r * b) + (1 - p) * ln(1 - f * b)
     Taylor 2nd-order approximation: g_approx(f) = f * E[X] - 0.5 * f^2 * Var(X)
   """
   p = max(0.01, min(0.99, float(win_rate)))
   r = max(0.1, float(payoff_ratio))
   b = max(0.01, min(0.95, float(stop_loss_frac)))
   f_val = max(0.0, min(0.99, float(f)))

   e_x = p * (r * b) - (1.0 - p) * b
   e_x2 = p * ((r * b) ** 2) + (1.0 - p) * (b ** 2)
   var_x = max(0.0, e_x2 - e_x ** 2)

   linear_term = f_val * e_x
   vol_drag_penalty = 0.5 * (f_val ** 2) * var_x
   g_approx = linear_term - vol_drag_penalty

   if 1.0 - f_val * b <= 1e-9:
       g_exact = -float("inf")
   else:
       g_exact = p * math.log(1.0 + f_val * r * b) + (1.0 - p) * math.log(1.0 - f_val * b)

   # Optimal Kelly fraction on bounded binary outcome for reference (3.0 caps strictly at <=10%)
   kelly_f = (e_x / (r * (b ** 2))) if (e_x > 0 and r * (b ** 2) > 0) else 0.0

   if f_val > 0.20:
       zone = "RUIN_DANGER_OVER_20_PCT (EP03 C15/C16: 单次仓位 >20% 触发平方级波动率税左尾破产带)"
   elif f_val > 0.105:
       zone = "ELEVATED_10_TO_20_PCT (高于 3.0 标准 1/10 槽位，仅限 1.0/2.0 确认牛市 #6 主线)"
   elif g_exact <= 0:
       zone = "NEGATIVE_GEOMETRIC_GROWTH (胜率/盈亏比组合低于盈亏平衡红线，需 p>=40% & r>=2.0)"
   else:
       zone = "SAFE_ERGODIC_COMPOUNDING (符合 EP03 五大改命护栏 f<=10%, g(f)>0)"

   expected_300_median_mult = math.exp(g_exact * 300.0) if g_exact > -20 else 0.0
   return {
       "slot_fraction_f": round(f_val, 4),
       "assumed_win_rate_p": round(p, 4),
       "assumed_payoff_ratio_r": round(r, 4),
       "unit_stop_frac_b": round(b, 4),
       "arithmetic_drift_f_Ex_pct": round(linear_term * 100.0, 4),
       "volatility_drag_05_f2_Var_pct": round(vol_drag_penalty * 100.0, 4),
       "g_taylor_approx_per_trade_pct": round(g_approx * 100.0, 4),
       "g_exact_log_growth_per_trade_pct": round(g_exact * 100.0, 4) if math.isfinite(g_exact) else None,
       "projected_300_trades_geometric_multiple": round(expected_300_median_mult, 3),
       "full_kelly_reference_f": round(kelly_f, 4),
       "ep03_verdict": zone,
   }


def detect_slow_bull_routine_drawdown(dates: list, highs: np.ndarray, lows: np.ndarray, closes: np.ndarray) -> dict:
   """
   System 1.0 EP06 one-vote veto detector for 'slow-bull deep-pullback' stocks (e.g., 沃尔核材 002130:
   overall uptrend, yet intermediate 60-day routine pullbacks reach -27.07% ~ -30.07%, clashing with 7%-13% hard stops).
   """
   n = len(closes)
   if n < 60:
       return {"evaluated": False, "veto": False, "max_routine_pullback_pct": 0.0}

   look = min(n, 250)
   h_sub = highs[-look:]
   l_sub = lows[-look:]
   c_sub = closes[-look:]
   d_sub = dates[-look:]

   overall_gain_pct = (c_sub[-1] / max(c_sub[0], 1e-6) - 1.0) * 100.0
   # Measure intermediate peak-to-trough pullbacks that subsequently recovered >=75% of peak (i.e. routine pullbacks inside an uptrend)
   routine_pullbacks = []
   running_peak = float(h_sub[0])
   peak_idx = 0
   trough_val = float(l_sub[0])
   trough_idx = 0

   for i in range(1, len(c_sub)):
       if float(h_sub[i]) >= running_peak:
           if peak_idx < trough_idx:
               dd_pct = (running_peak - trough_val) / max(running_peak, 1e-6) * 100.0
               if dd_pct >= 12.0:
                   routine_pullbacks.append({
                       "peak_date": str(d_sub[peak_idx]),
                       "trough_date": str(d_sub[trough_idx]),
                       "recovery_date": str(d_sub[i]),
                       "duration_bars": int(i - peak_idx),
                       "drawdown_pct": round(dd_pct, 2),
                   })
           running_peak = float(h_sub[i])
           peak_idx = i
           trough_val = float(l_sub[i])
           trough_idx = i
       else:
           if float(l_sub[i]) < trough_val:
               trough_val = float(l_sub[i])
               trough_idx = i

   max_routine_dd = max((p["drawdown_pct"] for p in routine_pullbacks), default=0.0)
   deep_count = sum(1 for p in routine_pullbacks if p["drawdown_pct"] > 25.0)
   is_slow_bull_veto = bool(deep_count >= 1 and (overall_gain_pct > 15.0 or c_sub[-1] > np.mean(c_sub)))

   return {
       "evaluated": True,
       "veto": is_slow_bull_veto,
       "deep_pullback_over_25pct_count": deep_count,
       "max_routine_pullback_pct": round(max_routine_dd, 2),
       "sample_pullbacks": routine_pullbacks[-3:],
       "note": (
           f"ONE-VOTE VETO (EP06 沃尔核材型深回撤慢牛): 检测到上升途中常规回调达 -{max_routine_dd:.2f}% (>25%)，与 7%~13% 右侧硬止损天然冲突，判为交易垃圾剔除"
           if is_slow_bull_veto
           else "PASS: 未检出 >25% 常态化深回撤慢牛特征"
       ),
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
   floating_pnl = float(getattr(args, "floating_pnl", 0.0))
   dyn_equity = cap + floating_pnl
   entry = float(args.entry)
   stop = float(args.stop)
   if entry <= 0 or stop <= 0 or cap <= 0 or dyn_equity <= 0:
       raise ValueError("capital, dynamic equity, entry, and stop must be positive numbers.")
   if math.isclose(entry, stop):
       raise ValueError("entry and stop cannot be identical.")

   direction = "long" if entry > stop else "short"
   if direction == "short" and args.system != "3.0":
       raise ValueError("Short positions are supported only in System 3.0 (bidirectional futures).")

   stop_dist = abs(entry - stop)
   stop_pct = stop_dist / entry
   lot_unit = 200 if args.board == "star" else (1 if args.board == "futures" else 100)
   multiplier = float(args.multiplier)
   min_lot_notional = entry * lot_unit * multiplier
   min_lot_loss = stop_dist * lot_unit * multiplier

   # 1. Fixed Slot Sizing (1.0 / 2.0 Nine-Grid / 3.0 1/10 Equal-Weight)
   if args.system in ("3.0", "1.0"):
       slot_weight = 0.10
   else:
       regime_cap = REGIME_CAPS_2_0.get(args.regime, 0.30)
       if args.grid_cell in ("1", "2", "3", "4", "7"):
           base_w = 0.00  # EP11 5-cell hard zeroing
       elif args.grid_cell == "6":
           base_w = 0.30 if args.regime == "bull" else 0.20
       elif args.grid_cell in ("5", "8"):
           base_w = 0.15
       else:
           base_w = 0.10
       slot_weight = min(base_w, regime_cap)

   # 2. Avalon 3.0 (2612a / v1.3.0) Dynamic Total Equity Stop-Sized Engine ("按止损开仓 / 以损定仓")
   risk_pct = float(getattr(args, "risk_pct", 1.0))
   risk_budget_cash = dyn_equity * (risk_pct / 100.0)
   avalon_raw_units = risk_budget_cash / (stop_dist * multiplier)
   avalon_lots = int(avalon_raw_units // lot_unit)
   avalon_units = avalon_lots * lot_unit
   avalon_notional = avalon_units * entry * multiplier
   avalon_weight_pct = (avalon_notional / dyn_equity) * 100.0
   avalon_actual_loss = avalon_units * stop_dist * multiplier
   avalon_rejected_under_1_lot = avalon_units == 0
   ten_streak_dd_pct = (1.0 - ((1.0 - risk_pct / 100.0) ** 10)) * 100.0

   avalon_stop_sizing = {
       "engine_version": "Avalon 3.0 (2612a / v1.3.0) 按止损开仓",
       "dynamic_total_equity": round(dyn_equity, 2),
       "risk_budget_pct": round(risk_pct, 3),
       "planned_max_loss_cash": round(risk_budget_cash, 2),
       "recommended_units": avalon_units,
       "allocated_notional": round(avalon_notional, 2),
       "allocated_weight_pct": round(avalon_weight_pct, 2),
       "actual_loss_on_stop_cash": round(avalon_actual_loss, 2),
       "rejected_insufficient_for_1_lot": avalon_rejected_under_1_lot,
       "min_1_lot_stop_loss_cash": round(min_lot_loss, 2),
       "ten_consecutive_stops_drawdown_pct": round(ten_streak_dd_pct, 2),
       "over_20pct_slot_cap_warning": (
           "WARNING: 止损过窄导致以损定仓名义仓位 >20%，违反 EP03 单票 <=10%~20% 波动率税上限，建议按 10% 槽位封顶！"
           if avalon_weight_pct > 20.0 else None
       ),
   }

   sizing_mode = getattr(args, "sizing_mode", "slot")
   lot_warning = None
   if sizing_mode == "avalon_risk":
       units = avalon_units
       if avalon_rejected_under_1_lot:
           req_eq = min_lot_loss / max(risk_pct / 100.0, 1e-6)
           lot_warning = (
               f"Avalon 拒单保护：1手最小止损额 ({min_lot_loss:,.2f}) 超过动态权益 {risk_pct:.2f}% 风险预算 "
               f"({risk_budget_cash:,.2f})。需 >= {req_eq:,.0f} 权益或改配 ETF / 中低价弹性标的，严禁强开重仓裸奔。"
           )
   else:
       target_notional = dyn_equity * slot_weight
       if target_notional == 0:
           units = 0
           if args.system == "2.0" and args.grid_cell in ("1", "2", "3", "4", "7"):
               lot_warning = f"System 2.0 EP11 标准化开仓铁律：九宫格 #{args.grid_cell} 属于五格强制 0 仓位禁区，禁止开仓。"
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
   actual_weight_frac = actual_notional / dyn_equity
   max_loss_cash = units * stop_dist * multiplier
   account_risk_pct = (max_loss_cash / dyn_equity) * 100.0

   space_ratio = None
   upside_space_pct = None
   posture_verdict = "Unbounded / All-Time High or unspecified target"
   if args.target and args.target > 0:
       reward = (args.target - entry) if direction == "long" else (entry - args.target)
       upside_space_pct = (reward / entry) * 100.0
       space_ratio = reward / stop_dist
       if space_ratio < 1.3:
           posture_verdict = "REJECT or <=0.5成 tiny scalp only (Space R:R < 1.3 : 1)"
       elif space_ratio < 2.0:
           posture_verdict = "Tactical scalp / 小偷小摸 (1.3 <= Space R:R < 2.0)"
       elif args.system == "1.0" and upside_space_pct < 30.0:
           posture_verdict = f"2.0/3.0 Valid (>=2:1), but below 1.0 EP06 >=30% big-box space floor ({upside_space_pct:.1f}%)"
       else:
           posture_verdict = "Valid Trend Hold / 格局 (Space R:R >= 2.0 : 1)"

   pyramid_check = None
   if args.existing_shares > 0 and args.existing_entry > 0:
       if args.system == "3.0":
           pyramid_check = "System 3.0 disables single-symbol pyramiding (浮盈视同本金); allocate 1/10 slots to uncorrelated symbols instead."
       else:
           pnl_at_new_stop = (
               (stop - args.existing_entry) * args.existing_shares * multiplier
               + (stop - entry) * units * multiplier
           )
           combined_notional = (args.existing_shares * entry + units * entry) * multiplier
           combined_weight_pct = (combined_notional / dyn_equity) * 100.0
           cap_limit = 30.0 if args.system == "2.0" else 40.0
           safe = (pnl_at_new_stop >= 0) and (combined_weight_pct <= cap_limit + 1e-6)
           pyramid_check = {
               "zero_principal_exposure_passed": bool(pnl_at_new_stop >= 0),
               "single_symbol_cap_passed": bool(combined_weight_pct <= cap_limit + 1e-6),
               "combined_weight_pct": round(combined_weight_pct, 2),
               "single_symbol_cap_pct": cap_limit,
               "combined_pnl_if_stopped_at_new_stop": round(pnl_at_new_stop, 2),
               "verdict": (
                   f"APPROVED: 利润垫完全覆盖合并止损且总仓位 {combined_weight_pct:.1f}% <= {cap_limit:.0f}% 封顶。"
                   if safe else
                   f"BLOCKED: 合并止损本金敞口 ({pnl_at_new_stop:,.2f}) < 0 或超过单票 {cap_limit:.0f}% 封顶 ({combined_weight_pct:.1f}%)。"
               ),
           }

   eff_payoff = space_ratio if (space_ratio is not None and space_ratio > 0) else float(args.payoff_ratio)
   eff_f_for_g = actual_weight_frac if actual_weight_frac > 0 else slot_weight
   matlab_gf = compute_matlab_geometric_growth(
       f=eff_f_for_g,
       win_rate=float(args.win_rate),
       payoff_ratio=eff_payoff,
       stop_loss_frac=stop_pct,
   )

   if args.system == "3.0":
       stop_band_label = (
           "WITHIN_3_0_WIDE_15_30_PCT" if 0.15 <= stop_pct <= 0.305
           else ("WITHIN_S3_STD_7_15_PCT" if 0.03 <= stop_pct < 0.15 else ("TIGHT_<3%" if stop_pct < 0.03 else "EXCEEDS_30_PCT_MAX_GUARDRAIL"))
       )
   else:
       stop_band_label = "WITHIN_7_13_PCT" if 0.03 <= stop_pct <= 0.135 else ("TIGHT_<3%" if stop_pct < 0.03 else "WIDE_>13.5%_USE_50PCT_MID_BOX")

   result = {
       "system": args.system,
       "sizing_mode": sizing_mode,
       "direction": direction,
       "board": args.board,
       "regime_2_0": args.regime if args.system == "2.0" else "n/a",
       "dynamic_total_equity": round(dyn_equity, 2),
       "stop_distance_pct": round(stop_pct * 100, 2),
       "stop_band_7_to_13_check": stop_band_label,
       "recommended_units": units,
       "allocated_notional": round(actual_notional, 2),
       "allocated_weight_pct": round(actual_weight_frac * 100, 2),
       "max_loss_cash": round(max_loss_cash, 2),
       "account_drawdown_on_stop_pct": round(account_risk_pct, 2),
       "upside_space_pct": round(upside_space_pct, 2) if upside_space_pct is not None else None,
       "space_reward_to_risk": round(space_ratio, 2) if space_ratio is not None else None,
       "posture_verdict": posture_verdict,
       "lot_warning": lot_warning,
       "avalon_3_0_stop_sizing": avalon_stop_sizing,
       "matlab_ep03_geometric_growth": matlab_gf,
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
   # Secondary 6-bar horizontal platform low/high for System 3.0 / S4 Track-A trailing stop
   sec6_low_prev = float(np.min(low[-7:-1])) if len(low) >= 7 else min_low_prev
   sec6_high_prev = float(np.max(high[-7:-1])) if len(high) >= 7 else min_high_prev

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

   slow_bull_audit = detect_slow_bull_routine_drawdown(dates, high, low, close)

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

   box_width_pct = (min_high_prev - min_low_prev) / max(min_low_prev, 1e-6) * 100.0
   s3_initial_stop = (
       round((min_high_prev + min_low_prev) / 2.0, 4)
       if box_width_pct > 15.0
       else round(min_low_prev, 4)
   )

   action_notes = {
       1: "Discard 0成 (#1 左列一票否决: 双级别没启动/主跌段)",
       4: "Discard 0成 (#4 左列一票否决: 大级别未转势地板横盘)",
       7: "Discard 0成 (#7 左列一票否决: 空头压制下超跌反弹)",
       2: "Standard 0成 (#2 大临界小没动: 禁止提前埋伏消耗)",
       3: "Standard 0成 (#3 大动小急跌V回踩: 留池等横盘收敛转 #6 走 3->6->9；强支撑极限 <=0.5成 有赚就跑)",
       5: "PRIORITY #2 OPTIMAL 1~2成 (#5 双临界共振: 核验大小关键位重合后收盘破位入场，严禁歪鬼点抢跑)",
       6: "PRIORITY #1 CROWN 2~4成 (#6 顺势预备队: 大转势后缩量窄收敛，突破跃迁 #9 瞬间直开 2~4 成)",
       8: "CONDITIONAL 1~2成 (#8 妖牛抢跑: 必须满足『大盘连阳 + 大盘不在强压下』双门禁且空间 >=2:1)",
       9: f"MOMENTUM 1~3成 (#9 双启动: 核查三大铁律 - 全A疯牛放量 + ATH/真空对称空间 + 2板内, 量比={vol_ratio:.2f}x, 距大突破K线={bars_since_maj_break})",
   }

   space_to_maj_pct = round((maj_high_prev / c_now - 1.0) * 100.0, 2) if maj_high_prev > c_now else None

   return {
       "symbol": symbol,
       "latest_date": str(df["date"].iloc[-1]),
       "latest_close": round(c_now, 4),
       "log_pressure_line": pline if pline.get("valid") else None,
       "dist_to_pressure_pct": dist_pline_pct,
       "exited_diagonal_1_0": exited_diag,
       "slow_bull_veto_1_0": slow_bull_audit,
       "upside_to_major_high_pct": space_to_maj_pct,
       "major_state_2_0": major_state,
       "minor_state_2_0": minor_state,
       "nine_grid_cell": cell,
       "standard_zero_allocation_2_0": cell in (1, 2, 3, 4, 7),
       "recommendation_2_0": action_notes[cell],
       "minor_box_high_H": round(min_high_prev, 4),
       "minor_box_low_L": round(min_low_prev, 4),
       "minor_box_width_pct": round(box_width_pct, 2),
       "s3_recommended_stop_long": s3_initial_stop,
       "s4_sec6_trailing_low": round(sec6_low_prev, 4),
       "s4_sec6_trailing_high": round(sec6_high_prev, 4),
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

   # System 2.0 EP11 refined priority: #6 (2-4成皇冠) > #5 (1-2成双临界) > #8/#9 > 0成格
   priority_order = {6: 0, 5: 1, 9: 2, 8: 3, 3: 4, 2: 5, 7: 6, 4: 7, 1: 8}
   results.sort(key=lambda r: priority_order.get(r.get("nine_grid_cell", 99), 99))
   print(json.dumps(results, ensure_ascii=False, indent=2))
   return results


def cmd_observatory(args: argparse.Namespace) -> dict:
   """
   Generate a deterministic 3-Subagent (1.0 / 2.0 / 3.0) feature bundle across multiple observatory indices,
   enforcing the Tonghuashun All-A (883421/883957) High-Pressure Line gate and System 1.0 Panorama 4D filter.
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

   bench = by_sym.get(args.benchmark) or by_sym.get("883421") or by_sym.get("883957") or next(iter(by_sym.values()))
   bench_under_pressure = not bool(bench.get("exited_diagonal_1_0", False))
   bench_c = bench.get("latest_close") or 0.0
   bench_l = bench.get("minor_box_low_L") or 0.0
   bench_h = bench.get("minor_box_high_H") or float("inf")

   if bench_under_pressure:
       if bench_c < bench_l:
           valve_tier = "第一档 · 下降破位期 (0% 强制空仓)"
       else:
           valve_tier = "第二/三档 · 高压线下试错/震荡期 (10%~30% 小偷小摸，严禁死格局与加仓)"
   else:
       if bench_c > bench_h:
           valve_tier = "第四档 · 主次二阶确认全面多头期 (30%~100% 九宫格顺势格局)"
       else:
           valve_tier = "第三档 · 脱离斜线次级震荡确认期 (<=30% 等突破次级水平颈线扩仓)"

   panorama_gate = evaluate_panorama_4d_gate(
       limit_down_count=args.limit_down_count,
       dist_mode_bucket=args.dist_mode_bucket,
       prev_limit_up_premium=args.prev_limit_up_premium,
       intraday_vol_confirmed=not args.unconfirmed_intraday_vol,
   )

   regime_gate = {
       "benchmark_symbol": bench.get("symbol"),
       "as_of_date": bench.get("latest_date"),
       "benchmark_close": bench.get("latest_close"),
       "benchmark_pressure_line": (bench.get("log_pressure_line") or {}).get("projected_now"),
       "under_high_pressure_line": bench_under_pressure,
       "empirical_10d_bull_winrate": 0.111 if bench_under_pressure else 0.889,
       "valve_4_tier_2_0": valve_tier,
       "max_equity_exposure_cap_2_0": (
           "0% (全景禁买或破位)" if not panorama_gate["allow_new_long"] and bench_under_pressure
           else ("0%-30% (小偷小摸 / 保下限)" if bench_under_pressure else "30%-100% (顺势格局)")
       ),
       "panorama_4d_gate_1_0": panorama_gate,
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
   base_slot_w = float(args.slot_weight)
   avalon_risk = float(getattr(args, "avalon_risk_pct", 0.0)) / 100.0
   fee = float(args.fee_bps) / 10000.0
   allow_short = (args.system == "3.0") and (args.direction in ("both", "short"))
   allow_long = args.direction in ("both", "long")
   exec_mode = getattr(args, "exec_mode", "stop_order")
   t1_lock = bool(getattr(args, "t1", False)) or (args.direction == "long" and not allow_short)

   equity = 1.0
   peak = 1.0
   max_dd = 0.0
   pos = 0
   entry_px = 0.0
   entry_idx = -1
   stop_px = 0.0
   active_w = base_slot_w
   trades = []
   false_breakouts = 0
   t1_trapped = 0

   opn = df["open"].astype(float).values
   close = df["close"].astype(float).values
   high = df["high"].astype(float).values
   low = df["low"].astype(float).values
   dates = df["date"].astype(str).tolist()
   ma_major = pd.Series(close).rolling(120, min_periods=40).mean().values

   # Pending next-open signal from i-1 close (used in next_open mode or T+1 delayed exit)
   pending_exit_next_open = False
   pending_entry_next_open = 0  # +1 long, -1 short

   for i in range(n_box + 1, len(df)):
       # Strictly prior to bar i (known at EOD i-1)
       h_box = float(np.max(high[i - n_box : i]))
       l_box = float(np.min(low[i - n_box : i]))
       o_cur, h_cur, l_cur, c_cur = float(opn[i]), float(high[i]), float(low[i]), float(close[i])
       c_prev = float(close[i - 1])
       major_ok_prev = True if args.system == "3.0" else (not np.isnan(ma_major[i - 1]) and c_prev > ma_major[i - 1])

       # Step 1: Exits on existing position (respecting T+1: entry_idx < i)
       exited_today = False
       if pos != 0 and ((not t1_lock) or entry_idx < i):
           exit_px = None
           if pending_exit_next_open:
               exit_px = o_cur
               pending_exit_next_open = False
           elif exec_mode == "stop_order":
               if pos == 1 and l_cur <= stop_px:
                   exit_px = min(o_cur, stop_px)
               elif pos == -1 and h_cur >= stop_px:
                   exit_px = max(o_cur, stop_px)
           if exit_px is not None:
               # Mark overnight / intraday move from c_prev to exit_px
               bar_ret = pos * ((exit_px - c_prev) / max(c_prev, 1e-6))
               equity *= (1.0 + active_w * bar_ret) * (1.0 - active_w * fee)
               trade_ret = pos * ((exit_px - entry_px) / max(entry_px, 1e-6)) - 2 * fee
               trades.append({
                   "side": "LONG" if pos == 1 else "SHORT",
                   "entry_date": dates[entry_idx],
                   "exit_date": dates[i],
                   "exit_idx": i,
                   "entry_price": round(entry_px, 4),
                   "exit_price": round(exit_px, 4),
                   "position_weight_pct": round(active_w * 100.0, 2),
                   "ret_pct": round(trade_ret * 100, 2),
               })
               pos = 0
               entry_px = 0.0
               stop_px = 0.0
               exited_today = True

       # Step 2: Entries from pre-placed T-1 orders (zero lookahead into bar i close!)
       entered_today = False
       if pos == 0:
           fill_dir = 0
           fill_px = 0.0
           if exec_mode == "stop_order":
               if allow_long and major_ok_prev and (h_cur > h_box or o_cur > h_box):
                   fill_dir = 1
                   fill_px = max(o_cur, h_box)
                   if c_cur <= h_box:
                       false_breakouts += 1
               elif allow_short and (l_cur < l_box or o_cur < l_box):
                   fill_dir = -1
                   fill_px = min(o_cur, l_box)
                   if c_cur >= l_box:
                       false_breakouts += 1
           else:
               if pending_entry_next_open == 1 and allow_long:
                   fill_dir = 1
                   fill_px = o_cur
               elif pending_entry_next_open == -1 and allow_short:
                   fill_dir = -1
                   fill_px = o_cur
               pending_entry_next_open = 0

           if fill_dir != 0 and fill_px > 0:
               pos = fill_dir
               entry_px = fill_px
               entry_idx = i
               box_w = (h_box - l_box) / max(l_box, 1e-6)
               if fill_dir == 1:
                   stop_px = (h_box + l_box) * 0.5 if box_w > 0.15 else l_box
                   if stop_px >= fill_px * 0.97:
                       stop_px = fill_px * 0.92
               else:
                   stop_px = (h_box + l_box) * 0.5 if box_w > 0.15 else h_box
                   if stop_px <= fill_px * 1.03:
                       stop_px = fill_px * 1.08
               stop_frac = max(0.02, abs(fill_px - stop_px) / max(fill_px, 1e-6))
               active_w = min(0.20, avalon_risk / stop_frac) if avalon_risk > 0 else base_slot_w
               equity *= (1.0 - active_w * fee)
               entered_today = True

               # Check same-day stop breach after intraday breakout
               same_day_breach = (pos == 1 and c_cur <= stop_px) or (pos == -1 and c_cur >= stop_px)
               if same_day_breach:
                   if t1_lock and pos == 1:
                       t1_trapped += 1
                       pending_exit_next_open = True
                   else:
                       # T+0 futures conservative same-day stop
                       exit_px = min(c_cur, stop_px) if pos == 1 else max(c_cur, stop_px)
                       intra_ret = pos * ((exit_px - fill_px) / max(fill_px, 1e-6))
                       equity *= (1.0 + active_w * intra_ret) * (1.0 - active_w * fee)
                       trades.append({
                           "side": "LONG" if pos == 1 else "SHORT",
                           "entry_date": dates[i],
                           "exit_date": dates[i],
                           "exit_idx": i,
                           "entry_price": round(fill_px, 4),
                           "exit_price": round(exit_px, 4),
                           "position_weight_pct": round(active_w * 100.0, 2),
                           "ret_pct": round((intra_ret - 2 * fee) * 100, 2),
                       })
                       pos = 0
                       entry_px = 0.0
                       stop_px = 0.0
                       entered_today = False

       # Step 3: End-of-day mark-to-market
       if pos != 0:
           ref_px = entry_px if entered_today else c_prev
           bar_ret = pos * ((c_cur - ref_px) / max(ref_px, 1e-6))
           equity *= (1.0 + active_w * bar_ret)
           # EOD trailing stop update (effective T+1)
           if i >= 6:
               sec6_lo = float(np.min(low[i - 5 : i + 1]))
               sec6_hi = float(np.max(high[i - 5 : i + 1]))
               if pos == 1 and (c_cur / entry_px - 1.0) >= 0.06 and sec6_lo > stop_px:
                   stop_px = sec6_lo
               elif pos == -1 and (1.0 - c_cur / entry_px) >= 0.06 and sec6_hi < stop_px:
                   stop_px = sec6_hi

       # Step 4: EOD signals for next bar (i+1) in next_open mode or close-confirmed stop
       if pos == 1 and c_cur < stop_px:
           pending_exit_next_open = True
       elif pos == -1 and c_cur > stop_px:
           pending_exit_next_open = True
       elif pos == 0 and exec_mode == "next_open":
           major_ok_cur = True if args.system == "3.0" else (not np.isnan(ma_major[i]) and c_cur > ma_major[i])
           if allow_long and major_ok_cur and c_cur > h_box:
               pending_entry_next_open = 1
           elif allow_short and c_cur < l_box:
               pending_entry_next_open = -1

       peak = max(peak, equity)
       dd = (equity - peak) / peak
       max_dd = min(max_dd, dd)

   wins = [t["ret_pct"] for t in trades if t["ret_pct"] > 0]
   losses = [t["ret_pct"] for t in trades if t["ret_pct"] <= 0]
   win_rate = (len(wins) / len(trades) * 100.0) if trades else 0.0
   avg_win = float(np.mean(wins)) if wins else 0.0
   avg_loss = abs(float(np.mean(losses))) if losses else 0.0
   payoff = (avg_win / avg_loss) if avg_loss > 0 else None
   extreme_payoff = (max(wins) / avg_loss) if (wins and avg_loss > 0) else None

   open_side = "LONG" if pos == 1 else ("SHORT" if pos == -1 else "FLAT")
   open_ret = round(pos * ((close[-1] - entry_px) / entry_px) * 100.0, 2) if pos != 0 and entry_px > 0 else 0.0
   summary = {
       "system": args.system,
       "direction": args.direction if args.system == "3.0" else "long",
       "exec_mode": exec_mode,
       "t1_lock_enabled": t1_lock,
       "sizing_rule": f"Avalon {avalon_risk*100:.2f}% stop-sized (<=20% cap)" if avalon_risk > 0 else f"Fixed {base_slot_w*100:.1f}% slot",
       "bars_tested": len(df),
       "box_window": n_box,
       "slot_weight": base_slot_w,
       "completed_trades": len(trades),
       "false_breakout_fills": false_breakouts,
       "t1_trapped_overnight": t1_trapped,
       "open_position_at_end": open_side,
       "open_position_unrealized_slot_pct": open_ret,
       "win_rate_pct": round(win_rate, 2),
       "avg_win_on_slot_pct": round(avg_win, 2),
       "avg_loss_on_slot_pct": round(avg_loss, 2),
       "payoff_ratio": round(payoff, 2) if payoff is not None else None,
       "extreme_payoff_ratio": round(extreme_payoff, 2) if extreme_payoff is not None else None,
       "net_account_return_pct": round((equity - 1.0) * 100.0, 2),
       "max_account_drawdown_pct": round(max_dd * 100.0, 2),
   }
   print(json.dumps(summary, ensure_ascii=False, indent=2))
   return summary


def cmd_audit_trades(args: argparse.Namespace) -> dict:
   """
   S0-S5 Blind Training & Live Compliance Auditor:
     1. Audits the Five Fatal Violations (V1-V5) trade-by-trade.
     2. Computes consecutive-loss streak survival metrics.
     3. Evaluates against live graduation thresholds (100-300 trades, p=40%-55%, Avg R:R >=1.8,
        Extreme R:R >=6.0, Max DD <=10%, 0 fatal V1/V2 violations).
   """
   if args.csv:
       df = pd.read_csv(args.csv)
       records = df.to_dict(orient="records")
   elif args.json:
       raw = json.loads(pathlib.Path(args.json).read_text(encoding="utf-8"))
       records = raw["trades"] if isinstance(raw, dict) and "trades" in raw else raw
   else:
       raise ValueError("Provide either --csv or --json trade ledger.")

   init_cap = float(args.initial_capital)
   equity = init_cap
   peak_eq = init_cap
   max_dd_pct = 0.0

   violations = {
       "V1_NO_STOP_OR_STOP_WIDENED": [],
       "V2_OVERSIZE_OR_REVENGE_MARTINGALE": [],
       "V3_LEFT_SIDE_COUNTERTREND_OR_CHURN": [],
       "V4_PREMATURE_MICRO_EXIT": [],
       "V5_SIGNAL_SKIP_OR_FEAR": [],
   }

   closed_rets = []
   closed_pnls = []
   consec_losses = 0
   max_consec_losses = 0
   cur_streak_start_eq = init_cap
   worst_streak_dd_pct = 0.0
   prev_weight = None

   for idx, rec in enumerate(records, 1):
       tid = str(rec.get("trade_id") or idx)
       side = str(rec.get("side") or "LONG").upper()
       skipped = str(rec.get("skipped_valid_signal") or "").lower() in ("1", "true", "yes")
       if skipped:
           violations["V5_SIGNAL_SKIP_OR_FEAR"].append(
               f"Trade #{tid}: 恐高漏单/撤单等回踩或洗盘后拒绝 S->B 重进（破坏四态 +4.0% 遍历性）"
           )
           continue

       w_pct = float(rec.get("position_weight_pct") or 10.0)
       entry_px = float(rec.get("entry_price") or 0.0)
       exit_px = float(rec.get("exit_price") or 0.0)
       init_stop = float(rec.get("initial_stop") or 0.0)
       final_stop = float(rec.get("final_stop") or init_stop)

       if "ret_pct" in rec and rec["ret_pct"] is not None and not (isinstance(rec["ret_pct"], float) and math.isnan(rec["ret_pct"])):
           ret_pct = float(rec["ret_pct"])
       elif entry_px > 0 and exit_px > 0:
           mult_dir = -1.0 if side == "SHORT" else 1.0
           ret_pct = mult_dir * ((exit_px - entry_px) / entry_px) * 100.0
       else:
           ret_pct = 0.0

       if "pnl_cash" in rec and rec["pnl_cash"] is not None and not (isinstance(rec["pnl_cash"], float) and math.isnan(rec["pnl_cash"])):
           pnl_cash = float(rec["pnl_cash"])
       else:
           pnl_cash = equity * (w_pct / 100.0) * (ret_pct / 100.0)

       # V1: No stop, widened stop, rollover unprotected, or loss far exceeding stop (>30% hard ceiling)
       rollover_naked = str(rec.get("is_rollover_unprotected") or "").lower() in ("1", "true", "yes")
       gap_anomaly = str(rec.get("is_gap_anomaly") or "").lower() in ("1", "true", "yes")
       if init_stop <= 0 and entry_px > 0:
           violations["V1_NO_STOP_OR_STOP_WIDENED"].append(f"Trade #{tid}: 开仓未同步设物理止损线（裸奔）")
       elif entry_px > 0 and init_stop > 0 and final_stop > 0:
           if (side == "LONG" and final_stop < init_stop - 1e-6) or (side == "SHORT" and final_stop > init_stop + 1e-6):
               violations["V1_NO_STOP_OR_STOP_WIDENED"].append(
                   f"Trade #{tid}: 违背单向棘轮铁律向下拖宽止损 ({init_stop} -> {final_stop})"
               )
           planned_stop_pct = abs(entry_px - init_stop) / entry_px * 100.0
           if ret_pct < -(planned_stop_pct + 2.5) and not gap_anomaly:
               violations["V1_NO_STOP_OR_STOP_WIDENED"].append(
                   f"Trade #{tid}: 实际亏损 ({ret_pct:.2f}%) 严重超出预设止损 (-{planned_stop_pct:.2f}%)，疑似撤止损扛单"
               )
       if ret_pct < -30.0 and not gap_anomaly:
           violations["V1_NO_STOP_OR_STOP_WIDENED"].append(f"Trade #{tid}: 单笔亏损 {ret_pct:.2f}% 击穿 3.0 30% 最大止损死线")
       if rollover_naked:
           violations["V1_NO_STOP_OR_STOP_WIDENED"].append(f"Trade #{tid}: 期货主力换月重开后漏补新合约水平止损线")

       # V2: Oversize >20% or Martingale revenge sizing during >=2 loss streak
       if w_pct > 20.5:
           violations["V2_OVERSIZE_OR_REVENGE_MARTINGALE"].append(
               f"Trade #{tid}: 单笔仓位 {w_pct:.1f}% > 20% 蒙特卡洛破产红线"
           )
       if consec_losses >= 2 and prev_weight is not None and w_pct > prev_weight * 1.25 and w_pct > 12.0:
           violations["V2_OVERSIZE_OR_REVENGE_MARTINGALE"].append(
               f"Trade #{tid}: 连续 {consec_losses} 笔亏损后赌气加码仓位 ({prev_weight:.1f}% -> {w_pct:.1f}%)"
           )

       # V3: Left-side bottom fishing below downtrend line or box-interior churn
       under_dt = str(rec.get("under_downtrend_line") or "").lower() in ("1", "true", "yes")
       box_churn = str(rec.get("in_box_mid_manual") or "").lower() in ("1", "true", "yes")
       if (side == "LONG" and under_dt) or box_churn:
           violations["V3_LEFT_SIDE_COUNTERTREND_OR_CHURN"].append(
               f"Trade #{tid}: 外包下降线下左侧逆势抄底或箱体中部无信号手动频繁交易"
           )

       # V4: Premature micro-platform choke (<4 bars tiny profit without M-top / V-bounce / gap-anomaly justification)
       bars_held = rec.get("bars_held")
       just_tight = gap_anomaly or (str(rec.get("exit_reason") or "").upper() in ("M_TOP", "V_BREAKEVEN", "WEAK_STALL"))
       if bars_held is not None and not (isinstance(bars_held, float) and math.isnan(bars_held)):
           if int(bars_held) < 4 and 0.3 < ret_pct < 2.5 and not just_tight:
               violations["V4_PREMATURE_MICRO_EXIT"].append(
                   f"Trade #{tid}: 仅持仓 {int(bars_held)} 根微赚 +{ret_pct:.2f}% 即过早推损/猜顶（未满 >=6 日次级水平形态）"
               )

       # Equity & streak update
       if consec_losses == 0:
           cur_streak_start_eq = equity
       equity += pnl_cash
       peak_eq = max(peak_eq, equity)
       dd_now = (peak_eq - equity) / max(peak_eq, 1e-6) * 100.0
       max_dd_pct = max(max_dd_pct, dd_now)

       closed_rets.append(ret_pct)
       closed_pnls.append(pnl_cash)
       if pnl_cash <= 0:
           consec_losses += 1
           max_consec_losses = max(max_consec_losses, consec_losses)
           s_dd = (cur_streak_start_eq - equity) / max(cur_streak_start_eq, 1e-6) * 100.0
           worst_streak_dd_pct = max(worst_streak_dd_pct, s_dd)
       else:
           consec_losses = 0
       prev_weight = w_pct

   n_trades = len(closed_rets)
   wins_pnl = [x for x in closed_pnls if x > 0]
   loss_pnl = [abs(x) for x in closed_pnls if x <= 0]
   win_rate = (len(wins_pnl) / n_trades * 100.0) if n_trades else 0.0
   avg_win = float(np.mean(wins_pnl)) if wins_pnl else 0.0
   avg_loss = float(np.mean(loss_pnl)) if loss_pnl else 0.0
   avg_payoff = (avg_win / avg_loss) if avg_loss > 0 else None
   extreme_payoff = (max(wins_pnl) / avg_loss) if (wins_pnl and avg_loss > 0) else None
   pf = (sum(wins_pnl) / sum(loss_pnl)) if sum(loss_pnl) > 0 else None
   exp_r = ((win_rate / 100.0) * (avg_payoff or 0.0) - (1.0 - win_rate / 100.0)) if avg_payoff is not None else None

   fatal_v1_v2 = len(violations["V1_NO_STOP_OR_STOP_WIDENED"]) + len(violations["V2_OVERSIZE_OR_REVENGE_MARTINGALE"])
   total_violations = sum(len(v) for v in violations.values())

   checks = {
       "sample_ge_100": n_trades >= 100,
       "sample_ge_300_gold": n_trades >= 300,
       "win_rate_ge_40_pct": win_rate >= 40.0,
       "avg_payoff_ge_1_8": (avg_payoff is not None and avg_payoff >= 1.8),
       "extreme_payoff_ge_6_0": (extreme_payoff is not None and extreme_payoff >= 6.0),
       "max_drawdown_le_10_pct": max_dd_pct <= 10.0,
       "zero_fatal_V1_V2": fatal_v1_v2 == 0,
   }
   passed_graduation = all([
       checks["sample_ge_100"],
       win_rate >= 35.0,
       checks["avg_payoff_ge_1_8"],
       checks["extreme_payoff_ge_6_0"],
       checks["max_drawdown_le_10_pct"],
       checks["zero_fatal_V1_V2"],
   ])

   report = {
       "completed_trades": n_trades,
       "initial_capital": round(init_cap, 2),
       "ending_equity": round(equity, 2),
       "net_return_pct": round((equity / init_cap - 1.0) * 100.0, 2),
       "win_rate_pct": round(win_rate, 2),
       "avg_payoff_ratio": round(avg_payoff, 2) if avg_payoff is not None else None,
       "extreme_payoff_ratio": round(extreme_payoff, 2) if extreme_payoff is not None else None,
       "profit_factor": round(pf, 2) if pf is not None else None,
       "expectancy_R": round(exp_r, 3) if exp_r is not None else None,
       "max_account_drawdown_pct": round(max_dd_pct, 2),
       "max_consecutive_losses": max_consec_losses,
       "worst_losing_streak_drawdown_pct": round(worst_streak_dd_pct, 2),
       "total_violation_count": total_violations,
       "fatal_V1_V2_count": fatal_v1_v2,
       "violations_detail": {k: v for k, v in violations.items() if v},
       "graduation_gate_checks": checks,
       "graduation_verdict": (
           "GRADUATED_FOR_LIVE_TRADING (通过 S0-S5 百单通关认证)"
           if passed_graduation
           else "CONTINUE_AVALON_BLIND_TRAINING (未达实盘通关门槛，继续在 Avalon 3.0 盲训纠偏)"
       ),
   }
   print(json.dumps(report, ensure_ascii=False, indent=2))
   return report


def build_parser() -> argparse.ArgumentParser:
   p = argparse.ArgumentParser(description="Deterministic Engine v2.0 for 趋势耿鬼 1.0 / 2.0 / 3.0 & S0-S5 Systems")
   sub = p.add_subparsers(dest="cmd", required=True)

   p_pos = sub.add_parser("position", help="Position size, Avalon 1%-2% stop-sizing, g(f) volatility drag, and pyramiding validator")
   p_pos.add_argument("--system", choices=["1.0", "2.0", "3.0"], default="2.0")
   p_pos.add_argument("--sizing-mode", choices=["slot", "avalon_risk"], default="slot", help="slot (10% or Nine-Grid) vs avalon_risk (1%-2% dynamic equity stop-sized)")
   p_pos.add_argument("--risk-pct", type=float, default=1.0, help="Avalon 3.0 single-trade risk budget % of dynamic equity (default 1.0, typical 1.0-2.0)")
   p_pos.add_argument("--capital", type=float, required=True, help="Initial or realized account equity")
   p_pos.add_argument("--floating-pnl", type=float, default=0.0, help="Current unrealized floating P&L (3.0 浮盈视同本金)")
   p_pos.add_argument("--entry", type=float, required=True, help="Planned breakout/breakdown entry price")
   p_pos.add_argument("--stop", type=float, required=True, help="Physical stop-loss price")
   p_pos.add_argument("--target", type=float, default=0.0, help="Nearest major overhead resistance (心魔位) for R:R check")
   p_pos.add_argument("--regime", choices=["downtrend", "reversal", "secondary", "bull"], default="bull")
   p_pos.add_argument("--grid-cell", default="5", help="System 2.0 Nine-Grid cell number (1-9)")
   p_pos.add_argument("--board", choices=["main", "star", "futures"], default="main")
   p_pos.add_argument("--multiplier", type=float, default=1.0)
   p_pos.add_argument("--existing-shares", type=int, default=0)
   p_pos.add_argument("--existing-entry", type=float, default=0.0)
   p_pos.add_argument("--win-rate", type=float, default=0.45, help="Assumed win rate p for EP03 MATLAB g(f) validation")
   p_pos.add_argument("--payoff-ratio", type=float, default=2.2, help="Fallback payoff ratio r when --target is omitted")

   p_cls = sub.add_parser("classify", help="Classify OHLCV CSV into System 2.0 Nine-Grid (#1-#9), 1.0 slow-bull veto, and 3.0 box triggers")
   p_cls.add_argument("--csv", required=True)
   p_cls.add_argument("--major-window", type=int, default=120)
   p_cls.add_argument("--minor-window", type=int, default=20)

   p_obs = sub.add_parser("observatory", help="Compute log High-Pressure Line, Panorama 4D gate, and 3-Subagent feature JSON")
   p_obs.add_argument("--csv", required=True, help="Multi-symbol OHLCV CSV with date,open,high,low,close,symbol")
   p_obs.add_argument("--benchmark", default="883421", help="Primary broad-market barometer symbol (default 883421 / 883957)")
   p_obs.add_argument("--as-of", default="", help="Optional YYYY-MM-DD cutoff date for zero-lookahead replay")
   p_obs.add_argument("--major-window", type=int, default=120)
   p_obs.add_argument("--minor-window", type=int, default=20)
   p_obs.add_argument("--limit-down-count", type=int, default=5, help="Tonghuashun A-share Panorama limit-down count (<=10 safe)")
   p_obs.add_argument("--dist-mode-bucket", default="0%~+2%", help="15-bucket return distribution mode (e.g. '0%~+2%', '-2%~-4%')")
   p_obs.add_argument("--prev-limit-up-premium", type=float, default=2.5, help="Yesterday limit-up premium %")
   p_obs.add_argument("--unconfirmed-intraday-vol", action="store_true", help="Flag if 5m/30m real opening volume & 成交对比 blue>yellow failed")

   p_bt = sub.add_parser("backtest", help="Zero-lookahead daily OHLCV backtester (T-1 stop-order / next-open + T+1 lock)")
   p_bt.add_argument("--csv", required=True)
   p_bt.add_argument("--system", choices=["2.0", "3.0"], default="3.0")
   p_bt.add_argument("--direction", choices=["long", "short", "both"], default="both")
   p_bt.add_argument("--exec-mode", choices=["stop_order", "next_open"], default="stop_order", help="stop_order (T-1 breakout stop filled intraday, includes false breakouts) vs next_open (close signal -> T+1 open)")
   p_bt.add_argument("--t1", action="store_true", help="Enforce A-share T+1 lock (auto-enabled for long-only)")
   p_bt.add_argument("--box-window", type=int, default=20)
   p_bt.add_argument("--slot-weight", type=float, default=0.10)
   p_bt.add_argument("--avalon-risk-pct", type=float, default=0.0, help="Optional >0 Avalon dynamic risk % per trade (e.g. 1.0)")
   p_bt.add_argument("--fee-bps", type=float, default=10.0)

   p_aud = sub.add_parser("audit-trades", help="Audit S0-S5 Five Fatal Violations (V1-V5) and 100-300 trade graduation thresholds")
   p_aud.add_argument("--csv", default="", help="Trade ledger CSV")
   p_aud.add_argument("--json", default="", help="Trade ledger JSON")
   p_aud.add_argument("--initial-capital", type=float, default=200000.0)

   return p


def _normalize_negative_flag_values(argv: list) -> list:
   """Allow values starting with '-' (e.g. --dist-mode-bucket '-2%~-4%' or --floating-pnl -5000) in argparse."""
   neg_value_flags = {"--dist-mode-bucket", "--floating-pnl", "--prev-limit-up-premium"}
   out = []
   i = 0
   while i < len(argv):
       tok = argv[i]
       if tok in neg_value_flags and i + 1 < len(argv):
           out.append(f"{tok}={argv[i + 1]}")
           i += 2
       else:
           out.append(tok)
           i += 1
   return out


if __name__ == "__main__":
   parser = build_parser()
   ns = parser.parse_args(_normalize_negative_flag_values(sys.argv[1:]))
   if ns.cmd == "position":
       cmd_position(ns)
   elif ns.cmd == "classify":
       cmd_classify(ns)
   elif ns.cmd == "observatory":
       cmd_observatory(ns)
   elif ns.cmd == "backtest":
       cmd_backtest(ns)
   elif ns.cmd == "audit-trades":
       cmd_audit_trades(ns)
