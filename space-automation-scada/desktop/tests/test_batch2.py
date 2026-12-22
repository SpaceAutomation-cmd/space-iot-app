"""Phase 2A hardening, Batch 2 (P1-9): industrial Modbus data types (int16, uint32, int32, float32 in
all four word orders with a NaN / Infinity guard, bit extraction), two-register block planning, and
independent per-PLC polling (a slow or dead PLC never stalls a healthy one)."""
from __future__ import annotations

import asyncio
import struct
import time
from datetime import datetime, timezone

import httpx
import pytest

from scada_gateway.config import GatewaySettings
from scada_gateway.gateway import Gateway
from scada_gateway.mock_plc import TYPED_DEMO, MockPlc, encode_32bit
from scada_gateway.modbus_map import Block, ModbusTable, plan_blocks, plan_spans, tag_id
from scada_gateway.plant import PumpHousePlant
from scada_gateway.poller import PlcPoller, PollResult, decode_value
from scada_gateway.profile import GatewayProfile, PlcProfile, ProfileError, TagPoint, from_config, from_engine, make_point, to_config

DEV_A, DEV_B, PID = "a" * 24, "b" * 24, "c" * 24
GW_TOKEN = "sgw_" + "d" * 24 + "_" + "x" * 43
IR = ModbusTable.INPUT_REGISTER


def point(data_type="uint16", word_order="ABCD", bit_index=None, address=0) -> TagPoint:
    return TagPoint(tag_id(DEV_A, "ai", address), IR, address, data_type, word_order, bit_index)


# ─── decoding ────────────────────────────────────────────────────────────────

def test_int16_negative_values():
    assert decode_value([0xFF83], point("int16")) == (-125, None)
    assert decode_value([0x8000], point("int16")) == (-32768, None)
    assert decode_value([0x7FFF], point("int16")) == (32767, None)
    assert decode_value([0xFF83], point("uint16")) == (65411, None)       # same register, unsigned


def test_uint32_and_int32():
    assert decode_value([0x0001, 0xE240], point("uint32")) == (123456, None)
    assert decode_value([0xFFFF, 0xFFFF], point("uint32")) == (4_294_967_295, None)
    assert decode_value([0xFFFF, 0xFFFE], point("int32")) == (-2, None)
    assert decode_value([0xE240, 0x0001], point("uint32", "CDAB")) == (123456, None)
    assert decode_value([0x0100, 0x40E2], point("uint32", "BADC")) == (123456, None)
    assert decode_value([0x40E2, 0x0100], point("uint32", "DCBA")) == (123456, None)


@pytest.mark.parametrize("order,registers", [("ABCD", [0x4216, 0x0000]), ("CDAB", [0x0000, 0x4216]),
                                             ("BADC", [0x1642, 0x0000]), ("DCBA", [0x0000, 0x1642])])
def test_float32_all_word_orders(order, registers):
    assert struct.pack(">f", 37.5) == bytes([0x42, 0x16, 0x00, 0x00])
    assert decode_value(registers, point("float32", order)) == (37.5, None)
    assert encode_32bit(37.5, "float32", order) == tuple(registers)                # the mock PLC agrees
    pf = encode_32bit(0.92, "float32", order)
    assert decode_value(list(pf), point("float32", order)) == (0.92, None)          # float32 digits trimmed


@pytest.mark.parametrize("registers", [[0x7FC0, 0x0000], [0x7F80, 0x0000], [0xFF80, 0x0000]], ids=["nan", "inf", "-inf"])
def test_float32_nan_and_infinity_are_invalid_raw(registers):
    assert decode_value(registers, point("float32")) == (None, "invalid_raw")


def test_bit_extraction_and_short_registers():
    word = 0b1000_0000_0000_1001
    assert [decode_value([word], point("bit", bit_index=i))[0] for i in (0, 1, 3, 15)] == [1, 0, 1, 1]
    assert decode_value([0x4216], point("float32")) == (None, "read_error")         # one register for a 32-bit value


# ─── planning and profiles ───────────────────────────────────────────────────

def test_two_register_points_are_never_split():
    assert plan_spans(IR, [(0, 2), (2, 1), (8, 2)]) == [Block(IR, 0, 3), Block(IR, 8, 2)]
    assert plan_spans(IR, [(30, 2), (31, 1)]) == [Block(IR, 30, 2)]                   # overlap shares register 31
    blocks = plan_spans(IR, [(0, 1), (123, 1), (124, 2)], max_gap=200)
    assert blocks == [Block(IR, 0, 124), Block(IR, 124, 2)]                           # 125-register limit
    assert plan_blocks(IR, [0, 1, 2]) == [Block(IR, 0, 3)]                            # Phase 1C behaviour kept
    with pytest.raises(ValueError):
        plan_spans(IR, [(65535, 2)])


def test_profile_from_engine_and_local_config_carry_encodings():
    plcs = [{"id": DEV_A, "name": "MFM", "host": "10.0.0.5", "aiRegister": "holding"}]
    tags = [{"tagId": tag_id(DEV_A, "ai", 8), "deviceId": DEV_A, "encoding": {"dataType": "float32", "wordOrder": "CDAB", "bitIndex": None}},
            {"tagId": tag_id(DEV_A, "ai", 14), "deviceId": DEV_A, "encoding": {"dataType": "bit", "wordOrder": "ABCD", "bitIndex": 3}},
            {"tagId": tag_id(DEV_A, "ai", 0), "deviceId": DEV_A},                                  # pre-Batch 2 engine: uint16
            {"tagId": tag_id(DEV_A, "di", 0), "deviceId": DEV_A, "encoding": None}]
    profile = from_engine(PID, plcs, tags)
    pts = {p.tag_id: p for p in profile.plcs[0].points}
    assert (pts[tag_id(DEV_A, "ai", 8)].data_type, pts[tag_id(DEV_A, "ai", 8)].word_order, pts[tag_id(DEV_A, "ai", 8)].width) == ("float32", "CDAB", 2)
    assert pts[tag_id(DEV_A, "ai", 14)].bit_index == 3 and pts[tag_id(DEV_A, "ai", 0)].data_type == "uint16"
    assert profile.plcs[0].blocks() == [Block(ModbusTable.DISCRETE_INPUT, 0, 1), Block(ModbusTable.HOLDING_REGISTER, 0, 1),
                                        Block(ModbusTable.HOLDING_REGISTER, 8, 2), Block(ModbusTable.HOLDING_REGISTER, 14, 1)]
    again = from_config(to_config(profile))
    assert again.signature() == profile.signature()
    changed = from_engine(PID, plcs, [{**tags[0], "encoding": {"dataType": "float32", "wordOrder": "ABCD"}}, *tags[1:]])
    assert changed.signature() != profile.signature()                                # a new word order reinstalls the poller
    for bad in ({"dataType": "float64"}, {"dataType": "bit"}, {"dataType": "int32", "wordOrder": "XYZW"}):
        with pytest.raises(ProfileError):
            make_point(tag_id(DEV_A, "ai", 1), IR, 1, bad)


class Resp:
    def __init__(self, registers=None, bits=None):
        self.registers, self.bits = registers, bits

    def isError(self):
        return False


class FakeClient:
    def __init__(self, image):
        self.image, self.connected = image, True

    async def connect(self):
        return True

    async def read(self, table, start, count, unit_id):
        return Resp(registers=self.image[start:start + count])

    def close(self):
        pass


async def test_poller_decodes_typed_points_from_one_block():
    image = [0] * 16
    image[6] = 0xFF83                                         # int16 -125
    image[8], image[9] = encode_32bit(37.5, "float32", "ABCD")
    image[10], image[11] = encode_32bit(0.92, "float32", "CDAB")
    image[12], image[13] = 0x7FC0, 0x0000                     # float32 NaN
    image[14] = 0b1001
    pts = (point("int16", address=6), point("float32", address=8), point("float32", "CDAB", address=10),
           point("float32", address=12), point("bit", bit_index=3, address=14))
    plc = PlcProfile(id=DEV_A, name="MFM", host="10.0.0.5", points=pts)
    poller = PlcPoller(plc, client_factory=lambda h, p, t: FakeClient(image))
    assert poller.blocks == [Block(IR, 6, 1), Block(IR, 8, 7)]
    res = await poller.poll_once()
    got = {r["tagId"].rsplit(":", 1)[1]: r.get("raw", r.get("error")) for r in res.readings}
    assert got == {"6": -125, "8": 37.5, "10": 0.92, "12": "invalid_raw", "14": 1}


# ─── independent per-PLC scheduling ──────────────────────────────────────────

class FakeEngine:
    def __init__(self):
        self.batches: list[dict] = []

    async def push(self, project_id, body):
        self.batches.append(body)
        return {"accepted": len(body["readings"])}

    async def aclose(self):
        pass


def two_plcs() -> tuple[Gateway, FakeEngine]:
    engine = FakeEngine()
    s = GatewaySettings(engine_url="http://127.0.0.1:1", project_id=PID, token=GW_TOKEN, gateway_id="gw-test",
                        poll_interval_ms=100, reconnect_min_s=0.05, reconnect_max_s=0.4, profile_refresh_s=0)
    gw = Gateway(s, engine=engine)
    plcs = tuple(PlcProfile(id=d, name=f"PLC-{d[0]}", host="10.0.0.1", points=(TagPoint(tag_id(d, "di", 0), ModbusTable.DISCRETE_INPUT, 0),))
                 for d in (DEV_A, DEV_B))
    gw._install(GatewayProfile(project_id=PID, plcs=plcs))
    return gw, engine


async def test_slow_plc_never_stalls_a_healthy_one():
    gw, engine = two_plcs()
    slow, fast = gw.pollers
    slow_calls = {"n": 0}

    async def hangs():                       # a dead PLC behind a long connect timeout
        slow_calls["n"] += 1
        await asyncio.sleep(30)

    async def answers():
        return PollResult(DEV_B, ok=True, polled_at=datetime.now(timezone.utc), readings=[{"tagId": tag_id(DEV_B, "di", 0), "raw": True}])

    slow.poll_once, fast.poll_once = hangs, answers
    stop = asyncio.Event()
    started = time.monotonic()
    runner = asyncio.create_task(gw.run(stop))
    await asyncio.sleep(1.0)                 # ≈ 6 push cycles of one interval + grace (150 ms)
    stop.set()
    stats = await asyncio.wait_for(runner, timeout=3)
    assert time.monotonic() - started < 3
    pushed = [b for b in engine.batches if b["readings"]]
    assert len(pushed) >= 4, len(pushed)                                  # every 150 ms at most despite the hung PLC
    assert all(d["deviceId"] == DEV_B for b in pushed for d in b["devices"])
    assert slow_calls["n"] == 1 and stats.late_plcs >= 4                  # still on its first poll
    assert not gw._tasks                                                  # poll tasks stopped with run()


async def test_failing_plc_is_reported_on_its_own_schedule():
    gw, engine = two_plcs()
    bad, good = gw.pollers

    async def boom():
        raise RuntimeError("driver bug")

    async def answers():
        return PollResult(DEV_B, ok=True, polled_at=datetime.now(timezone.utc), readings=[{"tagId": tag_id(DEV_B, "di", 0), "raw": False}])

    bad.poll_once, good.poll_once = boom, answers
    stats = await asyncio.wait_for(gw.run(max_cycles=4), timeout=5)
    assert stats.cycles == 4 and stats.poller_errors >= 4                # the bad PLC failed on every one of its polls
    status = [{d["deviceId"]: d["commStatus"] for d in b["devices"]} for b in engine.batches]
    assert status == [{DEV_A: "comm_error", DEV_B: "ok"}] * 4           # both PLCs in every cycle, none late
    assert stats.late_plcs == 0
    assert [[r["tagId"] for r in b["readings"]] for b in engine.batches] == [[tag_id(DEV_B, "di", 0)]] * 4


def test_ready_timeout_has_grace_beyond_one_interval():
    gw, _ = two_plcs()                                                   # 100 ms interval
    assert gw.ready_timeout_s() == pytest.approx(0.15)                  # min grace 50 ms covers Windows timer jitter
    gw.s.poll_interval_ms = 1000
    assert gw.ready_timeout_s() == pytest.approx(1.25)                  # 25 % of a longer interval


async def test_on_time_plc_is_never_reported_late_under_timer_jitter():
    """Regression: the poll loops and the push cycle share one period. A healthy PLC whose result arrives a
    timer tick after one interval must still be in that cycle's batch."""
    gw, engine = two_plcs()
    a, b = gw.pollers

    def jittery(dev, extra_s):
        async def poll():
            await asyncio.sleep(extra_s)                                 # result lands just past the interval boundary
            return PollResult(dev, ok=True, polled_at=datetime.now(timezone.utc), readings=[{"tagId": tag_id(dev, "di", 0), "raw": True}])
        return poll

    a.poll_once, b.poll_once = jittery(DEV_A, 0.0), jittery(DEV_B, 0.02)
    stats = await asyncio.wait_for(gw.run(max_cycles=5), timeout=5)
    assert stats.late_plcs == 0
    assert all({d["deviceId"] for d in batch["devices"]} == {DEV_A, DEV_B} for batch in engine.batches)


# ─── end to end: typed registers through the engine ─────────────────────────

P = "/api/v1/scada/projects"


async def test_typed_registers_end_to_end(engine):
    plc = MockPlc(PumpHousePlant(seed=3, faults=False), host="127.0.0.1", port=0, typed_demo=True)
    await plc.start(tick=False)
    try:
        uid = engine.add_user("engineer")
        token = engine.user_token(uid)
        h = {"Authorization": f"Bearer {token}"}
        async with httpx.AsyncClient(base_url=engine.url, headers=h, timeout=10) as c:
            pid = (await c.post(P, json={"name": "MCC energy meter"})).json()["id"]
            r = await c.post(f"{P}/{pid}/plc-devices", json={"name": "MFM-1", "tagPrefix": "MFM", "host": "10.0.0.5", "port": 502,
                                                            "ai": {"start": 6, "count": 9}})
            did = r.json()["id"]
            assert (await c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags")).status_code == 200
            enc = {TYPED_DEMO["temperature"]: {"dataType": "int16", "scaling": {"rawMin": -1000, "rawMax": 1000, "euMin": -100, "euMax": 100}},
                   TYPED_DEMO["active_power_kw"]: {"dataType": "float32"},
                   TYPED_DEMO["power_factor"]: {"dataType": "float32", "wordOrder": "CDAB"},
                   TYPED_DEMO["energy_kwh"]: {"dataType": "uint32", "scaling": {"rawMin": 0, "rawMax": 1, "euMin": 0, "euMax": 1}},
                   TYPED_DEMO["status_word"]: {"dataType": "bit", "bitIndex": 0}}
            for addr, body in enc.items():
                body.setdefault("scaling", {"rawMin": 0, "rawMax": 1, "euMin": 0, "euMax": 1})
                r = await c.put(f"{P}/{pid}/plc-tags/modbus:{did}:ai:{addr}", json=body)
                assert r.status_code == 200, r.text
            gt = (await c.post(f"{P}/{pid}/gateways", json={"name": "MCC PC"})).json()["token"]
        s = GatewaySettings(engine_url=engine.url, project_id=pid, token=gt, gateway_id="gw-mfm", poll_interval_ms=100,
                            modbus_timeout_s=1, plc_address_map=f"10.0.0.5:502=127.0.0.1:{plc.port}")
        s.validate()
        gw = Gateway(s)
        try:
            [res] = await gw.run_cycle()
            assert res.ok and gw.stats.push_failures == 0, gw.stats.last_push_error
        finally:
            await gw.aclose()
        async with httpx.AsyncClient(base_url=engine.url, headers=h, timeout=10) as c:
            tags = {t["address"]: t for t in (await c.get(f"{P}/{pid}/live")).json()["tags"]}
        assert tags[6]["value"] == -12.5 and tags[6]["raw"] == -125
        assert tags[8]["value"] == 37.5 and tags[10]["value"] == 0.92 and tags[12]["value"] == 123456
        assert tags[14]["value"] is True and tags[14]["dataType"] == "bool"
        assert {tags[a]["quality"] for a in (6, 8, 10, 12, 14)} == {"GOOD"}
        assert plc.write_attempts == 0
    finally:
        await plc.stop()
