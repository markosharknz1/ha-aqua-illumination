"""Overheat detection with hysteresis (pure; no HA imports)."""
from __future__ import annotations

HYSTERESIS_C = 3.0


def is_overheating(temperature: dict, limit_c: float, was: bool) -> bool:
    """True on the light's own thermal shutdown, or at/above ``limit_c``; once
    on, it stays on until the temperature falls ``HYSTERESIS_C`` below the limit."""
    if temperature.get("thermal_shutdown_status"):
        return True
    celsius = temperature.get("celsius")
    if celsius is None:
        return was
    return celsius >= (limit_c - HYSTERESIS_C if was else limit_c)
