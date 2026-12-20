"""Read-only Modbus TCP polling of one PLC, with connect timeout, reconnect backoff and recovery.

  * Connection lost / refused / timed out -> the whole PLC is reported `comm_error`: the engine marks
    every tag of it BAD (reason comm_error). Reconnects back off exponentially (with jitter) up to
    `reconnect_max_s`; the first successful poll after a reconnect reports values again, and the
    engine turns them GOOD.
  * A Modbus exception response for one block (e.g. illegal address) marks only that block's tags
    BAD with a point error, and the connection stays up.
"""
from __future__ import annotations

import asyncio
import logging
import random
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from pymodbus.client import AsyncModbusTcpClient
from pymodbus.exceptions import ModbusException

from .modbus_map import Block, ModbusTable, assert_read_only
from .profile import PlcProfile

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
        by_block: dict[Block, list[tuple[int, str]]] = {}
        for b in self.blocks:
            by_block[b] = [(p.address - b.start, p.tag_id) for p in plc.points if p.table is b.table and b.start <= p.address < b.end]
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
            if resp.isError():
                code = getattr(resp, "exception_code", None)
                err = EXCEPTION_ERRORS.get(code, "read_error")
                readings.extend({"tagId": tid, "error": err} for _, tid in targets)
                continue
            values = list(resp.bits[: block.count]) if block.table.is_bit else list(resp.registers[: block.count])
            for offset, tid in targets:
                v = values[offset]
                readings.append({"tagId": tid, "raw": bool(v) if block.table.is_bit else int(v)})
        if not self.online:
            log.info("PLC %s (%s:%s) online", self.plc.name, self.plc.host, self.plc.port)
        self.online, self.failures, self.last_error = True, 0, None
        return PollResult(self.plc.id, ok=True, polled_at=now, readings=readings)

    def close(self) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None
        self.online = False
