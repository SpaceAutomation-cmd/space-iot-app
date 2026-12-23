"""Phase 3A: VIDC Lift Irrigation Pump House template (POST /projects/vidc-demo), the VIDC process model
and simulator (tender start / stop sequence, MW / PF, PT100, 110 V DC, fault scenarios), the VIDC
ISA-18.2 alarm rules, and Phase 2B trends / run-hours / shift reports on a VIDC project."""
from __future__ import annotations

import csv
import io
from datetime import timedelta
from pathlib import Path

import pytest

from conftest import bearer
from plc_helpers import P, new_project, scada_user
from scada_engine import vidc_plant
from scada_engine.live_runtime import iso
from scada_engine.vidc_plant import (LUBE_DELAY_S, MBFV_TRAVEL_S, PHASE_S, POST_LUBE_S, POWER_CAP_MW, SCENARIOS, TAGS,
                                     TEMPLATE_KEY, VidcPlant, to_raw)
from scada_engine.vidc_template import VIDC_RULES

ROOT = Path(__file__).resolve().parents[2]
VIDC = "/api/v1/scada/projects/vidc-demo"


@pytest.fixture
def vidc(plc_client, raw_db, clock):
    c = plc_client
    clock.now = clock.now - timedelta(hours=3)   # room to advance without "future" timestamps
    uid = scada_user(raw_db, role="engineer", email="vidc@example.invalid", name="VIDC Engineer")
    r = c.post(VIDC, headers=bearer(uid))
    assert r.status_code == 201, r.text
    body = r.json()
    pid = body["project"]["id"]
    sim = c.app_state.simulator
    sim.vidc_seconds_per_tick = 1.0
    return c, uid, pid, body, sim, clock


def run(sim, clock, uid, pid, ticks: int) -> None:
    for _ in range(ticks):
        clock.advance(1)
        sim.step((uid, pid))


def snapshot(c, uid, pid) -> dict:
    r = c.get(f"{P}/{pid}/live", headers=bearer(uid))
    assert r.status_code == 200, r.text
    return {t["alias"]: t for t in r.json()["tags"]}


def active_rules(c, uid, pid) -> set[str]:
    r = c.get(f"{P}/{pid}/alarms", headers=bearer(uid))
    assert r.status_code == 200, r.text
    return {a["ruleKey"] for a in r.json()["alarms"] if a["state"] in ("ACTIVE_UNACK", "ACTIVE_ACK")}


# ─── 1. Template ─────────────────────────────────────────────────────────────

def test_vidc_demo_creates_devices_tags_and_rules(vidc):
    c, uid, pid, body, _, _ = vidc
    assert body["created"] is True and body["template"] == TEMPLATE_KEY
    assert body["project"]["template"] == TEMPLATE_KEY and body["project"]["role"] == "owner"
    devices = {d["name"]: d for d in body["devices"]}
    assert set(devices) == {"VIDC-PLC-1", "VIDC-HT-LT", "VIDC-TEMP", "VIDC-DCDB"}
    assert sorted(d["unitId"] for d in devices.values()) == [1, 2, 3, 4]
    assert all(d["host"] == "192.168.10.20" and d["port"] == 502 and d["protocol"] == "modbus_tcp" for d in devices.values())
    assert devices["VIDC-HT-LT"]["ai"] == {"start": 0, "count": 15} and devices["VIDC-TEMP"]["ai"]["count"] == 24
    assert body["tags"] == {"created": len(TAGS), "existing": 0, "skipped": 0, "templateTags": len(TAGS)}
    assert sum(d["tagCount"] for d in devices.values()) == len(TAGS) == 105

    tags = {t["alias"]: t for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    assert len(tags) == 105
    pt = tags["VIDC.Temp.P03.WindingY"]
    assert pt["encoding"]["dataType"] == "int16" and pt["scaling"] == {"rawMin": 0.0, "rawMax": 2000.0, "euMin": 0.0, "euMax": 200.0}
    mw = tags["VIDC.HT.ActivePower"]
    assert mw["encoding"] == {"dataType": "float32", "wordOrder": "ABCD", "bitIndex": None} and mw["registers"] == 2
    assert mw["engineeringUnit"] == "MW"
    level = tags["VIDC.Sump.Level"]
    assert level["diagnostics"]["kind"] == "4-20mA" and level["scaling"]["rawMin"] == 4000 and level["scaling"]["euMax"] == 10
    assert tags["VIDC.HT.INC01.Closed"]["dataType"] == "bool" and tags["VIDC.P02.StartCmd"]["area"] == "do"
    for n in (1, 2, 3, 4):
        run_tag = tags[f"VIDC.P0{n}.Run"]
        assert run_tag["trackRunHours"] is True and run_tag["runHoursTracked"] is True
    assert tags["VIDC.Lube.DutyBooster.Run"]["runHoursTracked"] is False   # alias ends in .Run, explicitly off

    rules = {r["ruleKey"]: r for r in c.get(f"{P}/{pid}/alarm-rules", headers=bearer(uid)).json()}
    assert len(rules) == len(VIDC_RULES) and body["alarmRules"]["created"] and not body["alarmRules"]["skipped"]
    assert rules["vidc.ht.power.cap"]["threshold"] == POWER_CAP_MW and rules["vidc.ht.power.cap"]["severity"] == "HIGH"
    assert rules["vidc.ht.pf.low"]["type"] == "LO" and rules["vidc.ht.pf.low"]["threshold"] == 0.95 and rules["vidc.ht.pf.low"]["severity"] == "MEDIUM"
    assert rules["vidc.apfc.cap.earthfault"]["severity"] == "CRITICAL"
    assert rules["vidc.dcdb.undervoltage"]["threshold"] == 100 and rules["vidc.dcdb.undervoltage"]["severity"] == "CRITICAL"
    assert rules["vidc.dcdb.overvoltage"]["threshold"] == 125 and rules["vidc.dcdb.overvoltage"]["severity"] == "HIGH"
    assert rules["vidc.temp.p01.windingr.high"]["threshold"] == 110 and rules["vidc.temp.p01.windingr.trip"]["threshold"] == 130
    assert rules["vidc.temp.p04.thrustbearing.high"]["threshold"] == 75 and rules["vidc.temp.p04.thrustbearing.trip"]["threshold"] == 90
    for k in ("vidc.lube.noflow", "vidc.lube.filter.dp", "vidc.lube.duty.trip", "vidc.temp.p02.thrustoil.low", "vidc.ht.inc02.autotrip",
              "vidc.ht.inc01.tcs", "vidc.ht.interlock", "vidc.dcdb.earthfault", "vidc.dcdb.charger1.acfail", "vidc.dcdb.charger.fail",
              "vidc.sump.hi", "vidc.sump.lo", "vidc.header.pressure.hi", "vidc.header.pressure.lo", "vidc.loop.sump.level.wirebreak",
              "vidc.plc1.commloss", "vidc.dcdb.commloss"):
        assert k in rules, k
    listed = {p["id"]: p for p in c.get("/api/v1/scada/projects", headers=bearer(uid)).json()}
    assert listed[pid]["template"] == TEMPLATE_KEY


def test_vidc_demo_is_idempotent_and_keeps_engineer_edits(vidc):
    c, uid, pid, _, _, _ = vidc
    tags = {t["alias"]: t for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    tag = tags["VIDC.Sump.Level"]["tagId"]
    assert c.put(f"{P}/{pid}/plc-tags/{tag}", headers=bearer(uid), json={"alias": "VIDC.Sump.LevelLT101"}).status_code == 200
    again = c.post(VIDC, headers=bearer(uid))
    assert again.status_code == 200, again.text
    body = again.json()
    assert body["created"] is False and body["project"]["id"] == pid
    assert body["tags"]["created"] == 0 and body["tags"]["existing"] == 105
    assert body["alarmRules"]["created"] == [] and len(body["alarmRules"]["existing"]) == len(VIDC_RULES)
    after = {t["tagId"]: t for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    assert after[tag]["alias"] == "VIDC.Sump.LevelLT101" and len(after) == 105


def test_vidc_demo_permissions(plc_client, raw_db):
    c = plc_client
    no_page = scada_user(raw_db, permissions=["dashboard", "reports"], email="nopage@example.invalid")
    assert c.post(VIDC, headers=bearer(no_page)).status_code == 403
    assert c.post(VIDC).status_code == 401
    clash = scada_user(raw_db, email="clash@example.invalid")
    new_project(c, clash, name="VIDC Lift Irrigation Pump House")
    r = c.post(VIDC, headers=bearer(clash))
    assert r.status_code == 409 and r.json()["detail"]["code"] == "PROJECT_NAME_TAKEN"
    operator = scada_user(raw_db, role="operator", email="op@example.invalid")   # any SCADA user may create their own
    assert c.post(VIDC, headers=bearer(operator)).status_code == 201


def test_alarm_rule_template_endpoint_accepts_vidc(vidc):
    c, uid, pid, _, _, _ = vidc
    r = c.post(f"{P}/{pid}/alarm-rules/defaults", headers=bearer(uid), json={"template": TEMPLATE_KEY})
    assert r.status_code == 200 and r.json()["created"] == [] and len(r.json()["existing"]) == len(VIDC_RULES)
    caps = c.get("/api/v1/scada/capabilities").json()
    assert caps["features"]["vidcTemplate"] is True and caps["alarms"]["templates"] == ["pump-house"]
    assert caps["projectTemplates"] == [TEMPLATE_KEY]


# ─── 2. Simulator ────────────────────────────────────────────────────────────

def test_vidc_simulator_values_are_good_and_realistic(vidc):
    c, uid, pid, _, sim, clock = vidc
    run(sim, clock, uid, pid, 30)
    live = snapshot(c, uid, pid)
    assert len(live) == 105
    bad = {a: t["quality"] for a, t in live.items() if t["quality"] != "GOOD"}
    assert bad == {}, bad
    assert all(t["simulation"] is True for t in live.values())
    val = {a: t["value"] for a, t in live.items()}
    assert 1.5 <= val["VIDC.HT.ActivePower"] < POWER_CAP_MW
    assert 0.965 <= val["VIDC.HT.PowerFactor"] <= 0.995
    assert 6.4 <= val["VIDC.HT.Voltage"] <= 6.7 and 49.9 <= val["VIDC.HT.Frequency"] <= 50.1
    assert 105 <= val["VIDC.DCDB.BusVoltage"] <= 115
    running = [n for n in (1, 2, 3, 4) if val[f"VIDC.P0{n}.Run"]]
    assert len(running) == 3                                 # steady state of the 3-pump duty step
    for n in running:
        assert val[f"VIDC.P0{n}.MBFV.Open"] is True and val[f"VIDC.P0{n}.MBFV.Closed"] is False
        assert 40 <= val[f"VIDC.P0{n}.MotorCurrent"] <= 80
        assert 60 <= val[f"VIDC.Temp.P0{n}.WindingR"] <= 100 and 40 <= val[f"VIDC.Temp.P0{n}.BearingDE"] <= 70
    stopped = [n for n in (1, 2, 3, 4) if n not in running]
    assert all(val[f"VIDC.Temp.P0{n}.WindingY"] < 40 and val[f"VIDC.P0{n}.MBFV.Closed"] for n in stopped)
    assert val["VIDC.Lube.FlowOK"] is True and val["VIDC.Lube.DutyBooster.Run"] is True
    assert val["VIDC.HT.INC01.Closed"] and val["VIDC.HT.INC02.Closed"] and not val["VIDC.HT.BC01.Closed"]
    assert val["VIDC.HT.Interlock.OK"] is True and val["VIDC.APFC.StagesOn"] == 9
    assert val["VIDC.Temp.P01.WindingR"] == pytest.approx(round(val["VIDC.Temp.P01.WindingR"], 1))   # 0.1 degC resolution
    assert active_rules(c, uid, pid) == set()                # a healthy plant raises nothing


def test_vidc_scenarios_raise_power_thermal_and_dc_alarms(vidc):
    c, uid, pid, _, sim, clock = vidc
    run(sim, clock, uid, pid, 5)
    r = c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid),
               json={"scenarios": ["power_cap", "winding_overtemp", "dc_undervoltage", "dc_earth_fault", "capacitor_earth_fault"]})
    assert r.status_code == 200, r.text
    assert r.json()["faults"]["scenarios"] == ["capacitor_earth_fault", "dc_earth_fault", "dc_undervoltage", "power_cap", "winding_overtemp"]
    run(sim, clock, uid, pid, 60)
    active = active_rules(c, uid, pid)
    for k in ("vidc.ht.power.cap", "vidc.dcdb.undervoltage", "vidc.dcdb.earthfault", "vidc.dcdb.charger1.acfail",
              "vidc.dcdb.charger2.acfail", "vidc.apfc.cap.earthfault", "vidc.ht.pf.low", "vidc.p01.fault"):
        assert k in active, (k, sorted(active))
    events = c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid), params={"limit": 500}).json()["events"]
    raised = {(e["alias"], e["type"]) for e in events if e["event"] == "RAISED"}
    assert {("VIDC.Temp.P01.WindingR", "HI"), ("VIDC.Temp.P01.WindingR", "HIHI")} <= raised   # HIGH, then TRIP: P-01 tripped
    live = snapshot(c, uid, pid)
    assert live["VIDC.P01.Run"]["value"] is False and live["VIDC.P01.Fault"]["value"] is True
    assert live["VIDC.DCDB.BusVoltage"]["value"] < 100 and live["VIDC.HT.PowerFactor"]["value"] < 0.95

    # Clearing the scenarios lets the plant recover.
    assert c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={}).json()["faults"] == {"wireBreak": [], "commLoss": []}
    run(sim, clock, uid, pid, 90)
    active = active_rules(c, uid, pid)
    assert not active & {"vidc.dcdb.undervoltage", "vidc.dcdb.earthfault", "vidc.apfc.cap.earthfault", "vidc.ht.pf.low"}


def test_vidc_lube_no_flow_trips_running_pumps(vidc):
    c, uid, pid, _, sim, clock = vidc
    run(sim, clock, uid, pid, 3)
    assert c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={"scenarios": ["lube_no_flow"]}).status_code == 200
    run(sim, clock, uid, pid, 30)
    active = active_rules(c, uid, pid)
    assert "vidc.lube.noflow" in active
    assert sum(f"vidc.p0{n}.fault" in active for n in (1, 2, 3, 4)) == 3   # every running pump tripped after 20 s


def test_vidc_scenarios_validation_and_existing_faults_still_work(vidc, plc_client, raw_db):
    c, uid, pid, _, sim, clock = vidc
    r = c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={"scenarios": ["meteor_strike"]})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "INVALID_FAULT"
    other = new_project(c, uid, name="Plain")
    r = c.post(f"{P}/{other}/simulator/faults", headers=bearer(uid), json={"scenarios": ["power_cap"]})
    assert r.status_code == 422
    tags = {t["alias"]: t for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    devices = {d["name"]: d["id"] for d in c.get(f"{P}/{pid}/plc-devices", headers=bearer(uid)).json()}
    r = c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid),
               json={"wireBreak": [tags["VIDC.Sump.Level"]["tagId"]], "commLoss": [devices["VIDC-DCDB"]]})
    assert r.status_code == 200 and "scenarios" not in r.json()["faults"]
    run(sim, clock, uid, pid, 3)
    live = snapshot(c, uid, pid)
    assert live["VIDC.Sump.Level"]["qualityReason"] == "wire_break"
    assert live["VIDC.DCDB.BusVoltage"]["quality"] == "BAD" and live["VIDC.HT.ActivePower"]["quality"] == "GOOD"
    assert {"vidc.loop.sump.level.wirebreak", "vidc.dcdb.commloss"} <= active_rules(c, uid, pid)


def test_generic_projects_keep_the_phase1a_pattern(plc_client, raw_db, clock):
    from plc_helpers import new_device, tid
    c = plc_client
    uid = scada_user(raw_db, role="engineer", email="plain@example.invalid")
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    sim = c.app_state.simulator
    assert sim.plant((uid, pid)) is None
    sim.step((uid, pid))
    live = {t["tagId"]: t for t in c.get(f"{P}/{pid}/live", headers=bearer(uid)).json()["tags"]}
    assert live[tid(did, "di", 0)]["quality"] == "GOOD"


# ─── 3. Process model ────────────────────────────────────────────────────────

def test_model_start_sequence_lube_then_motor_then_mbfv():
    p = VidcPlant(t0=PHASE_S * 2 + 1)                # duty step (2, 3): P-04 is next to start at 3 x PHASE_S
    assert not p.pumps[4].motor_on
    p.t = PHASE_S * 3 - 1
    log = []
    for _ in range(40):
        p.step(1.0)
        v = p.values()
        log.append((p.pumps[4].stage, v["VIDC.Lube.DutyBooster.Run"], v["VIDC.P04.Run"], v["VIDC.P04.MBFV.Open"]))
    first_lube = next(i for i, s in enumerate(log) if s[0] == "lube")
    first_run = next(i for i, s in enumerate(log) if s[2])
    first_open = next(i for i, s in enumerate(log) if s[3])
    assert log[first_lube][1] is True                       # booster runs during the lube stage
    assert first_run - first_lube >= LUBE_DELAY_S - 1      # motor + APFC only after the lube delay
    assert first_open - first_run >= MBFV_TRAVEL_S - 1     # MBFV opens after the motor starts


def test_model_stop_sequence_mbfv_then_motor_then_booster():
    p = VidcPlant(t0=PHASE_S)                        # (1, 2, 3) running
    for n in (1, 2, 3):
        p.stop_pump(n)
    for n in (1, 2, 3, 4):                           # all in Local: the duty scheduler starts no spare
        p.pumps[n].remote = False
    seen = []
    for _ in range(int(MBFV_TRAVEL_S + POST_LUBE_S + 5)):
        p.step(1.0)
        v = p.values()
        seen.append((v["VIDC.P01.MBFV.Closed"], v["VIDC.P01.Run"], v["VIDC.Lube.DutyBooster.Run"]))
    closed_at = next(i for i, s in enumerate(seen) if s[0])
    motor_off_at = next(i for i, s in enumerate(seen) if not s[1])
    booster_off_at = next(i for i, s in enumerate(seen) if not s[2])
    assert closed_at <= motor_off_at < booster_off_at
    assert booster_off_at - motor_off_at >= POST_LUBE_S - 1


def test_model_power_pf_dc_ranges_over_a_day():
    p = VidcPlant(t0=0)
    mw, pf, dc = [], [], []
    for _ in range(24 * 3600 // 10):
        p.step(10.0)
        v = p.values()
        mw.append(v["VIDC.HT.ActivePower"])
        pf.append(v["VIDC.HT.PowerFactor"])
        dc.append(v["VIDC.DCDB.BusVoltage"])
    assert 1.5 < min(mw) and max(mw) < POWER_CAP_MW and max(mw) > 2.05   # brushes the cap, never crosses it
    assert 0.97 <= min(pf) and max(pf) <= 0.99
    assert 109.5 <= min(dc) and max(dc) <= 112
    assert p.energy_mwh > 12450 + 30                     # ~1.8 MW for 24 h


def test_model_switchgear_and_lube_scenarios():
    p = VidcPlant(t0=PHASE_S)
    p.set_scenarios({"vcb_trip"})
    p.step(1.0)
    b = p.breakers()
    assert b["INC02"]["AutoTrip"] and not b["INC02"]["Closed"] and not b["BC01"]["Closed"]
    for _ in range(4):
        p.step(1.0)
    assert p.breakers()["BC01"]["Closed"] and p.interlock_ok()   # bus coupler feeds the bus: 2 of 3 closed
    p.set_scenarios({"interlock_violation"})
    assert not p.interlock_ok()
    p.set_scenarios({"booster_trip"})
    p.step(1.0)
    v = p.values()
    assert v["VIDC.Lube.DutyBooster.Trip"] and not v["VIDC.Lube.DutyBooster.Run"] and v["VIDC.Lube.StandbyBooster.Run"]
    with pytest.raises(ValueError):
        p.set_scenarios({"nope"})
    assert set(SCENARIOS) >= {"power_cap", "low_pf", "winding_overtemp", "bearing_overtemp", "dc_undervoltage", "lube_no_flow"}


def test_raw_conversion_matches_engine_scaling():
    assert to_raw(5.0, {"rawMin": 4000, "rawMax": 20000, "euMin": 0, "euMax": 10}, "uint16") == 12000
    assert to_raw(85.3, {"rawMin": 0, "rawMax": 2000, "euMin": 0, "euMax": 200}, "int16") == 853
    assert to_raw(-12.5, {"rawMin": 0, "rawMax": 2000, "euMin": 0, "euMax": 200}, "int16") == -125
    assert to_raw(1.9876, {"rawMin": 0, "rawMax": 3, "euMin": 0, "euMax": 3}, "float32") == 1.9876
    assert to_raw(True, None, None) is True


# ─── 4. Phase 2B on a VIDC project ───────────────────────────────────────────

def test_trends_run_hours_and_reports_on_vidc(vidc):
    c, uid, pid, _, sim, clock = vidc
    start = clock.now
    run(sim, clock, uid, pid, 180)
    tags = {t["alias"]: t["tagId"] for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    window = {"from": iso(start), "to": iso(clock.now)}
    r = c.get(f"{P}/{pid}/trends", headers=bearer(uid),
              params={"tagIds": f"{tags['VIDC.HT.ActivePower']},{tags['VIDC.HT.PowerFactor']},{tags['VIDC.Temp.P01.WindingR']}", **window})
    assert r.status_code == 200, r.text
    series = {s["name"]: s for s in r.json()["series"]}
    assert series["VIDC.HT.ActivePower"]["unit"] == "MW" and series["VIDC.HT.ActivePower"]["buckets"]
    assert 1.5 < series["VIDC.HT.ActivePower"]["summary"]["avg"] < POWER_CAP_MW
    assert series["VIDC.Temp.P01.WindingR"]["unit"] == "degC" and series["VIDC.Temp.P01.WindingR"]["summary"]["samples"] > 0

    rh = c.get(f"{P}/{pid}/run-hours", headers=bearer(uid), params=window)
    assert rh.status_code == 200, rh.text
    pumps = {p["name"]: p for p in rh.json()["pumps"]}
    assert sorted(pumps) == ["VIDC.P01.Run", "VIDC.P02.Run", "VIDC.P03.Run", "VIDC.P04.Run"]   # boosters excluded
    assert sum(p["liveState"] == "RUNNING" for p in pumps.values()) == 3
    assert pumps["VIDC.P01.Run"]["periodRunSeconds"] > 100

    rep = c.get(f"{P}/{pid}/reports/shift", headers=bearer(uid), params={"mode": "custom", **window})
    assert rep.status_code == 200, rep.text
    body = rep.json()
    assert body["project"]["name"] == "VIDC Lift Irrigation Pump House"
    assert [p["name"] for p in body["pumpRunHours"]] == ["VIDC.P01.Run", "VIDC.P02.Run", "VIDC.P03.Run", "VIDC.P04.Run"]
    analog = {a["name"]: a for a in body["analogSummary"]}
    assert {"VIDC.HT.ActivePower", "VIDC.HT.PowerFactor", "VIDC.DCDB.BusVoltage", "VIDC.Temp.P04.ThrustBearing"} <= set(analog)
    csv_r = c.get(f"{P}/{pid}/reports/shift", headers=bearer(uid), params={"mode": "custom", "format": "csv", **window})
    assert csv_r.status_code == 200 and csv_r.headers["content-type"].startswith("text/csv")
    rows = list(csv.reader(io.StringIO(csv_r.content.decode("utf-8-sig"))))
    assert any(len(row) > 1 and row[1] == "VIDC.P01.Run" for row in rows)
    assert any(len(row) > 1 and row[1] == "VIDC.HT.ActivePower" for row in rows)


# ─── 5. Shared model parity ──────────────────────────────────────────────────

def test_vidc_plant_copies_are_identical():
    engine_copy = Path(vidc_plant.__file__).read_bytes()
    desktop_copy = ROOT / "desktop" / "scada_gateway" / "vidc_plant.py"
    assert desktop_copy.exists(), "desktop/scada_gateway/vidc_plant.py is missing"
    assert desktop_copy.read_bytes() == engine_copy, "engine and desktop vidc_plant.py differ: copy the engine file over"
