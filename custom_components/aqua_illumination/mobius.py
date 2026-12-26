"""Mobius Bluetooth wire protocol for AI pumps (pure; no HA or bleak imports).

Protocol and captured commands from tristansgray/ha-aqua-illumination-ble
(MIT licence, Copyright (c) Tristan Gray), verified by that project on an AI
Axis 40 pump. ``timed_flow`` generalises its captured "full flow for one hour"
command by changing the duration and flow fields only.
"""
from __future__ import annotations

import binascii
import struct

BASE = "01ff{}-ba5e-f4ee-5ca1-eb1e5e4b1ce0"
SERVICE = BASE.format("0100")
RX_PART, RX_LAST, TX, IND = (BASE.format(c) for c in ("0101", "0102", "0104", "5551"))
DEV_INFO = {"manufacturer": "2a29", "model": "2a24", "firmware": "2a26", "serial": "2a25"}

OP_READ, OP_WRITE = 0x17, 0x18
FLOW, RPM, ID = (0x02BC, 0), (0x0065, 11), (0x03ED, 0)

_RELEASE = struct.pack("<HBBB", 0x02C1, 0, 1, 1) + b"\x00"
RESUME = _RELEASE + struct.pack("<HBBBI", 0x0191, 0, 1, 4, 0)
FEED = _RELEASE + struct.pack("<HBBBI", 0x0191, 0, 1, 4, 1)
OFF = struct.pack("<HBBB", 0x02C1, 0, 1, 1) + b"\x01"


def timed_flow(percent: float, seconds: int) -> bytes:
    """Run at ``percent`` for ``seconds``, then the pump returns to its own schedule."""
    if not 10 <= percent <= 100:
        raise ValueError("pump flow must be 10-100 %")
    if not 60 <= seconds <= 86400:
        raise ValueError("duration must be 1 minute to 24 hours")
    out = bytearray(_RELEASE)
    for lead in (0x02, 0x07, 0x08):  # the app writes three entries; meaning unknown
        value = bytearray(37)
        value[0], value[4], value[24] = lead, 1, 1
        value[6:10] = struct.pack("<I", int(seconds))
        value[25:27] = struct.pack("<H", round(percent * 10))
        out += struct.pack("<HBBB", 0x0197, 0, 1, len(value)) + value
    return bytes(out)


def crc(data: bytes) -> int:
    return binascii.crc_hqx(data, 0xFFFF)  # CRC-16/CCITT-FALSE


def build(op: int, seq: int, payload: bytes) -> bytes:
    flags = 0x0004 if op == OP_WRITE else 0
    body = struct.pack("<BBBBHH", 0xDE, op, seq, 0, flags, len(payload)) + payload
    return b"\x02" + body + struct.pack("<H", crc(body))


def parse(frame: bytes) -> tuple[int, int, bytes]:
    """-> (op, seq, payload). Raises ValueError on bad framing or CRC."""
    if len(frame) < 11 or frame[0] != 0x02 or frame[1] != 0xDF:
        raise ValueError(f"bad header {frame.hex()}")
    _, op, seq, _, _, size = struct.unpack_from("<BBBBHH", frame, 1)
    payload = frame[9:9 + size]
    if len(payload) != size or struct.unpack_from("<H", frame, 9 + size)[0] != crc(frame[1:9 + size]):
        raise ValueError(f"bad length/CRC {frame.hex()}")
    return op, seq, payload


def read_request(*keys: tuple[int, int]) -> bytes:
    return b"".join(struct.pack("<HBB", attr, index, 1) for attr, index in keys)


def parse_read(payload: bytes) -> dict[tuple[int, int], bytes]:
    if not payload or payload[0] != 0:
        raise ValueError(f"read failed: {payload.hex()}")
    out, i = {}, 1
    while i < len(payload):
        attr, index, _count, size = struct.unpack_from("<HBBB", payload, i)
        out[(attr, index)] = payload[i + 5:i + 5 + size]
        i += 5 + size
    return out
