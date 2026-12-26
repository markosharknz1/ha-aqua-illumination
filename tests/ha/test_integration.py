"""The integration running inside real Home Assistant."""
from datetime import timedelta
from unittest.mock import patch

from homeassistant.config_entries import ConfigEntryState
from homeassistant.helpers import entity_registry as er
from pytest_homeassistant_custom_component.common import async_fire_time_changed

from custom_components.aqua_illumination.const import DOMAIN

from .conftest import CH, SERIAL


def eid(hass, domain, key):
    found = er.async_get(hass).async_get_entity_id(domain, DOMAIN, f"{SERIAL}_{key}")
    assert found, f"no {domain} {key}"
    return found


def state(hass, domain, key):
    return hass.states.get(eid(hass, domain, key)).state


async def call(hass, domain, service, **data):
    await hass.services.async_call(domain, service, data, blocking=True)
    await hass.async_block_till_done()


async def tick(hass, freezer, seconds):
    freezer.tick(timedelta(seconds=seconds))
    async_fire_time_changed(hass)
    await hass.async_block_till_done(wait_background_tasks=True)


async def test_loads_and_creates_entities(hass, setup):
    entry = await setup()
    assert entry.state is ConfigEntryState.LOADED
    assert state(hass, "switch", "schedule_enabled") == "on"
    assert state(hass, "binary_sensor", "connection") == "on"
    assert state(hass, "binary_sensor", "overheating") == "off"
    assert state(hass, "button", "lightning_storm")
    assert entry.data["identity"]["serial_number"] == SERIAL


async def test_loads_while_unreachable_then_recovers(hass, setup, light, freezer):
    entry = await setup()
    await hass.config_entries.async_unload(entry.entry_id)
    light.down = True
    await setup(entry=entry)
    assert entry.state is ConfigEntryState.LOADED          # not stuck retrying
    assert state(hass, "binary_sensor", "connection") == "off"
    assert state(hass, "switch", "schedule_enabled") == "unavailable"
    assert state(hass, "number", "ch_blue") == "unavailable"
    light.down = False
    await tick(hass, freezer, 31)
    assert state(hass, "binary_sensor", "connection") == "on"
    assert state(hass, "switch", "schedule_enabled") == "on"


async def test_never_seen_light_still_retries(hass, setup, light):
    light.down = True
    entry = await setup()
    assert entry.state is ConfigEntryState.SETUP_RETRY


async def test_overheat_alert_with_hysteresis(hass, setup, light, freezer):
    await setup(options={"temp_alert": 50})
    events = []
    hass.bus.async_listen(f"{DOMAIN}_overheat", events.append)
    light.temp = 51
    await tick(hass, freezer, 31)
    assert state(hass, "binary_sensor", "overheating") == "on" and len(events) == 1
    light.temp = 48                      # inside the hysteresis band: stays on
    await tick(hass, freezer, 31)
    assert state(hass, "binary_sensor", "overheating") == "on"
    light.temp = 40
    await tick(hass, freezer, 31)
    assert state(hass, "binary_sensor", "overheating") == "off"


async def test_acclimation_scales_and_restores(hass, setup, light, freezer):
    await setup()
    sw = eid(hass, "switch", "acclimation")
    await call(hass, DOMAIN, "set_acclimation", entity_id=sw, enable=True, start_percent=50, days=10)

    def peak():
        return max(p["intensity"] for p in light.schedule_["ramps"][0]["points"])

    assert peak() == 300 and state(hass, "switch", "acclimation") == "on"
    await tick(hass, freezer, 5 * 86400)
    async_fire_time_changed(hass, fire_all=True)
    await hass.async_block_till_done()
    assert 300 < peak() < 600
    await call(hass, "switch", "turn_off", entity_id=sw)
    assert peak() == 600


async def test_scenes_hold_and_restore(hass, setup, light):
    await setup()
    m = eid(hass, "switch", "maintenance_light")
    await call(hass, "switch", "turn_on", entity_id=m)
    assert set(light.colors_.values()) == {1000} and light.enabled is False
    assert state(hass, "switch", "maintenance_light") == "on"
    await call(hass, "switch", "turn_off", entity_id=m)
    assert set(light.colors_.values()) == {0} and light.enabled is True
    await call(hass, "switch", "turn_on", entity_id=eid(hass, "switch", "viewing_light"))
    assert light.colors_["cool_white"] == 700
    await call(hass, "switch", "turn_off", entity_id=eid(hass, "switch", "viewing_light"))
    assert light.enabled is True


async def test_all_lights_off_then_on(hass, setup, light):
    await setup()
    light.colors_ = {c: 200 for c in CH}
    sw = eid(hass, "switch", "all_lights")
    await call(hass, "switch", "turn_off", entity_id=sw)
    assert set(light.colors_.values()) == {0}
    await call(hass, "switch", "turn_on", entity_id=sw)
    assert light.enabled is True


async def test_storm_flashes_then_restores(hass, setup, light):
    await setup()
    real_sleep = __import__("asyncio").sleep

    async def no_wait(_):
        await real_sleep(0)

    with patch("custom_components.aqua_illumination.coordinator.asyncio.sleep", no_wait):
        await call(hass, "button", "press", entity_id=eid(hass, "button", "lightning_storm"))
        for _ in range(500):
            await real_sleep(0)
        await hass.async_block_till_done(wait_background_tasks=True)
    assert any(w["cool_white"] >= 700 for w in light.colour_writes)
    assert set(light.colour_writes[-1].values()) == {0} and light.enabled is True


async def test_night_light_and_presets_through_services(hass, setup, light):
    await setup()
    sensor = eid(hass, "sensor", "schedule_data")
    await call(hass, DOMAIN, "set_night_light", entity_id=sensor, enable=True, level=5,
               start="20:00:00", end="07:00:00", channels=["blue"])
    blue = next(r for r in light.schedule_["ramps"] if r["color"] == "blue")
    assert any(p["intensity"] == 50 for p in blue["points"])
    await call(hass, DOMAIN, "set_night_light", entity_id=sensor, enable=False)
    await call(hass, DOMAIN, "apply_preset", entity_id=sensor, preset="Coral growth")
    assert state(hass, "select", "preset") == "Coral growth"


async def test_diagnostics_redact(hass, setup):
    from custom_components.aqua_illumination.diagnostics import async_get_config_entry_diagnostics

    entry = await setup()
    text = str(await async_get_config_entry_diagnostics(hass, entry))
    assert SERIAL not in text
