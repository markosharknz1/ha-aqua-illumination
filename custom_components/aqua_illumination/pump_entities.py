"""Entities for a pump."""
from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.components.button import ButtonEntity
from homeassistant.components.number import NumberEntity
from homeassistant.components.sensor import SensorEntity, SensorStateClass
from homeassistant.components.switch import SwitchEntity
from homeassistant.const import EntityCategory, PERCENTAGE
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.device_registry import CONNECTION_BLUETOOTH, DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .pump import PumpCoordinator
from .pump_ble import PumpError


class PumpEntity(CoordinatorEntity[PumpCoordinator]):
    _attr_has_entity_name = True

    def __init__(self, coordinator: PumpCoordinator, key: str, name: str, icon: str) -> None:
        super().__init__(coordinator)
        self._attr_unique_id = f"{coordinator.address}_{key}"
        self._attr_name, self._attr_icon = name, icon
        info = coordinator.info
        self._attr_device_info = DeviceInfo(
            connections={(CONNECTION_BLUETOOTH, coordinator.address)},
            manufacturer="Aqua Illumination", model=info.get("model") or "Pump",
            sw_version=info.get("firmware"), serial_number=info.get("serial"),
            name=info.get("name") or f"AI Pump {coordinator.address[-5:].replace(':', '')}")

    async def _run(self, coro) -> None:
        try:
            await coro
        except (PumpError, ValueError) as err:
            raise HomeAssistantError(str(err)) from err


class FlowSensor(PumpEntity, SensorEntity):
    _attr_native_unit_of_measurement = PERCENTAGE
    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(self, c) -> None:
        super().__init__(c, "flow", "Flow", "mdi:waves")

    @property
    def native_value(self):
        return self.coordinator.data.get("flow")


class RpmSensor(PumpEntity, SensorEntity):
    _attr_native_unit_of_measurement = "rpm"
    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(self, c) -> None:
        super().__init__(c, "rpm", "Speed", "mdi:speedometer")

    @property
    def native_value(self):
        return self.coordinator.data.get("rpm")


class ProgramSensor(PumpEntity, SensorEntity):
    """What is driving the pump now, plus everything the card needs."""

    _unrecorded_attributes = frozenset({"program", "periods"})

    def __init__(self, c) -> None:
        super().__init__(c, "program", "Program", "mdi:chart-timeline")

    @property
    def available(self) -> bool:
        return True  # the program is editable even while the pump is out of reach

    @property
    def native_value(self):
        c = self.coordinator
        if c.hold:
            return c.hold["kind"]
        return "running" if c.enabled and c.current_period() else "pump schedule"

    @property
    def extra_state_attributes(self):
        c = self.coordinator
        period = c.current_period() if c.enabled else None
        return {
            "program": c.program, "periods": c.periods, "enabled": c.enabled,
            "hold": c.hold, "target_flow": period[0] if period else None,
            "online": c.last_update_success, "flow": c.data.get("flow"),
            "rpm": c.data.get("rpm"), "last_command_ok": c.last_command_ok,
        }


class PumpConnection(PumpEntity, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, c) -> None:
        super().__init__(c, "connection", "Connection", "mdi:bluetooth")

    @property
    def available(self) -> bool:
        return True

    @property
    def is_on(self) -> bool:
        return self.coordinator.last_update_success


class ProgramSwitch(PumpEntity, SwitchEntity):
    def __init__(self, c) -> None:
        super().__init__(c, "program_enabled", "Schedule", "mdi:calendar-clock")

    @property
    def available(self) -> bool:
        return True

    @property
    def is_on(self) -> bool:
        return self.coordinator.enabled

    async def async_turn_on(self, **kwargs) -> None:
        await self._run(self.coordinator.async_set_enabled(True))

    async def async_turn_off(self, **kwargs) -> None:
        await self._run(self.coordinator.async_set_enabled(False))


class FlowNumber(PumpEntity, NumberEntity):
    """Run at this flow for an hour, then back to the program."""

    _attr_native_min_value, _attr_native_max_value, _attr_native_step = 10, 100, 1
    _attr_native_unit_of_measurement = PERCENTAGE

    def __init__(self, c) -> None:
        super().__init__(c, "manual_flow", "Manual flow", "mdi:water-percent")

    @property
    def native_value(self):
        return self.coordinator.data.get("flow")

    async def async_set_native_value(self, value: float) -> None:
        await self._run(self.coordinator.async_hold("flow", flow=value))


class PumpButton(PumpEntity, ButtonEntity):
    def __init__(self, c, key: str, name: str, icon: str, action) -> None:
        super().__init__(c, key, name, icon)
        self._action = action

    async def async_press(self) -> None:
        await self._run(self._action(self.coordinator))


def entities(platform: str, c: PumpCoordinator) -> list:
    return {
        "sensor": lambda: [FlowSensor(c), RpmSensor(c), ProgramSensor(c)],
        "binary_sensor": lambda: [PumpConnection(c)],
        "switch": lambda: [ProgramSwitch(c)],
        "number": lambda: [FlowNumber(c)],
        "button": lambda: [
            PumpButton(c, "feed", "Feed", "mdi:fish", lambda p: p.async_hold("feed")),
            PumpButton(c, "off", "Off", "mdi:power", lambda p: p.async_hold("off")),
            PumpButton(c, "full", "Full flow", "mdi:waves-arrow-up",
                       lambda p: p.async_hold("flow", flow=100)),
            PumpButton(c, "resume", "Resume", "mdi:play", lambda p: p.async_resume()),
        ],
    }[platform]()
