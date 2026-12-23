"""VIDC Lift Irrigation Pump House project template (Phase 3A, templateKey "vidc-pump-house-v1").

Builds, from the shared tag map in vidc_plant.py:
  * 4 read-only Modbus TCP PLC profiles (VIDC-PLC-1, VIDC-HT-LT, VIDC-TEMP, VIDC-DCDB) on one host,
    unit ids 1..4, each stored with `templateDevice` (plc1 / htlt / temp / dcdb) so the simulator can
    find its points even after an engineer renames a device or a tag;
  * 105 tags: bool DI / coils, 4-20 mA loops (NAMUR diagnostics), int16 PT100 (0.1 degC), float32 MFM
    registers, `trackRunHours: true` on VIDC.P01.Run..VIDC.P04.Run (false on the lube boosters);
  * the VIDC ISA-18.2 alarm rules (VIDC_RULES; also the "vidc-pump-house-v1" alarm-rule template).

Read-only supervision: nothing here writes to a PLC.
"""
from __future__ import annotations

from typing import Any

from .vidc_plant import (BEARING_HIGH_C, BEARING_TRIP_C, BREAKERS, DC_OVER_V, DC_UNDER_V, DEFAULT_HOST, DEFAULT_PORT,
                         DEVICES, POWER_CAP_MW, PROJECT_DESCRIPTION, PROJECT_NAME, PUMPS, TAGS, TEMPLATE_KEY,
                         WINDING_HIGH_C, WINDING_TRIP_C, device_ranges, register_type, scaling_of)

__all__ = ["TEMPLATE_KEY", "PROJECT_NAME", "PROJECT_DESCRIPTION", "VIDC_RULES", "device_bodies", "tag_specs"]

WINDINGS = ("WindingR", "WindingY", "WindingB")
BEARINGS = (("BearingDE", "motor DE bearing"), ("BearingNDE", "motor NDE bearing"), ("ThrustBearing", "pump thrust bearing"))
LOOP_TAGS = [t for t in TAGS if t["kind"] == "4-20mA"]


def device_bodies(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> list[dict[str, Any]]:
    """PlcDeviceIn bodies (plus `templateDevice`) of the four VIDC devices."""
    out = []
    for d in DEVICES:
        out.append({"templateDevice": d["key"], "name": d["name"], "tagPrefix": d["tagPrefix"], "protocol": "modbus_tcp",
                    "host": host, "port": port, "unitId": d["unitId"], **device_ranges(d["key"]),
                    "aiRegister": "input", "pollIntervalMs": 1000, "enabled": True, "description": d["description"]})
    return out


def tag_specs(device_key: str) -> list[dict[str, Any]]:
    """PlcTagEdit-shaped fields (plus area / address) for every tag of one device."""
    out = []
    for t in TAGS:
        if t["device"] != device_key:
            continue
        spec: dict[str, Any] = {"area": t["area"], "address": t["address"], "alias": t["alias"],
                                "description": t["description"], "engineeringUnit": t["unit"]}
        if t["area"] == "ai":
            spec["scaling"] = scaling_of(t)
            spec["dataType"] = register_type(t)
            if t["kind"] == "float32":
                spec["wordOrder"] = "ABCD"
            if t["kind"] == "4-20mA":
                spec["diagnostics"] = {"kind": "4-20mA"}
        if t["trackRunHours"] is not None:
            spec["trackRunHours"] = t["trackRunHours"]
        out.append(spec)
    return out


def _rule(key: str, alias: str, type_: str, severity: str, message: str, threshold: float | None = None,
          deadband: float = 0.0, delay: float = 0.0) -> dict[str, Any]:
    r: dict[str, Any] = {"ruleKey": f"vidc.{key}", "alias": alias, "type": type_, "severity": severity, "message": message}
    if threshold is not None:
        r.update(threshold=threshold, deadband=deadband)
    if delay:
        r["delaySeconds"] = delay
    return r


def _rules() -> tuple[dict[str, Any], ...]:
    r: list[dict[str, Any]] = [
        # ── Process ──
        _rule("sump.hi", "VIDC.Sump.Level", "HI", "HIGH", "Sump level HIGH (>= 8.5 m)", 8.5, 0.1),
        _rule("sump.lo", "VIDC.Sump.Level", "LO", "HIGH", "Sump level LOW: VT pump submergence risk (<= 2.5 m)", 2.5, 0.1),
        _rule("header.pressure.hi", "VIDC.Header.Pressure", "HI", "HIGH", "Delivery header pressure HIGH (>= 8.0 bar)", 8.0, 0.2),
        _rule("header.pressure.lo", "VIDC.Header.Pressure", "LO", "MEDIUM", "Delivery header pressure LOW (<= 1.5 bar)", 1.5, 0.2, delay=30),
    ]
    for t in LOOP_TAGS:
        r.append(_rule(f"loop.{t['alias'][5:].lower()}.wirebreak", t["alias"], "WIRE_BREAK", "HIGH",
                       f"{t['description']} 4-20 mA loop: wire break / out of range"))
    # ── Pumps & MBFVs ──
    for n in PUMPS:
        p = f"VIDC.P0{n}"
        r += [_rule(f"p0{n}.fault", f"{p}.Fault", "DIGITAL_TRUE", "CRITICAL", f"P-0{n} VT pump fault / trip"),
              _rule(f"p0{n}.mbfv.torque", f"{p}.MBFV.TorqueTrip", "DIGITAL_TRUE", "HIGH", f"P-0{n} MBFV actuator torque trip")]
    # ── Mechanical / thermal (PT100 scanner) ──
    for n in PUMPS:
        for w in WINDINGS:
            a = f"VIDC.Temp.P0{n}.{w}"
            r += [_rule(f"temp.p0{n}.{w.lower()}.high", a, "HI", "HIGH", f"P-0{n} stator {w[-1]} winding temperature HIGH (>= {WINDING_HIGH_C:g} degC)", WINDING_HIGH_C, 2.0),
                  _rule(f"temp.p0{n}.{w.lower()}.trip", a, "HIHI", "CRITICAL", f"P-0{n} stator {w[-1]} winding temperature TRIP (>= {WINDING_TRIP_C:g} degC)", WINDING_TRIP_C, 2.0)]
        for b, label in BEARINGS:
            a = f"VIDC.Temp.P0{n}.{b}"
            r += [_rule(f"temp.p0{n}.{b.lower()}.high", a, "HI", "HIGH", f"P-0{n} {label} temperature HIGH (>= {BEARING_HIGH_C:g} degC)", BEARING_HIGH_C, 1.5),
                  _rule(f"temp.p0{n}.{b.lower()}.trip", a, "HIHI", "CRITICAL", f"P-0{n} {label} temperature TRIP (>= {BEARING_TRIP_C:g} degC)", BEARING_TRIP_C, 1.5)]
        r.append(_rule(f"temp.p0{n}.thrustoil.low", f"VIDC.Temp.P0{n}.ThrustOilLow", "DIGITAL_TRUE", "HIGH", f"P-0{n} thrust bearing oil level LOW"))
    # ── Forced water lubrication & cooling ──
    r += [_rule("lube.noflow", "VIDC.Lube.FlowOK", "DIGITAL_FALSE", "CRITICAL", "Forced water lubrication: NO FLOW", delay=5),
          _rule("lube.filter.dp", "VIDC.Lube.FilterHighDP", "DIGITAL_TRUE", "MEDIUM", "Lube pressure filter high differential pressure"),
          _rule("lube.duty.trip", "VIDC.Lube.DutyBooster.Trip", "DIGITAL_TRUE", "HIGH", "Lube duty booster pump trip"),
          _rule("lube.standby.trip", "VIDC.Lube.StandbyBooster.Trip", "DIGITAL_TRUE", "HIGH", "Lube standby booster pump trip"),
          _rule("lube.oht.low", "VIDC.Lube.OHT.LevelLow", "DIGITAL_TRUE", "HIGH", "Lube overhead tank level LOW")]
    # ── Electrical: 6.6 kV HT, APFC, 415 V LT ──
    names = {"INC01": "INC-01", "BC01": "BC-01", "INC02": "INC-02"}
    for br in BREAKERS:
        r += [_rule(f"ht.{br.lower()}.autotrip", f"VIDC.HT.{br}.AutoTrip", "DIGITAL_TRUE", "CRITICAL", f"{names[br]} VCB auto-trip (protection operated)"),
              _rule(f"ht.{br.lower()}.tcs", f"VIDC.HT.{br}.TCHealthy", "DIGITAL_FALSE", "HIGH", f"{names[br]} VCB trip circuit UNHEALTHY")]
    r += [_rule("ht.interlock", "VIDC.HT.Interlock.OK", "DIGITAL_FALSE", "CRITICAL", "2-of-3 incomer / bus coupler interlock VIOLATED"),
          _rule("ht.power.cap", "VIDC.HT.ActivePower", "HI", "HIGH", f"Total active power above the {POWER_CAP_MW:g} MW tender cap", POWER_CAP_MW, 0.02),
          _rule("ht.pf.low", "VIDC.HT.PowerFactor", "LO", "MEDIUM", "Low power factor (< 0.95 lagging; target 0.98)", 0.95, 0.005, delay=10),
          _rule("apfc.cap.earthfault", "VIDC.APFC.CapEarthFault", "DIGITAL_TRUE", "CRITICAL", "APFC capacitor bank EARTH FAULT"),
          _rule("lt.acb.trip", "VIDC.LT.ACB.Trip", "DIGITAL_TRUE", "HIGH", "415 V LT auxiliary ACB trip")]
    # ── 110 V DCDB ──
    r += [_rule("dcdb.undervoltage", "VIDC.DCDB.BusVoltage", "LO", "CRITICAL", f"110 V DC bus UNDER-VOLTAGE (< {DC_UNDER_V:g} V)", DC_UNDER_V, 1.0),
          _rule("dcdb.overvoltage", "VIDC.DCDB.BusVoltage", "HI", "HIGH", f"110 V DC bus OVER-VOLTAGE (> {DC_OVER_V:g} V)", DC_OVER_V, 1.0),
          _rule("dcdb.earthfault", "VIDC.DCDB.EarthFault", "DIGITAL_TRUE", "HIGH", "110 V DC EARTH FAULT"),
          _rule("dcdb.charger1.acfail", "VIDC.DCDB.Charger1.ACFail", "DIGITAL_TRUE", "HIGH", "Battery charger 1 AC supply FAIL"),
          _rule("dcdb.charger2.acfail", "VIDC.DCDB.Charger2.ACFail", "DIGITAL_TRUE", "HIGH", "Battery charger 2 AC supply FAIL"),
          _rule("dcdb.charger.fail", "VIDC.DCDB.ChargerFail", "DIGITAL_TRUE", "HIGH", "Battery charger FAIL"),
          _rule("dcdb.dcfail", "VIDC.DCDB.DCFail", "DIGITAL_TRUE", "CRITICAL", "110 V DC supply FAIL")]
    # ── PLC communication ──
    first = {d["key"]: next(t["alias"] for t in TAGS if t["device"] == d["key"]) for d in DEVICES}
    for d in DEVICES:
        r.append(_rule(f"{d['key']}.commloss", first[d["key"]], "COMM_LOSS", "CRITICAL", f"{d['name']} communication lost"))
    return tuple(r)


VIDC_RULES: tuple[dict[str, Any], ...] = _rules()
