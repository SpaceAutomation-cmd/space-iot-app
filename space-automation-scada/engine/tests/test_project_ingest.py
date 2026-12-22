"""Phase 1C: POST /projects/{id}/ingest (spaceiot-plc-readings-v1) for the local SpaceIoT Modbus TCP gateway."""
from __future__ import annotations

from datetime import timedelta

import pytest

from conftest import TEST_INGEST, bearer, make_token
from plc_helpers import P, PUMP_HOUSE, by_id, live, new_device, new_project, scada_user, setup_scaled_ai, tid


@pytest.fixture
def pump(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    setup_scaled_ai(c, uid, pid, did)   # ai:30 4000..20000 -> 0..10 bar, 4-20 mA diagnostics
    return c, uid, pid, did


def url(pid: str) -> str:
    return f"{P}/{pid}/ingest"


def batch(clock, readings, **extra):
    return {"format": "spaceiot-plc-readings-v1", "capturedAt": clock.now.isoformat(), "gatewayId": "gw-test",
            "sequence": 1, "readings": readings, **extra}


GATEWAY = {"Authorization": f"Bearer {TEST_INGEST}"}


def test_auth_user_token_gateway_token_and_isolation(pump, raw_db, clock):
    c, uid, pid, did = pump
    body = batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}])
    assert c.post(url(pid), json=body).json()["detail"]["code"] == "NO_TOKEN"
    assert c.post(url(pid), json=body, headers={"X-SpaceIoT-Service-Token": TEST_INGEST}).status_code == 401
    r = c.post(url(pid), json=body, headers={"Authorization": "Bearer not-the-gateway-token"})
    assert r.status_code == 401 and r.json()["detail"]["code"] == "INVALID_TOKEN"
    r = c.post(url(pid), json=body, headers={"Authorization": f"Bearer {make_token(uid, type_='refresh', aud='spaceiot:refresh')}"})
    assert r.status_code == 401
    # owner's SpaceIoT access token
    assert c.post(url(pid), json=body, headers=bearer(uid)).status_code == 202
    # engine gateway credential (tenant = project owner)
    assert c.post(url(pid), json=body, headers=GATEWAY).status_code == 202
    # another user cannot push into this project; no scada page -> 403
    other = scada_user(raw_db)
    assert c.post(url(pid), json=body, headers=bearer(other)).json()["detail"]["code"] == "PROJECT_NOT_FOUND"
    no_page = scada_user(raw_db, permissions=["dashboard", "reports"])
    assert c.post(url(pid), json=body, headers=bearer(no_page)).json()["detail"]["code"] == "PAGE_FORBIDDEN"
    assert c.post(url("0" * 24), json=body, headers=GATEWAY).status_code == 404
    assert c.post(url("nope"), json=body, headers=GATEWAY).status_code == 404


def test_gateway_token_needs_configured_credential(client, raw_db):
    uid = scada_user(raw_db)
    pid = new_project(client, uid)
    r = client.post(url(pid), json={"capturedAt": "2026-12-20T08:00:00Z", "readings": [{"tagId": f"modbus:{'a' * 24}:di:0", "raw": 1}]},
                    headers={"Authorization": f"Bearer {TEST_INGEST}"})
    assert r.status_code == 401   # no SCADA_INGEST_SERVICE_TOKEN: only user tokens are accepted


def test_scaling_wire_break_and_simulation_false(pump, clock):
    c, uid, pid, did = pump
    r = c.post(url(pid), headers=GATEWAY, json=batch(clock, [
        {"tagId": tid(did, "ai", 30), "raw": 12000},
        {"tagId": tid(did, "ai", 31), "raw": 100},              # identity scaling, no diagnostics
        {"tagId": tid(did, "di", 0), "raw": 1},
        {"tagId": tid(did, "do", 1), "raw": False},
    ], devices=[{"deviceId": did, "commStatus": "ok"}]))
    assert r.status_code == 202, r.text
    out = r.json()
    assert out["accepted"] == 4 and out["simulation"] is False and out["unmapped"] == [] and out["historyPoints"] == 4
    tags = by_id(live(c, uid, pid))
    p = tags[tid(did, "ai", 30)]
    assert (p["value"], p["quality"], p["simulation"], p["raw"]) == (5.0, "GOOD", False, 12000)
    assert tags[tid(did, "di", 0)]["value"] is True and tags[tid(did, "do", 1)]["value"] is False
    # 2 mA (raw 2000 on a 4000..20000 loop) -> wire break, BAD
    c.post(url(pid), headers=GATEWAY, json=batch(clock, [{"tagId": tid(did, "ai", 30), "raw": 2000}]))
    p = by_id(live(c, uid, pid))[tid(did, "ai", 30)]
    assert (p["quality"], p["qualityReason"]) == ("BAD", "wire_break")


def test_comm_error_marks_device_bad_then_recovers(pump, clock):
    c, uid, pid, did = pump
    c.post(url(pid), headers=GATEWAY, json=batch(clock, [{"tagId": tid(did, "ai", 30), "raw": 12000}]))
    r = c.post(url(pid), headers=GATEWAY, json=batch(clock, [], devices=[{"deviceId": did, "commStatus": "comm_error"}]))
    assert r.status_code == 202 and r.json()["commErrorDevices"] == [did]
    tags = by_id(live(c, uid, pid))
    assert {t["quality"] for t in tags.values()} == {"BAD"}
    assert {t["qualityReason"] for t in tags.values()} == {"comm_error"}
    clock.advance(1)
    c.post(url(pid), headers=GATEWAY, json=batch(clock, [{"tagId": tid(did, "ai", 30), "raw": 16000}],
                                                    devices=[{"deviceId": did, "commStatus": "ok"}]))
    p = by_id(live(c, uid, pid))[tid(did, "ai", 30)]
    assert (p["quality"], p["value"]) == ("GOOD", 7.5)


def test_point_errors_quality_hint_and_per_reading_ts(pump, clock):
    c, uid, pid, did = pump
    earlier = (clock.now - timedelta(seconds=2)).isoformat()
    r = c.post(url(pid), headers=GATEWAY, json=batch(clock, [
        {"tagId": tid(did, "ai", 30), "error": "timeout"},
        {"tagId": tid(did, "di", 1), "quality": "BAD"},
        {"tagId": tid(did, "di", 2), "raw": True, "ts": earlier},
    ]))
    assert r.status_code == 202, r.text
    tags = by_id(live(c, uid, pid))
    assert (tags[tid(did, "ai", 30)]["quality"], tags[tid(did, "ai", 30)]["qualityReason"]) == ("BAD", "timeout")
    assert tags[tid(did, "di", 1)]["qualityReason"] == "read_error"
    assert tags[tid(did, "di", 2)]["sourceTime"].startswith(earlier[:19])


def test_unmapped_unknown_and_disabled_devices(pump, clock):
    c, uid, pid, did = pump
    stranger = "b" * 24
    r = c.post(url(pid), headers=GATEWAY, json=batch(clock, [
        {"tagId": tid(did, "di", 0), "raw": True},
        {"tagId": tid(did, "di", 9), "raw": True},        # outside the PLC profile: no tag
        {"tagId": tid(stranger, "di", 0), "raw": True},   # not a PLC of this project
    ], devices=[{"deviceId": stranger, "commStatus": "comm_error"}]))
    out = r.json()
    assert out["accepted"] == 1 and out["unknownDevices"] == [stranger]
    assert set(out["unmapped"]) == {tid(did, "di", 9), tid(stranger, "di", 0)}
    assert c.put(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid), json={**PUMP_HOUSE, "enabled": False}).status_code == 200
    out = c.post(url(pid), headers=GATEWAY, json=batch(clock, [{"tagId": tid(did, "di", 0), "raw": False}])).json()
    assert out["accepted"] == 0 and out["disabledDevices"] == [did]


@pytest.mark.parametrize("mutate", [
    lambda b, d: b.update(format="spaceiot-plc-readings-v2"),
    lambda b, d: b.update(capturedAt="2026-12-19T08:00:00"),                                  # no timezone
    lambda b, d: b.update(readings=[]),                                                       # nothing to do
    lambda b, d: b.update(readings=[{"tagId": tid(d, "di", 0), "raw": 2}]),
    lambda b, d: b.update(readings=[{"tagId": tid(d, "ai", 30), "raw": True}]),
    lambda b, d: b.update(readings=[{"tagId": tid(d, "di", 0)}]),
    lambda b, d: b.update(readings=[{"tagId": "modbus:xyz:di:0", "raw": 1}]),
    lambda b, d: b.update(readings=[{"tagId": tid(d, "hr", 0), "raw": 1}]),
    lambda b, d: b.update(readings=[{"tagId": tid(d, "di", 0), "raw": 1}, {"tagId": tid(d, "di", 0), "raw": 0}]),
    lambda b, d: b.update(readings=[{"tagId": tid(d, "di", 0), "raw": 1, "ts": "2026-12-19T08:00:00"}]),
    lambda b, d: b.update(owner="64b7f0c2a1b2c3d4e5f60718"),                                   # tenant never from payload
    lambda b, d: b.update(readings=[{"tagId": tid(d, "di", 0), "raw": 1, "command": "write"}]),
])
def test_validation(pump, clock, mutate):
    c, _, pid, did = pump
    body = batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}])
    mutate(body, did)
    assert c.post(url(pid), json=body, headers=GATEWAY).status_code == 422


def test_future_timestamps_rejected(pump, clock):
    c, _, pid, did = pump
    future = (clock.now + timedelta(minutes=6)).isoformat()
    r = c.post(url(pid), headers=GATEWAY, json=batch(clock, [{"tagId": tid(did, "di", 0), "raw": True, "ts": future}]))
    assert r.status_code == 422 and r.json()["detail"]["code"] == "CAPTURED_AT_IN_FUTURE"


def test_websocket_broadcasts_gateway_readings(pump, clock):
    c, uid, pid, did = pump
    with c.websocket_connect(f"{P}/{pid}/stream", headers=bearer(uid)) as ws:
        assert ws.receive_json()["type"] == "snapshot"
        c.post(url(pid), headers=GATEWAY, json=batch(clock, [{"tagId": tid(did, "ai", 30), "raw": 16000}]))
        msg = ws.receive_json()
        while msg["type"] in ("heartbeat", "alarm_snapshot", "alarm_update"):   # Phase 2A alarm messages are interleaved
            msg = ws.receive_json()
        assert msg["type"] == "update"
        t = {x["tagId"]: x for x in msg["tags"]}[tid(did, "ai", 30)]
        assert (t["value"], t["quality"], t["simulation"]) == (7.5, "GOOD", False)


def test_ai_register_option_is_backward_compatible(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid, sync=False)
    assert c.get(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid)).json()["aiRegister"] == "input"
    r = c.post(f"{P}/{pid}/plc-devices", headers=bearer(uid), json={**PUMP_HOUSE, "name": "HR PLC", "tagPrefix": "HR", "aiRegister": "holding"})
    assert r.status_code == 201 and r.json()["aiRegister"] == "holding"
    assert c.post(f"{P}/{pid}/plc-devices", headers=bearer(uid),
                  json={**PUMP_HOUSE, "name": "X", "tagPrefix": "X", "aiRegister": "coils"}).status_code == 422
    # a device stored before Phase 1C (no aiRegister field) reads as "input"
    raw_db.scada_plc_devices.update_one({"name": "Pump House PLC"}, {"$unset": {"aiRegister": ""}})
    assert c.get(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid)).json()["aiRegister"] == "input"


def test_gateway_profile_routes(pump, raw_db):
    c, uid, pid, did = pump
    for headers in (GATEWAY, bearer(uid)):
        plcs = c.get(f"{P}/{pid}/plcs", headers=headers)
        assert plcs.status_code == 200, plcs.text
        assert [(d["id"], d["host"], d["port"], d["unitId"], d["aiRegister"]) for d in plcs.json()] == [(did, "192.168.10.20", 502, 1, "input")]
        tags = c.get(f"{P}/{pid}/tags", headers=headers).json()
        assert len(tags) == 8 and {t["area"] for t in tags} == {"di", "do", "ai"}
        assert next(t for t in tags if t["tagId"] == tid(did, "ai", 30))["alias"] == "DISCHARGE_PRESSURE"
        assert set(tags[0]) == {"tagId", "alias", "deviceId", "area", "address", "dataType", "encoding"}   # encoding: Batch 2
    assert c.get(f"{P}/{pid}/plcs").status_code == 401
    assert c.get(f"{P}/{pid}/tags", headers=bearer(scada_user(raw_db))).status_code == 404   # another owner
    assert c.get(f"{P}/{'0' * 24}/plcs", headers=GATEWAY).status_code == 404
