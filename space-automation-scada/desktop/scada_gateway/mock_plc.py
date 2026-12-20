"""Virtual SpaceIoT Pump House PLC over real Modbus TCP (read-only).

    python -m scada_gateway.mock_plc --host 127.0.0.1 --port 5020

Implements the Modbus TCP framing (MBAP header) and the four READ functions: FC 01 coils, FC 02
discrete inputs, FC 03 holding registers, FC 04 input registers. Every other function code, all
writes included, is answered with exception 01 (illegal function) and counted, so tests can prove
the gateway never tries to write. Addresses outside the image answer exception 02 (illegal data
address), quantities outside the Modbus limits exception 03.

The process image (21 tags: 10 DI, 5 DO, 6 AI as 4-20 mA register counts) comes from
`plant.PumpHousePlant` and is refreshed every tick (default 1 s).
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import struct
import sys
from collections import Counter
from typing import Callable

from .plant import AI_BY_NAME, PumpHousePlant

log = logging.getLogger("scada_gateway.mock_plc")
IMAGE_SIZE = 16   # addresses 0..15 exist in every table; the Pump House uses DI 0-9, DO 0-4, AI 0-5


class MockPlc:
    def __init__(self, plant: PumpHousePlant | None = None, host: str = "127.0.0.1", port: int = 5020,
                 tick_s: float = 1.0, unit_id: int | None = None):
        self.plant = plant or PumpHousePlant()
        self.host, self.port, self.tick_s = host, port, tick_s
        self.unit_id = unit_id                      # None: answer any unit id
        self.function_codes: Counter[int] = Counter()   # requests received, per function code
        self.write_attempts = 0
        self.coils = [False] * IMAGE_SIZE
        self.discrete_inputs = [False] * IMAGE_SIZE
        self.input_registers = [0] * IMAGE_SIZE
        self.holding_registers = [0] * IMAGE_SIZE
        self._server: asyncio.base_events.Server | None = None
        self._ticker: asyncio.Task | None = None
        self._writers: set[asyncio.StreamWriter] = set()
        self.refresh_image()

    # ── image ────────────────────────────────────────────────────────────────
    def refresh_image(self) -> None:
        di, co, ai = self.plant.discrete_inputs(), self.plant.coils(), self.plant.analog_registers()
        self.discrete_inputs[: len(di)] = di
        self.coils[: len(co)] = co
        self.input_registers[: len(ai)] = ai
        self.holding_registers[: len(ai)] = ai   # mirrored: profiles with aiRegister="holding" read FC 03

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
    return p.parse_args(argv)


async def _run(args: argparse.Namespace, status: Callable[[MockPlc], None]) -> None:
    plc = MockPlc(PumpHousePlant(seed=args.seed, faults=not args.no_faults, wire_break=set(args.wire_break)),
                  host=args.host, port=args.port, tick_s=args.tick_ms / 1000, unit_id=args.unit_id)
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
