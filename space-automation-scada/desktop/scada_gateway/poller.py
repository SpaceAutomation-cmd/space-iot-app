"""Read-only Modbus TCP polling of one PLC, with connect timeout, reconnect backoff and recovery.

  * Connection lost / refused / timed out -> the whole PLC is reported `comm_error`: the engine marks
    every tag of it BAD (reason comm_error). Reconnects back off exponentially (with jitter) up to
    `reconnect_max_s`; the first successful poll after a reconnect reports values again, and the
    engine turns them GOOD.
  * A Modbus exception response for one block (e.g. illegal address) marks only that block's tags
    BAD with a point error, and the connection stays up.
  * A short or malformed reply (fewer registers / bits than requested, missing or non-numeric
    values, a response object that cannot be read) marks that block's tags BAD with read_error. It
    never raises: one odd PLC reply must not stop the gateway (Phase 2A hardening, P0-1).
  * Register points are decoded by their tag's data type (Batch 2, P1-9): uint16, int16 (two's
    complement), uint32 / int32 / float32 from two consecutive registers in the tag's word order
    (ABCD big-endian, CDAB word swap, BADC byte swap, DCBA little-endian), bit (bit bitIndex of the
    register, 0 / 1). A float32 that is NaN or Infinity is reported as the point error invalid_raw.
"""
from __future__ import annotations

import asyncio
import logging
import math
import random
import struct
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from pymodbus.client import AsyncModbusTcpClient
from pymodbus.exceptions import ModbusException

from .modbus_map import Block, ModbusTable, assert_read_only
from .profile import PlcProfile, TagPoint

log = logging.getLogger("scada_gateway.poller")

# Modbus exception code -> engine point error
EXCEPTION_ERRORS = {2: "illegal_address", 5: "device_busy", 6: "device_busy", 10: "timeout", 11: "timeout"}


class ReadOnlyModbusClient:
    """The only Modbus surface of the gateway: four read calls, nothing else.

    It wraps pymodbus' client but does not expose it, so no write call (write_coil, write_register,
    write_coils, write_registers, mask_write_register, readwrite_registers) can be reached from here."""

    _READS = {
        ModbusTable.COIL: "read_coils",
        ModbusTable.DISCRETE_INPUT: "read_discrete_inputs",
        ModbusTable.HOLDING_REGISTER: "read_holding_registers",
        ModbusTable.INPUT_REGISTER: "read_input_registers",
    }

    def __init__(self, host: str, port: int, timeout: float, factory: Callable[..., Any] = AsyncModbusTcpClient):
        # retries=0 and reconnect_delay=0: the poller owns retry and reconnect policy.
        self.__client = factory(host, port=port, timeout=timeout, retries=0, reconnect_delay=0)
        self.host, self.port = host, port

    @property
    def connected(self) -> bool:
        return bool(self.__client.connected)

    async def connect(self) -> bool:
        return bool(await self.__client.connect())

    async def read(self, table: ModbusTable, start: int, count: int, unit_id: int) -> Any:
        assert_read_only(table.function_code)
        if not 1 <= count <= table.max_count:
            raise ValueError(f"count must be 1..{table.max_count} for {table.label}")
        method = getattr(self.__client, self._READS[table])
        return await method(start, count=count, device_id=unit_id)

    def close(self) -> None:
        try:
            self.__client.close()
        except Exception:   # closing a half-open socket must never break the loop
            pass


MALFORMED = "read_error"   # point error reported for a short / malformed reply


@dataclass(frozen=True)
class Decoded:
    values: list[Any] | None = None   # exactly block.count values when the reply is usable
    error: str | None = None          # point error for every tag of the block otherwise
    malformed: bool = False           # short or unreadable reply (not a Modbus exception response)


def decode_block(resp: Any, block: Block) -> Decoded:
    """A read response -> exactly `block.count` values, or the point error for every tag of the block.
    Never raises."""
    try:
        if resp is None:
            return Decoded(error=MALFORMED, malformed=True)
        if resp.isError():
            return Decoded(error=EXCEPTION_ERRORS.get(getattr(resp, "exception_code", None), "read_error"))
        raw = resp.bits if block.table.is_bit else resp.registers
        values = list(raw[: block.count]) if raw is not None else []
    except Exception:   # malformed response object
        return Decoded(error=MALFORMED, malformed=True)
    if len(values) < block.count:
        return Decoded(error=MALFORMED, malformed=True)
    if block.table.is_bit:
        return Decoded(values=[bool(v) for v in values])
    if not all(isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 0xFFFF for v in values):
        return Decoded(error=MALFORMED, malformed=True)
    return Decoded(values=[int(v) for v in values])


INVALID_RAW = "invalid_raw"   # point error: the registers decode to no usable number (float32 NaN / Infinity)
_ORDER = {"ABCD": (0, 1, 2, 3), "CDAB": (2, 3, 0, 1), "BADC": (1, 0, 3, 2), "DCBA": (3, 2, 1, 0)}
_FORMAT = {"uint32": ">I", "int32": ">i", "float32": ">f"}


def decode_value(registers: list[int], point: TagPoint) -> tuple[Any, str | None]:
    """The registers of one point (exactly point.width of them) -> (raw value, None) or (None, point error).
    Never raises."""
    try:
        if len(registers) < point.width:
            return None, MALFORMED
        dt = point.data_type
        if dt == "uint16":
            return registers[0], None
        if dt == "int16":
            r = registers[0]
            return (r - 0x10000 if r & 0x8000 else r), None
        if dt == "bit":
            return (registers[0] >> int(point.bit_index or 0)) & 1, None
        wire = registers[0].to_bytes(2, "big") + registers[1].to_bytes(2, "big")   # bytes as they arrive
        value_bytes = bytes(wire[i] for i in _ORDER[point.word_order])            # most significant byte first
        value = struct.unpack(_FORMAT[dt], value_bytes)[0]
        if dt == "float32":
            if not math.isfinite(value):
                return None, INVALID_RAW
            return float(f"{value:.7g}"), None   # float32 carries ~7 significant digits
        return int(value), None
    except (KeyError, ValueError, OverflowError, struct.error, TypeError):
        return None, INVALID_RAW


@dataclass
class PollResult:
    plc_id: str
    ok: bool
    polled_at: datetime
    readings: list[dict[str, Any]] = field(default_factory=list)
    error: str | None = None


class PlcPoller:
    def __init__(self, plc: PlcProfile, *, timeout_s: float = 2.0, reconnect_min_s: float = 1.0,
                 reconnect_max_s: float = 30.0, max_gap: int = 0,
                 client_factory: Callable[[str, int, float], ReadOnlyModbusClient] | None = None,
                 monotonic: Callable[[], float] = time.monotonic, rand: Callable[[], float] = random.random):
        self.plc = plc
        self.timeout_s = timeout_s
        self.reconnect_min_s, self.reconnect_max_s = reconnect_min_s, reconnect_max_s
        self.blocks: list[Block] = plc.blocks(max_gap)
        self._factory = client_factory or (lambda h, p, t: ReadOnlyModbusClient(h, p, t))
        self._monotonic, self._rand = monotonic, rand
        self._client: ReadOnlyModbusClient | None = None
        self.failures = 0
        self.next_attempt = 0.0
        self.online = False
        self.last_error: str | None = None
        by_block: dict[Block, list[tuple[int, TagPoint]]] = {}
        for b in self.blocks:
            by_block[b] = [(p.address - b.start, p) for p in plc.points
                           if p.table is b.table and b.start <= p.address and p.address + p.width <= b.end]
        self._targets = by_block

    # ── connection ───────────────────────────────────────────────────────────
    def backoff_delay(self) -> float:
        base = min(self.reconnect_max_s, self.reconnect_min_s * 2 ** max(0, self.failures - 1))
        return base * (0.8 + 0.4 * self._rand())

    def _drop(self, reason: str) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None
        self.failures += 1
        self.next_attempt = self._monotonic() + self.backoff_delay()
        if self.online or self.last_error != reason:
            log.warning("PLC %s (%s:%s) offline: %s; retry in %.1f s", self.plc.name, self.plc.host, self.plc.port,
                        reason, self.next_attempt - self._monotonic())
        self.online, self.last_error = False, reason

    async def _ensure_connected(self) -> bool:
        if self._client is not None and self._client.connected:
            return True
        if self._monotonic() < self.next_attempt:
            return False
        if self._client is not None:
            self._client.close()
        self._client = self._factory(self.plc.host, self.plc.port, self.timeout_s)
        try:
            ok = await asyncio.wait_for(self._client.connect(), timeout=self.timeout_s + 1)
        except (asyncio.TimeoutError, OSError, ModbusException):
            ok = False
        if not ok:
            self._drop("connect failed")
            return False
        return True

    # ── polling ──────────────────────────────────────────────────────────────
    async def poll_once(self) -> PollResult:
        now = datetime.now(timezone.utc)
        if not self.plc.enabled:
            return PollResult(self.plc.id, ok=True, polled_at=now)
        if not await self._ensure_connected():
            return PollResult(self.plc.id, ok=False, polled_at=now, error=self.last_error)
        readings: list[dict[str, Any]] = []
        assert self._client is not None
        for block in self.blocks:
            try:
                resp = await asyncio.wait_for(self._client.read(block.table, block.start, block.count, self.plc.unit_id),
                                              timeout=self.timeout_s + 1)
            except (asyncio.TimeoutError, OSError, ModbusException) as e:
                self._drop(f"read failed ({type(e).__name__})")
                return PollResult(self.plc.id, ok=False, polled_at=now, error=self.last_error)
            targets = self._targets[block]
            decoded = decode_block(resp, block)
            if decoded.values is None:
                if decoded.malformed:
                    log.warning("PLC %s: short or malformed reply for %s %d+%d; tags marked read_error",
                                self.plc.name, block.table.label, block.start, block.count)
                readings.extend({"tagId": pt.tag_id, "error": decoded.error} for _, pt in targets)
                continue
            for offset, pt in targets:
                if block.table.is_bit:
                    readings.append({"tagId": pt.tag_id, "raw": decoded.values[offset]})
                    continue
                raw, error = decode_value(decoded.values[offset:offset + pt.width], pt)
                readings.append({"tagId": pt.tag_id, "error": error} if error else {"tagId": pt.tag_id, "raw": raw})
        if not self.online:
            log.info("PLC %s (%s:%s) online", self.plc.name, self.plc.host, self.plc.port)
        self.online, self.failures, self.last_error = True, 0, None
        return PollResult(self.plc.id, ok=True, polled_at=now, readings=readings)

    def fail(self, reason: str) -> PollResult:
        """Record an unexpected poll failure (e.g. a bug or library error): drop the connection, back
        off, and report the whole PLC as comm_error, exactly like a lost connection."""
        self._drop(reason)
        return PollResult(self.plc.id, ok=False, polled_at=datetime.now(timezone.utc), error=self.last_error)

    def close(self) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None
        self.online = False
