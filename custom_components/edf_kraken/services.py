"""Actions other integrations and automations can call."""

from __future__ import annotations

from datetime import datetime, time, timedelta

import voluptuous as vol
from homeassistant.core import (
    HomeAssistant,
    ServiceCall,
    ServiceResponse,
    SupportsResponse,
    callback,
)
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util

from .api import EdfClient, EdfError
from .const import DOMAIN, UK_TZ
from .models import MeterPoint, Rate, Tariff, merge_rates, parse_rates

SERVICE_GET_RATES = "get_rates"

GET_RATES_SCHEMA = vol.Schema(
    {
        vol.Required("entity_id"): cv.entity_id,
        vol.Required("start"): cv.datetime,
        vol.Required("end"): cv.datetime,
    }
)


@callback
def async_register(hass: HomeAssistant) -> None:
    hass.services.async_register(
        DOMAIN, SERVICE_GET_RATES, _get_rates, GET_RATES_SCHEMA, supports_response=SupportsResponse.ONLY
    )


async def _get_rates(call: ServiceCall) -> ServiceResponse:
    """Unit rates on the account's own tariffs, past ones included, in GBP/kWh."""
    hass = call.hass
    client, point = _meter(hass, call.data["entity_id"])
    start, end = (
        value if value.tzinfo else value.replace(tzinfo=dt_util.get_default_time_zone())
        for value in (call.data["start"], call.data["end"])
    )
    if start >= end:
        raise ServiceValidationError("start must be before end")
    # Whole UK days, so each day's cheapest price is known.
    first = _midnight(start)
    last = _midnight(end) + timedelta(days=1)
    result = []
    try:
        for agreement in point.agreements:
            valid_from = max(agreement.valid_from, first)
            valid_to = min(agreement.valid_to or last, last)
            if not agreement.tariff or not agreement.tariff.product_code or valid_from >= valid_to:
                continue
            rates = await _tariff_rates(client, agreement.tariff, valid_from, valid_to)
            for rate in rates:
                rate_start, rate_end = max(rate.start, start), min(rate.end or end, end)
                if rate_start >= rate_end:
                    continue
                result.append(
                    {
                        "start": rate_start.astimezone(dt_util.UTC).isoformat(),
                        "end": rate_end.astimezone(dt_util.UTC).isoformat(),
                        "price": round(rate.value / 100, 7),
                        "off_peak": _off_peak(rates, rate_start),
                    }
                )
    except EdfError as err:
        raise HomeAssistantError(f"Couldn't get rates from EDF: {err}") from err
    return {"currency": "GBP", "rates": result}


def _meter(hass: HomeAssistant, entity_id: str) -> tuple[EdfClient, MeterPoint]:
    registered = er.async_get(hass).async_get(entity_id)
    if registered and registered.platform == DOMAIN:
        for entry in hass.config_entries.async_loaded_entries(DOMAIN):
            if entry.entry_id != registered.config_entry_id:
                continue
            account = entry.runtime_data.account
            for point in account.data.meter_points:
                if registered.unique_id.startswith(f"{account.account_number}_electricity_{point.mpan}_"):
                    return entry.runtime_data.client, point
    raise ServiceValidationError(f"{entity_id} isn't a sensor of an EDF meter that is set up and loaded")


async def _tariff_rates(client: EdfClient, tariff: Tariff, start: datetime, end: datetime) -> list[Rate]:
    """One tariff's prices between start and end, in order and clipped to them."""
    rows = await client.async_get_unit_rates(tariff.product_code, tariff.tariff_code, start, end)
    return merge_rates(
        [
            Rate(max(r.start, start), min(r.end or end, end), r.value)
            for r in parse_rates(rows)
            if r.start < end and (r.end is None or r.end > start)
        ]
    )


def _midnight(moment: datetime) -> datetime:
    return datetime.combine(moment.astimezone(UK_TZ).date(), time(), tzinfo=UK_TZ)


def _off_peak(rates: list[Rate], moment: datetime) -> bool | None:
    """Whether this is the day's cheapest price, or None if the day has one price.

    Judged day by day, so a price change between days isn't taken for a band.
    """
    day = _midnight(moment)
    day_end = datetime.combine(day.date() + timedelta(days=1), time(), tzinfo=UK_TZ)
    todays = [r for r in rates if r.start < day_end and r.end > day]
    values = {r.value for r in todays}
    if len(values) < 2:
        return None
    current = next((r for r in todays if r.start <= moment < r.end), None)
    return current.value == min(values) if current else None
