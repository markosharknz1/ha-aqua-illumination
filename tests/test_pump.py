"""Mobius protocol and pump programs (pure)."""
import importlib.util
import pathlib
import struct
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1] / "custom_components" / "aqua_illumination"


def load(name):
    spec = importlib.util.spec_from_file_location(f"aqua_{name}", ROOT / f"{name}.py")
    m = importlib.util.module_from_spec(spec)
    sys.modules[f"aqua_{name}"] = m
    spec.loader.exec_module(m)
    return m


mob, prog = load("mobius"), load("program")


def test_timed_flow_reproduces_the_captured_command_exactly():
    # Captured from the myAI app: full flow for one hour (tristansgray, MIT).
    entry = "9701000125{}0000000100100e0000000000000000000000000000000001e80300000000000000000000"
    captured = "c10200010100" + "".join(entry.format(b) for b in ("02", "07", "08"))
    assert mob.timed_flow(100, 3600).hex() == captured


def test_known_commands_and_frames():
    assert mob.OFF.hex() == "c10200010101"
    assert mob.FEED.hex() == "c10200010100" "9101000104" "01000000"
    assert mob.RESUME.hex() == "c10200010100" "9101000104" "00000000"
    assert mob.build(mob.OP_READ, 0x20, mob.read_request(mob.ID)).hex() == "02de17200000000400ed030001ef63"


def test_reply_parsing_and_crc():
    reply = bytes.fromhex("00" "bc020001" "02" "6400")
    body = struct.pack("<BBBBHH", 0xDF, 0x17, 0x21, 0, 0, len(reply)) + reply
    frame = b"\x02" + body + struct.pack("<H", mob.crc(body))
    assert mob.parse(frame) == (0x17, 0x21, reply)
    assert mob.parse_read(reply) == {mob.FLOW: b"\x64\x00"}
    with pytest.raises(ValueError):
        mob.parse(frame[:-1] + b"\x00")


def test_flow_and_duration_limits():
    for flow, secs in ((0, 600), (101, 600), (50, 10), (50, 90000)):
        with pytest.raises(ValueError):
            mob.timed_flow(flow, secs)


def test_program_wraps_midnight_and_repeats():
    p = prog.clean_program({"start": 1380, "steps": [{"flow": 80, "minutes": 120}]})
    assert prog.compile_program(p) == [
        {"start": 1380, "end": 1440, "flow": 80.0}, {"start": 0, "end": 60, "flow": 80.0}]
    r = prog.clean_program({"start": 0, "repeat": True,
                            "steps": [{"flow": 80, "minutes": 360}, {"flow": 30, "minutes": 360}]})
    periods = prog.compile_program(r)
    assert [x["flow"] for x in periods] == [80, 30, 80, 30] and periods[-1]["end"] == 1440
    assert prog.period_at(periods, 400) == (30, 320)
    assert prog.period_at(prog.compile_program(p), 600) is None


@pytest.mark.parametrize("bad", [
    {"start": 0, "steps": []},
    {"start": 0, "steps": [{"flow": 5, "minutes": 60}]},
    {"start": 0, "steps": [{"flow": 50, "minutes": 1000}, {"flow": 50, "minutes": 600}]},
    {"start": 0, "repeat": True, "steps": [{"flow": 50, "minutes": 1}]},
])
def test_bad_programs_are_refused(bad):
    with pytest.raises(ValueError):
        prog.clean_program(bad)
