"""Virtual SpaceIoT Pump House PLC over real Modbus TCP (read-only).

    python -m scada_gateway.mock_plc --host 127.0.0.1 --port 5020

Implements the Modbus TCP framing (MBAP header) and the four READ functions: FC 01 coils, FC 02
discrete inputs, FC 03 holding registers, FC 04 input registers. Every other function code, all
writes included, is answered with exception 01 (illegal function) and counted, so tests can prove
the gateway never tries to write. Addresses outside the image answer exception 02 (illegal data
address), quantities outside the Modbus limits exception 03.

The process image (21 tags: 10 DI, 5 DO, 6 AI as 4-20 mA register counts) comes from
`plant.PumpHousePlant` and is refreshed every tick (default 1 s).

Typed registers (Batch 2, P1-9): `set_int16`, `set_32bit` and `set_bits` place signed, 32-bit
(uint32 / int32 / float32 in any word order) and bit-packed values at any free register, in both
register tables. `--typed-demo` (or typed_demo=True) adds an energy meter and a status word:
  6       int16    pump-house temperature x10 (e.g. -125 = -12.5 degC)
  8..9    float32  MFM active power, kW, ABCD (big-endian)
  10..11  float32  MFM power factor, CDAB (word swapped)
  12..13  uint32   MFM energy counter, kWh, ABCD
  14      bits     status word: bit 0 panel healthy, bit 3 door open
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import struct
import sys
from collections import Counter
from typing import Callable, Iterable

from .plant import AI_BY_NAME, PumpHousePlant

log = logging.getLogger("scada_gateway.mock_plc")
IMAGE_SIZE = 16   # addresses 0..15 exist in every table; the Pump House uses DI 0-9, DO 0-4, AI 0-5
_ORDER = {"ABCD": (0, 1, 2, 3), "CDAB": (2, 3, 0, 1), "BADC": (1, 0, 3, 2), "DCBA": (3, 2, 1, 0)}
_FORMAT = {"uint32": ">I", "int32": ">i", "float32": ">f"}
TYPED_DEMO = {"temperature": 6, "active_power_kw": 8, "power_factor": 10, "energy_kwh": 12, "status_word": 14}


def encode_32bit(value: float | int, data_type: str = "float32", word_order: str = "ABCD") -> tuple[int, int]:
    """A 32-bit value -> the two registers a PLC with this word order serves (inverse of the gateway's decoding)."""
    value_bytes = struct.pack(_FORMAT[data_type], value)            # most significant byte first (A B C D)
    wire = [0, 0, 0, 0]
    for wire_pos, value_pos in enumerate(_ORDER[word_order]):
        wire[wire_pos] = value_bytes[value_pos]
    return (wire[0] << 8) | wire[1], (wire[2] << 8) | wire[3]


class MockPlc:
    def __init__(self, plant: PumpHousePlant | None = None, host: str = "127.0.0.1", port: int = 5020,
                 tick_s: float = 1.0, unit_id: int | None = None, typed_demo: bool = False):
        self.plant = plant or PumpHousePlant()
        self.host, self.port, self.tick_s = host, port, tick_s
        self.unit_id = unit_id                      # None: answer any unit id
        self.function_codes: Counter[int] = Counter()   # requests received, per function code
        self.write_attempts = 0
        self.coils = [False] * IMAGE_SIZE
        self.discrete_inputs = [False] * IMAGE_SIZE
        self.input_registers = [0] * IMAGE_SIZE
        self.holding_registers = [0] * IMAGE_SIZE
        self.extra_registers: dict[int, int] = {}   # typed values outside the plant's AI image (both tables)
        self._server: asyncio.base_events.Server | None = None
        self._ticker: asyncio.Task | None = None
        self._writers: set[asyncio.StreamWriter] = set()
        if typed_demo:
            self.set_int16(TYPED_DEMO["temperature"], -125)
            self.set_32bit(TYPED_DEMO["active_power_kw"], 37.5, "float32", "ABCD")
            self.set_32bit(TYPED_DEMO["power_factor"], 0.92, "float32", "CDAB")
            self.set_32bit(TYPED_DEMO["energy_kwh"], 123456, "uint32", "ABCD")
            self.set_bits(TYPED_DEMO["status_word"], [0])
        self.refresh_image()

    # ── image ────────────────────────────────────────────────────────────────
    def refresh_image(self) -> None:
        di, co, ai = self.plant.discrete_inputs(), self.plant.coils(), self.plant.analog_registers()
        self.discrete_inputs[: len(di)] = di
        self.coils[: len(co)] = co
        self.input_registers[: len(ai)] = ai
        self.holding_registers[: len(ai)] = ai   # mirrored: profiles with aiRegister="holding" read FC 03
        for address, value in self.extra_registers.items():
            self.input_registers[address] = self.holding_registers[address] = value

    # ── typed values (Batch 2) ───────────────────────────────────────────────
    def set_register(self, address: int, value: int) -> None:
        if not 0 <= address < IMAGE_SIZE or not 0 <= value <= 0xFFFF:
            raise ValueError("register address 0..15 and value 0..65535")
        self.extra_registers[address] = value
        self.input_registers[address] = self.holding_registers[address] = value

    def set_int16(self, address: int, value: int) -> None:
        self.set_register(address, value & 0xFFFF)

    def set_32bit(self, address: int, value: float | int, data_type: str = "float32", word_order: str = "ABCD") -> None:
        hi, lo = encode_32bit(value, data_type, word_order)
        self.set_register(address, hi)
        self.set_register(address + 1, lo)

    def set_bits(self, address: int, bits: Iterable[int]) -> None:
        word = 0
        for b in bits:
            word |= 1 << b
        self.set_register(address, word)

    async def _tick(self) -> None:
        while True:
            await asyncio.sleep(self.tick_s)
            self.plant.step(self.tick_s)
            self.refresh_image()

    # ── server ───────────────────────────────────────────────────────────────
    async def start(self, tick: bool = True) -> int:
        """Start listening; returns the bound port (pass port=0 for an ephemeral one)."""
        self._server = await asyncio.start_server(self._handle, self.host, self.port)
        self.port = self._server.sockets[0].getsockname()[1]
        if tick and self._ticker is None:
            self._ticker = asyncio.create_task(self._tick(), name="mock-plc-tick")
        return self.port

    async def stop(self) -> None:
        """Stop listening AND drop every open connection (what a PLC power-off looks like)."""
        if self._ticker:
            self._ticker.cancel()
            try:
                await self._ticker
            except asyncio.CancelledError:
                pass
            self._ticker = None
        if self._server:
            self._server.close()
        for w in list(self._writers):
            w.close()
        if self._server:
            await self._server.wait_closed()
            self._server = None

    async def serve_forever(self) -> None:
        await self.start()
        assert self._server is not None
        async with self._server:
            await self._server.serve_forever()

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._writers.add(writer)
        try:
            while True:
                header = await reader.readexactly(7)
                tid, pid, length, unit = struct.unpack(">HHHB", header)
                if pid != 0 or not 2 <= length <= 254:
                    break   # not Modbus TCP: drop the connection
                pdu = await reader.readexactly(length - 1)
                if self.unit_id is not None and unit != self.unit_id:
                    continue   # a real PLC on its own IP simply ignores other unit ids
                reply = self.respond(pdu)
                writer.write(struct.pack(">HHHB", tid, 0, len(reply) + 1, unit) + reply)
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            self._writers.discard(writer)
            writer.close()

    # ── protocol (pure) ──────────────────────────────────────────────────────
    def respond(self, pdu: bytes) -> bytes:
        fc = pdu[0]
        self.function_codes[fc] += 1
        if fc not in (1, 2, 3, 4):
            if fc in (5, 6, 15, 16, 22, 23):
                self.write_attempts += 1
            return bytes([fc | 0x80, 0x01])                  # illegal function
        if len(pdu) != 5:
            return bytes([fc | 0x80, 0x03])
        start, qty = struct.unpack(">HH", pdu[1:5])
        if fc in (1, 2):
            if not 1 <= qty <= 2000:
                return bytes([fc | 0x80, 0x03])
            table = self.coils if fc == 1 else self.discrete_inputs
            if start + qty > len(table):
                return bytes([fc | 0x80, 0x02])
            bits = table[start:start + qty]
            data = bytearray((qty + 7) // 8)
            for i, b in enumerate(bits):
                if b:
                    data[i // 8] |= 1 << (i % 8)
            return bytes([fc, len(data)]) + bytes(data)
        if not 1 <= qty <= 125:
            return bytes([fc | 0x80, 0x03])
        regs = self.holding_registers if fc == 3 else self.input_registers
        if start + qty > len(regs):
            return bytes([fc | 0x80, 0x02])
        return bytes([fc, 2 * qty]) + struct.pack(f">{qty}H", *regs[start:start + qty])


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python -m scada_gateway.mock_plc",
                                description="SpaceIoT virtual Pump House PLC (read-only Modbus TCP server)")
    p.add_argument("--host", default="127.0.0.1", help="bind address (default 127.0.0.1: local only)")
    p.add_argument("--port", type=int, default=5020)
    p.add_argument("--unit-id", type=int, default=None, help="answer only this unit id (default: any)")
    p.add_argument("--tick-ms", type=int, default=1000, help="process update period (default 1000)")
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--no-faults", action="store_true", help="disable the periodic P-02 trip")
    p.add_argument("--wire-break", action="append", default=[], choices=sorted(AI_BY_NAME),
                   help="hold this 4-20 mA loop at 1.5 mA (repeatable), e.g. --wire-break flow")
    p.add_argument("--typed-demo", action="store_true",
                   help="also serve int16 / float32 / uint32 / bit demo registers at 6..14 (energy meter, status word)")
    return p.parse_args(argv)


async def _run(args: argparse.Namespace, status: Callable[[MockPlc], None]) -> None:
    plc = MockPlc(PumpHousePlant(seed=args.seed, faults=not args.no_faults, wire_break=set(args.wire_break)),
                  host=args.host, port=args.port, tick_s=args.tick_ms / 1000, unit_id=args.unit_id,
                  typed_demo=args.typed_demo)
    port = await plc.start()
    log.info("SpaceIoT virtual Pump House PLC on modbus://%s:%d (read-only: FC 01/02/03/04)", args.host, port)
    try:
        while True:
            await asyncio.sleep(10)
            status(plc)
    finally:
        await plc.stop()


def _status(plc: MockPlc) -> None:
    p = plc.plant
    log.info("level %.2f m | pumps %s | faults %s | MBFV %s | requests %d | write attempts refused %d",
             p.level, "".join("R" if r else "-" for r in p.run), "".join("F" if f else "-" for f in p.fault),
             "/".join("open" if v.open_limit else "closed" if v.closed_limit else "travel" for v in p.valves),
             sum(plc.function_codes.values()), plc.write_attempts)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        asyncio.run(_run(args, _status))
    except KeyboardInterrupt:
        log.info("Ctrl+C: virtual PLC stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
