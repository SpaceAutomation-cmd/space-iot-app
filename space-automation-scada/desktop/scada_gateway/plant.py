"""Pump House process model behind the virtual PLC (same addresses as the web HMI's demo profile).

  DI 0..5   P-01/P-02/P-03 run feedback + fault        DI 6..9  MBFV-01/02 open + closed limits
  DO 0..2   P-01/P-02/P-03 start command (coils)        DO 3..4  MBFV-01/02 open command
  AI 0..5   4-20 mA loops as register counts 4000..20000 (µA), in input registers AND mirrored in
            holding registers: sump level 0-6 m, discharge pressure 0-10 bar, header flow 0-600 m³/h,
            P-01/P-02/P-03 motor current 0-150 A

Control logic inside the "PLC": duty pumps P-01 (lead) and P-02 (lag) start on rising sump level and
stop on low level; P-03 is standby and runs while a duty pump is tripped. P-02 trips periodically
(when faults are enabled) so FAULT states and standby changeover can be seen. Valves take a few
seconds to travel (both limit switches off). Deterministic for a given seed.
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass, field

AI_RANGES = {  # address: (name, euMin, euMax)
    0: ("level", 0.0, 6.0), 1: ("pressure", 0.0, 10.0), 2: ("flow", 0.0, 600.0),
    3: ("current1", 0.0, 150.0), 4: ("current2", 0.0, 150.0), 5: ("current3", 0.0, 150.0),
}
AI_BY_NAME = {name: addr for addr, (name, _, _) in AI_RANGES.items()}
WIRE_BREAK_RAW = 1500   # 1.5 mA: below the 3.6 mA NAMUR limit


def eu_to_raw(value: float, eu_min: float, eu_max: float) -> int:
    frac = (value - eu_min) / (eu_max - eu_min)
    return int(round(4000 + 16000 * max(0.0, min(1.0, frac))))


@dataclass
class Valve:
    position: float = 0.0          # 0 closed .. 1 open
    travel_s: float = 4.0

    def step(self, command_open: bool, dt: float) -> None:
        target = 1.0 if command_open else 0.0
        delta = dt / self.travel_s
        self.position = min(target, self.position + delta) if target > self.position else max(target, self.position - delta)

    @property
    def open_limit(self) -> bool:
        return self.position >= 0.999

    @property
    def closed_limit(self) -> bool:
        return self.position <= 0.001


@dataclass
class PumpHousePlant:
    seed: int = 7
    faults: bool = True
    fault_period_s: float = 180.0
    fault_duration_s: float = 25.0
    sump_area_m2: float = 4.0
    pump_flow_m3h: float = 160.0
    time_scale: float = 3.0    # process runs 3x faster than real time, so a demo shows full pump cycles
    wire_break: set[str] = field(default_factory=set)   # names from AI_RANGES, e.g. {"flow"}
    t: float = 0.0
    level: float = 3.0
    cmd: list[bool] = field(default_factory=lambda: [False, False, False])
    run: list[bool] = field(default_factory=lambda: [False, False, False])
    fault: list[bool] = field(default_factory=lambda: [False, False, False])
    valves: list[Valve] = field(default_factory=lambda: [Valve(), Valve()])
    _start_delay: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0])

    def __post_init__(self) -> None:
        self._rng = random.Random(self.seed)
        unknown = self.wire_break - set(AI_BY_NAME)
        if unknown:
            raise ValueError(f"unknown wire-break signal(s) {sorted(unknown)}: use {sorted(AI_BY_NAME)}")

    # ── process ──────────────────────────────────────────────────────────────
    def inflow_m3h(self) -> float:
        return 230.0 + 90.0 * math.sin(2 * math.pi * self.t / 240.0)

    def step(self, dt: float = 1.0) -> None:
        self.t += dt
        pct = self.level / 6.0 * 100
        # P-02 trips periodically (fault latched for fault_duration_s)
        self.fault[1] = self.faults and (self.t % self.fault_period_s) >= self.fault_period_s - self.fault_duration_s
        # duty / standby control with hysteresis
        if pct >= 60:
            self.cmd[0] = True
        if pct >= 75:
            self.cmd[1] = True
        if pct <= 30:
            self.cmd[0] = self.cmd[1] = False
        duty_tripped = (self.cmd[0] and self.fault[0]) or (self.cmd[1] and self.fault[1])
        self.cmd[2] = duty_tripped
        for i in range(3):
            if self.cmd[i] and not self.fault[i]:
                self._start_delay[i] += dt
                self.run[i] = self._start_delay[i] >= 1.0   # feedback follows the command after 1 s
            else:
                self._start_delay[i] = 0.0
                self.run[i] = False
        running = sum(self.run)
        self.valves[0].step(running >= 1, dt)
        self.valves[1].step(running >= 2, dt)
        outflow = self.pump_flow_m3h * running * (0.35 + 0.65 * self.valves[0].position if running else 0)
        self.level += (self.inflow_m3h() - outflow) / 3600.0 / self.sump_area_m2 * dt * self.time_scale
        self.level = max(0.2, min(5.9, self.level))
        self._outflow = outflow

    # ── PLC image ────────────────────────────────────────────────────────────
    def eu_values(self) -> dict[str, float]:
        running = sum(self.run)
        noise = lambda a: self._rng.uniform(-a, a)   # noqa: E731
        flow = getattr(self, "_outflow", 0.0)
        return {
            "level": self.level,
            "pressure": (0.25 + noise(0.03)) if running == 0 else 2.6 + 0.9 * (running - 1) + noise(0.08),
            "flow": max(0.0, flow + (noise(4.0) if flow else 0.0)),
            "current1": 61.0 + noise(1.5) if self.run[0] else 0.0,
            "current2": 63.0 + noise(1.5) if self.run[1] else 0.0,
            "current3": 59.0 + noise(1.5) if self.run[2] else 0.0,
        }

    def discrete_inputs(self) -> list[bool]:
        v1, v2 = self.valves
        return [self.run[0], self.fault[0], self.run[1], self.fault[1], self.run[2], self.fault[2],
                v1.open_limit, v1.closed_limit, v2.open_limit, v2.closed_limit]

    def coils(self) -> list[bool]:
        running = sum(self.run)
        return [self.cmd[0], self.cmd[1], self.cmd[2], running >= 1, running >= 2]

    def analog_registers(self) -> list[int]:
        eu = self.eu_values()
        out = []
        for addr in range(6):
            name, lo, hi = AI_RANGES[addr]
            out.append(WIRE_BREAK_RAW if name in self.wire_break else eu_to_raw(eu[name], lo, hi))
        return out
