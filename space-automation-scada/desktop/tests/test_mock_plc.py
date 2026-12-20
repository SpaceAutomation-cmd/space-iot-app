"""Virtual PLC: Modbus TCP protocol answers and the Pump House process model."""
from __future__ import annotations

import asyncio
import struct

import pytest

from scada_gateway.mock_plc import MockPlc
from scada_gateway.plant import WIRE_BREAK_RAW, PumpHousePlant, eu_to_raw


def test_reads_answer_with_the_process_image():
    plc = MockPlc(PumpHousePlant(seed=1, faults=False))
    resp = plc.respond(bytes([4]) + struct.pack(">HH", 0, 6))
    assert resp[0] == 4 and resp[1] == 12
    regs = struct.unpack(">6H", resp[2:])
    assert regs[0] == eu_to_raw(3.0, 0, 6) == 12000                     # initial level 3.0 m of 0-6 m
    assert all(4000 <= r <= 20000 for r in regs)
    assert plc.respond(bytes([3]) + struct.pack(">HH", 0, 6)) == bytes([3]) + resp[1:]   # HR mirrors IR
    di = plc.respond(bytes([2]) + struct.pack(">HH", 0, 10))
    assert di[:2] == bytes([2, 2])
    bits = [(di[2 + i // 8] >> (i % 8)) & 1 for i in range(10)]
    assert bits[7] == 1 and bits[9] == 1                                  # both valves start closed
    assert plc.respond(bytes([1]) + struct.pack(">HH", 0, 5))[:2] == bytes([1, 1])


@pytest.mark.parametrize("pdu", [
    bytes([5]) + struct.pack(">HH", 0, 0xFF00),                           # write single coil
    bytes([6]) + struct.pack(">HH", 0, 1),                                # write single register
    bytes([15]) + struct.pack(">HHB", 0, 1, 1) + b"\x01",                 # write multiple coils
    bytes([16]) + struct.pack(">HHB", 0, 1, 2) + b"\x00\x01",             # write multiple registers
    bytes([23]) + b"\x00" * 9,                                            # read/write multiple
])
def test_writes_are_refused_with_illegal_function(pdu):
    plc = MockPlc()
    before = list(plc.coils), list(plc.holding_registers)
    assert plc.respond(pdu) == bytes([pdu[0] | 0x80, 0x01])
    assert plc.write_attempts == 1
    assert (list(plc.coils), list(plc.holding_registers)) == before


def test_illegal_address_and_quantity():
    plc = MockPlc()
    assert plc.respond(bytes([4]) + struct.pack(">HH", 10, 10)) == bytes([0x84, 0x02])
    assert plc.respond(bytes([4]) + struct.pack(">HH", 0, 126)) == bytes([0x84, 0x03])
    assert plc.respond(bytes([2]) + struct.pack(">HH", 0, 0)) == bytes([0x82, 0x03])
    assert plc.respond(bytes([7])) == bytes([0x87, 0x01])


async def test_tcp_framing_and_unit_filter():
    plc = MockPlc(port=0, unit_id=1)
    port = await plc.start(tick=False)
    try:
        r, w = await asyncio.open_connection("127.0.0.1", port)
        w.write(struct.pack(">HHHB", 0x1234, 0, 6, 1) + bytes([4]) + struct.pack(">HH", 0, 1))
        await w.drain()
        hdr = await r.readexactly(7)
        tid, pid, length, unit = struct.unpack(">HHHB", hdr)
        body = await r.readexactly(length - 1)
        assert (tid, pid, unit, body[:2]) == (0x1234, 0, 1, bytes([4, 2]))
        w.write(struct.pack(">HHHB", 1, 0, 6, 9) + bytes([4]) + struct.pack(">HH", 0, 1))   # other unit: ignored
        await w.drain()
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(r.readexactly(1), timeout=0.3)
        w.close()
    finally:
        await plc.stop()


def test_pump_house_process_cycles():
    p = PumpHousePlant(seed=5, faults=True, fault_period_s=120, fault_duration_s=20)
    seen_running, seen_levels, seen_fault, seen_standby, seen_travel = set(), [], False, False, False
    for _ in range(600):
        p.step(1.0)
        seen_running.add(sum(p.run))
        seen_levels.append(p.level)
        seen_fault |= p.fault[1]
        seen_standby |= p.run[2]
        seen_travel |= not p.valves[0].open_limit and not p.valves[0].closed_limit
        regs = p.analog_registers()
        assert all(4000 <= r <= 20000 for r in regs), regs
        assert p.discrete_inputs()[0] == p.run[0] and p.coils()[0] == p.cmd[0]
    assert {0, 1, 2} <= seen_running                     # lead and lag start and stop
    assert max(seen_levels) - min(seen_levels) > 1.5     # the sump fills and empties
    assert seen_fault and seen_standby and seen_travel   # P-02 trip, P-03 standby takes over, valve travel


def test_running_pumps_show_flow_pressure_and_current():
    p = PumpHousePlant(seed=2, faults=False, level=4.0)
    for _ in range(10):
        p.step(1.0)
    assert p.run[0]
    eu = p.eu_values()
    assert eu["flow"] > 50 and eu["pressure"] > 2 and 55 < eu["current1"] < 70 and eu["current3"] == 0


def test_wire_break_injection():
    p = PumpHousePlant(wire_break={"flow"})
    assert p.analog_registers()[2] == WIRE_BREAK_RAW
    with pytest.raises(ValueError):
        PumpHousePlant(wire_break={"temperature"})
