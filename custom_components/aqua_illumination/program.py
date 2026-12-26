"""Pump programs: steps of flow and length, compiled to periods of the day.

The model (start time, steps, optional repeat) follows the Jebao pump card's
program editor. Pure; no HA imports.
"""
from __future__ import annotations

from typing import Any

DAY = 1440
MAX_PERIODS = 96


def clean_program(program: dict[str, Any]) -> dict[str, Any]:
    start = int(program.get("start", 0))
    if not 0 <= start < DAY:
        raise ValueError("start must be 00:00-23:59")
    steps = []
    for n, step in enumerate(program.get("steps") or [], 1):
        flow, minutes = float(step["flow"]), int(step["minutes"])
        if not 10 <= flow <= 100:
            raise ValueError(f"step {n}: flow must be 10-100 %")
        if not 1 <= minutes <= DAY:
            raise ValueError(f"step {n}: length must be 1 minute to 24 hours")
        steps.append({"flow": flow, "minutes": minutes})
    if not steps:
        raise ValueError("add at least one step")
    repeat = bool(program.get("repeat"))
    if not repeat and sum(s["minutes"] for s in steps) > DAY:
        raise ValueError("the steps add up to more than a day")
    out = {"start": start, "repeat": repeat, "steps": steps}
    compile_program(out)  # rejects programs with too many periods
    return out


def compile_program(program: dict[str, Any]) -> list[dict[str, Any]]:
    """``[{start, end, flow}]`` in minutes of the day, split at midnight."""
    steps = program["steps"]
    total = sum(s["minutes"] for s in steps)
    limit = DAY if program["repeat"] else total
    periods, cursor, placed, i = [], program["start"], 0, 0
    while placed < limit:
        step = steps[i % len(steps)]
        i += 1
        length = min(step["minutes"], limit - placed)
        begin = cursor % DAY
        end = begin + length
        for a, b in ([(begin, end)] if end <= DAY else [(begin, DAY), (0, end - DAY)]):
            periods.append({"start": a, "end": b, "flow": step["flow"]})
        cursor += length
        placed += length
        if len(periods) > MAX_PERIODS:
            raise ValueError("too many periods; use longer steps")
    return periods


def period_at(periods: list[dict[str, Any]], minute: int) -> tuple[float, int] | None:
    """``(flow, minutes left)`` for the period covering ``minute``, else None."""
    for p in periods:
        if p["start"] <= minute < p["end"]:
            return p["flow"], p["end"] - minute
    return None
