"""Modbus area mapping, request planning and read-only enforcement."""
from __future__ import annotations

import re
from pathlib import Path

import pytest

from scada_gateway.modbus_map import (READ_FUNCTION_CODES, WRITE_FUNCTION_CODES, Block, ModbusTable, ReadOnlyViolation,
                                      area_for, assert_read_only, parse_tag_id, plan_blocks, table_for, tag_id)
from scada_gateway.poller import ReadOnlyModbusClient

DID = "64b7f0c2a1b2c3d4e5f60719"


def test_tables_map_to_read_function_codes():
    assert {t.label: t.function_code for t in ModbusTable} == {
        "COIL": 1, "DISCRETE_INPUT": 2, "HOLDING_REGISTER": 3, "INPUT_REGISTER": 4}
    assert {t.function_code for t in ModbusTable} == READ_FUNCTION_CODES
    assert ModbusTable.COIL.is_bit and ModbusTable.DISCRETE_INPUT.is_bit
    assert not ModbusTable.HOLDING_REGISTER.is_bit and not ModbusTable.INPUT_REGISTER.is_bit
    assert (ModbusTable.COIL.max_count, ModbusTable.INPUT_REGISTER.max_count) == (2000, 125)
    assert ModbusTable.parse(" holding_register ") is ModbusTable.HOLDING_REGISTER
    with pytest.raises(ValueError):
        ModbusTable.parse("ANALOG_OUTPUT")


@pytest.mark.parametrize("area,ai_register,table", [
    ("di", "input", ModbusTable.DISCRETE_INPUT), ("do", "input", ModbusTable.COIL),
    ("ai", "input", ModbusTable.INPUT_REGISTER), ("ai", "holding", ModbusTable.HOLDING_REGISTER),
    ("di", "holding", ModbusTable.DISCRETE_INPUT),   # aiRegister affects only the AI area
])
def test_engine_area_mapping(area, ai_register, table):
    assert table_for(area, ai_register) is table
    assert area_for(table) == area


def test_bad_area_and_ai_register_rejected():
    with pytest.raises(ValueError):
        table_for("ao")
    with pytest.raises(ValueError):
        table_for("ai", "coils")


def test_tag_ids_match_the_engine():
    assert tag_id(DID, "ai", 30) == f"modbus:{DID}:ai:30"
    assert parse_tag_id(f"modbus:{DID}:do:4") == (DID, "do", 4)
    assert parse_tag_id(f"modbus:{DID}:hr:4") is None
    assert parse_tag_id(f"modbus:{DID}:ai:70000") is None


def test_block_planning():
    t = ModbusTable.INPUT_REGISTER
    assert plan_blocks(t, [0, 1, 2, 5, 6, 9]) == [Block(t, 0, 3), Block(t, 5, 2), Block(t, 9, 1)]
    assert plan_blocks(t, [0, 1, 2, 5, 6, 9], max_gap=1) == plan_blocks(t, [0, 1, 2, 5, 6, 9])   # every gap is 2 wide
    assert plan_blocks(t, [0, 1, 2, 4, 9], max_gap=1) == [Block(t, 0, 5), Block(t, 9, 1)]
    assert plan_blocks(t, [0, 1, 2, 5, 6, 9], max_gap=2) == [Block(t, 0, 10)]
    big = plan_blocks(t, range(0, 300))
    assert [b.count for b in big] == [125, 125, 50] and big[1].start == 125
    assert sum(b.count for b in plan_blocks(ModbusTable.COIL, range(4000))) == 4000
    assert all(b.count <= 2000 for b in plan_blocks(ModbusTable.COIL, range(4000)))
    with pytest.raises(ValueError):
        plan_blocks(t, [70000])


@pytest.mark.parametrize("fc", sorted(WRITE_FUNCTION_CODES) + [7, 8, 43, 0])
def test_write_and_other_function_codes_refused(fc):
    with pytest.raises(ReadOnlyViolation):
        assert_read_only(fc)


def test_read_function_codes_allowed():
    for fc in READ_FUNCTION_CODES:
        assert_read_only(fc)


def test_client_wrapper_exposes_no_write_path():
    calls = []

    class Spy:
        connected = True

        def __init__(self, *a, **kw):
            calls.append(("init", kw))

        def __getattr__(self, name):
            async def method(*a, **kw):
                calls.append((name, a, kw))
            return method

    c = ReadOnlyModbusClient("127.0.0.1", 502, 1.0, factory=Spy)
    public = {n for n in dir(c) if not n.startswith("_")}
    assert public == {"connect", "connected", "read", "close", "host", "port"}
    assert not any("write" in n.lower() for n in dir(c) if not n.startswith("_ReadOnlyModbusClient"))
    assert calls[0][1]["retries"] == 0 and calls[0][1]["reconnect_delay"] == 0   # the poller owns retry policy


async def test_wrapper_calls_only_read_methods():
    called = []

    class Spy:
        connected = True

        def __init__(self, *a, **kw):
            pass

        def __getattr__(self, name):
            async def method(*a, **kw):
                called.append(name)
            return method

    c = ReadOnlyModbusClient("h", 502, 1.0, factory=Spy)
    for t in ModbusTable:
        await c.read(t, 0, 1, 1)
    assert called == ["read_coils", "read_discrete_inputs", "read_holding_registers", "read_input_registers"]
    with pytest.raises(ValueError):
        await c.read(ModbusTable.INPUT_REGISTER, 0, 126, 1)


def test_no_modbus_write_call_anywhere_in_the_package():
    src = Path(__file__).resolve().parents[1] / "scada_gateway"
    pattern = re.compile(r"\.(write_coils?|write_registers?|mask_write_register|readwrite_registers)\s*\(")
    hits = [f"{p.name}:{i}" for p in src.glob("*.py") for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1)
            if pattern.search(line)]
    assert hits == []
