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

VIDC projects (Phase 3A, metadata.template = "vidc-pump-house-v1"): devices carrying `templateDevice`
get their values from the VIDC process model (vidc_plant.VidcPlant: duty rotation, the tender start /
stop sequence, MW / PF, PT100 temperatures, 110 V DC bus). Each tick advances the model by the
simulator interval. VIDC fault scenarios (vidc_plant.SCENARIOS, e.g. power_cap, winding_overtemp,
dc_undervoltage, lube_no_flow) are set with the same faults call (`scenarios`). wireBreak / commLoss
work on VIDC projects as on any other; a tag the model does not know keeps the generic pattern.
"""
from __future__ import annotations

import asyncio
import logging
import math
from typing import Any

from bson import ObjectId

from .live_runtime import Key, LiveRuntime
from .plc import Scaling, encoding_of
from .vidc_plant import PHASE_S, SCENARIOS, TEMPLATE_KEY as VIDC_TEMPLATE, VidcPlant, to_raw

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


def vidc_raw(tag: dict[str, Any], value: Any) -> Any:
    """A VIDC model value -> the raw value of this tag, through the tag's own (possibly edited) scaling."""
    if tag["area"] in ("di", "do"):
        return bool(value)
    data_type = encoding_of(tag)["dataType"]
    if data_type == "bit":
        return bool(value)
    return to_raw(float(value), tag.get("scaling") or Scaling().model_dump(), data_type)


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
        self._templates: dict[Key, str | None] = {}
        self._plants: dict[Key, VidcPlant] = {}
        self.vidc_seconds_per_tick: float | None = None   # model seconds per tick (default: the interval)

    def faults(self, key: Key) -> dict[str, list[str]]:
        """wireBreak / commLoss always; `scenarios` only while VIDC scenarios are set (Phase 2A clients unchanged)."""
        f = self._faults.get(key, {})
        out = {"wireBreak": sorted(f.get("wireBreak", ())), "commLoss": sorted(f.get("commLoss", ()))}
        if f.get("scenarios"):
            out["scenarios"] = sorted(f["scenarios"])
        return out

    def set_faults(self, key: Key, wire_break: set[str], comm_loss: set[str],
                   scenarios: set[str] = frozenset()) -> dict[str, list[str]]:
        unknown = set(scenarios) - set(SCENARIOS)
        if unknown:
            raise ValueError(f"unknown VIDC scenario(s): {', '.join(sorted(unknown))}")
        if wire_break or comm_loss or scenarios:
            self._faults[key] = {"wireBreak": set(wire_break), "commLoss": set(comm_loss), "scenarios": set(scenarios)}
        else:
            self._faults.pop(key, None)
        return self.faults(key)

    def template(self, key: Key) -> str | None:
        """The project's metadata.template (read once per simulator run)."""
        if key not in self._templates:
            doc = self.runtime.db().scada("scada_projects").find_one({"_id": ObjectId(key[1]), "owner": ObjectId(key[0])},
                                                                      {"metadata": 1})
            self._templates[key] = ((doc or {}).get("metadata") or {}).get("template")
        return self._templates[key]

    def plant(self, key: Key) -> VidcPlant | None:
        """The VIDC process model of a VIDC project (created on first use, in steady state with 3 duty pumps)."""
        if self.template(key) != VIDC_TEMPLATE:
            return None
        if key not in self._plants:
            self._plants[key] = VidcPlant(t0=PHASE_S)
        return self._plants[key]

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
        self._plants.pop(key, None)
        self._templates.pop(key, None)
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
        plant = self.plant(key)
        model: dict[tuple[str, str, int], Any] = {}
        if plant is not None:
            plant.set_scenarios(faults.get("scenarios", set()))
            plant.step(self.vidc_seconds_per_tick or self.runtime.settings.SCADA_SIMULATOR_INTERVAL_MS / 1000)
            model = plant.point_values()
        for device_id, device in cfg.devices.items():
            if not device.get("enabled", True):
                continue
            if device_id in faults.get("commLoss", ()):
                applied += self.runtime.apply(key, device_id, [], captured_at=now, simulation=True, comm_error=True)["accepted"]
                continue
            tags = cfg.by_point.get(device_id, {}).values()
            broken = faults.get("wireBreak", set())
            tkey = device.get("templateDevice") if model else None
            points = []
            for t in tags:
                if t["tagId"] in broken and t["area"] == "ai":
                    raw = wire_break_raw(t)
                elif tkey and (tkey, t["area"], int(t["address"])) in model:
                    raw = vidc_raw(t, model[(tkey, t["area"], int(t["address"]))])
                else:
                    raw = simulated_raw(t, tick)
                points.append((t["area"], int(t["address"]), raw, None))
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
