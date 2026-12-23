"""Phase 3A: the virtual VIDC pump house PLC (mock_plc --vidc). Unit ids 1..4 serve VIDC-PLC-1 /
VIDC-HT-LT / VIDC-TEMP / VIDC-DCDB: coils, discrete inputs, 4-20 mA counts, int16 PT100 registers and
float32 MFM registers, over real Modbus TCP, read-only. End to end with the engine's VIDC template."""
from __future__ import annotations

import asyncio
import struct
from pathlib import Path

import httpx
import pytest

from conftest import GATEWAY_TOKEN
from scada_gateway import vidc_plant
from scada_gateway.config import GatewaySettings
from scada_gateway.gateway import Gateway
from scada_gateway.mock_plc import VidcMockPlc, parse_args
from scada_gateway.modbus_map import ModbusTable
from scada_gateway.poller import ReadOnlyModbusClient, decode_value
from scada_gateway.profile import TagPoint
from scada_gateway.vidc_plant import DEVICES, PHASE_S, TAGS, TAGS_BY_ALIAS, VidcPlant

ROOT = Path(__file__).resolve().parents[2]
P = "/api/v1/scada/projects"


def read(plc: VidcMockPlc, unit: int, fc: int, start: int, qty: int) -> bytes:
    return plc.respond_unit(bytes([fc]) + struct.pack(">HH", start, qty), unit)


def bits(resp: bytes, qty: int) -> list[bool]:
    return [bool((resp[2 + i // 8] >> (i % 8)) & 1) for i in range(qty)]


def regs(resp: bytes) -> list[int]:
    return list(struct.unpack(f">{resp[1] // 2}H", resp[2:]))


def f32(hi: int, lo: int) -> float:
    return struct.unpack(">f", struct.pack(">HH", hi, lo))[0]


def test_copy_of_the_engine_model_is_identical():
    engine_copy = ROOT / "engine" / "scada_engine" / "vidc_plant.py"
    assert engine_copy.read_bytes() == Path(vidc_plant.__file__).read_bytes(), "copy engine/scada_engine/vidc_plant.py over"


def test_each_unit_serves_its_vidc_device():
    plc = VidcMockPlc()
    v = plc.plant.values()
    # unit 1: VIDC-PLC-1
    di = bits(read(plc, 1, 2, 0, 31), 31)
    for n in (1, 2, 3, 4):
        base = (n - 1) * 6
        assert di[base] is v[f"VIDC.P0{n}.Run"] and di[base + 3] is v[f"VIDC.P0{n}.MBFV.Open"]
    assert sum(di[(n - 1) * 6] for n in (1, 2, 3, 4)) == 3 and di[28] is True          # 3 duty pumps, lube flow proven
    coils = bits(read(plc, 1, 1, 0, 5), 5)
    assert coils[:4] == [v[f"VIDC.P0{n}.StartCmd"] for n in (1, 2, 3, 4)] and coils[4] is True
    loops = regs(read(plc, 1, 4, 0, 8))
    assert all(4000 <= r <= 20000 for r in loops)
    assert loops[0] == round(4000 + 16000 * v["VIDC.Sump.Level"] / 10)                 # sump 0-10 m
    # unit 2: VIDC-HT-LT, float32 MFM (ABCD)
    mfm = regs(read(plc, 2, 4, 0, 15))
    assert f32(mfm[4], mfm[5]) == pytest.approx(v["VIDC.HT.ActivePower"], rel=1e-6)
    assert 1.5 < f32(mfm[4], mfm[5]) < 2.15 and 0.97 < f32(mfm[8], mfm[9]) < 0.99
    assert f32(mfm[0], mfm[1]) == pytest.approx(6.6, abs=0.06) and f32(mfm[10], mfm[11]) == pytest.approx(50, abs=0.05)
    assert mfm[12] == 9 and 4000 <= mfm[13] <= 20000                                   # APFC stages, LT voltage loop
    ht = bits(read(plc, 2, 2, 0, 16), 16)
    assert ht[0] and not ht[4] and ht[8] and ht[12]                                     # INC-01, BC-01 open, INC-02, interlock OK
    # unit 3: VIDC-TEMP, int16 tenths of a degree
    pt = regs(read(plc, 3, 4, 0, 24))
    signed = [r - 0x10000 if r & 0x8000 else r for r in pt]
    assert signed[0] == round(v["VIDC.Temp.P01.WindingR"] * 10)
    assert all(300 <= s <= 1000 for s in signed)
    assert bits(read(plc, 3, 2, 0, 4), 4) == [False] * 4
    # unit 4: VIDC-DCDB
    dc = regs(read(plc, 4, 4, 0, 3))
    assert 110 <= (dc[0] - 4000) / 16000 * 150 <= 112
    assert bits(read(plc, 4, 2, 0, 5), 5) == [False] * 5
    # holding registers mirror input registers on every unit
    for unit in (1, 2, 3, 4):
        assert read(plc, unit, 3, 0, 3)[2:] == read(plc, unit, 4, 0, 3)[2:]


def test_unknown_unit_and_out_of_range_addresses():
    plc = VidcMockPlc()
    assert read(plc, 9, 4, 0, 1) == bytes([0x84, 0x0B]) and plc.unknown_unit_requests == 1
    assert read(plc, 4, 4, 0, 10) == bytes([0x84, 0x02])                               # DCDB has AI 0-2 only
    assert read(plc, 2, 1, 0, 1) == bytes([0x81, 0x02])                                # HT-LT has no coils
    assert read(plc, 3, 4, 0, 126) == bytes([0x84, 0x03])


@pytest.mark.parametrize("unit", [1, 2, 3, 4])
def test_vidc_writes_are_refused_on_every_unit(unit):
    plc = VidcMockPlc()
    before = [(list(i.coils), list(i.holding_registers)) for i in plc.images.values()]
    for pdu in (bytes([5]) + struct.pack(">HH", 0, 0xFF00), bytes([6]) + struct.pack(">HH", 0, 1),
                bytes([16]) + struct.pack(">HHB", 0, 1, 2) + b"\x00\x01"):
        assert plc.respond_unit(pdu, unit) == bytes([pdu[0] | 0x80, 0x01])
    assert plc.write_attempts == 3
    assert [(list(i.coils), list(i.holding_registers)) for i in plc.images.values()] == before


def test_scenarios_and_ticks_change_the_image():
    plc = VidcMockPlc(VidcPlant(t0=PHASE_S), scenarios=["power_cap", "dc_earth_fault"])
    mfm = regs(read(plc, 2, 4, 4, 2))
    assert f32(*mfm) > 2.15
    assert bits(read(plc, 4, 2, 0, 5), 5)[3] is True                                   # DC earth fault DI
    before = regs(read(plc, 2, 4, 6, 2))
    for _ in range(60):
        plc.plant.step(60.0)
    plc.refresh_image()
    assert f32(*regs(read(plc, 2, 4, 6, 2))) > f32(*before)                            # energy counter advanced


def test_cli_accepts_vidc_options():
    args = parse_args(["--vidc", "--port", "5020", "--vidc-scenario", "winding_overtemp"])
    assert args.vidc and args.port == 5020 and args.vidc_scenario == ["winding_overtemp"]
    with pytest.raises(SystemExit):
        parse_args(["--vidc", "--vidc-scenario", "meteor_strike"])


async def test_real_modbus_tcp_reads_with_the_gateway_client():
    plc = VidcMockPlc(port=0)
    port = await plc.start(tick=False)
    client = ReadOnlyModbusClient("127.0.0.1", port, 2.0)
    try:
        assert await client.connect()
        v = plc.plant.values()
        r = await client.read(ModbusTable.INPUT_REGISTER, 4, 2, 2)                      # MFM active power, unit 2
        mw = TagPoint(tag_id="x", address=4, table=ModbusTable.INPUT_REGISTER, data_type="float32", word_order="ABCD")
        assert decode_value(r.registers, mw)[0] == pytest.approx(v["VIDC.HT.ActivePower"], rel=1e-6)
        r = await client.read(ModbusTable.INPUT_REGISTER, 0, 1, 3)                      # P-01 winding R, unit 3
        pt = TagPoint(tag_id="y", address=0, table=ModbusTable.INPUT_REGISTER, data_type="int16")
        assert decode_value(r.registers, pt)[0] == round(v["VIDC.Temp.P01.WindingR"] * 10)
        r = await client.read(ModbusTable.DISCRETE_INPUT, 0, 6, 1)
        assert r.bits[0] is v["VIDC.P01.Run"]
        r = await client.read(ModbusTable.COIL, 0, 5, 1)
        assert list(r.bits[:5]) == [v[f"VIDC.P0{n}.StartCmd"] for n in (1, 2, 3, 4)] + [True]
        r = await client.read(ModbusTable.INPUT_REGISTER, 0, 1, 7)
        assert r.isError() and r.exception_code == 0x0B
    finally:
        client.close()
        await plc.stop()
    assert plc.write_attempts == 0 and set(plc.function_codes) <= {1, 2, 3, 4}


async def test_vidc_template_end_to_end_over_modbus(engine):
    plc = VidcMockPlc(port=0)
    port = await plc.start(tick=False)
    uid = engine.add_user("ews")
    token = engine.user_token(uid)
    try:
        async with httpx.AsyncClient(base_url=engine.url, headers={"Authorization": f"Bearer {token}"}, timeout=20) as c:
            r = await c.post(f"{P}/vidc-demo")
            assert r.status_code == 201, r.text
            pid = r.json()["project"]["id"]
        s = GatewaySettings(engine_url=engine.url, project_id=pid, token=GATEWAY_TOKEN, gateway_id="gw-vidc",
                            poll_interval_ms=100, modbus_timeout_s=2, reconnect_min_s=0.05, reconnect_max_s=0.2,
                            plc_address_map=f"{vidc_plant.DEFAULT_HOST}:{vidc_plant.DEFAULT_PORT}=127.0.0.1:{port}")
        s.validate()
        gw = Gateway(s)
        try:
            profile = await gw.load_profile()
            assert len(profile.plcs) == 4 and profile.tag_count == len(TAGS) == 105
            assert sorted(p.unit_id for p in profile.plcs) == [1, 2, 3, 4]
            results = await gw.run_cycle()
            assert all(r.ok for r in results), [(r.plc_id, r.error) for r in results]
            assert sum(len(r.readings) for r in results) == 105
        finally:
            await gw.aclose()
        async with httpx.AsyncClient(base_url=engine.url, headers={"Authorization": f"Bearer {token}"}, timeout=20) as c:
            live = {t["alias"]: t for t in (await c.get(f"{P}/{pid}/live")).json()["tags"]}
        assert len(live) == 105
        assert {a: t["quality"] for a, t in live.items() if t["quality"] != "GOOD"} == {}
        assert {t["simulation"] for t in live.values()} == {False}
        v = plc.plant.values()
        assert live["VIDC.HT.ActivePower"]["value"] == pytest.approx(v["VIDC.HT.ActivePower"], rel=1e-5)
        assert live["VIDC.HT.PowerFactor"]["value"] == pytest.approx(v["VIDC.HT.PowerFactor"], rel=1e-5)
        assert live["VIDC.Temp.P02.WindingB"]["value"] == pytest.approx(v["VIDC.Temp.P02.WindingB"], abs=0.05)
        assert live["VIDC.Sump.Level"]["value"] == pytest.approx(v["VIDC.Sump.Level"], abs=0.001)
        assert live["VIDC.DCDB.BusVoltage"]["value"] == pytest.approx(v["VIDC.DCDB.BusVoltage"], abs=0.01)
        for alias in ("VIDC.P01.Run", "VIDC.HT.INC02.Closed", "VIDC.Lube.FlowOK", "VIDC.P04.StartCmd"):
            assert live[alias]["value"] is v[alias], alias
        assert TAGS_BY_ALIAS["VIDC.P04.StartCmd"]["area"] == "do" and len(DEVICES) == 4
    finally:
        await plc.stop()
    assert plc.write_attempts == 0 and set(plc.function_codes) <= {1, 2, 3, 4} and plc.unknown_unit_requests == 0
    await asyncio.sleep(0)
