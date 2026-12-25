"""Base StrategyPlugin contract for Skill Arena contestants."""

from __future__ import annotations

from typing import Any, Dict, Optional


class StrategyPlugin:
    player_id: str = ""

    def should_cn_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        return None

    def build_cn_entry(
        self, code: str, snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        return None

    def compute_cn_initial_stop(
        self, fill_px: float, order: Dict[str, Any], digits: int
    ) -> float:
        stop_p = round(float(order.get("stopPrice") or fill_px * 0.92), digits)
        if stop_p >= fill_px * 0.97:
            stop_p = round(fill_px * 0.92, digits)
        return stop_p

    def ratchet_cn_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        return None

    def should_futures_exit(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[str]:
        return None

    def build_futures_entry(
        self, sym: str, snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        return None

    def compute_futures_initial_stop(
        self, fill_px: float, order: Dict[str, Any], is_long: bool
    ) -> float:
        return float(order.get("stopPrice") or round(fill_px * (0.95 if is_long else 1.05), 2))

    def ratchet_futures_stop(
        self, holding: Dict[str, Any], snap: Dict[str, Any], ctx: Dict[str, Any]
    ) -> Optional[float]:
        return None

    def enrich_cn_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
        reg: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        return order

    def enrich_futures_ai_order(
        self,
        order: Dict[str, Any],
        snap: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        return order
