"""VIDC Lift Irrigation Pump House: tag map and process model (Phase 3A). Pure Python, no dependencies.

This file exists twice, byte for byte:
  engine/scada_engine/vidc_plant.py     the engine's VIDC template and simulator
  desktop/scada_gateway/vidc_plant.py   the virtual VIDC Modbus TCP PLC (mock_plc --vidc)
A test on each side (test_phase3a_vidc.py / test_vidc_mock_plc.py) fails if the copies differ, so the
simulated plant and the virtual PLC always serve the same addresses and the same behaviour.

Template "vidc-pump-house-v1": four read-only Modbus TCP devices on one host, unit ids 1..4
(DEFAULT_HOST:DEFAULT_PORT; point the gateway at the virtual PLC with an address override):
  plc1   VIDC-PLC-1   process, 4 x 6.6 kV HT VT pumps P-01..P-04, MBFVs, forced water lube & cooling
  htlt   VIDC-HT-LT   6.6 kV HT VCBs INC-01 / BC-01 / INC-02, HT multi-function meter (float32), APFC,
                      415 V LT auxiliary ACB
  temp   VIDC-TEMP    PT100 temperature scanner (int16, 0.1 degC per count) + thrust bearing oil level DIs
  dcdb   VIDC-DCDB    110 V DC bus, load current, earth leakage, chargers and DC alarms
Tag kinds: bool (DI / coil), 4-20mA (register counts 4000..20000 = 4..20 mA), int16 (0.1 degC),
float32 (two registers, ABCD), uint16 (plain count).

Process model (deterministic; t in seconds):
  Duty: a rotating 2-3 pump schedule (PHASE_S per step). A tripped or Local pump is replaced by the
  next available one (standby changeover).
  Start sequence (tender): lube booster ON -> LUBE_DELAY_S with lube flow proven -> VT motor + APFC
  stage ON -> MBFV opens (MBFV_TRAVEL_S). Stop: MBFV closes -> motor OFF -> booster OFF after
  POST_LUBE_S. A running pump trips on lost lube flow (LUBE_TRIP_S), winding >= 130 degC or
  bearing / thrust >= 90 degC; a trip resets FAULT_RESET_S after its cause has cleared.
  Power: ~1.6 MW with 2 pumps, ~2.0 MW with 3 (brushing ~2.1 MW now and then), against the 2.15 MW
  cap; PF ~0.97-0.99 lagging with the APFC in service; 110 V DC bus ~110-112 V; PT100s heat while a
  pump runs and cool when it stops.
  Scenarios (SCENARIOS) inject the faults the VIDC alarm rules supervise.
"""
from __future__ import annotations

import math
from typing import Any

TEMPLATE_KEY = "vidc-pump-house-v1"
PROJECT_NAME = "VIDC Lift Irrigation Pump House"
PROJECT_DESCRIPTION = ("SpaceIoT VIDC lift irrigation pump house: 4 x 6.6 kV HT VT pumps, HT switchgear + APFC, "
                       "415 V LT, PT100 scanner and 110 V DCDB (read-only Modbus TCP supervision)")
DEFAULT_HOST = "192.168.10.20"
DEFAULT_PORT = 502
PUMPS = (1, 2, 3, 4)
BREAKERS = ("INC01", "BC01", "INC02")
POWER_CAP_MW = 2.15
PF_TARGET = 0.98
WINDING_HIGH_C, WINDING_TRIP_C = 110.0, 130.0
BEARING_HIGH_C, BEARING_TRIP_C = 75.0, 90.0
DC_NOMINAL_V, DC_UNDER_V, DC_OVER_V = 110.0, 100.0, 125.0

DEVICES: tuple[dict[str, Any], ...] = (
    {"key": "plc1", "name": "VIDC-PLC-1", "tagPrefix": "VIDC_PLC1", "unitId": 1,
     "description": "Process PLC: sump, header, VT pumps P-01..P-04, MBFVs, forced water lube & cooling"},
    {"key": "htlt", "name": "VIDC-HT-LT", "tagPrefix": "VIDC_HTLT", "unitId": 2,
     "description": "6.6 kV HT VCBs, HT multi-function meter (float32), APFC panel, 415 V LT auxiliary"},
    {"key": "temp", "name": "VIDC-TEMP", "tagPrefix": "VIDC_TEMP", "unitId": 3,
     "description": "PT100 temperature scanner (int16, 0.1 degC) and thrust bearing oil level"},
    {"key": "dcdb", "name": "VIDC-DCDB", "tagPrefix": "VIDC_DCDB", "unitId": 4,
     "description": "110 V DCDB: DC bus, load current, earth leakage, chargers and DC alarms"},
)


def _t(device: str, area: str, address: int, alias: str, description: str, kind: str,
       unit: str | None = None, eu: tuple[float, float] | None = None, track: bool | None = None) -> dict[str, Any]:
    return {"device": device, "area": area, "address": address, "alias": alias, "description": description,
            "kind": kind, "unit": unit, "euMin": eu[0] if eu else None, "euMax": eu[1] if eu else None,
            "trackRunHours": track}


def _build_tags() -> tuple[dict[str, Any], ...]:
    out: list[dict[str, Any]] = []
    # ── VIDC-PLC-1 ──
    out += [_t("plc1", "ai", 0, "VIDC.Sump.Level", "Sump water level (LT-101)", "4-20mA", "m", (0, 10)),
            _t("plc1", "ai", 1, "VIDC.Header.Pressure", "Delivery header pressure (PT-101)", "4-20mA", "bar", (0, 10)),
            _t("plc1", "ai", 2, "VIDC.Header.Flow", "Delivery flow (FT-101)", "4-20mA", "m3/h", (0, 2500))]
    for n in PUMPS:
        p, b = f"VIDC.P0{n}", (n - 1) * 6
        out += [_t("plc1", "di", b, f"{p}.Run", f"P-0{n} 6.6 kV VT pump run feedback", "bool", track=True),
                _t("plc1", "di", b + 1, f"{p}.Fault", f"P-0{n} fault / trip", "bool"),
                _t("plc1", "di", b + 2, f"{p}.Remote", f"P-0{n} Local / Remote selector (ON = Remote)", "bool"),
                _t("plc1", "di", b + 3, f"{p}.MBFV.Open", f"P-0{n} MBFV open limit", "bool"),
                _t("plc1", "di", b + 4, f"{p}.MBFV.Closed", f"P-0{n} MBFV closed limit", "bool"),
                _t("plc1", "di", b + 5, f"{p}.MBFV.TorqueTrip", f"P-0{n} MBFV actuator torque trip", "bool"),
                _t("plc1", "ai", 2 + n, f"{p}.MotorCurrent", f"P-0{n} HT motor current", "4-20mA", "A", (0, 100)),
                _t("plc1", "do", n - 1, f"{p}.StartCmd", f"P-0{n} start command (PLC output, supervised read-only)", "bool")]
    out += [_t("plc1", "di", 24, "VIDC.Lube.DutyBooster.Run", "Lube & cooling duty booster pump running", "bool", track=False),
            _t("plc1", "di", 25, "VIDC.Lube.DutyBooster.Trip", "Lube & cooling duty booster pump trip", "bool"),
            _t("plc1", "di", 26, "VIDC.Lube.StandbyBooster.Run", "Lube & cooling standby booster pump running", "bool", track=False),
            _t("plc1", "di", 27, "VIDC.Lube.StandbyBooster.Trip", "Lube & cooling standby booster pump trip", "bool"),
            _t("plc1", "di", 28, "VIDC.Lube.FlowOK", "Forced water lubrication flow proven", "bool"),
            _t("plc1", "di", 29, "VIDC.Lube.FilterHighDP", "Lube pressure filter high differential pressure", "bool"),
            _t("plc1", "di", 30, "VIDC.Lube.OHT.LevelLow", "Lube overhead tank level low", "bool"),
            _t("plc1", "ai", 7, "VIDC.Lube.OHT.Level", "Lube overhead tank (OHT) level", "4-20mA", "m", (0, 5)),
            _t("plc1", "do", 4, "VIDC.Lube.DutyBooster.Cmd", "Duty booster start command (supervised read-only)", "bool")]
    # ── VIDC-HT-LT ──
    for i, br in enumerate(BREAKERS):
        label, b = {"INC01": "INC-01 incomer VCB", "BC01": "BC-01 bus coupler VCB", "INC02": "INC-02 incomer VCB"}[br], i * 4
        out += [_t("htlt", "di", b, f"VIDC.HT.{br}.Closed", f"{label} ON (closed)", "bool"),
                _t("htlt", "di", b + 1, f"VIDC.HT.{br}.AutoTrip", f"{label} auto-trip (protection operated)", "bool"),
                _t("htlt", "di", b + 2, f"VIDC.HT.{br}.SpringCharged", f"{label} closing spring charged", "bool"),
                _t("htlt", "di", b + 3, f"VIDC.HT.{br}.TCHealthy", f"{label} trip circuit healthy", "bool")]
    out += [_t("htlt", "di", 12, "VIDC.HT.Interlock.OK", "2-of-3 incomer / bus coupler interlock healthy", "bool"),
            _t("htlt", "di", 13, "VIDC.APFC.CapEarthFault", "APFC capacitor bank earth fault", "bool"),
            _t("htlt", "di", 14, "VIDC.LT.ACB.On", "415 V LT auxiliary ACB ON", "bool"),
            _t("htlt", "di", 15, "VIDC.LT.ACB.Trip", "415 V LT auxiliary ACB trip", "bool"),
            _t("htlt", "ai", 0, "VIDC.HT.Voltage", "HT MFM line voltage", "float32", "kV", (0, 12)),
            _t("htlt", "ai", 2, "VIDC.HT.Current", "HT MFM line current", "float32", "A", (0, 400)),
            _t("htlt", "ai", 4, "VIDC.HT.ActivePower", "HT MFM total active power (tender cap 2.15 MW)", "float32", "MW", (0, 3)),
            _t("htlt", "ai", 6, "VIDC.HT.Energy", "HT MFM active energy import", "float32", "MWh", (0, 1_000_000)),
            _t("htlt", "ai", 8, "VIDC.HT.PowerFactor", "HT MFM power factor (lagging; target 0.98)", "float32", None, (0, 1)),
            _t("htlt", "ai", 10, "VIDC.HT.Frequency", "HT MFM frequency", "float32", "Hz", (45, 55)),
            _t("htlt", "ai", 12, "VIDC.APFC.StagesOn", "APFC capacitor stages in service", "uint16", None, (0, 12)),
            _t("htlt", "ai", 13, "VIDC.LT.Voltage", "415 V LT bus voltage", "4-20mA", "V", (0, 500)),
            _t("htlt", "ai", 14, "VIDC.LT.Current", "415 V LT incomer current", "4-20mA", "A", (0, 1000))]
    # ── VIDC-TEMP (PT100 scanner) ──
    points = (("WindingR", "stator winding R"), ("WindingY", "stator winding Y"), ("WindingB", "stator winding B"),
              ("BearingDE", "motor DE bearing"), ("BearingNDE", "motor NDE bearing"), ("ThrustBearing", "pump thrust bearing"))
    for n in PUMPS:
        for j, (name, label) in enumerate(points):
            out.append(_t("temp", "ai", (n - 1) * 6 + j, f"VIDC.Temp.P0{n}.{name}", f"P-0{n} {label} PT100", "int16", "degC", (0, 200)))
        out.append(_t("temp", "di", n - 1, f"VIDC.Temp.P0{n}.ThrustOilLow", f"P-0{n} thrust bearing oil level low", "bool"))
    # ── VIDC-DCDB ──
    out += [_t("dcdb", "ai", 0, "VIDC.DCDB.BusVoltage", "110 V DC bus voltage", "4-20mA", "V", (0, 150)),
            _t("dcdb", "ai", 1, "VIDC.DCDB.LoadCurrent", "110 V DC load current", "4-20mA", "A", (0, 100)),
            _t("dcdb", "ai", 2, "VIDC.DCDB.EarthLeakage", "DC earth leakage current (relay set 1-7 mA)", "4-20mA", "mA", (0, 10)),
            _t("dcdb", "di", 0, "VIDC.DCDB.Charger1.ACFail", "Battery charger 1 AC supply fail", "bool"),
            _t("dcdb", "di", 1, "VIDC.DCDB.Charger2.ACFail", "Battery charger 2 AC supply fail", "bool"),
            _t("dcdb", "di", 2, "VIDC.DCDB.ChargerFail", "Battery charger fail", "bool"),
            _t("dcdb", "di", 3, "VIDC.DCDB.EarthFault", "DC earth fault", "bool"),
            _t("dcdb", "di", 4, "VIDC.DCDB.DCFail", "DC supply fail", "bool")]
    return tuple(out)


TAGS: tuple[dict[str, Any], ...] = _build_tags()
TAGS_BY_ALIAS = {t["alias"]: t for t in TAGS}
TAGS_BY_POINT = {(t["device"], t["area"], t["address"]): t for t in TAGS}
WIDTH = {"bool": 1, "4-20mA": 1, "int16": 1, "uint16": 1, "float32": 2}


def device_ranges(device: str) -> dict[str, dict[str, int]]:
    """{di|do|ai: {start, count}} covering every tag of one device (float32 tags take two registers)."""
    out = {}
    for area in ("di", "do", "ai"):
        ends = [t["address"] + WIDTH[t["kind"]] for t in TAGS if t["device"] == device and t["area"] == area]
        out[area] = {"start": 0, "count": max(ends) if ends else 0}
    return out


def scaling_of(tag: dict[str, Any]) -> dict[str, float] | None:
    """Engine scaling (raw -> EU) for a register tag: 4-20 mA counts, int16 tenths, identity otherwise."""
    if tag["area"] != "ai":
        return None
    lo, hi = float(tag["euMin"]), float(tag["euMax"])
    if tag["kind"] == "4-20mA":
        return {"rawMin": 4000.0, "rawMax": 20000.0, "euMin": lo, "euMax": hi}
    if tag["kind"] == "int16":
        return {"rawMin": lo * 10, "rawMax": hi * 10, "euMin": lo, "euMax": hi}
    return {"rawMin": lo, "rawMax": hi, "euMin": lo, "euMax": hi}


def register_type(tag: dict[str, Any]) -> str | None:
    """The engine's AI register dataType of a tag (None for DI / coils)."""
    if tag["area"] != "ai":
        return None
    return {"4-20mA": "uint16", "int16": "int16", "uint16": "uint16", "float32": "float32"}[tag["kind"]]


def to_raw(value: Any, scaling: dict[str, float] | None, data_type: str | None) -> Any:
    """Engineering value -> the raw value a gateway delivers (bool for DI / coils, decoded register otherwise)."""
    if scaling is None or data_type is None:
        return bool(value)
    frac = (float(value) - scaling["euMin"]) / (scaling["euMax"] - scaling["euMin"])
    raw = scaling["rawMin"] + frac * (scaling["rawMax"] - scaling["rawMin"])
    if data_type == "float32":
        return round(raw, 4)
    if data_type == "bit":
        return bool(value)
    lo, hi = {"int16": (-32768, 32767), "int32": (-2 ** 31, 2 ** 31 - 1), "uint32": (0, 2 ** 32 - 1)}.get(data_type, (0, 65535))
    return int(max(lo, min(hi, round(raw))))


# ─── Process model ───────────────────────────────────────────────────────────

PHASE_S = 600.0
DUTY_SETS = ((1, 2), (1, 2, 3), (2, 3), (2, 3, 4), (3, 4), (3, 4, 1), (4, 1), (4, 1, 2))
LUBE_DELAY_S = 8.0
LUBE_PROVE_S = 3.0
MBFV_TRAVEL_S = 15.0
POST_LUBE_S = 10.0
LUBE_TRIP_S = 20.0
FAULT_RESET_S = 60.0
AMBIENT_C = 34.0
AUX_MW = 0.04
PUMP_MW = {1: 0.85, 2: 0.78, 3: 0.655, 4: 0.6}   # per pump at full valve opening, by pumps in parallel
TEMP_POINTS = ("WindingR", "WindingY", "WindingB", "BearingDE", "BearingNDE", "ThrustBearing")
RUN_TEMP_C = {"WindingR": 78.0, "WindingY": 79.5, "WindingB": 77.0, "BearingDE": 52.0, "BearingNDE": 48.0, "ThrustBearing": 58.0}
HEAT_TAU_S, COOL_TAU_S, FAULT_TAU_S = 180.0, 400.0, 15.0

SCENARIOS: dict[str, str] = {
    "power_cap": "All duty pumps loaded so total active power exceeds the 2.15 MW cap",
    "low_pf": "APFC out of service: power factor falls to ~0.90",
    "capacitor_earth_fault": "APFC capacitor earth fault: bank tripped, power factor falls",
    "vcb_trip": "INC-02 VCB auto-trips; bus coupler BC-01 closes to feed the bus",
    "trip_circuit_unhealthy": "INC-01 trip circuit supervision unhealthy",
    "interlock_violation": "INC-01, BC-01 and INC-02 all closed: 2-of-3 interlock violated",
    "winding_overtemp": "P-01 stator windings overheat (HIGH, then TRIP at 130 degC)",
    "bearing_overtemp": "P-02 DE and thrust bearings overheat (HIGH, then TRIP at 90 degC)",
    "thrust_oil_low": "P-03 thrust bearing oil level low",
    "lube_no_flow": "Forced water lubrication flow lost (running pumps trip after 20 s)",
    "booster_trip": "Duty lube booster trips; standby booster takes over",
    "filter_high_dp": "Lube pressure filter high differential pressure",
    "oht_low": "Lube overhead tank level low",
    "dc_undervoltage": "Both chargers lose AC: battery discharges below 100 V",
    "dc_overvoltage": "Charger fault boosts the DC bus above 125 V",
    "dc_earth_fault": "DC earth leakage rises to ~4.5 mA: DC earth fault",
    "charger_fail": "Battery charger fail",
    "mbfv_torque_trip": "P-04 MBFV actuator torque trip",
}


class Pump:
    def __init__(self, n: int):
        self.n = n
        self.stage = "stopped"         # stopped | lube | running | closing
        self.stage_t = 0.0             # seconds in the current stage
        self.valve = 0.0               # MBFV position 0 closed .. 1 open
        self.post_lube = 0.0           # seconds of lube still wanted after a stop
        self.fault = False
        self.fault_cause: str | None = None
        self.fault_clear_t = 0.0       # seconds since the trip cause cleared
        self.no_lube_t = 0.0
        self.remote = True
        self.temps = {k: AMBIENT_C for k in TEMP_POINTS}

    @property
    def motor_on(self) -> bool:
        return self.stage in ("running", "closing")

    @property
    def wants_lube(self) -> bool:
        return self.stage != "stopped" or self.post_lube > 0

    def set_stage(self, stage: str) -> None:
        self.stage, self.stage_t = stage, 0.0


class VidcPlant:
    """The VIDC pump house process. step(dt) advances it; values() gives every tag's EU value."""

    def __init__(self, t0: float = 0.0, scenarios: set[str] | None = None):
        self.t = t0
        self.scenarios: set[str] = set(scenarios or ())
        self.pumps = {n: Pump(n) for n in PUMPS}
        self.energy_mwh = 12450.0
        self.dc_v = 111.0
        self.booster_t = 0.0           # seconds the lube booster has run continuously
        self.bc_closed_by_changeover = False
        self.inc02_tripped_t = 0.0
        # Start in steady state with the first duty set running, so values are realistic at once.
        for n in self.duty_set():
            p = self.pumps[n]
            p.set_stage("running")
            p.valve = 1.0
            p.temps = dict(RUN_TEMP_C)
        self.booster_t = LUBE_PROVE_S + 1

    # ── control ──────────────────────────────────────────────────────────────
    def set_scenarios(self, scenarios: set[str]) -> None:
        unknown = set(scenarios) - set(SCENARIOS)
        if unknown:
            raise ValueError(f"unknown VIDC scenario(s): {', '.join(sorted(unknown))}")
        self.scenarios = set(scenarios)

    def duty_set(self) -> tuple[int, ...]:
        """Pumps the duty schedule wants running now: a tripped / Local pump is replaced by a spare."""
        wanted = DUTY_SETS[int(self.t // PHASE_S) % len(DUTY_SETS)]
        available = [n for n in PUMPS if not self.pumps[n].fault and self.pumps[n].remote]
        chosen = [n for n in wanted if n in available]
        for n in (*wanted, *PUMPS):
            if len(chosen) >= len(wanted):
                break
            if n in available and n not in chosen:
                chosen.append(n)
        return tuple(chosen)

    def start_pump(self, n: int) -> None:
        p = self.pumps[n]
        if p.stage == "stopped" and not p.fault:
            p.set_stage("lube")

    def stop_pump(self, n: int) -> None:
        p = self.pumps[n]
        if p.stage == "running":
            p.set_stage("closing")
        elif p.stage == "lube":
            p.set_stage("stopped")
            p.post_lube = POST_LUBE_S

    def _trip(self, p: Pump, cause: str) -> None:
        p.fault, p.fault_cause, p.fault_clear_t = True, cause, 0.0
        p.set_stage("stopped")
        p.post_lube = POST_LUBE_S

    # ── lube & cooling ───────────────────────────────────────────────────────
    def lube_demand(self) -> bool:
        return any(p.wants_lube for p in self.pumps.values())

    def duty_booster_tripped(self) -> bool:
        return "booster_trip" in self.scenarios

    def duty_booster_run(self) -> bool:
        return self.lube_demand() and not self.duty_booster_tripped()

    def standby_booster_run(self) -> bool:
        return self.lube_demand() and self.duty_booster_tripped()

    def lube_flow_ok(self) -> bool:
        running = self.duty_booster_run() or self.standby_booster_run()
        return running and self.booster_t >= LUBE_PROVE_S and "lube_no_flow" not in self.scenarios

    # ── step ─────────────────────────────────────────────────────────────────
    def step(self, dt: float = 1.0) -> None:
        self.t += dt
        if self.lube_demand():
            self.booster_t += dt
        else:
            self.booster_t = 0.0
        wanted = set(self.duty_set())
        for n, p in self.pumps.items():
            if n in wanted:
                self.start_pump(n)
            else:
                self.stop_pump(n)
        flow_ok = self.lube_flow_ok()
        for p in self.pumps.values():
            self._step_pump(p, dt, flow_ok)
        self._step_temps(dt)
        self.energy_mwh += self.active_power_mw() * dt / 3600.0
        self._step_dc(dt)
        self._step_breakers(dt)

    def _step_pump(self, p: Pump, dt: float, flow_ok: bool) -> None:
        p.stage_t += dt
        p.post_lube = max(0.0, p.post_lube - dt)
        if p.stage == "lube" and flow_ok and p.stage_t >= LUBE_DELAY_S:
            p.set_stage("running")                       # VT motor + APFC stage ON
        elif p.stage == "running":
            p.valve = min(1.0, p.valve + dt / MBFV_TRAVEL_S)
        elif p.stage == "closing":
            p.valve = max(0.0, p.valve - dt / MBFV_TRAVEL_S)
            if p.valve <= 0.0:
                p.set_stage("stopped")                   # motor OFF once the MBFV is closed
                p.post_lube = POST_LUBE_S
        if p.motor_on:
            p.no_lube_t = 0.0 if flow_ok else p.no_lube_t + dt
            if p.no_lube_t >= LUBE_TRIP_S:
                self._trip(p, "lube")
        else:
            p.no_lube_t = 0.0
            p.valve = 0.0 if p.stage == "stopped" else p.valve
        if p.fault:
            cause_active = {"lube": "lube_no_flow" in self.scenarios,
                            "winding": max(p.temps[k] for k in ("WindingR", "WindingY", "WindingB")) >= WINDING_HIGH_C,
                            "bearing": max(p.temps[k] for k in ("BearingDE", "BearingNDE", "ThrustBearing")) >= BEARING_HIGH_C}
            if cause_active.get(p.fault_cause or "", False):
                p.fault_clear_t = 0.0
            else:
                p.fault_clear_t += dt
                if p.fault_clear_t >= FAULT_RESET_S:
                    p.fault, p.fault_cause = False, None

    def _temp_target(self, p: Pump, point: str) -> tuple[float, float]:
        """(target degC, time constant s) for one PT100."""
        if p.motor_on:
            load = 0.6 + 0.4 * p.valve
            target = AMBIENT_C + (RUN_TEMP_C[point] - AMBIENT_C) * load + 1.5 * math.sin(self.t / 240 + p.n + len(point))
            if "winding_overtemp" in self.scenarios and p.n == 1 and point.startswith("Winding"):
                return 140.0, FAULT_TAU_S
            if "bearing_overtemp" in self.scenarios and p.n == 2 and point in ("BearingDE", "ThrustBearing"):
                return 96.0, FAULT_TAU_S
            return target, HEAT_TAU_S
        return AMBIENT_C + 0.5 * math.sin(self.t / 600 + p.n), COOL_TAU_S

    def _step_temps(self, dt: float) -> None:
        for p in self.pumps.values():
            for k in TEMP_POINTS:
                target, tau = self._temp_target(p, k)
                p.temps[k] += (target - p.temps[k]) * (1 - math.exp(-dt / tau))
            if p.motor_on and max(p.temps[k] for k in ("WindingR", "WindingY", "WindingB")) >= WINDING_TRIP_C:
                self._trip(p, "winding")
            elif p.motor_on and max(p.temps[k] for k in ("BearingDE", "BearingNDE", "ThrustBearing")) >= BEARING_TRIP_C:
                self._trip(p, "bearing")

    def _step_dc(self, dt: float) -> None:
        if "dc_undervoltage" in self.scenarios:
            target = 96.0
        elif "dc_overvoltage" in self.scenarios:
            target = 128.0
        else:
            target = 110.8 + 0.7 * math.sin(self.t / 300)
        self.dc_v += (target - self.dc_v) * (1 - math.exp(-dt / 10.0))

    def _step_breakers(self, dt: float) -> None:
        if "vcb_trip" in self.scenarios:
            self.inc02_tripped_t += dt
        else:
            self.inc02_tripped_t = 0.0

    # ── derived values ───────────────────────────────────────────────────────
    def running(self) -> list[Pump]:
        return [p for p in self.pumps.values() if p.motor_on]

    def apfc_in_service(self) -> bool:
        return not ({"low_pf", "capacitor_earth_fault"} & self.scenarios)

    def apfc_stages(self) -> int:
        return min(12, 3 * len(self.running())) if self.apfc_in_service() else 0

    def pump_mw(self, p: Pump) -> float:
        if not p.motor_on:
            return 0.0
        n = max(1, len(self.running()))
        each = PUMP_MW[min(n, 4)] * (1.12 if "power_cap" in self.scenarios else 1.0)
        return each * (0.35 + 0.65 * p.valve)

    def active_power_mw(self) -> float:
        if not self.running():
            return AUX_MW
        brush = 0.06 * max(0.0, math.sin(2 * math.pi * self.t / 1800)) ** 12   # now and then close to the cap
        return AUX_MW + sum(self.pump_mw(p) for p in self.running()) + 0.012 * math.sin(self.t / 37) + brush

    def power_factor(self) -> float:
        if not self.apfc_in_service():
            return 0.90 + 0.006 * math.sin(self.t / 41)
        return PF_TARGET + 0.008 * math.sin(self.t / 97)

    def ht_kv(self) -> float:
        return 6.6 + 0.05 * math.sin(self.t / 53)

    def frequency(self) -> float:
        return 50.0 + 0.04 * math.sin(self.t / 29)

    def ht_current(self) -> float:
        return self.active_power_mw() * 1000 / (math.sqrt(3) * self.ht_kv() * self.power_factor())

    def motor_current(self, p: Pump) -> float:
        return 0.0 if not p.motor_on else self.pump_mw(p) * 1000 / (math.sqrt(3) * self.ht_kv() * 0.9)

    def breakers(self) -> dict[str, dict[str, bool]]:
        tripped = "vcb_trip" in self.scenarios
        inc02 = not tripped
        bc = (tripped and self.inc02_tripped_t >= 3.0) or "interlock_violation" in self.scenarios
        out = {
            "INC01": {"Closed": True, "AutoTrip": False, "SpringCharged": True, "TCHealthy": "trip_circuit_unhealthy" not in self.scenarios},
            "BC01": {"Closed": bc, "AutoTrip": False, "SpringCharged": True, "TCHealthy": True},
            "INC02": {"Closed": inc02, "AutoTrip": tripped, "SpringCharged": not tripped, "TCHealthy": True},
        }
        return out

    def interlock_ok(self) -> bool:
        return sum(b["Closed"] for b in self.breakers().values()) <= 2

    def values(self) -> dict[str, Any]:
        """Every tag's engineering value (bool for DI / coils), by alias."""
        n_run = len(self.running())
        v: dict[str, Any] = {
            "VIDC.Sump.Level": 6.0 + 1.2 * math.sin(self.t / 1800) - 0.15 * n_run + 0.03 * math.sin(self.t / 13),
            "VIDC.Header.Pressure": (4.6 + 0.55 * n_run if n_run else 0.3) + 0.05 * math.sin(self.t / 17),
            "VIDC.Header.Flow": sum(640.0 * p.valve for p in self.running()) * (1 + 0.01 * math.sin(self.t / 23)),
        }
        flow_ok = self.lube_flow_ok()
        for n, p in self.pumps.items():
            pre = f"VIDC.P0{n}"
            torque = "mbfv_torque_trip" in self.scenarios and n == 4
            v.update({f"{pre}.Run": p.motor_on, f"{pre}.Fault": p.fault, f"{pre}.Remote": p.remote,
                      f"{pre}.MBFV.Open": p.valve >= 0.999, f"{pre}.MBFV.Closed": p.valve <= 0.001,
                      f"{pre}.MBFV.TorqueTrip": torque, f"{pre}.MotorCurrent": self.motor_current(p),
                      f"{pre}.StartCmd": p.stage in ("lube", "running")})
            for k in TEMP_POINTS:
                v[f"VIDC.Temp.P0{n}.{k}"] = round(p.temps[k], 1)
            v[f"VIDC.Temp.P0{n}.ThrustOilLow"] = "thrust_oil_low" in self.scenarios and n == 3
        oht = 0.8 if "oht_low" in self.scenarios else 3.5 + 0.2 * math.sin(self.t / 420)
        v.update({"VIDC.Lube.DutyBooster.Run": self.duty_booster_run(), "VIDC.Lube.DutyBooster.Trip": self.duty_booster_tripped(),
                  "VIDC.Lube.StandbyBooster.Run": self.standby_booster_run(), "VIDC.Lube.StandbyBooster.Trip": False,
                  "VIDC.Lube.FlowOK": flow_ok, "VIDC.Lube.FilterHighDP": "filter_high_dp" in self.scenarios,
                  "VIDC.Lube.OHT.Level": oht, "VIDC.Lube.OHT.LevelLow": oht < 1.0,
                  "VIDC.Lube.DutyBooster.Cmd": self.lube_demand()})
        for br, st in self.breakers().items():
            for k, val in st.items():
                v[f"VIDC.HT.{br}.{k}"] = val
        v.update({"VIDC.HT.Interlock.OK": self.interlock_ok(),
                  "VIDC.APFC.CapEarthFault": "capacitor_earth_fault" in self.scenarios,
                  "VIDC.LT.ACB.On": True, "VIDC.LT.ACB.Trip": False,
                  "VIDC.HT.Voltage": self.ht_kv(), "VIDC.HT.Current": self.ht_current(),
                  "VIDC.HT.ActivePower": self.active_power_mw(), "VIDC.HT.Energy": self.energy_mwh,
                  "VIDC.HT.PowerFactor": self.power_factor(), "VIDC.HT.Frequency": self.frequency(),
                  "VIDC.APFC.StagesOn": self.apfc_stages(),
                  "VIDC.LT.Voltage": 415.0 + 3.0 * math.sin(self.t / 71), "VIDC.LT.Current": 180.0 + 22.0 * n_run + 4 * math.sin(self.t / 19)})
        earth = "dc_earth_fault" in self.scenarios
        ac_fail = "dc_undervoltage" in self.scenarios
        v.update({"VIDC.DCDB.BusVoltage": self.dc_v, "VIDC.DCDB.LoadCurrent": 18.0 + 2.0 * math.sin(self.t / 90) + (4.0 if ac_fail else 0.0),
                  "VIDC.DCDB.EarthLeakage": 4.5 if earth else 0.3 + 0.05 * math.sin(self.t / 60),
                  "VIDC.DCDB.Charger1.ACFail": ac_fail, "VIDC.DCDB.Charger2.ACFail": ac_fail,
                  "VIDC.DCDB.ChargerFail": "charger_fail" in self.scenarios or "dc_overvoltage" in self.scenarios,
                  "VIDC.DCDB.EarthFault": earth, "VIDC.DCDB.DCFail": self.dc_v < 90.0})
        return v

    def point_values(self) -> dict[tuple[str, str, int], Any]:
        """values() keyed by (device key, area, address)."""
        vals = self.values()
        return {(t["device"], t["area"], t["address"]): vals[t["alias"]] for t in TAGS}
