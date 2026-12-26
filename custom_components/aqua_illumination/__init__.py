"""Aqua Illumination Prime lights for Home Assistant (local, cloud-free)."""
from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryNotReady
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import AquaIlluminationClient, AquaIlluminationError
from .const import (
    CONF_AUTO_CLOCK,
    CONF_ADDRESS,
    CONF_FEED_MINUTES,
    CONF_HOST,
    CONF_OFF_MINUTES,
    CONF_TYPE,
    DEFAULT_FEED_MINUTES,
    DEFAULT_OFF_MINUTES,
    TYPE_PUMP,
    CONF_IDENTITY,
    CONF_TEMP_ALERT,
    DEFAULT_TEMP_ALERT,
    CONF_POLL_INTERVAL,
    DEFAULT_AUTO_CLOCK,
    CONF_NIGHT_FEED_CHANNELS,
    CONF_NIGHT_FEED_LEVEL,
    DEFAULT_NIGHT_FEED_LEVEL,
    DEFAULT_POLL_INTERVAL,
    DOMAIN,
)
from .coordinator import AquaCoordinator

PLATFORMS = ["number", "switch", "sensor", "binary_sensor", "button", "time", "select"]

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def _async_register_frontend(hass: HomeAssistant) -> None:
    """Serve the card and register the services. Idempotent, and done before any light
    is contacted: a light that is briefly unreachable must not make the card vanish
    from every dashboard (it should show that light as offline instead)."""
    from .panel import async_register_card
    from .services import async_register_services

    async_register_services(hass)
    await async_register_card(hass)


PUMP_PLATFORMS = ["number", "switch", "sensor", "binary_sensor", "button"]


async def _async_setup_pump(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    from .pump import PumpCoordinator

    coordinator = PumpCoordinator(
        hass, entry.data[CONF_ADDRESS], {**entry.data, "name": entry.title},
        int(entry.options.get(CONF_FEED_MINUTES, DEFAULT_FEED_MINUTES)),
        int(entry.options.get(CONF_OFF_MINUTES, DEFAULT_OFF_MINUTES)))
    await coordinator.async_start()
    entry.async_on_unload(coordinator.async_shutdown)
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator
    entry.async_on_unload(entry.add_update_listener(_async_reload))
    await hass.config_entries.async_forward_entry_setups(entry, PUMP_PLATFORMS)
    return True


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    await _async_register_frontend(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    await _async_register_frontend(hass)
    if entry.data.get(CONF_TYPE) == TYPE_PUMP:
        return await _async_setup_pump(hass, entry)
    client = AquaIlluminationClient(async_get_clientsession(hass), entry.data[CONF_HOST])
    error = None
    try:
        identity = await client.identity()
    except AquaIlluminationError as err:
        # Unreachable: carry on with what we remember, and keep trying.
        error = str(err)
        identity = entry.data.get(CONF_IDENTITY) or (
            {"serial_number": entry.unique_id} if entry.unique_id else None)
        if identity is None:
            raise ConfigEntryNotReady(error) from err
    else:
        if entry.data.get(CONF_IDENTITY) != identity:
            hass.config_entries.async_update_entry(
                entry, data={**entry.data, CONF_IDENTITY: identity})

    coordinator = AquaCoordinator(
        hass, client, identity,
        entry.options.get(CONF_POLL_INTERVAL, DEFAULT_POLL_INTERVAL),
        entry.options.get(CONF_AUTO_CLOCK, DEFAULT_AUTO_CLOCK),
    )
    coordinator.night_feed_level = float(entry.options.get(CONF_NIGHT_FEED_LEVEL, DEFAULT_NIGHT_FEED_LEVEL))
    coordinator.night_feed_channels = list(entry.options.get(CONF_NIGHT_FEED_CHANNELS, []))
    coordinator.temp_limit = float(entry.options.get(CONF_TEMP_ALERT, DEFAULT_TEMP_ALERT))
    await coordinator.async_load_store()
    if error is None:
        await coordinator.async_refresh()
        if not coordinator.last_update_success:
            error = str(coordinator.last_exception)
    if error is not None and not coordinator.start_offline(error):
        raise ConfigEntryNotReady(error)
    await coordinator.async_load_extras()
    entry.async_on_unload(coordinator.async_shutdown)
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator

    entry.async_on_unload(entry.add_update_listener(_async_reload))
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    return True


async def _async_reload(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    platforms = PUMP_PLATFORMS if entry.data.get(CONF_TYPE) == TYPE_PUMP else PLATFORMS
    ok = await hass.config_entries.async_unload_platforms(entry, platforms)
    if ok:
        hass.data[DOMAIN].pop(entry.entry_id, None)
    return ok
