"""Skill Arena StrategyPlugin registry."""

from __future__ import annotations

from typing import Dict

from .base import StrategyPlugin
from .classic_m3_m4_m5 import EmaBandM5Plugin, MinerviniM4Plugin, TurtleM3Plugin
from .genggui import Genggui10Plugin, Genggui20Plugin, Genggui30Plugin

PLUGIN_REGISTRY: Dict[str, StrategyPlugin] = {
    p.player_id: p
    for p in (
        Genggui10Plugin(),
        Genggui20Plugin(),
        Genggui30Plugin(),
        TurtleM3Plugin(),
        MinerviniM4Plugin(),
        EmaBandM5Plugin(),
    )
}

__all__ = ["StrategyPlugin", "PLUGIN_REGISTRY"]
