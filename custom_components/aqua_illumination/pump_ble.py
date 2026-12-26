"""Bluetooth transport: connect, optionally send a command, read flow and RPM, disconnect.

One short connection per operation: the pump accepts a single client, so the
myAI app can still connect in between. Adapted from
tristansgray/ha-aqua-illumination-ble (MIT).
"""
from __future__ import annotations

import asyncio
import struct

from homeassistant.core import HomeAssistant

from . import mobius

SETTLE_SECONDS = 5  # let flow/RPM settle before reading back after a command


class PumpError(Exception):
    """The pump could not be reached or rejected a command."""


class PumpLink:
    def __init__(self, hass: HomeAssistant, address: str) -> None:
        self.hass = hass
        self.address = address
        self._lock = asyncio.Lock()

    async def _connect(self):
        from bleak_retry_connector import BleakClientWithServiceCache, establish_connection
        from homeassistant.components import bluetooth

        device = bluetooth.async_ble_device_from_address(self.hass, self.address, connectable=True)
        if device is None:
            raise PumpError("pump not advertising (out of range, or the myAI app is connected)")
        return await establish_connection(BleakClientWithServiceCache, device, self.address)

    async def device_info(self) -> dict[str, str]:
        async with self._lock:
            try:
                client = await self._connect()
                try:
                    return {k: (await client.read_gatt_char(u)).decode(errors="replace").strip("\x00 ")
                            for k, u in mobius.DEV_INFO.items()}
                finally:
                    await client.disconnect()
            except PumpError:
                raise
            except Exception as err:  # bleak raises many types
                raise PumpError(str(err) or repr(err)) from err

    async def session(self, command: bytes | None = None) -> tuple[float, int]:
        """-> (flow %, rpm), after sending ``command`` if given."""
        async with self._lock:
            try:
                client = await self._connect()
                try:
                    talk = _Talk(client)
                    await talk.start()
                    if command is not None:
                        reply = await talk.request(mobius.OP_WRITE, command)
                        if reply != b"\x00\xff\xff":
                            raise PumpError(f"command rejected ({reply.hex()})")
                        await asyncio.sleep(SETTLE_SECONDS)
                    values = mobius.parse_read(await talk.request(
                        mobius.OP_READ, mobius.read_request(mobius.FLOW, mobius.RPM)))
                    return (struct.unpack("<H", values[mobius.FLOW])[0] / 10,
                            struct.unpack("<I", values[mobius.RPM])[0])
                finally:
                    await client.disconnect()
            except PumpError:
                raise
            except Exception as err:
                raise PumpError(str(err) or repr(err)) from err


class _Talk:
    def __init__(self, client) -> None:
        self.client, self.seq, self.buffer = client, 0x20, b""
        self.replies: asyncio.Queue[bytes] = asyncio.Queue()

    async def start(self) -> None:
        await self.client.start_notify(mobius.RX_PART, lambda _, d: self._receive(d, False))
        await self.client.start_notify(mobius.RX_LAST, lambda _, d: self._receive(d, True))
        await self.client.start_notify(mobius.IND, lambda _, d: None)
        await self.request(mobius.OP_READ, mobius.read_request(mobius.ID))  # as the app does

    def _receive(self, data: bytes, last: bool) -> None:
        self.buffer += bytes(data)
        if last:
            self.replies.put_nowait(self.buffer)
            self.buffer = b""

    async def request(self, op: int, payload: bytes) -> bytes:
        self.seq = (self.seq + 1) & 0xFF
        await self.client.write_gatt_char(mobius.TX, mobius.build(op, self.seq, payload), response=False)
        while True:
            got_op, got_seq, reply = mobius.parse(await asyncio.wait_for(self.replies.get(), 5))
            if (got_op, got_seq) == (op, self.seq):
                return reply
