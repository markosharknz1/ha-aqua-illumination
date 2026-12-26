"""The pump side inside real Home Assistant, with a fake Bluetooth link."""
from datetime import timedelta
from unittest.mock import patch

import pytest
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry, async_fire_time_changed)

from custom_components.aqua_illumination import mobius
from custom_components.aqua_illumination.const import DOMAIN
from custom_components.aqua_illumination.pump_ble import PumpError

ADDR = "AA:BB:CC:00:11:22"


class FakeLink:
    def __init__(self):
        self.sent: list[bytes] = []
        self.flow = 40.0
        self.down = False

    async def session(self, command=None):
        if self.down:
            raise PumpError("out of range")
        if command is not None:
            self.sent.append(command)
            if command == mobius.OFF:
                self.flow = 0.0
            elif len(command) > 40:  # a timed flow: read it back out of the frame
                self.flow = int.from_bytes(command[6 + 5 + 25:6 + 5 + 27], "little") / 10
        return self.flow, int(self.flow * 30)


@pytest.fixture
def link():
    fake = FakeLink()
    with patch("custom_components.aqua_illumination.pump.PumpLink", return_value=fake):
        yield fake


@pytest.fixture
async def pump(hass, link, freezer):
    freezer.move_to("2026-03-01 10:00:00+00:00")
    await hass.config.async_set_time_zone("UTC")
    entry = MockConfigEntry(domain=DOMAIN, title="Left pump", unique_id=ADDR,
                            data={"type": "pump", "address": ADDR, "model": "Nero 5", "firmware": "2.3"})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    yield entry
    await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()


def eid(hass, domain, key):
    found = er.async_get(hass).async_get_entity_id(domain, DOMAIN, f"{ADDR}_{key}")
    assert found, key
    return found


async def call(hass, domain, service, **data):
    await hass.services.async_call(domain, service, data, blocking=True)
    await hass.async_block_till_done()


async def advance(hass, freezer, **delta):
    freezer.tick(timedelta(**delta))
    async_fire_time_changed(hass)
    await hass.async_block_till_done()


async def program(hass, **kw):
    data = {"start": "09:00:00", "steps": [{"flow": 80, "minutes": 120}, {"flow": 30, "minutes": 60}]}
    await call(hass, DOMAIN, "set_program", entity_id=eid(hass, "sensor", "program"), **{**data, **kw})


async def test_setup_touches_nothing(hass, pump, link):
    assert link.sent == []
    assert hass.states.get(eid(hass, "sensor", "flow")).state == "40.0"
    assert hass.states.get(eid(hass, "switch", "program_enabled")).state == "off"
    assert hass.states.get(eid(hass, "sensor", "program")).state == "pump schedule"


async def test_program_drives_and_hands_back(hass, pump, link, freezer):
    await program(hass)
    assert link.sent[-1] == mobius.timed_flow(80, 31 * 60)   # capped at 30 minutes
    count = len(link.sent)
    await advance(hass, freezer, minutes=2)
    assert len(link.sent) == count                           # nothing to resend yet
    await advance(hass, freezer, minutes=20)
    assert len(link.sent) == count + 1                       # refreshed before expiry
    await advance(hass, freezer, minutes=39)                 # 11:01, second step
    assert link.sent[-1] == mobius.timed_flow(30, 31 * 60)
    await advance(hass, freezer, minutes=61)                 # past the end
    assert link.sent[-1] == mobius.RESUME
    assert hass.states.get(eid(hass, "sensor", "program")).state == "pump schedule"


async def test_feed_holds_then_returns_to_program(hass, pump, link, freezer):
    await program(hass)
    await call(hass, "button", "press", entity_id=eid(hass, "button", "feed"))
    assert link.sent[-1] == mobius.FEED
    assert hass.states.get(eid(hass, "sensor", "program")).state == "feed"
    await advance(hass, freezer, minutes=11)
    assert len(link.sent[-1]) > 40 and link.flow == 80


async def test_off_resumes_and_switch_hands_back(hass, pump, link, freezer):
    await call(hass, "button", "press", entity_id=eid(hass, "button", "off"))
    assert link.sent[-1] == mobius.OFF
    await advance(hass, freezer, minutes=31)
    assert link.sent[-1] == mobius.RESUME
    await program(hass)
    await call(hass, "switch", "turn_off", entity_id=eid(hass, "switch", "program_enabled"))
    assert link.sent[-1] == mobius.RESUME


async def test_unreachable_pump(hass, pump, link, freezer):
    link.down = True
    with pytest.raises(HomeAssistantError):
        await call(hass, "button", "press", entity_id=eid(hass, "button", "feed"))
    await advance(hass, freezer, seconds=61)
    await advance(hass, freezer, seconds=61)
    assert hass.states.get(eid(hass, "binary_sensor", "connection")).state == "off"
    assert hass.states.get(eid(hass, "sensor", "flow")).state == "unavailable"


async def test_light_services_refuse_a_pump(hass, pump):
    with pytest.raises(HomeAssistantError):
        await call(hass, DOMAIN, "sync_clock", entity_id=eid(hass, "sensor", "program"))


async def test_bluetooth_discovery_flow(hass):
    from types import SimpleNamespace

    async def info(self):
        return {"model": "Nero 5", "firmware": "2.3.15", "serial": "X1"}

    with patch("custom_components.aqua_illumination.pump_ble.PumpLink.device_info", info), \
            patch("custom_components.aqua_illumination.async_setup_entry", return_value=True):
        result = await hass.config_entries.flow.async_init(
            DOMAIN, context={"source": "bluetooth"}, data=SimpleNamespace(address=ADDR, name="MOBIUS"))
        assert result["step_id"] == "pump_confirm"
        result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] == "create_entry" and result["data"]["type"] == "pump"
