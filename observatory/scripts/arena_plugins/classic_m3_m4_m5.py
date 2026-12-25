"""Classic methodology plugins: Turtle M3, Minervini M4 & EMA Band M5."""

from __future__ import annotations

from typing import Any, Dict, Optional

from .base import StrategyPlugin


def _fmt_px(val: float, code: str = "") -> str:
    if code.startswith(("159", "510", "588")):
        return f"¥{val:.3f}"
    return f"¥{val:.2f}"


class TurtleM3Plugin(StrategyPlugin):
    player_id = "turtle_m3"

    def should_cn_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        code = str(ctx.get("code") or holding.get("code") or "")
        if float(snap["c"]) < float(snap["lo10"]):
            return f"{ctx['signal_date']} 收盘跌破 10 日反向唐奇安下沿 {_fmt_px(float(snap['lo10']), code)}，海龟 M3 挂次日开盘离场。"
        return None

    def compute_cn_initial_stop(
        self, fill_px: float, order: Dict[str, Any], digits: int
    ) -> float:
        n_val = float(order.get("wilderN") or fill_px * 0.04)
        stop_p = round(fill_px - 2.0 * n_val, digits)
        if stop_p <= 0 or stop_p >= fill_px * 0.97:
            stop_p = round(fill_px * 0.91, digits)
        return stop_p

    def should_futures_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        c = float(snap["c"])
        is_long = holding["direction"] == "long"
        if (is_long and c < float(snap["lo10"])) or ((not is_long) and c > float(snap["hi10"])):
            return f"{ctx['signal_session']} 收盘破 10 日反向唐奇安通道，海龟 M3 挂 {ctx['target_session']} 开盘离场。"
        return None

    def compute_futures_initial_stop(
        self, fill_px: float, order: Dict[str, Any], is_long: bool
    ) -> float:
        n_val = float(order.get("wilderN") or fill_px * 0.03)
        return round(fill_px - 2.0 * n_val, 2) if is_long else round(fill_px + 2.0 * n_val, 2)

    def enrich_cn_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
        reg: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["riskPct"] = 0.01
        order["maxSlots"] = 6
        order["slotPct"] = min(float(order.get("slotPct") or 0.15), 0.15)
        if snap and snap.get("wilderAtr20") is not None and float(snap["wilderAtr20"]) > 0:
            order["wilderN"] = round(float(snap["wilderAtr20"]), 4)
        return order

    def enrich_futures_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["riskPct"] = 0.015
        order["maxSlots"] = 5
        if snap and snap.get("wilderAtr20") is not None and float(snap["wilderAtr20"]) > 0:
            order["wilderN"] = round(float(snap["wilderAtr20"]), 4)
        return order


class MinerviniM4Plugin(StrategyPlugin):
    player_id = "minervini_m4"

    def should_cn_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        if float(ctx["pnl_pct"]) > 5.0 and float(snap["c"]) < float(snap["ma20"]) * 0.98:
            return f"{ctx['signal_date']} 收盘跌破 MA20({snap['ma20']:.2f})，Minervini M4 挂次日开盘锁利。"
        return None

    def compute_cn_initial_stop(
        self, fill_px: float, order: Dict[str, Any], digits: int
    ) -> float:
        return round(fill_px * 0.925, digits)

    def ratchet_cn_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        if float(ctx["pnl_pct"]) >= 12.0:
            return round(max(float(holding["stopPrice"]), float(holding["cost"]) * 1.005), int(snap["digits"]))
        return None

    def enrich_cn_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
        reg: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["maxSlots"] = 6
        order["slotPct"] = min(float(order.get("slotPct") or 0.15), 0.15)
        trig = order.get("triggerPrice")
        if trig is not None and float(trig) > 0:
            code = str(order.get("code") or "")
            digits = int(snap["digits"]) if (snap and snap.get("digits") is not None) else (3 if code.startswith(("159", "510", "588")) else 2)
            cap_chase = round(float(trig) * 1.05, digits)
            cur_chase = order.get("maxChasePrice")
            if cur_chase is None or float(cur_chase) > cap_chase:
                order["maxChasePrice"] = cap_chase
        return order


class EmaBandM5Plugin(StrategyPlugin):
    player_id = "ema_band_m5"

    def should_cn_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        if float(snap["c"]) < min(float(snap["ema10"]), float(snap["ema20"])):
            return f"{ctx['signal_date']} 收盘回落 EMA 中性带，M5 挂次日开盘机械平仓。"
        return None

    def compute_cn_initial_stop(
        self, fill_px: float, order: Dict[str, Any], digits: int
    ) -> float:
        atr_ref = float(order.get("atr20Ref") or fill_px * 0.03)
        ema20_ref = float(order.get("ema20Ref") or fill_px * 0.92)
        stop_p = round(max(fill_px - 3.0 * atr_ref, ema20_ref * 0.96), digits)
        if stop_p >= fill_px * 0.97:
            stop_p = round(fill_px * 0.92, digits)
        return stop_p

    def ratchet_cn_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        prev_stop = float(holding["stopPrice"])
        tr_stop = float(holding["peakPrice"]) - 6.0 * float(snap["atr20"])
        if tr_stop > prev_stop:
            return round(tr_stop, int(snap["digits"]))
        return None

    def should_futures_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        c = float(snap["c"])
        hi_b = max(float(snap["ema10"]), float(snap["ema20"]))
        lo_b = min(float(snap["ema10"]), float(snap["ema20"]))
        is_long = holding["direction"] == "long"
        if (is_long and c < lo_b) or ((not is_long) and c > hi_b):
            return f"{ctx['signal_session']} 收盘回 EMA 中性带，M5 挂 {ctx['target_session']} 开盘平仓。"
        return None

    def compute_futures_initial_stop(
        self, fill_px: float, order: Dict[str, Any], is_long: bool
    ) -> float:
        atr_ref = float(order.get("atrRef") or fill_px * 0.025)
        return round(fill_px - 3.0 * atr_ref, 2) if is_long else round(fill_px + 3.0 * atr_ref, 2)

    def ratchet_futures_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        prev_stop = float(holding["stopPrice"])
        is_long = holding["direction"] == "long"
        if is_long:
            return round(max(prev_stop, float(holding["peakPrice"]) - 6.0 * float(snap["atr20"])), 2)
        return round(min(prev_stop, float(holding["peakPrice"]) + 6.0 * float(snap["atr20"])), 2)

    def enrich_cn_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
        reg: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["maxSlots"] = 6
        order["slotPct"] = min(float(order.get("slotPct") or 0.15), 0.15)
        if snap:
            if snap.get("atr20") is not None:
                order["atr20Ref"] = round(float(snap["atr20"]), 4)
            if snap.get("ema20") is not None:
                order["ema20Ref"] = round(float(snap["ema20"]), 4)
        return order

    def enrich_futures_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["maxSlots"] = 5
        order["riskPct"] = 0.018
        if snap and snap.get("atr20") is not None:
            order["atrRef"] = round(float(snap["atr20"]), 4)
        return order
