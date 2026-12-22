"""Phase 2A hardening, Batch 1: project-bound gateway credentials, simulator vs live gateway,
the periodic COMM_LOSS sweep, and NaN / Infinity / oversized raw values."""
from __future__ import annotations

import json
import secrets
import time
from datetime import datetime, timezone

import pytest
from bson import ObjectId
from fastapi.testclient import TestClient
from pydantic import ValidationError

from conftest import TEST_INGEST, TEST_INTERNAL, TEST_SECRET, bearer
from plc_helpers import P, PUMP_HOUSE, ingest, new_device, new_project, scada_user, setup_scaled_ai, share, tid
from scada_engine.config import Settings
from scada_engine.gateways import GatewayAuthError, GatewayCredentials, MemoryGatewayStore, gateway_id_of, hash_token
from scada_engine.main import create_app
from scada_engine.plc import BAD, evaluate


@pytest.fixture
def pump(plc_client, raw_db):
    c = plc_client
    uid = scada_user(raw_db, role="engineer", email="eng@example.invalid", name="Eng One")
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    setup_scaled_ai(c, uid, pid, did)
    return c, uid, pid, did


def code(r):
    return r.json()["detail"]["code"]


def strict_json(text: str):
    """Parse like a browser: NaN / Infinity are not JSON."""
    def refuse(const):
        raise AssertionError(f"non-JSON constant {const} in response")
    return json.loads(text, parse_constant=refuse)


def make_gateway(c, uid, pid, name="PH-01 control room PC"):
    r = c.post(f"{P}/{pid}/gateways", headers=bearer(uid), json={"name": name})
    assert r.status_code == 201, r.text
    return r.json()


def batch(clock, readings, devices=None, **extra):
    body = {"format": "spaceiot-plc-readings-v1", "capturedAt": clock.now.isoformat(), "gatewayId": "gw-test",
            "sequence": 1, "readings": readings, **extra}
    if devices is not None:
        body["devices"] = devices
    return body


def push(c, pid, token, body):
    return c.post(f"{P}/{pid}/ingest", headers={"Authorization": f"Bearer {token}"}, json=body)


# ─── P0-2 / P1-8: project-bound gateway credentials ──────────────────────────

def test_gateway_token_created_once_hashed_and_listed_without_secrets(pump, raw_db):
    c, uid, pid, _ = pump
    out = make_gateway(c, uid, pid)
    token, gw = out["token"], out["gateway"]
    assert token.startswith("sgw_") and gateway_id_of(token) == gw["gatewayId"] and "." not in token
    assert gw["projectId"] == pid and gw["revoked"] is False and gw["lastSeenAt"] is None and gw["createdBy"] == uid
    assert "token" not in gw and "tokenHash" not in gw
    stored = raw_db.scada_gateways.find_one({"_id": ObjectId(gw["gatewayId"])})
    assert stored["tokenHash"] == hash_token(token) and token not in json.dumps(stored, default=str)
    listed = c.get(f"{P}/{pid}/gateways", headers=bearer(uid))
    assert listed.status_code == 200 and [g["gatewayId"] for g in listed.json()] == [gw["gatewayId"]]
    assert token not in listed.text and stored["tokenHash"] not in listed.text and "tokenHash" not in listed.text
    assert make_gateway(c, uid, pid, "second")["token"] != token          # every gateway has its own token


def test_gateway_management_roles_and_isolation(pump, raw_db):
    c, uid, pid, _ = pump
    # Batch 2 (P1-7): gateway credentials need the engineer PROJECT role (operator / viewer members are refused).
    for project_role in ("viewer", "operator"):
        member = scada_user(raw_db, role="engineer")
        share(c, uid, pid, member, project_role)
        r = c.post(f"{P}/{pid}/gateways", headers=bearer(member), json={"name": "x"})
        assert r.status_code == 403 and code(r) == "ROLE_FORBIDDEN"
        assert c.get(f"{P}/{pid}/gateways", headers=bearer(member)).status_code == 200   # read is fine
    engineer = scada_user(raw_db, role="ews")
    share(c, uid, pid, engineer, "engineer")
    assert c.post(f"{P}/{pid}/gateways", headers=bearer(engineer), json={"name": "eng"}).status_code == 201
    other = scada_user(raw_db, role="engineer")
    assert c.post(f"{P}/{pid}/gateways", headers=bearer(other), json={"name": "x"}).status_code == 404   # not their project
    assert c.get(f"{P}/{pid}/gateways", headers=bearer(other)).status_code == 404
    assert c.post(f"{P}/{pid}/gateways", headers=bearer(uid), json={"name": ""}).status_code == 422
    assert c.post(f"{P}/{pid}/gateways", json={"name": "x"}).status_code == 401
    gid = make_gateway(c, uid, pid)["gateway"]["gatewayId"]
    assert c.post(f"{P}/{pid}/gateways/{gid}/revoke", headers=bearer(other)).status_code == 404


def test_gateway_token_authenticates_only_its_own_project(pump, raw_db, clock):
    c, uid, pid, did = pump
    token = make_gateway(c, uid, pid)["token"]
    good = batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}])
    r = push(c, pid, token, good)
    assert r.status_code == 202, r.text
    assert r.json()["accepted"] == 1
    # profile routes of its own project
    assert c.get(f"{P}/{pid}/plcs", headers={"Authorization": f"Bearer {token}"}).status_code == 200
    assert len(c.get(f"{P}/{pid}/tags", headers={"Authorization": f"Bearer {token}"}).json()) == 8
    # another tenant's project, and another project of the SAME owner: 403
    other = scada_user(raw_db, role="engineer")
    other_pid = new_project(c, other, "Other plant")
    same_owner_pid = new_project(c, uid, "Second plant of the same owner")
    for target in (other_pid, same_owner_pid):
        for r in (push(c, target, token, good),
                  c.get(f"{P}/{target}/plcs", headers={"Authorization": f"Bearer {token}"}),
                  c.get(f"{P}/{target}/tags", headers={"Authorization": f"Bearer {token}"})):
            assert r.status_code == 403 and code(r) == "GATEWAY_PROJECT_MISMATCH", r.text
    # X-SpaceIoT-Service-Token on /ingest/plc-tags: same binding
    snap = {"format": "spaceiot-plc-tags-v1", "projectId": pid, "deviceId": did, "capturedAt": clock.now.isoformat(),
            "points": [{"area": "di", "address": 1, "raw": True}]}
    assert c.post("/api/v1/scada/ingest/plc-tags", json=snap, headers={"X-SpaceIoT-Service-Token": token}).status_code == 202
    r = c.post("/api/v1/scada/ingest/plc-tags", json={**snap, "projectId": other_pid}, headers={"X-SpaceIoT-Service-Token": token})
    assert r.status_code == 403 and code(r) == "GATEWAY_PROJECT_MISMATCH"
    # a gateway token is not a user session
    assert c.get(P, headers={"Authorization": f"Bearer {token}"}).status_code == 401
    # lastSeenAt is recorded
    assert c.get(f"{P}/{pid}/gateways", headers=bearer(uid)).json()[0]["lastSeenAt"] is not None


def test_tampered_unknown_and_revoked_gateway_tokens_are_401(pump, clock):
    c, uid, pid, did = pump
    out = make_gateway(c, uid, pid)
    token, gid = out["token"], out["gateway"]["gatewayId"]
    body = batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}])
    tampered = token[:-1] + ("A" if token[-1] != "A" else "B")
    unknown = f"sgw_{ObjectId()}_{'x' * 43}"
    for bad in (tampered, unknown, "sgw_short"):
        r = push(c, pid, bad, body)
        assert r.status_code == 401 and code(r) == "INVALID_GATEWAY_TOKEN", bad
    r = c.post(f"{P}/{pid}/gateways/{gid}/revoke", headers=bearer(uid))
    assert r.status_code == 200 and r.json()["revoked"] is True and r.json()["revokedBy"] == uid
    r = push(c, pid, token, body)
    assert r.status_code == 401 and code(r) == "GATEWAY_REVOKED"
    r = c.post("/api/v1/scada/ingest/plc-tags", headers={"X-SpaceIoT-Service-Token": token}, json={
        "format": "spaceiot-plc-tags-v1", "projectId": pid, "deviceId": did, "capturedAt": clock.now.isoformat(),
        "points": [{"area": "di", "address": 0, "raw": True}]})
    assert r.status_code == 401 and code(r) == "GATEWAY_REVOKED"
    assert c.get(f"{P}/{pid}/plcs", headers={"Authorization": f"Bearer {token}"}).status_code == 401
    assert c.post(f"{P}/{pid}/gateways/{gid}/revoke", headers=bearer(uid)).status_code == 200   # idempotent
    assert c.post(f"{P}/{pid}/gateways/{ObjectId()}/revoke", headers=bearer(uid)).status_code == 404
    assert c.post(f"{P}/{pid}/gateways/not-an-id/revoke", headers=bearer(uid)).status_code == 404
    assert c.get(f"{P}/{pid}/gateways", headers=bearer(uid)).json()[0]["revoked"] is True


def test_gateway_credentials_service_with_memory_store():
    now = datetime(2026, 12, 22, tzinfo=timezone.utc)
    store = MemoryGatewayStore()
    creds = GatewayCredentials(store, clock=lambda: now)
    owner, project = ObjectId(), ObjectId()
    doc, token = creds.create(owner, project, "gw", "u1")
    assert "tokenHash" not in doc and store.docs[doc["_id"]]["tokenHash"] == hash_token(token)
    p = creds.authenticate(token)
    assert (p.owner, p.project_id, p.gateway_id) == (str(owner), str(project), str(doc["_id"]))
    assert store.docs[doc["_id"]]["lastSeenAt"] == now
    assert all("tokenHash" not in d for d in store.list_for_project(owner, project))
    store.revoke(owner, project, doc["_id"], now, "u1")
    with pytest.raises(GatewayAuthError) as e:
        creds.authenticate(token)
    assert (e.value.status, e.value.code) == (401, "GATEWAY_REVOKED")
    with pytest.raises(GatewayAuthError):
        creds.authenticate("not-a-gateway-token")


def test_shared_ingest_token_is_development_only():
    strong = {"SPACEIOT_JWT_SECRET": secrets.token_hex(32), "SPACEIOT_INTERNAL_SERVICE_TOKEN": secrets.token_hex(32),
              "SPACEIOT_API_BASE_URL": "https://api.spaceautotech.com", "MONGODB_URI": "mongodb://127.0.0.1:27017/x"}
    assert Settings(SCADA_ENV="production", **strong).ingest_auth_enabled is False
    with pytest.raises(ValidationError, match="development-only"):
        Settings(SCADA_ENV="production", SCADA_INGEST_SERVICE_TOKEN=secrets.token_hex(32), **strong)
    assert Settings(SCADA_ENV="development", SCADA_INGEST_SERVICE_TOKEN=TEST_INGEST).ingest_auth_enabled is True
    # even if a production object is built around the validator, the shared token is never accepted
    s = Settings.model_construct(SCADA_ENV="production", SCADA_INGEST_SERVICE_TOKEN=TEST_INGEST)
    assert s.ingest_auth_enabled is False


# ─── P0-4: simulator and live gateway never mix ─────────────────────────────

def test_simulator_refused_while_live_gateway_data_is_fresh(pump, clock):
    c, uid, pid, did = pump
    token = make_gateway(c, uid, pid)["token"]
    assert push(c, pid, token, batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}])).status_code == 202
    r = c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid))
    assert r.status_code == 409 and code(r) == "LIVE_INGEST_ACTIVE" and "live project" in r.json()["detail"]["message"]
    clock.advance(30)
    assert c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid)).status_code == 409
    clock.advance(61)                                    # > SCADA_TAG_STALE_SECONDS (90) since the last batch
    r = c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid))
    assert r.status_code == 200 and r.json()["running"] is True
    c.post(f"{P}/{pid}/simulator/stop", headers=bearer(uid))


def test_comm_error_only_batch_also_counts_as_live(pump, clock):
    c, uid, pid, did = pump
    token = make_gateway(c, uid, pid)["token"]
    r = push(c, pid, token, batch(clock, [], devices=[{"deviceId": did, "commStatus": "comm_error"}]))
    assert r.status_code == 202
    assert code(c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid))) == "LIVE_INGEST_ACTIVE"


def test_live_ingest_refused_while_simulator_runs(pump, clock):
    c, uid, pid, did = pump
    token = make_gateway(c, uid, pid)["token"]
    assert c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid)).status_code == 200
    try:
        r = push(c, pid, token, batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}]))
        assert r.status_code == 409 and code(r) == "SIMULATOR_RUNNING"
        r = ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now)   # shared dev credential path
        assert r.status_code == 409 and code(r) == "SIMULATOR_RUNNING"
    finally:
        assert c.post(f"{P}/{pid}/simulator/stop", headers=bearer(uid)).status_code == 200
    assert push(c, pid, token, batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}])).status_code == 202


# ─── P0-5: periodic COMM_LOSS sweep ──────────────────────────────────────────

def comm_loss_rule(c, uid, pid, did, **extra):
    r = c.post(f"{P}/{pid}/alarm-rules", headers=bearer(uid), json={
        "type": "COMM_LOSS", "deviceId": did, "severity": "CRITICAL", "message": "PLC-1 communication lost", **extra})
    assert r.status_code == 201, r.text
    return r.json()


def open_alarms(c, uid, pid):
    return c.get(f"{P}/{pid}/alarms", headers=bearer(uid)).json()["alarms"]


def journal(c, uid, pid):
    return c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid)).json()["events"]


def test_sweep_raises_comm_loss_without_any_incoming_packet_and_fresh_data_clears_it(pump, clock):
    c, uid, pid, did = pump
    comm_loss_rule(c, uid, pid, did)
    sweeper = c.app_state.sweeper
    assert sweeper.sweep_once() == 0                       # starts watching the device
    clock.advance(60)
    assert sweeper.sweep_once() == 0 and open_alarms(c, uid, pid) == []
    clock.advance(31)                                      # > 90 s with nothing at all from the PLC
    assert sweeper.sweep_once() == 1
    [a] = open_alarms(c, uid, pid)
    assert (a["type"], a["state"], a["deviceId"], a["severity"]) == ("COMM_LOSS", "ACTIVE_UNACK", did, "CRITICAL")
    assert journal(c, uid, pid)[0]["event"] == "RAISED" and journal(c, uid, pid)[0]["reason"] == "no_data"
    assert sweeper.sweep_once() == 0                       # already in alarm: no duplicate
    tags = c.get(f"{P}/{pid}/live", headers=bearer(uid)).json()["tags"]
    assert all(t["quality"] == "STALE" for t in tags)
    # the gateway comes back with good data: ISA-18.2 clear (still unacknowledged)
    token = make_gateway(c, uid, pid)["token"]
    assert push(c, pid, token, batch(clock, [{"tagId": tid(did, "di", 0), "raw": True}])).status_code == 202
    [a] = open_alarms(c, uid, pid)
    assert a["state"] == "CLEARED_UNACK" and journal(c, uid, pid)[0]["event"] == "CLEARED"
    # data stops again: raised again on the same alarm, reason gateway_silent
    clock.advance(91)
    assert sweeper.sweep_once() == 1
    [a] = open_alarms(c, uid, pid)
    assert a["state"] == "ACTIVE_UNACK" and a["raiseCount"] == 2
    assert journal(c, uid, pid)[0]["reason"] == "gateway_silent"


def test_sweep_ignores_fresh_disabled_and_unwatched_devices(pump, clock):
    c, uid, pid, did = pump
    sweeper = c.app_state.sweeper
    clock.advance(500)
    assert sweeper.sweep_once() == 0                       # no COMM_LOSS rule: nothing is watched
    rule = comm_loss_rule(c, uid, pid, did)
    ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now)
    clock.advance(60)
    assert sweeper.sweep_once() == 0                       # delivered 60 s ago: fine
    r = c.put(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid), json={**PUMP_HOUSE, "enabled": False})
    assert r.status_code == 200, r.text
    clock.advance(500)
    assert sweeper.sweep_once() == 0                       # disabled PLC: not polled, not alarmed
    c.put(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid), json=PUMP_HOUSE)
    c.patch(f"{P}/{pid}/alarm-rules/{rule['id']}", headers=bearer(uid), json={"enabled": False})
    assert sweeper.sweep_once() == 0                       # disabled rule
    assert open_alarms(c, uid, pid) == []


def test_sweep_honours_delay_seconds(pump, clock):
    c, uid, pid, did = pump
    comm_loss_rule(c, uid, pid, did, delaySeconds=20)
    sweeper = c.app_state.sweeper
    ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now)
    clock.advance(91)
    assert sweeper.sweep_once() == 0                       # silent, on-delay running
    clock.advance(10)
    assert sweeper.sweep_once() == 0
    clock.advance(11)
    assert sweeper.sweep_once() == 1


def test_sweep_alarm_is_broadcast_on_the_stream(pump, clock):
    c, uid, pid, did = pump
    comm_loss_rule(c, uid, pid, did)
    c.app_state.sweeper.sweep_once()
    with c.websocket_connect(f"{P}/{pid}/stream", headers=bearer(uid)) as ws:
        snap = ws.receive_json()
        assert snap["type"] == "snapshot" and snap["heartbeatSeconds"] == 0.3
        assert ws.receive_json()["type"] == "alarm_snapshot"
        clock.advance(91)
        assert c.app_state.sweeper.sweep_once() == 1
        while True:
            msg = ws.receive_json()
            if msg["type"] == "alarm_update":
                break
        assert msg["event"] == "RAISED" and msg["alarm"]["type"] == "COMM_LOSS" and msg["counts"]["unacked"] == 1


def test_sweep_task_runs_with_the_app_lifespan(db, clock):
    s = Settings(SCADA_ENV="test", SPACEIOT_JWT_SECRET=TEST_SECRET, SPACEIOT_INTERNAL_SERVICE_TOKEN=TEST_INTERNAL,
                 MONGODB_URI="mongodb://127.0.0.1:27017/scada-test", SCADA_ALARM_SWEEP_SECONDS=0.05)
    app = create_app(s, db)
    with TestClient(app):
        deadline = time.monotonic() + 5
        while app.state.sweeper.sweeps < 2 and time.monotonic() < deadline:
            time.sleep(0.02)
        assert app.state.sweeper.sweeps >= 2
    n = app.state.sweeper.sweeps
    time.sleep(0.2)
    assert app.state.sweeper.sweeps == n                   # stopped with the lifespan


# ─── P1-2: NaN / Infinity / oversized raw values ─────────────────────────────

@pytest.mark.parametrize("raw", ["NaN", "Infinity", "-Infinity", "1e308", "1" + "0" * 400])
def test_non_finite_and_oversized_raw_values_are_422_on_both_ingest_routes(pump, clock, raw):
    c, uid, pid, did = pump
    readings = ('{"format":"spaceiot-plc-readings-v1","capturedAt":"%s","readings":[{"tagId":"%s","raw":%s}]}'
                % (clock.now.isoformat(), tid(did, "ai", 30), raw))
    r = c.post(f"{P}/{pid}/ingest", content=readings, headers={"Authorization": f"Bearer {TEST_INGEST}",
                                                                "Content-Type": "application/json"})
    assert r.status_code == 422, r.text
    strict_json(r.text)                                    # a valid JSON error body, never a 500
    snapshot = ('{"format":"spaceiot-plc-tags-v1","projectId":"%s","deviceId":"%s","capturedAt":"%s",'
                '"points":[{"area":"ai","address":30,"raw":%s}]}' % (pid, did, clock.now.isoformat(), raw))
    r = c.post("/api/v1/scada/ingest/plc-tags", content=snapshot,
               headers={"X-SpaceIoT-Service-Token": TEST_INGEST, "Content-Type": "application/json"})
    assert r.status_code == 422, r.text
    strict_json(r.text)
    live = c.get(f"{P}/{pid}/live", headers=bearer(uid))
    assert live.status_code == 200 and strict_json(live.text)


def test_raw_limits_accept_32_bit_values(pump, clock):
    c, uid, pid, did = pump
    for raw in (4_294_967_295, -4_294_967_296, 65535.5):
        r = c.post(f"{P}/{pid}/ingest", headers={"Authorization": f"Bearer {TEST_INGEST}"},
                   json=batch(clock, [{"tagId": tid(did, "ai", 31), "raw": raw}]))
        assert r.status_code == 202, r.text


def test_runtime_never_stores_or_streams_non_json_values(pump, clock):
    """Defence in depth: even a value that bypassed the contract (an internal caller) becomes BAD."""
    c, uid, pid, did = pump
    key = (uid, pid)
    for raw in (float("nan"), float("inf"), 10 ** 400):
        c.app_state.live.apply(key, did, [("ai", 30, raw, None)], captured_at=clock.now, simulation=False)
        r = c.get(f"{P}/{pid}/live", headers=bearer(uid))
        assert r.status_code == 200
        tag = {t["tagId"]: t for t in strict_json(r.text)["tags"]}[tid(did, "ai", 30)]
        assert (tag["quality"], tag["qualityReason"], tag["value"], tag["raw"]) == ("BAD", "invalid_raw", None, None)
    with c.websocket_connect(f"{P}/{pid}/stream", headers=bearer(uid)) as ws:
        ws.send_json({"type": "noop"})
        msg = ws.receive_text()
        assert strict_json(msg)["type"] == "snapshot"


def test_evaluate_never_raises():
    ai = {"area": "ai", "scaling": {"rawMin": 0, "rawMax": 1, "euMin": 0, "euMax": 1e308}, "diagnostics": {"kind": "none"}}
    for raw in (10 ** 400, float("nan"), float("inf"), 1e10):     # 1e10 * 1e308 overflows to inf
        ev = evaluate(ai, raw)
        assert (ev.value, ev.quality, ev.reason) == (None, BAD, "invalid_raw"), raw
    broken = {"area": "ai", "scaling": {"rawMin": 0}}             # malformed stored scaling
    assert evaluate(broken, 5).reason == "invalid_raw"


def test_live_and_capabilities_report_heartbeat_and_gateways(pump):
    c, uid, pid, _ = pump
    assert c.get(f"{P}/{pid}/live", headers=bearer(uid)).json()["heartbeatSeconds"] == 0.3
    body = c.get("/api/v1/scada/capabilities").json()
    assert body["features"]["gatewayCredentials"] is True and body["features"]["commLossSweep"] is True
    assert body["gateways"] == {"path": "/api/v1/scada/projects/{id}/gateways", "projectBound": True,
                                "sharedDevelopmentCredential": True}
    assert body["stream"]["heartbeatSeconds"] == 0.3
