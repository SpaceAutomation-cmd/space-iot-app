"""Phase 1A: spaceiot-plc-tags-v1 ingestion: auth, validation, scaling, quality, staleness, history."""
from __future__ import annotations

from datetime import timedelta

import pytest
from bson import ObjectId

from conftest import TEST_INGEST, bearer, ingest_headers
from plc_helpers import P, by_id, ingest, live, new_device, new_project, scada_user, setup_scaled_ai, tid

URL = "/api/v1/scada/ingest/plc-tags"


@pytest.fixture
def pump(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    setup_scaled_ai(c, uid, pid, did)
    return c, uid, pid, did


def test_ingest_auth(plc_client, pump, clock):
    c, _, pid, did = pump
    body = {"format": "spaceiot-plc-tags-v1", "projectId": pid, "deviceId": did, "capturedAt": clock.now.isoformat(),
            "points": [{"area": "di", "address": 0, "raw": True}]}
    assert c.post(URL, json=body).json()["detail"]["code"] == "INVALID_SERVICE_TOKEN"
    r = c.post(URL, json=body, headers=ingest_headers(TEST_INGEST[:-1] + "x"))
    assert r.status_code == 401
    assert c.post(URL, json=body, headers={"Authorization": f"Bearer {TEST_INGEST}"}).status_code == 401   # wrong header
    assert c.post(URL, json=body, headers=bearer("0" * 24)).status_code == 401   # a user token is not a gateway credential
    assert c.post(URL, json=body, headers=ingest_headers()).status_code == 202


def test_ingest_without_shared_credential_needs_a_gateway_token(client, raw_db):
    # No SCADA_INGEST_SERVICE_TOKEN: ingest still works with project-bound gateway tokens, so a
    # shared-looking credential is simply invalid (401), not "not configured" (Phase 2A hardening).
    r = client.post(URL, json={}, headers=ingest_headers())
    assert r.status_code == 401 and r.json()["detail"]["code"] == "INVALID_SERVICE_TOKEN"


@pytest.mark.parametrize("mutate", [
    lambda b: b.update(format="spaceiot-plc-tags-v2"),
    lambda b: b.update(capturedAt="2026-12-19T08:00:00"),             # no timezone
    lambda b: b.update(points=[]),
    lambda b: b.update(points=[{"area": "di", "address": 0, "raw": 2}]),
    lambda b: b.update(points=[{"area": "ai", "address": 30, "raw": True}]),
    lambda b: b.update(points=[{"area": "ao", "address": 0, "raw": 1}]),
    lambda b: b.update(points=[{"area": "di", "address": 70000, "raw": 1}]),
    lambda b: b.update(points=[{"area": "di", "address": 0}]),
    lambda b: b.update(points=[{"area": "di", "address": 0, "raw": 1}, {"area": "di", "address": 0, "raw": 0}]),
    lambda b: b.update(points=[{"area": "di", "address": 0, "raw": 1, "error": "gremlins"}]),
    lambda b: b.update(owner="64b7f0c2a1b2c3d4e5f60718"),              # tenant is never taken from the payload
    lambda b: b.update(projectId="nope"),
    lambda b: b.update(points=[{"area": "di", "address": n, "raw": 1} for n in range(4097)]),
])
def test_ingest_schema_validation(pump, clock, mutate):
    c, _, pid, did = pump
    body = {"format": "spaceiot-plc-tags-v1", "projectId": pid, "deviceId": did, "capturedAt": clock.now.isoformat(),
            "points": [{"area": "di", "address": 0, "raw": True}]}
    mutate(body)
    assert c.post(URL, json=body, headers=ingest_headers()).status_code == 422


def test_ingest_device_must_match_project(pump, plc_client, raw_db, clock):
    c, uid, pid, did = pump
    other_pid = new_project(c, uid, "Other")
    r = ingest(c, other_pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now)
    assert r.status_code == 404 and r.json()["detail"]["code"] == "DEVICE_NOT_FOUND"
    r = ingest(c, pid, str(ObjectId()), [{"area": "di", "address": 0, "raw": True}], clock.now)
    assert r.status_code == 404
    r = ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now + timedelta(minutes=10))
    assert r.status_code == 422 and r.json()["detail"]["code"] == "CAPTURED_AT_IN_FUTURE"


def test_disabled_device_refused(pump, clock):
    c, uid, pid, did = pump
    prof = c.get(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid)).json()
    edit = {k: prof[k] for k in ("name", "tagPrefix", "protocol", "host", "port", "unitId", "di", "do", "ai", "pollIntervalMs", "description")}
    c.put(f"{P}/{pid}/plc-devices/{did}", json={**edit, "enabled": False}, headers=bearer(uid))
    r = ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "DEVICE_DISABLED"


def test_scaling_quality_and_unmapped(pump, clock):
    c, uid, pid, did = pump
    r = ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}, {"area": "ai", "address": 31, "raw": 100},
                             {"area": "di", "address": 0, "raw": 1}, {"area": "do", "address": 1, "raw": False},
                             {"area": "di", "address": 9, "raw": True}], clock.now, sequence=7)
    assert r.status_code == 202, r.text
    assert r.json()["accepted"] == 4 and r.json()["unmapped"] == ["di:9"] and r.json()["sequence"] == 7
    snap = live(c, uid, pid)
    tags = by_id(snap)
    p = tags[tid(did, "ai", 30)]
    assert p["value"] == 5.0 and p["raw"] == 12000 and p["quality"] == "GOOD" and p["engineeringUnit"] == "bar" and p["alias"] == "DISCHARGE_PRESSURE"
    assert tags[tid(did, "ai", 31)]["value"] == 100 and tags[tid(did, "ai", 31)]["quality"] == "GOOD"   # default identity scaling
    assert tags[tid(did, "di", 0)]["value"] is True and tags[tid(did, "do", 1)]["value"] is False
    assert tags[tid(did, "di", 1)]["quality"] == "STALE" and tags[tid(did, "di", 1)]["qualityReason"] == "no_data"
    assert snap["byAlias"]["DISCHARGE_PRESSURE"] == tid(did, "ai", 30)
    assert p["sourceTime"].endswith("Z") and p["simulation"] is False


def test_wire_break_and_out_of_range_are_bad(pump, clock):
    c, uid, pid, did = pump
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 0}], clock.now)
    p = by_id(live(c, uid, pid))[tid(did, "ai", 30)]
    assert p["quality"] == "BAD" and p["qualityReason"] == "wire_break"
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 21600}], clock.now)
    p = by_id(live(c, uid, pid))[tid(did, "ai", 30)]
    assert p["quality"] == "BAD" and p["qualityReason"] == "out_of_range"
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 8000}], clock.now)
    assert by_id(live(c, uid, pid))[tid(did, "ai", 30)]["quality"] == "GOOD"


def test_point_errors_and_comm_error(pump, clock):
    c, uid, pid, did = pump
    ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}, {"area": "di", "address": 1, "error": "timeout"}], clock.now)
    tags = by_id(live(c, uid, pid))
    assert tags[tid(did, "di", 1)]["quality"] == "BAD" and tags[tid(did, "di", 1)]["qualityReason"] == "timeout"
    r = ingest(c, pid, did, [], clock.now, commStatus="comm_error")
    assert r.status_code == 202 and r.json()["accepted"] == 8
    assert {t["qualityReason"] for t in live(c, uid, pid)["tags"]} == {"comm_error"}


def test_good_becomes_stale_after_timeout(pump, clock):
    c, uid, pid, did = pump
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}], clock.now)
    clock.advance(89)
    assert by_id(live(c, uid, pid))[tid(did, "ai", 30)]["quality"] == "GOOD"
    clock.advance(2)   # 91 s > SCADA_TAG_STALE_SECONDS (90)
    p = by_id(live(c, uid, pid))[tid(did, "ai", 30)]
    assert p["quality"] == "STALE" and p["qualityReason"] == "stale" and p["value"] == 5.0   # last value kept
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}], clock.now)
    assert by_id(live(c, uid, pid))[tid(did, "ai", 30)]["quality"] == "GOOD"


def test_late_data_is_stale_on_arrival(pump, clock):
    c, uid, pid, did = pump
    ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now - timedelta(seconds=120))
    assert by_id(live(c, uid, pid))[tid(did, "di", 0)]["quality"] == "STALE"


def test_history_deadband_and_heartbeat(pump, raw_db, clock):
    c, uid, pid, did = pump
    t = tid(did, "ai", 30)

    def put(raw):
        ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": raw}], clock.now)
        clock.advance(1)

    put(12000)                  # first value: written
    put(12004)                  # 0.0025 bar < deadband 0.05 bar (0.5 % of 10 bar): skipped
    put(12100)                  # 0.0625 bar: written
    put(0)                      # quality change (wire break): written
    put(0)                      # same: skipped
    clock.advance(60)
    put(0)                      # heartbeat (60 s in the test settings): written
    docs = list(raw_db.scada_history.find({"tagId": t}).sort("ts", 1))
    # Batch 2 (P1-1): a wire break has no value (null), only BAD wire_break.
    assert [None if d["value"] is None else round(d["value"], 4) for d in docs] == [5.0, 5.0625, None, None]
    assert [d["quality"] for d in docs] == ["GOOD", "GOOD", "BAD", "BAD"]
    assert all(d["owner"] == ObjectId(uid) and d["projectId"] == ObjectId(pid) and d["simulation"] is False for d in docs)


def test_history_dropped_when_mongo_fails(pump, clock, monkeypatch):
    from pymongo.errors import ServerSelectionTimeoutError
    c, uid, pid, did = pump
    coll = c.app_state.db.scada("scada_history")

    def boom(*a, **k):
        raise ServerSelectionTimeoutError("down")
    monkeypatch.setattr(type(coll), "insert_many", boom)
    r = ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now)
    assert r.status_code == 202
    assert c.app_state.live.history_dropped == 1
    assert by_id(live(c, uid, pid))[tid(did, "di", 0)]["value"] is True   # the live cache keeps working


def test_live_is_owner_isolated(pump, raw_db, clock):
    c, uid, pid, did = pump
    other = scada_user(raw_db)
    r = c.get(f"{P}/{pid}/live", headers=bearer(other))
    assert r.status_code == 404 and r.json()["detail"]["code"] == "PROJECT_NOT_FOUND"
    assert c.get(f"{P}/{pid}/live").status_code == 401
    # same user's other project sees nothing of this one
    pid2 = new_project(c, uid, "Second")
    ingest(c, pid, did, [{"area": "di", "address": 0, "raw": True}], clock.now)
    assert live(c, uid, pid2)["tags"] == []
