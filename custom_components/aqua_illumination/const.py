"""Constants for the Aqua Illumination integration."""
DOMAIN = "aqua_illumination"

CONF_HOST = "host"
CONF_NAME = "name"
CONF_POLL_INTERVAL = "poll_interval"
CONF_AUTO_CLOCK = "auto_clock"
CONF_NIGHT_FEED_LEVEL = "night_feed_level"
CONF_TEMP_ALERT = "temp_alert"
CONF_TYPE = "type"
TYPE_PUMP = "pump"
CONF_ADDRESS = "address"
CONF_FEED_MINUTES = "feed_minutes"
CONF_OFF_MINUTES = "off_minutes"
DEFAULT_FEED_MINUTES = 10
DEFAULT_OFF_MINUTES = 30   # 0 = stay off until resumed
CONF_IDENTITY = "identity"
DEFAULT_TEMP_ALERT = 55  # degrees C at the heatsink
SCENE_MINUTES = 60      # maintenance / viewing light revert after this
CONF_NIGHT_FEED_CHANNELS = "night_feed_channels"
DEFAULT_NIGHT_FEED_LEVEL = 25  # percent

DEFAULT_POLL_INTERVAL = 30  # seconds
DEFAULT_AUTO_CLOCK = True
SCHEDULE_REFRESH_EVERY = 10  # polls between full schedule re-reads
OFFLINE_AFTER_FAILURES = 2   # consecutive failed polls before "offline"
CLOCK_DRIFT_SECONDS = 120    # re-sync the light's clock past this drift

CHANNEL_NAMES = {
    "deep_red": "Deep Red",
    "uv": "UV",
    "deep_blue": "Deep Blue",
    "violet": "Violet",
    "cool_white": "Cool White",
    "warm_white": "Warm White",
    "neutral_white": "Neutral White",
    "green": "Green",
    "blue": "Blue",
    "royal": "Royal",
    "red": "Red",
    "far_red": "Far Red",
}

SERVICE_SET_SCHEDULE = "set_schedule"
SERVICE_SYNC_CLOCK = "sync_clock"
SERVICE_SET_NIGHT_LIGHT = "set_night_light"


def channel_label(key: str) -> str:
    return CHANNEL_NAMES.get(key, key.replace("_", " ").title())
