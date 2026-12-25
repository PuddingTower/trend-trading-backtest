"""Genggui 1.0 / 2.0 / 3.0 StrategyPlugin implementations."""

from __future__ import annotations

from typing import Any, Dict, Optional

from .base import StrategyPlugin


def _fmt_px(val: float, code: str = "") -> str:
    if code.startswith(("159", "510", "588")):
        return f"¥{val:.3f}"
    return f"¥{val:.2f}"


class Genggui10Plugin(StrategyPlugin):
    player_id = "genggui_1_0"

    def compute_cn_initial_stop(
        self, fill_px: float, order: Dict[str, Any], digits: int
    ) -> float:
        lo10_ref = float(order.get("lo10Ref") or fill_px * 0.90)
        stop_p = round(max(fill_px * 0.90, lo10_ref * 0.99), digits)
        if (fill_px - stop_p) / fill_px > 0.13 or stop_p >= fill_px * 0.97:
            stop_p = round(fill_px * 0.90, digits)
        return stop_p

    def ratchet_cn_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        pnl_pct = float(ctx["pnl_pct"])
        prev_stop = float(holding["stopPrice"])
        if pnl_pct >= 12.0:
            return round(max(prev_stop, float(holding["cost"]) * 1.005, float(snap["lo10"])), int(snap["digits"]))
        return None

    def should_futures_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        if float(snap["c"]) < float(snap["lo10"]):
            return f"{ctx['signal_session']} 收盘破 10 日结构底 {snap['lo10']:.2f}，1.0 挂 {ctx['target_session']} 开盘离场。"
        return None

    def compute_futures_initial_stop(
        self, fill_px: float, order: Dict[str, Any], is_long: bool
    ) -> float:
        lo10_ref = float(order.get("lo10Ref") or fill_px * 0.94)
        return round(max(fill_px * 0.94, lo10_ref), 2)

    def enrich_cn_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
        reg: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["maxSlots"] = 6
        order["slotPct"] = min(float(order.get("slotPct") or 0.15), 0.15)
        if snap and snap.get("lo10") is not None:
            order["lo10Ref"] = snap["lo10"]
        return order

    def enrich_futures_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["maxSlots"] = 4
        if snap and snap.get("lo10") is not None:
            order["lo10Ref"] = snap["lo10"]
        return order


class Genggui20Plugin(StrategyPlugin):
    player_id = "genggui_2_0"

    def should_cn_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        c = float(snap["c"])
        pnl_pct = float(ctx["pnl_pct"])
        if c < float(snap["ma20"]) * 0.985 and pnl_pct < 8.0:
            return f"{ctx['signal_date']} 收盘有效失守 MA20({snap['ma20']:.2f})，2.0 保下限挂次日开盘清仓。"
        return None

    def compute_cn_initial_stop(
        self, fill_px: float, order: Dict[str, Any], digits: int
    ) -> float:
        lo10_ref = float(order.get("lo10Ref") or fill_px * 0.92)
        stop_p = round(max(fill_px * 0.92, lo10_ref), digits)
        if stop_p >= fill_px * 0.97:
            stop_p = round(fill_px * 0.92, digits)
        return stop_p

    def ratchet_cn_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        if float(ctx["pnl_pct"]) >= 10.0:
            return round(max(float(holding["stopPrice"]), float(snap["lo10"])), int(snap["digits"]))
        return None

    def should_futures_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        c = float(snap["c"])
        ma20 = float(snap["ma20"])
        is_long = holding["direction"] == "long"
        if (is_long and c < ma20 * 0.99) or ((not is_long) and c > ma20 * 1.01):
            return f"{ctx['signal_session']} 收盘失守 MA20({ma20:.2f})，2.0 挂 {ctx['target_session']} 开盘平仓。"
        return None

    def compute_futures_initial_stop(
        self, fill_px: float, order: Dict[str, Any], is_long: bool
    ) -> float:
        return round(fill_px * 0.95, 2) if is_long else round(fill_px * 1.05, 2)

    def enrich_cn_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
        reg: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        cap = float(reg["cap"]) if (reg and reg.get("cap") is not None) else 0.30
        order["regimeCap"] = cap
        order["maxSlots"] = 6
        order["slotPct"] = min(float(order.get("slotPct") or 0.12), 0.15 if cap >= 0.9 else 0.12)
        if snap and snap.get("lo10") is not None:
            order["lo10Ref"] = snap["lo10"]
        return order

    def enrich_futures_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["maxSlots"] = 4
        return order


class Genggui30Plugin(StrategyPlugin):
    player_id = "genggui_3_0"

    def should_cn_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        c = float(snap["c"])
        code = str(ctx.get("code") or holding.get("code") or "")
        if c < float(holding["stopPrice"]):
            return f"{ctx['signal_date']} 收盘跌破 3.0 水平防守位 {_fmt_px(float(holding['stopPrice']), code)}，挂次日开盘全平。"
        return None

    def ratchet_cn_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        prev_stop = float(holding["stopPrice"])
        if float(ctx["pnl_pct"]) >= 6.0 and float(snap["lo6"]) > prev_stop:
            return round(float(snap["lo6"]), int(snap["digits"]))
        return None

    def should_futures_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        c = float(snap["c"])
        stop_p = float(holding["stopPrice"])
        is_long = holding["direction"] == "long"
        if (is_long and c < stop_p) or ((not is_long) and c > stop_p):
            return f"{ctx['signal_session']} 收盘破 3.0 平台防守位 {stop_p:.2f}，挂 {ctx['target_session']} 开盘全平。"
        return None

    def compute_futures_initial_stop(
        self, fill_px: float, order: Dict[str, Any], is_long: bool
    ) -> float:
        atr_ref = float(order.get("atrRef") or fill_px * 0.025)
        box_ref = float(order.get("boxRef") or (fill_px * 0.94 if is_long else fill_px * 1.06))
        return round(max(box_ref, fill_px - 2.2 * atr_ref), 2) if is_long else round(min(box_ref, fill_px + 2.2 * atr_ref), 2)

    def ratchet_futures_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        if float(ctx["pnl_pct"]) < 3.0:
            return None
        prev_stop = float(holding["stopPrice"])
        is_long = holding["direction"] == "long"
        if is_long and float(snap["lo6"]) > prev_stop:
            return round(float(snap["lo6"]), 2)
        if (not is_long) and float(snap["hi6"]) < prev_stop:
            return round(float(snap["hi6"]), 2)
        return None

    def enrich_cn_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
        reg: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["riskPct"] = 0.01
        order["maxSlots"] = 8
        order["slotPct"] = min(float(order.get("slotPct") or 0.15), 0.15)
        if snap and snap.get("hi20") is not None and snap.get("lo20") is not None:
            trig = float(order.get("triggerPrice") or snap["hi20"])
            stop_p = order.get("stopPrice")
            if stop_p is None or float(stop_p) >= trig:
                hi20 = float(snap["hi20"])
                lo20 = float(snap["lo20"])
                digits = int(snap.get("digits") or 2)
                box_w = (hi20 - lo20) / max(lo20, 1e-6)
                order["stopPrice"] = round((hi20 + lo20) * 0.5, digits) if box_w > 0.15 else round(lo20, digits)
        return order

    def enrich_futures_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        order["maxSlots"] = 5
        order["riskPct"] = 0.015
        if snap:
            if snap.get("atr20") is not None:
                order["atrRef"] = snap["atr20"]
            is_long = str(order.get("direction") or "long").lower() == "long"
            box_key = "lo20" if is_long else "hi20"
            if snap.get(box_key) is not None:
                order["boxRef"] = snap[box_key]
        return order
