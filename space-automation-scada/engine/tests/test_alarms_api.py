"""Phase 2A: alarm rule CRUD, roles, acknowledgement, journal, template, simulator / gateway triggers, WebSocket."""
from __future__ import annotations

import pytest
from bson import ObjectId

from conftest import TEST_INGEST, add_user, bearer
from plc_helpers import P, ingest, new_device, new_project, scada_user, setup_scaled_ai, share, tid

GATEWAY = {"Authorization": f"Bearer {TEST_INGEST}"}


@pytest.fixture
def pump(plc_client, raw_db):
    """Engineer-owned project: di 0..3, do 0..1, ai 30 (0..10 bar, 4-20 mA diagnostics), ai 31."""
    c = plc_client
    uid = scada_user(raw_db, role="engineer", email="eng@example.invalid", name="Eng One")
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    setup_scaled_ai(c, uid, pid, did)
    return c, uid, pid, did


def rules_url(pid, rid=None):
    return f"{P}/{pid}/alarm-rules" + (f"/{rid}" if rid else "")


def create(c, uid, pid, **body):
    r = c.post(rules_url(pid), headers=bearer(uid), json={"message": "test alarm", **body})
    assert r.status_code == 201, r.text
    return r.json()


def alarms(c, uid, pid, **params):
    r = c.get(f"{P}/{pid}/alarms", headers=bearer(uid), params=params)
    assert r.status_code == 200, r.text
    return r.json()


def gateway_batch(c, clock, pid, readings, devices=None):
    body = {"format": "spaceiot-plc-readings-v1", "capturedAt": clock.now.isoformat(), "gatewayId": "gw-test", "sequence": 1,
            "readings": readings}
    if devices is not None:
        body["devices"] = devices
    r = c.post(f"{P}/{pid}/ingest", headers=GATEWAY, json=body)
    assert r.status_code == 202, r.text
    return r.json()


def code(r):
    return r.json()["detail"]["code"]


# ─── CRUD, validation, roles, isolation ──────────────────────────────────────

def test_rule_crud_and_validation(pump):
    c, uid, pid, did = pump
    ai = tid(did, "ai", 30)
    rule = create(c, uid, pid, type="HI", tagId=ai, threshold=6.0, deadband=0.2, delaySeconds=2, severity="HIGH", message="Pressure HI")
    assert (rule["alias"], rule["deviceId"], rule["threshold"], rule["deadband"], rule["delaySeconds"], rule["enabled"]) == \
        ("DISCHARGE_PRESSURE", did, 6.0, 0.2, 2, True)
    assert [r["id"] for r in c.get(rules_url(pid), headers=bearer(uid)).json()] == [rule["id"]]

    bad = [({"type": "HI", "tagId": ai}, 422),                                        # no threshold
           ({"type": "HI", "tagId": tid(did, "di", 0), "threshold": 1}, 422),          # analog rule on a DI
           ({"type": "DIGITAL_TRUE", "tagId": ai}, 422),                               # digital rule on an AI
           ({"type": "WIRE_BREAK", "tagId": tid(did, "di", 0)}, 422),
           ({"type": "DIGITAL_TRUE", "tagId": tid(did, "di", 0), "threshold": 1}, 422),
           ({"type": "HI", "tagId": tid(did, "ai", 99), "threshold": 1}, 404),         # not in this project
           ({"type": "COMM_LOSS", "deviceId": "f" * 24}, 404),
           ({"type": "HI", "tagId": ai, "threshold": 1, "severity": "URGENT"}, 422)]
    for body, status in bad:
        r = c.post(rules_url(pid), headers=bearer(uid), json={"message": "x", **body})
        assert r.status_code == status, (body, r.text)

    comm = create(c, uid, pid, type="COMM_LOSS", deviceId=did, severity="CRITICAL")
    assert comm["tagId"] is None and comm["deviceId"] == did
    via_tag = create(c, uid, pid, type="COMM_LOSS", tagId=tid(did, "di", 0))
    assert via_tag["deviceId"] == did and via_tag["tagId"] is None

    r = c.patch(rules_url(pid, rule["id"]), headers=bearer(uid), json={"threshold": 7.5, "severity": "MEDIUM"})
    assert r.status_code == 200 and (r.json()["threshold"], r.json()["severity"], r.json()["deadband"]) == (7.5, "MEDIUM", 0.2)
    r = c.patch(rules_url(pid, rule["id"]), headers=bearer(uid), json={"type": "DIGITAL_TRUE"})       # AI tag: invalid
    assert r.status_code == 422
    r = c.patch(rules_url(pid, rule["id"]), headers=bearer(uid), json={"type": "WIRE_BREAK"})         # threshold dropped
    assert r.status_code == 200 and r.json()["threshold"] is None and r.json()["deadband"] == 0
    r = c.patch(rules_url(pid, rule["id"]), headers=bearer(uid), json={"enabled": False})
    assert r.status_code == 200 and r.json()["enabled"] is False
    assert c.patch(rules_url(pid, "0" * 24), headers=bearer(uid), json={"enabled": True}).status_code == 404
    assert c.patch(rules_url(pid, rule["id"]), headers=bearer(uid), json={"bogus": 1}).status_code == 422

    keyed = create(c, uid, pid, type="LO", tagId=ai, threshold=1, ruleKey="k.lo")
    r = c.post(rules_url(pid), headers=bearer(uid), json={"type": "LO", "tagId": ai, "threshold": 1, "message": "x", "ruleKey": "k.lo"})
    assert r.status_code == 409 and code(r) == "RULE_KEY_TAKEN"
    assert c.delete(rules_url(pid, keyed["id"]), headers=bearer(uid)).json() == {"deleted": True, "id": keyed["id"]}
    assert c.delete(rules_url(pid, keyed["id"]), headers=bearer(uid)).status_code == 404
    assert len(c.get(rules_url(pid), headers=bearer(uid)).json()) == 3


def test_roles_and_project_isolation(pump, raw_db):
    c, uid, pid, did = pump
    ai = tid(did, "ai", 30)
    rule = create(c, uid, pid, type="HI", tagId=ai, threshold=6.0)
    # Batch 2 (P1-7): the PROJECT role decides, whatever the member's Core role. A viewer member reads but
    # cannot manage or acknowledge; an operator member acknowledges; an engineer member manages rules; an
    # admin / super_admin member has the owner's rights.
    for core_role, project_role, can_manage, can_ack in (
            ("ews", "viewer", False, False), ("engineer", "viewer", False, False), ("operator", "operator", False, True),
            ("ows", "operator", False, True), ("supervisor", "operator", False, True), ("ews", "engineer", True, True),
            ("admin", "viewer", True, True), ("super_admin", "viewer", True, True)):
        member = scada_user(raw_db, role=core_role)
        share(c, uid, pid, member, project_role)
        assert c.get(rules_url(pid), headers=bearer(member)).status_code == 200
        assert c.get(f"{P}/{pid}/alarms", headers=bearer(member)).status_code == 200
        assert c.get(f"{P}/{pid}/alarm-events", headers=bearer(member)).status_code == 200
        r = c.post(rules_url(pid), headers=bearer(member), json={"type": "HI", "tagId": ai, "threshold": 1, "message": "x"})
        assert (r.status_code == 201) is can_manage, (core_role, project_role, r.text)
        if not can_manage:
            assert code(r) == "ROLE_FORBIDDEN"
            assert c.patch(rules_url(pid, rule["id"]), headers=bearer(member), json={"enabled": False}).status_code == 403
            assert c.delete(rules_url(pid, rule["id"]), headers=bearer(member)).status_code == 403
            assert c.post(f"{rules_url(pid)}/defaults", headers=bearer(member)).status_code == 403
        r = c.post(f"{P}/{pid}/alarms/ack-all", headers=bearer(member), json={})
        assert (r.status_code == 200) is can_ack, (core_role, project_role, r.text)
        if not can_ack:
            assert code(r) == "ROLE_FORBIDDEN"
    # The owner has full rights in their own project whatever their Core role.
    raw_db.users.update_one({"_id": ObjectId(uid)}, {"$set": {"role": "ews"}})
    assert c.post(rules_url(pid), headers=bearer(uid), json={"type": "HI", "tagId": ai, "threshold": 2, "message": "y"}).status_code == 201
    # Another owner's project is invisible; no SCADA page is refused.
    other = scada_user(raw_db, role="admin")
    for path in ("alarm-rules", "alarms", "alarm-events"):
        r = c.get(f"{P}/{pid}/{path}", headers=bearer(other))
        assert r.status_code == 404 and code(r) == "PROJECT_NOT_FOUND"
    assert c.post(f"{P}/{pid}/alarms/ack-all", headers=bearer(other)).status_code == 404
    no_page = add_user(raw_db, role="engineer", permissions=["dashboard", "reports"])   # explicit pages without scada
    assert c.get(f"{P}/{pid}/alarms", headers=bearer(no_page)).status_code == 403
    assert c.get(f"{P}/{pid}/alarms").status_code == 401


# ─── Triggers through the gateway pipelines ──────────────────────────────────

def test_analog_alarm_via_ingest_ack_and_journal(pump, raw_db, clock):
    c, uid, pid, did = pump
    create(c, uid, pid, type="HI", tagId=tid(did, "ai", 30), threshold=6.0, deadband=0.5, severity="HIGH", message="Pressure HI")
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}], clock.now)          # 5.0 bar
    assert alarms(c, uid, pid)["alarms"] == []
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 14000}], clock.now)          # 6.25 bar
    body = alarms(c, uid, pid)
    a = body["alarms"][0]
    assert (a["state"], a["value"], a["alias"], a["simulation"], a["engineeringUnit"]) == ("ACTIVE_UNACK", 6.25, "DISCHARGE_PRESSURE", False, "bar")
    assert body["counts"]["unackedBySeverity"]["HIGH"] == 1
    # a viewer member cannot acknowledge; the owner can, with a note and full attribution
    viewer = scada_user(raw_db, role="operator")
    share(c, uid, pid, viewer, "viewer")
    r = c.post(f"{P}/{pid}/alarms/{a['id']}/ack", headers=bearer(viewer), json={})
    assert r.status_code == 403 and code(r) == "ROLE_FORBIDDEN"
    raw_db.users.update_one({"_id": ObjectId(uid)}, {"$set": {"role": "operator"}})
    r = c.post(f"{P}/{pid}/alarms/{a['id']}/ack", headers=bearer(uid), json={"note": "Valve throttled"})
    assert r.status_code == 200, r.text
    acked = r.json()
    assert acked["state"] == "ACTIVE_ACK" and acked["ackNote"] == "Valve throttled"
    assert acked["ackedBy"] == {"id": uid, "name": "Eng One", "email": "eng@example.invalid", "role": "operator"}
    r = c.post(f"{P}/{pid}/alarms/{a['id']}/ack", headers=bearer(uid))
    assert r.status_code == 409 and code(r) == "ALARM_ALREADY_ACKED"
    assert c.post(f"{P}/{pid}/alarms/{'0' * 24}/ack", headers=bearer(uid)).status_code == 404
    assert c.post(f"{P}/{pid}/alarms/not-an-id/ack", headers=bearer(uid)).status_code == 404
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 13500}], clock.now)          # 5.94: inside deadband
    assert alarms(c, uid, pid)["alarms"][0]["state"] == "ACTIVE_ACK"
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}], clock.now)          # clears -> archived
    assert alarms(c, uid, pid)["alarms"] == []
    c.app_state.alarms.outbox.flush(force=True)   # routine writes are stored by the background outbox (Batch 2)
    assert raw_db.scada_alarms.find_one({"_id": ObjectId(a["id"])})["state"] == "CLEARED"
    # journal: newest first, paginated, filterable
    j = c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid)).json()
    assert [e["event"] for e in j["events"]] == ["CLEARED", "ACKNOWLEDGED", "RAISED"] and j["total"] == 3
    assert j["events"][1]["user"]["email"] == "eng@example.invalid" and j["events"][1]["note"] == "Valve throttled"
    page = c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid), params={"limit": 1, "offset": 1}).json()
    assert [e["event"] for e in page["events"]] == ["ACKNOWLEDGED"] and page["nextOffset"] == 2
    only = c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid), params={"event": "RAISED,CLEARED"}).json()
    assert [e["event"] for e in only["events"]] == ["CLEARED", "RAISED"]
    assert c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid), params={"event": "NOPE"}).status_code == 422
    assert c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid), params={"alarmId": a["id"]}).json()["total"] == 3


def test_unacked_clear_then_ack_all(pump, clock):
    c, uid, pid, did = pump
    create(c, uid, pid, type="DIGITAL_TRUE", tagId=tid(did, "di", 1), severity="CRITICAL", message="P-01 fault")
    create(c, uid, pid, type="LO", tagId=tid(did, "ai", 30), threshold=2.0, severity="LOW", message="Pressure LO")
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 1), "raw": True}, {"tagId": tid(did, "ai", 30), "raw": 6000}])
    body = alarms(c, uid, pid)
    assert [a["severity"] for a in body["alarms"]] == ["CRITICAL", "LOW"] and body["counts"]["unacked"] == 2
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 1), "raw": False}])
    states = {a["type"]: a["state"] for a in alarms(c, uid, pid)["alarms"]}
    assert states == {"DIGITAL_TRUE": "CLEARED_UNACK", "LO": "ACTIVE_UNACK"}
    assert [a["type"] for a in alarms(c, uid, pid, state="CLEARED_UNACK")["alarms"]] == ["DIGITAL_TRUE"]
    assert [a["type"] for a in alarms(c, uid, pid, severity="low")["alarms"]] == ["LO"]
    assert c.get(f"{P}/{pid}/alarms", headers=bearer(uid), params={"state": "CLEARED"}).status_code == 422
    r = c.post(f"{P}/{pid}/alarms/ack-all", headers=bearer(uid), json={"note": "Shift handover"})
    assert r.status_code == 200 and r.json()["acknowledged"] == 2
    left = alarms(c, uid, pid)["alarms"]
    assert [(a["type"], a["state"], a["ackNote"]) for a in left] == [("LO", "ACTIVE_ACK", "Shift handover")]
    assert c.post(f"{P}/{pid}/alarms/ack-all", headers=bearer(uid)).json()["acknowledged"] == 0


def test_wire_break_and_comm_loss_via_gateway(pump, clock):
    c, uid, pid, did = pump
    create(c, uid, pid, type="WIRE_BREAK", tagId=tid(did, "ai", 30), severity="HIGH", message="PT loop broken")
    create(c, uid, pid, type="COMM_LOSS", deviceId=did, severity="CRITICAL", message="PLC lost")
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "ai", 30), "raw": 1500}])               # 1.5 mA
    [wb] = alarms(c, uid, pid)["alarms"]
    assert (wb["type"], wb["qualityReason"]) == ("WIRE_BREAK", "wire_break")
    res = gateway_batch(c, clock, pid, [], devices=[{"deviceId": did, "commStatus": "comm_error"}])
    assert res["commErrorDevices"] == [did]
    types = {a["type"]: a for a in alarms(c, uid, pid)["alarms"]}
    assert types["COMM_LOSS"]["state"] == "ACTIVE_UNACK" and types["COMM_LOSS"]["severity"] == "CRITICAL"
    assert types["WIRE_BREAK"]["state"] == "ACTIVE_UNACK"                                 # held during comm loss
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "ai", 30), "raw": 12000}], devices=[{"deviceId": did, "commStatus": "ok"}])
    assert {a["type"]: a["state"] for a in alarms(c, uid, pid)["alarms"]} == {"COMM_LOSS": "CLEARED_UNACK", "WIRE_BREAK": "CLEARED_UNACK"}
    # the legacy spaceiot-plc-tags-v1 path raises the same alarms
    ingest(c, pid, did, [], clock.now, commStatus="comm_error")
    assert {a["type"]: a["state"] for a in alarms(c, uid, pid)["alarms"]}["COMM_LOSS"] == "ACTIVE_UNACK"


def test_delay_seconds_through_ingest(pump, clock):
    c, uid, pid, did = pump
    create(c, uid, pid, type="DIGITAL_TRUE", tagId=tid(did, "di", 3), delaySeconds=5, message="P-02 fault (5 s)")
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 3), "raw": True}])
    clock.advance(4)
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 3), "raw": True}])
    assert alarms(c, uid, pid)["alarms"] == []
    clock.advance(1)
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 3), "raw": True}])
    assert alarms(c, uid, pid)["alarms"][0]["state"] == "ACTIVE_UNACK"


def test_disabling_or_deleting_a_rule_archives_its_alarm(pump, clock):
    c, uid, pid, did = pump
    a = create(c, uid, pid, type="DIGITAL_TRUE", tagId=tid(did, "di", 1))
    b = create(c, uid, pid, type="DIGITAL_TRUE", tagId=tid(did, "di", 3))
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 1), "raw": True}, {"tagId": tid(did, "di", 3), "raw": True}])
    assert len(alarms(c, uid, pid)["alarms"]) == 2
    c.patch(rules_url(pid, a["id"]), headers=bearer(uid), json={"enabled": False})
    c.delete(rules_url(pid, b["id"]), headers=bearer(uid))
    assert alarms(c, uid, pid)["alarms"] == []
    reasons = [e["reason"] for e in c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid), params={"event": "CLEARED"}).json()["events"]]
    assert sorted(reasons) == ["rule_deleted", "rule_disabled"]
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 1), "raw": True}])
    assert alarms(c, uid, pid)["alarms"] == []                                             # disabled: not evaluated


# ─── Simulator ───────────────────────────────────────────────────────────────

def test_simulator_values_and_fault_injection_raise_alarms(pump, raw_db):
    c, uid, pid, did = pump
    key = (uid, pid)
    create(c, uid, pid, type="DIGITAL_TRUE", tagId=tid(did, "di", 1), message="P-01 fault (sim)")
    create(c, uid, pid, type="WIRE_BREAK", tagId=tid(did, "ai", 30), message="PT loop (sim)")
    create(c, uid, pid, type="COMM_LOSS", deviceId=did, message="PLC lost (sim)")
    sim = c.app_state.simulator
    for _ in range(12):                    # di:1 square wave (period 5) goes true within a few ticks
        sim.step(key)
    fault = [a for a in alarms(c, uid, pid)["alarms"] if a["type"] == "DIGITAL_TRUE"]
    assert fault and fault[0]["simulation"] is True
    assert not [a for a in alarms(c, uid, pid)["alarms"] if a["type"] in ("WIRE_BREAK", "COMM_LOSS")]

    r = c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={"wireBreak": [tid(did, "ai", 30)]})
    assert r.status_code == 200 and r.json()["faults"] == {"wireBreak": [tid(did, "ai", 30)], "commLoss": []}
    sim.step(key)
    wb = [a for a in alarms(c, uid, pid)["alarms"] if a["type"] == "WIRE_BREAK"]
    assert wb and wb[0]["state"] == "ACTIVE_UNACK" and wb[0]["simulation"] is True
    c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={"commLoss": [did]})
    sim.step(key)
    by_type = {a["type"]: a["state"] for a in alarms(c, uid, pid)["alarms"]}
    assert by_type["COMM_LOSS"] == "ACTIVE_UNACK" and by_type["WIRE_BREAK"] == "ACTIVE_UNACK"
    assert c.get(f"{P}/{pid}/live", headers=bearer(uid)).json()["simulator"]["faults"]["commLoss"] == [did]
    c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={})
    sim.step(key)
    by_type = {a["type"]: a["state"] for a in alarms(c, uid, pid)["alarms"]}
    assert by_type["COMM_LOSS"] == "CLEARED_UNACK" and by_type["WIRE_BREAK"] == "CLEARED_UNACK"
    # validation and isolation
    assert c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={"wireBreak": [tid(did, "di", 0)]}).status_code == 422
    assert c.post(f"{P}/{pid}/simulator/faults", headers=bearer(uid), json={"commLoss": ["f" * 24]}).status_code == 404
    other = scada_user(raw_db)
    assert c.post(f"{P}/{pid}/simulator/faults", headers=bearer(other), json={}).status_code == 404


# ─── Pump House template ─────────────────────────────────────────────────────

PH01 = {"name": "PH-01 PLC-1", "tagPrefix": "PH01", "host": "192.168.10.10", "port": 502, "unitId": 1,
        "di": {"start": 0, "count": 10}, "do": {"start": 0, "count": 5}, "ai": {"start": 0, "count": 6}}
PH01_ALIASES = {("ai", 0): "PH01.Sump.Level", ("ai", 1): "PH01.Discharge.Pressure", ("ai", 2): "PH01.Header.Flow",
                ("ai", 3): "PH01.P01.MotorCurrent", ("ai", 4): "PH01.P02.MotorCurrent", ("ai", 5): "PH01.P03.MotorCurrent",
                ("di", 1): "PH01.P01.Fault", ("di", 3): "PH01.P02.Fault", ("di", 5): "PH01.P03.Fault"}


def test_pump_house_template_is_idempotent(plc_client, raw_db, clock):
    c = plc_client
    uid = scada_user(raw_db, role="engineer")
    pid = new_project(c, uid, name="PH-01 Main Pumping Station")
    did = new_device(c, uid, pid, **PH01)
    first = c.post(f"{rules_url(pid)}/defaults", headers=bearer(uid), json={"template": "pump-house"}).json()
    assert first["created"] == [] and len(first["skipped"]) == 15            # no PH01.* aliases yet
    for (area, addr), alias in PH01_ALIASES.items():
        r = c.put(f"{P}/{pid}/plc-tags/{tid(did, area, addr)}", headers=bearer(uid), json={
            "alias": alias, **({"scaling": {"rawMin": 4000, "rawMax": 20000, "euMin": 0, "euMax": 6}, "diagnostics": {"kind": "4-20mA"}}
                               if area == "ai" else {})})
        assert r.status_code == 200, r.text
    made = c.post(f"{rules_url(pid)}/defaults", headers=bearer(uid)).json()
    assert len(made["created"]) == 15 and made["skipped"] == []
    again = c.post(f"{rules_url(pid)}/defaults", headers=bearer(uid)).json()
    assert again["created"] == [] and sorted(again["existing"]) == sorted(made["created"])
    rules = {r["ruleKey"]: r for r in c.get(rules_url(pid), headers=bearer(uid)).json()}
    assert len(rules) == 15
    assert (rules["ph01.sump.hihi"]["type"], rules["ph01.sump.hihi"]["threshold"], rules["ph01.sump.hihi"]["severity"]) == ("HIHI", 4.6, "CRITICAL")
    assert (rules["ph01.sump.hi"]["threshold"], rules["ph01.sump.lo"]["threshold"], rules["ph01.sump.lolo"]["threshold"]) == (4.3, 1.6, 1.2)
    assert rules["ph01.p02.fault"]["alias"] == "PH01.P02.Fault" and rules["ph01.p02.fault"]["type"] == "DIGITAL_TRUE"
    assert rules["ph01.pressure.hi"]["severity"] == "HIGH"
    assert rules["ph01.plc.commloss"]["deviceId"] == did and rules["ph01.plc.commloss"]["severity"] == "CRITICAL"
    assert sum(1 for r in rules.values() if r["type"] == "WIRE_BREAK") == 6
    # an engineer's edit survives re-applying the template
    c.patch(rules_url(pid, rules["ph01.sump.hi"]["id"]), headers=bearer(uid), json={"threshold": 4.4})
    c.post(f"{rules_url(pid)}/defaults", headers=bearer(uid))
    assert {r["ruleKey"]: r for r in c.get(rules_url(pid), headers=bearer(uid)).json()}["ph01.sump.hi"]["threshold"] == 4.4
    # sump level 4.7 m raises HIHI and HI
    ingest(c, pid, did, [{"area": "ai", "address": 0, "raw": 4000 + 16000 * 4.7 / 6}], clock.now)
    assert {a["ruleKey"] for a in alarms(c, uid, pid)["alarms"]} == {"ph01.sump.hihi", "ph01.sump.hi"}
    assert c.post(f"{rules_url(pid)}/defaults", headers=bearer(uid), json={"template": "nope"}).status_code == 422


# ─── WebSocket ───────────────────────────────────────────────────────────────

def next_of(ws, kind):
    while True:
        msg = ws.receive_json()
        if msg["type"] == kind:
            return msg
        assert msg["type"] in ("update", "heartbeat", "alarm_update", "alarm_snapshot"), msg


def test_websocket_alarm_snapshot_and_updates(pump, clock):
    c, uid, pid, did = pump
    create(c, uid, pid, type="DIGITAL_TRUE", tagId=tid(did, "di", 1), severity="CRITICAL", message="P-01 fault")
    create(c, uid, pid, type="HI", tagId=tid(did, "ai", 30), threshold=6.0, severity="HIGH", message="Pressure HI")
    gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 1), "raw": True}])
    with c.websocket_connect(f"{P}/{pid}/stream", headers=bearer(uid)) as ws:
        assert ws.receive_json()["type"] == "snapshot"
        snap = ws.receive_json()
        assert snap["type"] == "alarm_snapshot" and snap["projectId"] == pid
        assert [a["message"] for a in snap["alarms"]] == ["P-01 fault"] and snap["counts"]["unacked"] == 1
        gateway_batch(c, clock, pid, [{"tagId": tid(did, "ai", 30), "raw": 15000}])
        up = next_of(ws, "alarm_update")
        assert up["event"] == "RAISED" and up["alarm"]["message"] == "Pressure HI" and up["counts"]["total"] == 2
        c.post(f"{P}/{pid}/alarms/{up['alarm']['id']}/ack", headers=bearer(uid), json={"note": "seen"})
        up = next_of(ws, "alarm_update")
        assert up["event"] == "ACKNOWLEDGED" and up["alarm"]["state"] == "ACTIVE_ACK" and up["alarm"]["ackNote"] == "seen"
        gateway_batch(c, clock, pid, [{"tagId": tid(did, "di", 1), "raw": False}])
        up = next_of(ws, "alarm_update")
        assert up["event"] == "CLEARED" and up["alarm"]["state"] == "CLEARED_UNACK" and up["counts"]["unacked"] == 1


def test_capabilities_report_alarms(plc_client):
    body = plc_client.get("/api/v1/scada/capabilities").json()
    assert body["features"]["scadaAlarms"] is True and body["phase"] == "2A"
    assert body["alarms"]["templates"] == ["pump-house"] and "COMM_LOSS" in body["alarms"]["ruleTypes"]

