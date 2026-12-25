"""Set the integration up against a mocked client and check the entities."""

from datetime import timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from homeassistant.components.recorder.statistics import statistics_during_period
from homeassistant.config_entries import ConfigEntryState, ConfigSubentryData
from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.components.recorder.common import async_wait_recording_done

from custom_components.edf_kraken.api import EdfApiError, EdfAuthError
from custom_components.edf_kraken.const import (
    AUTH_API_KEY,
    CONF_ACCOUNT_NUMBER,
    CONF_API_KEY,
    CONF_AUTH_METHOD,
    DOMAIN,
)

from .fixtures import ACCOUNT_NUMBER, MPAN, account_response, consumption, standing_charges, unit_rates

CLIENT = "custom_components.edf_kraken.api.EdfClient"


@pytest.fixture
def entry(hass):
    entry = MockConfigEntry(
        domain=DOMAIN,
        unique_id=ACCOUNT_NUMBER,
        data={CONF_AUTH_METHOD: AUTH_API_KEY, CONF_API_KEY: "sk_live_test", CONF_ACCOUNT_NUMBER: ACCOUNT_NUMBER},
    )
    entry.add_to_hass(hass)
    return entry


@pytest.fixture
def mock_client():
    async def get_consumption(mpan, serial, period_from, period_to=None):
        # Data runs up to midnight UTC today, like the real feed's lag.
        end = dt_util.utcnow().replace(hour=0, minute=0, second=0, microsecond=0)
        return consumption(period_from, end)

    with (
        patch(f"{CLIENT}.async_get_account", AsyncMock(return_value=account_response())),
        patch(f"{CLIENT}.async_get_unit_rates", AsyncMock(side_effect=lambda p, t, f, e: unit_rates(f, e))),
        patch(f"{CLIENT}.async_get_standing_charges", AsyncMock(return_value=standing_charges())),
        patch(f"{CLIENT}.async_get_consumption", AsyncMock(side_effect=get_consumption)) as cons,
        patch(
            f"{CLIENT}.async_get_telemetry",
            AsyncMock(return_value={"readAt": "2026-10-24T11:00:00+00:00", "consumption": "1234567", "demand": "450"}),
        ) as tel,
    ):
        yield {"consumption": cons, "telemetry": tel}


async def test_setup_creates_entities(hass: HomeAssistant, freezer, entry, mock_client):
    freezer.move_to("2026-10-24T11:10:00+00:00")  # 12:10 BST, peak rate
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert entry.state is ConfigEntryState.LOADED

    def state(key, platform="sensor"):
        from homeassistant.helpers import entity_registry as er

        entity_id = er.async_get(hass).async_get_entity_id(platform, DOMAIN, key)
        assert entity_id, key
        return hass.states.get(entity_id)

    prefix = f"{ACCOUNT_NUMBER}_electricity_{MPAN}"
    assert float(state(f"{ACCOUNT_NUMBER}_balance").state) == 123.45
    assert state(f"{prefix}_tariff").state == "Go Electric 12m v3"
    assert float(state(f"{prefix}_current_rate").state) == pytest.approx(0.37207)
    assert float(state(f"{prefix}_next_rate").state) == pytest.approx(0.0666)
    assert state(f"{prefix}_next_rate_change").state == "2026-10-24T22:00:00+00:00"
    assert float(state(f"{prefix}_standing_charge").state) == pytest.approx(0.4807)
    assert state(f"{prefix}_off_peak", "binary_sensor").state == "off"
    assert float(state(f"{prefix}_demand").state) == 450
    assert float(state(f"{prefix}_meter_total").state) == pytest.approx(1234.567)

    # Yesterday (23 Oct, BST): 48 half hours of 0.25 kWh, 14 of them off-peak.
    assert float(state(f"{prefix}_previous_day_consumption").state) == pytest.approx(12.0)
    expected = (14 * 0.25 * 6.66 + 34 * 0.25 * 37.207) / 100 + 0.4807
    assert float(state(f"{prefix}_previous_day_cost").state) == pytest.approx(expected, abs=0.01)
    assert float(state(f"{prefix}_previous_day_off_peak_consumption").state) == pytest.approx(14 * 0.25)
    assert float(state(f"{prefix}_previous_day_peak_consumption").state) == pytest.approx(34 * 0.25)
    assert float(state(f"{prefix}_previous_day_off_peak_cost").state) == pytest.approx(14 * 0.25 * 6.66 / 100, abs=0.01)
    assert float(state(f"{prefix}_previous_day_peak_cost").state) == pytest.approx(34 * 0.25 * 37.207 / 100, abs=0.01)

    # Off-peak flips on at 23:00 local.
    freezer.move_to("2026-10-24T22:00:00+00:00")
    from pytest_homeassistant_custom_component.common import async_fire_time_changed

    async_fire_time_changed(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert state(f"{prefix}_off_peak", "binary_sensor").state == "on"
    assert float(state(f"{prefix}_current_rate").state) == pytest.approx(0.0666)

    # Hourly statistics were imported for the Energy dashboard.
    await async_wait_recording_done(hass)
    stat_id = f"{DOMAIN}:electricity_{MPAN}_consumption_energy"
    stats = await hass.async_add_executor_job(
        statistics_during_period, hass, dt_util.utcnow() - timedelta(days=40), None, {stat_id}, "hour", None, {"sum"}
    )
    rows = stats[stat_id]
    # 30 days back from midnight UK time (23:00Z) up to the feed's end at 00:00Z.
    assert len(rows) == 30 * 24 + 1
    assert rows[-1]["sum"] == pytest.approx(len(rows) * 0.5)
    band_ids = {f"{DOMAIN}:electricity_{MPAN}_consumption_{b}_energy" for b in ("peak", "off_peak")}
    band_stats = await hass.async_add_executor_job(
        statistics_during_period, hass, dt_util.utcnow() - timedelta(days=40), None, band_ids, "hour", None, {"sum"}
    )
    # Peak and off-peak add up to the total; off-peak is 7 of every 24 hours.
    peak, off_peak = (band_stats[i][-1]["sum"] for i in sorted(band_ids, reverse=True))
    assert peak + off_peak == pytest.approx(rows[-1]["sum"])
    assert off_peak == pytest.approx(30 * 7 * 0.5, abs=1.0)


async def test_statistics_import_is_incremental(hass, freezer, entry, mock_client):
    freezer.move_to("2026-10-24T11:10:00+00:00")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    await async_wait_recording_done(hass)
    first_from = mock_client["consumption"].call_args.args[2]

    coordinator = entry.runtime_data.consumption
    await coordinator.async_refresh()
    await hass.async_block_till_done(wait_background_tasks=True)
    second_from = mock_client["consumption"].call_args.args[2]
    # Second run only reaches back for the summary window, not the 30-day backfill.
    assert first_from < second_from
    assert dt_util.utcnow() - second_from <= timedelta(days=5)


async def test_no_telemetry_entities_without_display(hass, freezer, entry, mock_client):
    mock_client["telemetry"].side_effect = EdfApiError("KT-GB-4039", "Unable to query smart meter telemetry data.")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert entry.runtime_data.telemetry == {}
    assert not [s for s in hass.states.async_entity_ids("sensor") if s.endswith("_demand")]


async def test_auth_failure_starts_reauth(hass, entry):
    with patch(f"{CLIENT}.async_get_account", AsyncMock(side_effect=EdfAuthError("KT-CT-1139"))):
        await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done(wait_background_tasks=True)
    assert entry.state is ConfigEntryState.SETUP_ERROR
    assert any(f["context"]["source"] == "reauth" for f in hass.config_entries.flow.async_progress())



async def test_last_full_day_uses_lagged_data(hass, freezer, entry, mock_client):
    """Real data lags ~1.5 days; the summary should use the newest complete day."""
    freezer.move_to("2026-10-24T11:10:00+00:00")
    now = dt_util.utcnow()
    end = now.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=1, hours=1)  # 22 Oct 23:00Z
    mock_client["consumption"].side_effect = lambda mpan, serial, f, t=None: consumption(f, end)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    summary = entry.runtime_data.consumption.data[MPAN]
    assert summary.previous_day.date().isoformat() == "2026-10-22"
    assert summary.previous_day_kwh == pytest.approx(12.0)


async def test_upgrade_removes_tracked_devices_and_keeps_meter_statistics(hass, hass_storage, freezer, mock_client):
    freezer.move_to("2026-10-24T11:10:00+00:00")
    entry = MockConfigEntry(
        domain=DOMAIN,
        unique_id=ACCOUNT_NUMBER,
        version=1,
        minor_version=1,
        data={CONF_AUTH_METHOD: AUTH_API_KEY, CONF_API_KEY: "k", CONF_ACCOUNT_NUMBER: ACCOUNT_NUMBER},
        subentries_data=[
            ConfigSubentryData(
                data={"name": "Spa", "source_entity": "sensor.spa", "mpan": MPAN},
                subentry_type="tracked_device",
                title="Spa",
                unique_id=None,
                subentry_id="spa",
            )
        ],
    )
    entry.add_to_hass(hass)
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=entry.entry_id, config_subentry_id="spa", identifiers={(DOMAIN, "tracked_spa")}
    )
    er.async_get(hass).async_get_or_create(
        "sensor", DOMAIN, "tracked_spa_current_cost",
        config_entry=entry, config_subentry_id="spa", device_id=device.id,
    )
    for key, data in (
        (f"{DOMAIN}.tracker.spa", {"peak_kwh": 1.0}),
        (f"{DOMAIN}.circuits.{entry.entry_id}", {"_version": 2, MPAN: {"layout": "x", "series": ["spa"]}}),
    ):
        hass_storage[key] = {"version": 1, "minor_version": 1, "key": key, "data": data}

    with patch("homeassistant.components.recorder.Recorder.async_clear_statistics") as clear:
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done(wait_background_tasks=True)

    assert entry.state is ConfigEntryState.LOADED
    assert entry.minor_version == 2
    assert not entry.subentries
    assert dr.async_get(hass).async_get(device.id) is None
    assert er.async_get(hass).async_get_entity_id("sensor", DOMAIN, "tracked_spa_current_cost") is None
    assert f"{DOMAIN}.tracker.spa" not in hass_storage
    clear.assert_not_called()


async def test_usage_websocket_is_meter_only(hass, freezer, entry, mock_client):
    from custom_components.edf_kraken.websocket import ws_usage

    freezer.move_to("2026-10-24T11:10:00+00:00")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    await async_wait_recording_done(hass)
    connection = MagicMock()
    ws_usage(hass, connection, {"id": 1, "type": f"{DOMAIN}/usage"})
    await hass.async_block_till_done(wait_background_tasks=True)
    assert connection.send_result.call_args[0][1] == {
        "meters": [
            {
                "mpan": MPAN,
                "id": f"{DOMAIN}:electricity_{MPAN}_consumption".lower(),
                "settled_to": "2026-10-24T00:00:00+00:00",
                "arrived": None,
                "checked": "2026-10-24T11:10:00+00:00",
                "ok": True,
            }
        ]
    }


async def test_get_rates_returns_past_rates_with_bands(hass, freezer, entry, mock_client):
    freezer.move_to("2026-10-24T11:10:00+00:00")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    entity_id = er.async_get(hass).async_get_entity_id(
        "sensor", DOMAIN, f"{ACCOUNT_NUMBER}_electricity_{MPAN}_current_rate"
    )

    async def get(start, end):
        return await hass.services.async_call(
            DOMAIN, "get_rates", {"entity_id": entity_id, "start": start, "end": end},
            blocking=True, return_response=True,
        )

    result = await get("2026-10-01T10:00:00+00:00", "2026-10-02T10:00:00+00:00")
    assert result["currency"] == "GBP"
    assert [(r["start"][:16], r["price"], r["off_peak"]) for r in result["rates"]] == [
        ("2026-10-01T10:00", 0.37207, False),
        ("2026-10-01T22:00", 0.0666, True),
        ("2026-10-02T05:00", 0.37207, False),
    ]
    assert result["rates"][-1]["end"] == "2026-10-02T10:00:00+00:00"
    # Nothing before the supply started.
    assert (await get("2026-09-19T10:00:00+00:00", "2026-09-20T10:00:00+00:00"))["rates"][0]["start"] == (
        "2026-09-19T23:00:00+00:00"
    )


def test_price_change_between_days_is_not_a_band():
    from datetime import datetime

    from custom_components.edf_kraken.const import UK_TZ
    from custom_components.edf_kraken.models import Rate
    from custom_components.edf_kraken.services import _off_peak

    change, end = datetime(2026, 10, 1, tzinfo=UK_TZ), datetime(2026, 11, 1, tzinfo=UK_TZ)
    rates = [Rate(datetime(2026, 9, 1, tzinfo=UK_TZ), change, 24.0), Rate(change, end, 26.0)]
    assert [_off_peak(rates, r.start) for r in rates] == [None, None]


async def test_remembers_when_new_data_arrived(hass, hass_storage, freezer, entry, mock_client):
    freezer.move_to("2026-10-24T11:10:00+00:00")
    end = dt_util.utcnow().replace(hour=0, minute=0)
    mock_client["consumption"].side_effect = lambda mpan, serial, f, t=None: consumption(f, end)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    source = entry.runtime_data.consumption
    # What was there on the first look could be days old.
    assert await source.async_arrived(MPAN) is None

    freezer.move_to("2026-10-24T11:40:00+00:00")
    await source.async_refresh()
    assert await source.async_arrived(MPAN) is None

    end += timedelta(hours=6)
    freezer.move_to("2026-10-24T12:10:00+00:00")
    await source.async_refresh()
    arrived = dt_util.utcnow()
    assert await source.async_arrived(MPAN) == arrived

    # Nothing new, then a failure: neither moves it, and a restart keeps it.
    freezer.move_to("2026-10-24T12:40:00+00:00")
    await source.async_refresh()
    checked = source.last_checked
    assert checked == dt_util.utcnow()
    mock_client["consumption"].side_effect = EdfApiError("KT-CT-1", "Down")
    freezer.move_to("2026-10-24T13:10:00+00:00")
    await source.async_refresh()
    assert not source.last_update_success
    assert (await source.async_arrived(MPAN), source.last_checked) == (arrived, checked)
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert entry.runtime_data.consumption is not source
    assert await entry.runtime_data.consumption.async_arrived(MPAN) == arrived
