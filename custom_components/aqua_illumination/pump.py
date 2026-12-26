"""Coordinator for one AI pump: polls it and runs the Home Assistant program.

The pump's own schedule cannot be written over Bluetooth, so Home Assistant
drives it with short timed flows. If Home Assistant or Bluetooth stops, the
last one expires and the pump goes back to its own schedule.
"""
from __future__ import annotations

import logging
from datetime import timedelta

from homeassistant.core import HomeAssistant
from homeassistant.helpers.event import async_track_time_change
from homeassistant.helpers.storage import Store
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from . import mobius
from .const import DOMAIN, OFFLINE_AFTER_FAILURES
from .dropout import DropoutTracker
from .program import clean_program, compile_program, period_at
from .pump_ble import PumpError, PumpLink

_LOGGER = logging.getLogger(__name__)

POLL_SECONDS = 60
HOLD_CAP_MINUTES = 30   # longest timed flow sent for a program step
REAPPLY_MINUTES = 20    # refreshed before it can expire


class PumpCoordinator(DataUpdateCoordinator[dict]):
    def __init__(self, hass: HomeAssistant, address: str, info: dict,
                 feed_minutes: int, off_minutes: int) -> None:
        super().__init__(hass, _LOGGER, name=f"{DOMAIN} pump {address}",
                         update_interval=timedelta(seconds=POLL_SECONDS))
        self.address, self.info = address, info
        self.link = PumpLink(hass, address)
        self.feed_minutes, self.off_minutes = feed_minutes, off_minutes
        self.program: dict | None = None
        self.enabled = False
        self.hold: dict | None = None  # {"kind", "until" iso|None, "flow"}
        self.last_command_ok = True
        self.dropout = DropoutTracker(OFFLINE_AFTER_FAILURES)
        self._applied: float | None = None  # program flow we last sent
        self._reapply_at = None
        self._store = Store(hass, 1, f"{DOMAIN}.pump.{address.replace(':', '')}")
        self._unsub = None

    async def async_start(self) -> None:
        stored = await self._store.async_load() or {}
        self.program = stored.get("program")
        self.enabled = bool(stored.get("enabled"))
        self.hold = stored.get("hold")
        self.data = {"flow": None, "rpm": None}
        await self.async_refresh()
        self._unsub = async_track_time_change(self.hass, self._tick, second=0)

    async def async_shutdown(self) -> None:
        if self._unsub:
            self._unsub()
            self._unsub = None
        await super().async_shutdown()

    async def _save(self) -> None:
        await self._store.async_save(
            {"program": self.program, "enabled": self.enabled, "hold": self.hold})

    async def _async_update_data(self) -> dict:
        try:
            flow, rpm = await self.link.session()
        except PumpError as err:
            if not self.dropout.failure(dt_util.utcnow(), str(err)) and self.data.get("flow") is not None:
                return self.data
            raise UpdateFailed(str(err)) from err
        self.dropout.success(dt_util.utcnow())
        return {"flow": flow, "rpm": rpm}

    async def _send(self, command: bytes, expect: float | None = None) -> None:
        try:
            flow, rpm = await self.link.session(command)
        except PumpError:
            self.last_command_ok = False
            raise
        self.dropout.success(dt_util.utcnow())
        self.last_command_ok = expect is None or abs(flow - expect) <= 1
        if not self.last_command_ok:
            _LOGGER.warning("%s: asked for %s %% but the pump reports %s %%", self.name, expect, flow)
        self.async_set_updated_data({"flow": flow, "rpm": rpm})

    # -- program ---------------------------------------------------------
    @property
    def periods(self) -> list[dict]:
        return compile_program(self.program) if self.program else []

    def current_period(self) -> tuple[float, int] | None:
        now = dt_util.now()
        return period_at(self.periods, now.hour * 60 + now.minute)

    async def async_set_program(self, program: dict) -> None:
        self.program = clean_program(program)
        self.enabled = True
        self.hold = None
        self._applied = None
        await self._save()
        await self.async_apply()
        self.async_update_listeners()

    async def async_clear_program(self) -> None:
        await self.async_set_enabled(False)
        self.program = None
        await self._save()
        self.async_update_listeners()

    async def async_set_enabled(self, enable: bool) -> None:
        if enable and not self.program:
            raise ValueError("build a program first")
        self.enabled = enable
        await self._save()
        if enable:
            self._applied = None
            await self.async_apply()
        elif self.hold is None and self._applied is not None:
            await self._send(mobius.RESUME)
            self._applied = None
        self.async_update_listeners()

    async def async_apply(self, resume: bool = False) -> None:
        """Send whatever the program says for now, if it is due."""
        if self.hold is not None:
            return
        period = self.current_period() if self.enabled else None
        now = dt_util.utcnow()
        if period is None:
            if resume or self._applied is not None:
                await self._send(mobius.RESUME)
                self._applied = None
            return
        flow, left = period
        if flow == self._applied and self._reapply_at and now < self._reapply_at:
            return
        seconds = (min(left, HOLD_CAP_MINUTES) + 1) * 60
        await self._send(mobius.timed_flow(flow, seconds), expect=flow)
        self._applied = flow
        self._reapply_at = now + timedelta(minutes=REAPPLY_MINUTES)

    # -- manual holds ----------------------------------------------------
    async def async_hold(self, kind: str, minutes: int | None = None, flow: float | None = None) -> None:
        if kind == "feed":
            minutes, command = minutes or self.feed_minutes, mobius.FEED
        elif kind == "off":
            minutes, command = self.off_minutes if minutes is None else minutes, mobius.OFF
        else:
            minutes = minutes or 60
            command = mobius.timed_flow(flow, minutes * 60)
        await self._send(command, expect=flow)
        until = dt_util.utcnow() + timedelta(minutes=minutes) if minutes else None
        self.hold = {"kind": kind, "flow": flow, "until": until.isoformat() if until else None}
        self._applied = None
        await self._save()
        self.async_update_listeners()

    async def async_resume(self) -> None:
        """End any hold: back to the program if it is on, else the pump's own schedule."""
        self.hold = None
        self._applied = None
        await self._save()
        await self.async_apply(resume=True)
        self.async_update_listeners()

    async def _tick(self, _now=None) -> None:
        try:
            until = (self.hold or {}).get("until")
            if until and dt_util.utcnow() >= dt_util.parse_datetime(until):
                await self.async_resume()
            else:
                await self.async_apply()
        except PumpError as err:
            _LOGGER.debug("%s: will retry (%s)", self.name, err)
