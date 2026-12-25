"""Websocket command the bundled card uses to find its meter."""

from __future__ import annotations

from typing import Any

import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback

from .const import DOMAIN
from .statistics import async_last_imported, statistic_id


@callback
def async_register(hass: HomeAssistant) -> None:
    websocket_api.async_register_command(hass, ws_usage)


def _prefix(stat_id: str) -> str:
    """Statistic id without its kind, e.g. edf_kraken:electricity_123_consumption; the card adds _peak_energy and so on."""
    return stat_id.removesuffix("_peak_energy")


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/usage"})
@websocket_api.async_response
async def ws_usage(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Every import meter, how far EDF's data for it reaches and when it last grew."""
    meters = []
    for entry in hass.config_entries.async_loaded_entries(DOMAIN):
        runtime = entry.runtime_data
        for point in runtime.account.data.meter_points:
            if point.is_export or not point.serial:
                continue
            # From the meter's statistics, so it's right even before the first update finishes.
            settled_to = await async_last_imported(hass, point)
            arrived, checked = await runtime.consumption.async_arrived(point.mpan), runtime.consumption.last_checked
            meters.append(
                {
                    "mpan": point.mpan,
                    "id": _prefix(statistic_id(point, "peak_energy")),
                    "settled_to": settled_to.isoformat() if settled_to else None,
                    "arrived": arrived.isoformat() if arrived else None,
                    "checked": checked.isoformat() if checked else None,
                    "ok": runtime.consumption.last_update_success,
                }
            )
    connection.send_result(msg["id"], {"meters": meters})
