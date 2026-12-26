"""Acclimation ramp, scene looks and lightning-storm frames (pure; no HA imports)."""
from __future__ import annotations

import random
from datetime import date
from typing import Any

VIEWING = {  # percent: a bright, white-leaning look for viewing and photos
    "cool_white": 70, "neutral_white": 60, "warm_white": 40, "blue": 40,
    "royal": 35, "deep_blue": 30, "violet": 20, "uv": 10, "green": 30,
    "deep_red": 15, "red": 15, "far_red": 5,
}
STORM_CHANNELS = ("cool_white", "neutral_white", "blue", "royal")


def viewing_levels(channels: list[str]) -> dict[str, float]:
    return {c: VIEWING.get(c, 25) for c in channels}


def default_acclimation() -> dict[str, Any]:
    return {"enable": False, "start_percent": 40.0, "days": 28, "started": None}


def clean_acclimation(cfg: dict[str, Any]) -> dict[str, Any]:
    out = {**default_acclimation(), **{k: v for k, v in cfg.items() if v is not None}}
    out["enable"] = bool(out["enable"])
    out["start_percent"] = float(out["start_percent"])
    out["days"] = int(out["days"])
    if not 10 <= out["start_percent"] <= 100:
        raise ValueError("acclimation start must be 10-100 %")
    if not 1 <= out["days"] <= 180:
        raise ValueError("acclimation length must be 1-180 days")
    return out


def acclimation_factor(cfg: dict[str, Any], today: date) -> float:
    """Fraction of full schedule output today (1.0 when off or finished)."""
    if not cfg.get("enable") or not cfg.get("started"):
        return 1.0
    elapsed = max(0, (today - date.fromisoformat(cfg["started"])).days)
    start = cfg["start_percent"] / 100
    return min(1.0, start + (1 - start) * elapsed / cfg["days"])


def scale_schedule(schedule: dict[str, Any], factor: float) -> dict[str, Any]:
    if factor >= 1:
        return schedule
    return {"name": schedule.get("name", "default"), "ramps": [
        {"color": r["color"], "points": [
            {"time": p["time"], "intensity": round(p["intensity"] * factor)}
            for p in r["points"]]}
        for r in schedule["ramps"]]}


def storm_frames(
    base: dict[str, int], seconds: float, rng: random.Random | None = None
) -> list[tuple[dict[str, int], float]]:
    """``[(raw colour levels, hold seconds)]``: a dim, clouded version of the
    current look broken by brief white/blue flashes, about ``seconds`` long."""
    rng = rng or random.Random()
    cloud = {c: round(v * 0.35) for c, v in base.items()}
    flash = {c: (rng.randint(700, 1000) if c in STORM_CHANNELS else cloud[c]) for c in base}
    frames: list[tuple[dict[str, int], float]] = [(cloud, 1.0)]
    total = 1.0
    while total < seconds:
        for _ in range(rng.randint(1, 3)):  # a strike is one to three quick flickers
            frames.append((flash, 0.1))
            frames.append((cloud, 0.12))
            total += 0.22
        gap = rng.uniform(1.0, 3.5)
        frames.append((cloud, gap))
        total += gap
    return frames
