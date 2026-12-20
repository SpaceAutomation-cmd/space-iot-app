"""Live polling against the virtual PLC over real Modbus TCP (pymodbus client <-> mock server)."""
from __future__ import annotations

import asyncio

from scada_gateway.gateway import build_batches
from scada_gateway.modbus_map import ModbusTable, tag_id
from scada_gateway.poller import PlcPoller
from scada_gateway.profile import PlcProfile, TagPoint

DID = "64b7f0c2a1b2c3d4e5f60719"


def pump_house_profile(port: int, holding: bool = False, extra: tuple[TagPoint, ...] = ()) -> PlcProfile:
    ai = ModbusTable.HOLDING_REGISTER if holding else ModbusTable.INPUT_REGISTER
    pts = ([TagPoint(tag_id(DID, "di", a), ModbusTable.DISCRETE_INPUT, a) for a in range(10)]
           + [TagPoint(tag_id(DID, "do", a), ModbusTable.COIL, a) for a in range(5)]
           + [TagPoint(tag_id(DID, "ai", a), ai, a) for a in range(6)])
    return PlcProfile(id=DID, name="PH-01 PLC-1", host="127.0.0.1", port=port, unit_id=1, points=tuple(pts) + extra)


def values(result) -> dict:
    return {r["tagId"]: r.get("raw", r.get("error")) for r in result.readings}


async def test_polls_all_21_pump_house_tags_read_only(mock_plc):
    poller = PlcPoller(pump_house_profile(mock_plc.port), timeout_s=1)
    try:
        res = await poller.poll_once()
        assert res.ok and len(res.readings) == 21 and poller.online
        v = values(res)
        assert [v[tag_id(DID, "di", a)] for a in range(10)] == mock_plc.discrete_inputs[:10]
        assert [v[tag_id(DID, "do", a)] for a in range(5)] == mock_plc.coils[:5]
        assert [v[tag_id(DID, "ai", a)] for a in range(6)] == mock_plc.input_registers[:6]
        assert all(isinstance(v[tag_id(DID, "di", a)], bool) for a in range(10))
        assert len(poller.blocks) == 3                          # one request per table
        # the process moves on; the next poll follows it
        for _ in range(30):
            mock_plc.plant.step(1.0)
        mock_plc.refresh_image()
        v2 = values(await poller.poll_once())
        assert v2[tag_id(DID, "ai", 0)] == mock_plc.input_registers[0] != v[tag_id(DID, "ai", 0)]
        # only read function codes ever reached the PLC
        assert set(mock_plc.function_codes) == {1, 2, 4} and mock_plc.write_attempts == 0
    finally:
        poller.close()


async def test_holding_register_profile_uses_fc03(mock_plc):
    poller = PlcPoller(pump_house_profile(mock_plc.port, holding=True), timeout_s=1)
    try:
        res = await poller.poll_once()
        assert res.ok
        assert [values(res)[tag_id(DID, "ai", a)] for a in range(6)] == mock_plc.holding_registers[:6]
        assert 3 in mock_plc.function_codes and 4 not in mock_plc.function_codes
    finally:
        poller.close()


async def test_exception_response_marks_only_that_block(mock_plc):
    bad = TagPoint(tag_id(DID, "ai", 40), ModbusTable.INPUT_REGISTER, 40)   # outside the PLC image
    poller = PlcPoller(pump_house_profile(mock_plc.port, extra=(bad,)), timeout_s=1)
    try:
        res = await poller.poll_once()
        assert res.ok and poller.online                       # the link is fine
        errors = [r for r in res.readings if "error" in r]
        assert errors == [{"tagId": bad.tag_id, "error": "illegal_address"}]
        assert len(res.readings) == 22
    finally:
        poller.close()


async def test_disconnect_goes_bad_then_recovers_good(mock_plc):
    poller = PlcPoller(pump_house_profile(mock_plc.port), timeout_s=0.5, reconnect_min_s=0.05, reconnect_max_s=0.2)
    try:
        assert (await poller.poll_once()).ok
        await mock_plc.stop()                                  # PLC powered off: listener gone, sockets dropped
        down = await poller.poll_once()
        assert not down.ok and down.error and not poller.online
        batch = build_batches([down], "gw-test", 7)[0]
        assert batch["devices"] == [{"deviceId": DID, "commStatus": "comm_error"}] and batch["readings"] == []
        assert batch["simulation"] is False and batch["sequence"] == 7
        # still down: retries back off, never raise
        for _ in range(3):
            await asyncio.sleep(0.06)
            assert not (await poller.poll_once()).ok
        assert poller.failures >= 2 and poller.backoff_delay() <= 0.2 * 1.2
        await mock_plc.start(tick=False)                       # PLC back on the same address
        for _ in range(20):
            await asyncio.sleep(0.1)
            up = await poller.poll_once()
            if up.ok:
                break
        assert up.ok and len(up.readings) == 21 and poller.online and poller.failures == 0
        assert build_batches([up], "gw-test", 8)[0]["devices"] == [{"deviceId": DID, "commStatus": "ok"}]
    finally:
        poller.close()


async def test_unreachable_plc_backs_off_exponentially():
    import socket
    with socket.socket() as s:                                 # a port nobody listens on
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    clock = [0.0]
    poller = PlcPoller(pump_house_profile(port), timeout_s=0.3, reconnect_min_s=1, reconnect_max_s=8,
                       monotonic=lambda: clock[0], rand=lambda: 0.5)
    delays = []
    for _ in range(6):
        res = await poller.poll_once()
        assert not res.ok
        delays.append(round(poller.next_attempt - clock[0], 3))
        clock[0] = poller.next_attempt
    assert delays == [1.0, 2.0, 4.0, 8.0, 8.0, 8.0]
    # inside the backoff window no connection is attempted at all
    clock[0] = poller.next_attempt - 0.5
    before, window = poller.failures, poller.next_attempt
    assert not (await poller.poll_once()).ok
    assert (poller.failures, poller.next_attempt) == (before, window)
    poller.close()


async def test_disabled_plc_is_not_polled(mock_plc):
    from dataclasses import replace
    poller = PlcPoller(replace(pump_house_profile(mock_plc.port), enabled=False))
    res = await poller.poll_once()
    assert res.ok and res.readings == [] and sum(mock_plc.function_codes.values()) == 0
