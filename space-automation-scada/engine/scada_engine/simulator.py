"""Offline PLC simulator (Phase 1A).

Generates values for every tag of the project's enabled PLC devices, so screens and trends can be
tested end-to-end without PLC hardware. Every value it produces is flagged `simulation: true`. It
goes through the same runtime path as real ingestion (scaling, quality, history).

It never talks to a PLC, network or device and never writes outputs (`control: false`).

Patterns (deterministic, so tests and demos are repeatable):
  di  square wave, period (4 + address % 7) ticks, phase = address
  do  same wave as di, shifted by 2 ticks (a "feedback follows command" look)
  ai  raw = rawMin + span * (0.5 + 0.4 * sin(2*pi*(tick/60 + address/10)))
      always inside 10-90 % of the raw span, so 4-20 mA tags stay GOOD

Fault injection (Phase 2A, for alarm testing without hardware; cleared when the simulator stops):
  wireBreak  AI tag ids held at rawMin - 15 % of the raw span (1.6 mA on a 4-20 mA loop: wire break)
  commLoss   device ids reported as comm_error (every tag of that PLC BAD), like a gateway losing the PLC
"""
from __future__ import annotations

import asyncio
import logging
import math
from typing import Any

from .live_runtime import Key, LiveRuntime
from .plc import Scaling

log = logging.getLogger("scada_engine.simulator")


def simulated_raw(tag: dict[str, Any], tick: int) -> bool | float:
    address = int(tag["address"])
    if tag["area"] in ("di", "do"):
        shift = 2 if tag["area"] == "do" else 0
        period = 4 + address % 7
        return ((tick + address + shift) // period) % 2 == 1
    sc = tag.get("scaling") or Scaling().model_dump()
    span = sc["rawMax"] - sc["rawMin"]
    raw = sc["rawMin"] + span * (0.5 + 0.4 * math.sin(2 * math.pi * (tick / 60 + address / 10)))
    return round(raw, 3)


def wire_break_raw(tag: dict[str, Any]) -> float:
    sc = tag.get("scaling") or Scaling().model_dump()
    return round(sc["rawMin"] - 0.15 * (sc["rawMax"] - sc["rawMin"]), 3)


class SimulatorLimit(Exception):
    pass


class SimulatorManager:
    def __init__(self, runtime: LiveRuntime):
        self.runtime = runtime
        self._tasks: dict[Key, asyncio.Task] = {}
        self._ticks: dict[Key, int] = {}
        self._faults: dict[Key, dict[str, set[str]]] = {}

    def faults(self, key: Key) -> dict[str, list[str]]:
        f = self._faults.get(key, {})
        return {"wireBreak": sorted(f.get("wireBreak", ())), "commLoss": sorted(f.get("commLoss", ()))}

    def set_faults(self, key: Key, wire_break: set[str], comm_loss: set[str]) -> dict[str, list[str]]:
        if wire_break or comm_loss:
            self._faults[key] = {"wireBreak": set(wire_break), "commLoss": set(comm_loss)}
        else:
            self._faults.pop(key, None)
        return self.faults(key)

    def running(self, key: Key) -> bool:
        t = self._tasks.get(key)
        return t is not None and not t.done()

    def tick_count(self, key: Key) -> int:
        return self._ticks.get(key, 0)

    def start(self, key: Key) -> bool:
        """Start (idempotent). Returns False if it was already running. Must run on the event loop."""
        if self.running(key):
            return False
        active = sum(1 for k in self._tasks if self.running(k))
        if active >= self.runtime.settings.SCADA_SIMULATOR_MAX_PROJECTS:
            raise SimulatorLimit("too many simulators running")
        self._tasks[key] = asyncio.get_running_loop().create_task(self._run(key), name=f"scada-sim-{key[1]}")
        return True

    async def stop(self, key: Key) -> bool:
        self._faults.pop(key, None)
        task = self._tasks.pop(key, None)
        if task is None or task.done():
            return False
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        return True

    async def stop_all(self) -> None:
        for key in list(self._tasks):
            await self.stop(key)

    def step(self, key: Key) -> int:
        """One simulation tick (synchronous; also used directly by tests). Returns points applied."""
        tick = self._ticks.get(key, 0)
        self._ticks[key] = tick + 1
        cfg = self.runtime.config(key)
        now = self.runtime.clock()
        applied = 0
        faults = self._faults.get(key, {})
        for device_id, device in cfg.devices.items():
            if not device.get("enabled", True):
                continue
            if device_id in faults.get("commLoss", ()):
                applied += self.runtime.apply(key, device_id, [], captured_at=now, simulation=True, comm_error=True)["accepted"]
                continue
            tags = cfg.by_point.get(device_id, {}).values()
            broken = faults.get("wireBreak", set())
            points = [(t["area"], int(t["address"]), wire_break_raw(t) if t["tagId"] in broken else simulated_raw(t, tick), None)
                      for t in tags]
            if points:
                applied += self.runtime.apply(key, device_id, points, captured_at=now, simulation=True)["accepted"]
        return applied

    async def _run(self, key: Key) -> None:
        interval = self.runtime.settings.SCADA_SIMULATOR_INTERVAL_MS / 1000
        while True:
            try:
                await asyncio.to_thread(self.step, key)
            except asyncio.CancelledError:
                raise
            except Exception as e:   # keep simulating; a DB hiccup must not kill the task
                log.warning("simulator tick failed: %s", type(e).__name__)
            await asyncio.sleep(interval)
