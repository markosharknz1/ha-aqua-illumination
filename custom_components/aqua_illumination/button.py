"""Sync clock / refresh buttons."""
from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.const import EntityCategory
from homeassistant.exceptions import HomeAssistantError

from .const import CONF_TYPE, TYPE_PUMP, DOMAIN
from .entity import AquaEntity


async def async_setup_entry(hass, entry, async_add_entities):
    if entry.data.get(CONF_TYPE) == TYPE_PUMP:
        from .pump_entities import entities

        async_add_entities(entities("button", hass.data[DOMAIN][entry.entry_id]))
        return
    coord = hass.data[DOMAIN][entry.entry_id]
    async_add_entities([SyncClockButton(coord), RefreshButton(coord), StormButton(coord)])


class SyncClockButton(AquaEntity, ButtonEntity):
    _attr_name = "Sync clock"
    _attr_icon = "mdi:clock-check-outline"
    _attr_entity_category = EntityCategory.CONFIG

    def __init__(self, coordinator) -> None:
        super().__init__(coordinator, "sync_clock")

    async def async_press(self) -> None:
        await self.coordinator.async_sync_clock()
        await self.coordinator.async_request_refresh()


class RefreshButton(AquaEntity, ButtonEntity):
    _attr_name = "Refresh"
    _attr_icon = "mdi:refresh"
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator) -> None:
        super().__init__(coordinator, "refresh")

    async def async_press(self) -> None:
        self.coordinator._schedule = None
        await self.coordinator.async_request_refresh()


class StormButton(AquaEntity, ButtonEntity):
    """About 20 seconds of lightning, then back to what the light was doing."""

    _attr_name = "Lightning storm"
    _attr_icon = "mdi:weather-lightning"

    def __init__(self, coordinator) -> None:
        super().__init__(coordinator, "lightning_storm")

    async def async_press(self) -> None:
        try:
            self.coordinator.async_start_storm()
        except ValueError as err:
            raise HomeAssistantError(str(err)) from err
