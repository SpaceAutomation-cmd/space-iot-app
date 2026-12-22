"""Modbus data tables, engine area mapping and the read-only guard.

  Table              Function code   Engine area
  COIL               FC 01           do   (read-only supervision of outputs)
  DISCRETE_INPUT     FC 02           di
  HOLDING_REGISTER   FC 03           ai   (device aiRegister = "holding")
  INPUT_REGISTER     FC 04           ai   (device aiRegister = "input", the default)

Only these four READ function codes exist in this package. Write function codes
(FC 05/06/15/16/22/23) are refused by `assert_read_only`, and the client wrapper in poller.py has no
write method at all.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from enum import Enum

READ_FUNCTION_CODES = frozenset({1, 2, 3, 4})
WRITE_FUNCTION_CODES = frozenset({5, 6, 15, 16, 22, 23})
MAX_ADDRESS = 65535


class ReadOnlyViolation(RuntimeError):
    """Raised when anything asks for a Modbus function code that is not a read."""


def assert_read_only(function_code: int) -> None:
    if function_code not in READ_FUNCTION_CODES:
        raise ReadOnlyViolation(f"Modbus function code {function_code} is not allowed: the gateway is read-only")


class ModbusTable(Enum):
    COIL = ("COIL", 1, True, 2000)
    DISCRETE_INPUT = ("DISCRETE_INPUT", 2, True, 2000)
    HOLDING_REGISTER = ("HOLDING_REGISTER", 3, False, 125)
    INPUT_REGISTER = ("INPUT_REGISTER", 4, False, 125)

    def __init__(self, label: str, function_code: int, is_bit: bool, max_count: int):
        assert_read_only(function_code)
        self.label = label
        self.function_code = function_code
        self.is_bit = is_bit
        self.max_count = max_count   # Modbus spec limits per request (FC1/2: 2000 bits, FC3/4: 125 registers)

    @classmethod
    def parse(cls, value: str) -> "ModbusTable":
        try:
            return cls[value.strip().upper()]
        except KeyError:
            raise ValueError(f"unknown Modbus table {value!r}: use COIL, DISCRETE_INPUT, HOLDING_REGISTER or INPUT_REGISTER") from None


def table_for(area: str, ai_register: str = "input") -> ModbusTable:
    """Engine area (+ the device's aiRegister option) -> Modbus table."""
    if area == "di":
        return ModbusTable.DISCRETE_INPUT
    if area == "do":
        return ModbusTable.COIL
    if area == "ai":
        if ai_register == "holding":
            return ModbusTable.HOLDING_REGISTER
        if ai_register in ("input", "", None):
            return ModbusTable.INPUT_REGISTER
        raise ValueError(f"aiRegister must be 'input' or 'holding', not {ai_register!r}")
    raise ValueError(f"unknown engine area {area!r}")


def area_for(table: ModbusTable) -> str:
    """Modbus table -> engine area (both register tables carry analog values)."""
    return {ModbusTable.COIL: "do", ModbusTable.DISCRETE_INPUT: "di",
            ModbusTable.HOLDING_REGISTER: "ai", ModbusTable.INPUT_REGISTER: "ai"}[table]


_TAG_ID = re.compile(r"^modbus:([0-9a-f]{24}):(di|do|ai):(\d{1,5})$")


def tag_id(device_id: str, area: str, address: int) -> str:
    return f"modbus:{device_id}:{area}:{address}"


def parse_tag_id(value: str) -> tuple[str, str, int] | None:
    m = _TAG_ID.match(value or "")
    if not m or int(m.group(3)) > MAX_ADDRESS:
        return None
    return m.group(1), m.group(2), int(m.group(3))


@dataclass(frozen=True)
class Block:
    """One read request: `count` consecutive points of `table` starting at `start`."""
    table: ModbusTable
    start: int
    count: int

    @property
    def end(self) -> int:   # exclusive
        return self.start + self.count


def plan_blocks(table: ModbusTable, addresses: list[int] | set[int], max_gap: int = 0) -> list[Block]:
    """Group addresses into as few read requests as possible.

    Addresses closer than `max_gap` + 1 are merged into one request (the gap points are read and
    discarded). The default 0 reads only configured addresses, so a PLC that rejects unmapped
    addresses never sees them. Requests never exceed the per-function Modbus limit.
    """
    return plan_spans(table, [(a, 1) for a in addresses], max_gap)


def plan_spans(table: ModbusTable, spans: list[tuple[int, int]] | set[tuple[int, int]], max_gap: int = 0) -> list[Block]:
    """Like plan_blocks, for points that occupy `width` consecutive registers (start, width): a 32-bit
    value (uint32 / int32 / float32) is two registers and is never split across two requests.
    Overlapping spans (e.g. a float32 at 30 and a uint16 tag at 31) share the registers they overlap."""
    blocks: list[Block] = []
    for start, width in sorted(set(spans)):
        end = start + width
        if not 0 <= start or end - 1 > MAX_ADDRESS:
            raise ValueError(f"registers {start}..{end - 1} are outside 0..{MAX_ADDRESS}")
        if not 1 <= width <= table.max_count:
            raise ValueError(f"a point of {width} registers does not fit one {table.label} request")
        if blocks:
            last = blocks[-1]
            if start - last.end <= max_gap and max(end, last.end) - last.start <= table.max_count:
                blocks[-1] = Block(table, last.start, max(end, last.end) - last.start)
                continue
        blocks.append(Block(table, start, width))
    return blocks
