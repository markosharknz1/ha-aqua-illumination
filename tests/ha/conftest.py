"""Load the real integration into Home Assistant, with a fake Prime behind it."""
import asyncio
import copy
import sys
from unittest.mock import AsyncMock, patch

import pytest
from homeassistant.core import HomeAssistant
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.aqua_illumination.api import CannotConnect
from custom_components.aqua_illumination.const import DOMAIN

if sys.platform.startswith("win"):
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    import pytest_socket

    pytest_socket.disable_socket = lambda *args, **kwargs: None

pytest_plugins = ["pytest_homeassistant_custom_component"]

CH = ["deep_red", "uv", "deep_blue", "violet", "cool_white", "green", "blue"]
SERIAL = "AABBCCDDEEFF"
HOST = "192.0.2.10"


class FakeLight:
    """Stands in for the HTTP client; ``down`` makes every call fail."""

    def __init__(self) -> None:
        self.host = HOST
        self.down = False
        self.colors_ = {c: 0 for c in CH}
        self.enabled = True
        self.schedule_ = {"name": "default", "ramps": [{"color": c, "points": [
            {"time": 0, "intensity": 0}, {"time": 480, "intensity": 600},
            {"time": 1200, "intensity": 0}]} for c in CH]}
        self.temp = 30.0
        self.colour_writes: list[dict] = []

    def _up(self) -> None:
        if self.down:
            raise CannotConnect(f"{HOST}: no route to host")

    async def identity(self):
        self._up()
        return {"serial_number": SERIAL, "product": "Prime", "product_type": "Standard",
                "firmware": "2.5.1", "parent": ""}

    async def colors(self):
        self._up()
        return dict(self.colors_)

    async def set_colors(self, levels):
        self._up()
        self.colors_ = dict(levels)
        self.colour_writes.append(dict(levels))

    async def schedule(self):
        self._up()
        return copy.deepcopy(self.schedule_)

    async def set_schedule(self, schedule):
        self._up()
        self.schedule_ = copy.deepcopy(schedule)

    async def schedule_enabled(self):
        self._up()
        return self.enabled

    async def set_schedule_enabled(self, enable):
        self._up()
        self.enabled = enable

    async def temperature(self):
        self._up()
        return {"celsius": self.temp, "thermal_shutdown_status": False, "fan_status": False}

    async def time(self):
        self._up()
        return {"year": 2026, "month": 0, "day": 1, "hours": 12, "minutes": 0, "location": "UTC"}

    async def set_time(self, *args):
        self._up()

    async def lunar(self):
        self._up()
        return {"enable": False, "start": 1200, "end": 240}

    async def set_lunar(self, *args):
        self._up()

    async def stealth(self):
        self._up()
        return {"enable": True, "dim": False, "intensity": 1000, "suspend": 5000}

    async def power(self):
        self._up()
        return {"devices": [{"serial_number": SERIAL, "normal": {c: 5000 for c in CH}}]}


@pytest.fixture(autouse=True)
def _enable(enable_custom_integrations):
    yield


@pytest.fixture(autouse=True)
def _no_web(hass: HomeAssistant):
    for name in ("http", "frontend", "network", "bluetooth_adapters"):
        hass.config.components.add(name)
    with patch("custom_components.aqua_illumination.panel.async_register_card", AsyncMock()):
        yield


@pytest.fixture
def light():
    fake = FakeLight()
    # No real HTTP session: it needs DNS machinery that will not start on Windows.
    with patch("custom_components.aqua_illumination.async_get_clientsession"), \
            patch("custom_components.aqua_illumination.AquaIlluminationClient", return_value=fake):
        yield fake


@pytest.fixture
async def setup(hass: HomeAssistant, light: FakeLight):
    entries: list[MockConfigEntry] = []

    async def _make(options=None, data=None, entry=None):
        if entry is None:
            entry = MockConfigEntry(
                domain=DOMAIN, title="Prime", unique_id=SERIAL,
                data={"host": HOST, **(data or {})},
                options={"auto_clock": False, **(options or {})})
            entry.add_to_hass(hass)
            entries.append(entry)
        await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done()
        return entry

    yield _make

    for entry in entries:
        if entry.state.value == "loaded":
            await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
