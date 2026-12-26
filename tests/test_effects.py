"""Acclimation, scenes, storm frames and overheat hysteresis (pure)."""
import importlib.util
import pathlib
import random
import sys
from datetime import date

ROOT = pathlib.Path(__file__).resolve().parents[1] / "custom_components" / "aqua_illumination"


def load(name):
    spec = importlib.util.spec_from_file_location(f"aqua_{name}", ROOT / f"{name}.py")
    m = importlib.util.module_from_spec(spec)
    sys.modules[f"aqua_{name}"] = m
    spec.loader.exec_module(m)
    return m


fx, hot = load("effects"), load("overheat")
CH = ["deep_red", "uv", "deep_blue", "violet", "cool_white", "green", "blue"]


def test_acclimation_ramps_from_start_to_full():
    cfg = fx.clean_acclimation({"enable": True, "start_percent": 40, "days": 30, "started": "2026-12-01"})
    assert fx.acclimation_factor(cfg, date(2026, 12, 1)) == 0.4
    assert abs(fx.acclimation_factor(cfg, date(2026, 12, 16)) - 0.7) < 1e-9
    assert fx.acclimation_factor(cfg, date(2027, 3, 1)) == 1.0
    assert fx.acclimation_factor({**cfg, "enable": False}, date(2026, 12, 1)) == 1.0


def test_acclimation_validation_and_scaling():
    for bad in ({"start_percent": 5}, {"days": 0}, {"days": 500}):
        try:
            fx.clean_acclimation(bad)
        except ValueError:
            continue
        raise AssertionError(bad)
    sched = {"name": "x", "ramps": [{"color": "blue", "points": [{"time": 0, "intensity": 600}]}]}
    assert fx.scale_schedule(sched, 0.5)["ramps"][0]["points"][0]["intensity"] == 300
    assert fx.scale_schedule(sched, 1.0) is sched


def test_storm_stays_in_range_and_about_the_right_length():
    base = {c: 400 for c in CH}
    frames = fx.storm_frames(base, 20, random.Random(1))
    assert all(0 <= v <= 1000 for levels, _ in frames for v in levels.values())
    assert 20 <= sum(h for _, h in frames) <= 26
    assert any(levels["cool_white"] >= 700 for levels, _ in frames)
    assert all(levels["deep_red"] == 140 for levels, _ in frames)  # only white/blue flash


def test_viewing_levels_cover_every_channel():
    levels = fx.viewing_levels(CH)
    assert set(levels) == set(CH) and all(0 <= v <= 100 for v in levels.values())


def test_overheat_hysteresis_and_shutdown():
    assert hot.is_overheating({"celsius": 56}, 55, False)
    assert hot.is_overheating({"celsius": 53}, 55, True)
    assert not hot.is_overheating({"celsius": 53}, 55, False)
    assert not hot.is_overheating({"celsius": 51}, 55, True)
    assert hot.is_overheating({"celsius": 20, "thermal_shutdown_status": True}, 55, False)
    assert hot.is_overheating({}, 55, True) and not hot.is_overheating({}, 55, False)
