"""Phase 1A: standalone PLC device + tag registry (CRUD, sync-tags, isolation)."""
from __future__ import annotations

import pytest
from bson import ObjectId

from conftest import add_user, bearer
from plc_helpers import P, PUMP_HOUSE, new_device, new_project, scada_user, tid
from scada_engine.plc import evaluate, parse_tag_id, tag_id


def test_tag_id_format():
    did = "64b7f0c2a1b2c3d4e5f60719"
    assert tag_id(did, "ai", 30) == "modbus:64b7f0c2a1b2c3d4e5f60719:ai:30"
    assert parse_tag_id(tag_id(did, "di", 0)) == (did, "di", 0)
    for bad in ("modbus:xyz:ai:1", f"modbus:{did}:ao:1", f"modbus:{did}:ai:65536", f"opc:{did}:ai:1", ""):
        assert parse_tag_id(bad) is None


def test_device_crud(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid, sync=False)
    got = c.get(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid)).json()
    assert got["host"] == "192.168.10.20" and got["unitId"] == 1 and got["ai"] == {"start": 30, "count": 2} and got["tagCount"] == 0
    assert got["protocol"] == "modbus_tcp" and got["enabled"] is True
    assert [d["id"] for d in c.get(f"{P}/{pid}/plc-devices", headers=bearer(uid)).json()] == [did]
    # duplicate name / prefix
    assert c.post(f"{P}/{pid}/plc-devices", json=PUMP_HOUSE, headers=bearer(uid)).json()["detail"]["code"] == "DEVICE_NAME_TAKEN"
    r = c.post(f"{P}/{pid}/plc-devices", json={**PUMP_HOUSE, "name": "Other"}, headers=bearer(uid))
    assert r.status_code == 409 and r.json()["detail"]["code"] == "TAG_PREFIX_TAKEN"
    # PUT replaces the profile
    r = c.put(f"{P}/{pid}/plc-devices/{did}", json={**PUMP_HOUSE, "host": "plc-1.local", "port": 1502, "enabled": False}, headers=bearer(uid))
    assert r.status_code == 200 and r.json()["host"] == "plc-1.local" and r.json()["port"] == 1502 and r.json()["enabled"] is False
    # DELETE removes the device and its tags
    c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags", headers=bearer(uid))
    assert raw_db.scada_plc_tags.count_documents({}) == 8
    r = c.delete(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid))
    assert r.status_code == 200 and r.json()["tagsDeleted"] == 8
    assert raw_db.scada_plc_devices.count_documents({}) == 0 and raw_db.scada_plc_tags.count_documents({}) == 0
    assert c.get(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid)).status_code == 404


@pytest.mark.parametrize("over", [
    {"host": "http://192.168.1.5"}, {"host": "plc:502"}, {"host": "a/b"}, {"port": 0}, {"port": 70000}, {"unitId": 256},
    {"di": {"start": 0, "count": 0}, "do": {"start": 0, "count": 0}, "ai": {"start": 0, "count": 0}},
    {"ai": {"start": 65535, "count": 2}}, {"di": {"start": 0, "count": 1025}}, {"tagPrefix": "1bad"},
    {"protocol": "s7"}, {"password": "x"}, {"name": ""},
])
def test_invalid_device_profiles(plc_client, raw_db, over):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    assert c.post(f"{P}/{pid}/plc-devices", json={**PUMP_HOUSE, **over}, headers=bearer(uid)).status_code == 422


def test_sync_generates_contiguous_registry(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid, sync=False)
    r = c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags", headers=bearer(uid)).json()
    assert r["created"] == 8 and r["kept"] == 0 and r["tagCount"] == 8
    tags = c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()
    ids = {t["tagId"] for t in tags}
    assert ids == {tid(did, "di", n) for n in range(4)} | {tid(did, "do", n) for n in range(2)} | {tid(did, "ai", n) for n in (30, 31)}
    ai = next(t for t in tags if t["tagId"] == tid(did, "ai", 30))
    assert ai["alias"] == "PH_AI30" and ai["dataType"] == "number" and ai["access"] == "read"
    assert ai["scaling"] == {"rawMin": 0, "rawMax": 65535, "euMin": 0, "euMax": 65535} and ai["diagnostics"]["kind"] == "none"
    di = next(t for t in tags if t["tagId"] == tid(did, "di", 0))
    assert di["dataType"] == "bool" and "scaling" not in di
    # idempotent
    again = c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags", headers=bearer(uid)).json()
    assert again["created"] == 0 and again["kept"] == 8


def test_sync_preserves_aliases_and_scaling(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    ai = tid(did, "ai", 30)
    edit = {"alias": "WELL_LEVEL", "engineeringUnit": "m", "description": "Sump level",
            "scaling": {"rawMin": 4000, "rawMax": 20000, "euMin": 0, "euMax": 5}, "diagnostics": {"kind": "4-20mA"}}
    assert c.put(f"{P}/{pid}/plc-tags/{ai}", json=edit, headers=bearer(uid)).status_code == 200
    assert c.put(f"{P}/{pid}/plc-tags/{tid(did, 'di', 0)}", json={"alias": "PUMP1_RUN"}, headers=bearer(uid)).status_code == 200
    # grow DI from 4 to 6, shrink AI to just address 30
    prof = {**PUMP_HOUSE, "di": {"start": 0, "count": 6}, "ai": {"start": 30, "count": 1}}
    assert c.put(f"{P}/{pid}/plc-devices/{did}", json=prof, headers=bearer(uid)).status_code == 200
    r = c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags", headers=bearer(uid)).json()
    assert r["created"] == 2 and r["orphaned"] == [tid(did, "ai", 31)] and r["pruned"] == 0
    tags = {t["tagId"]: t for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    kept = tags[ai]
    assert kept["alias"] == "WELL_LEVEL" and kept["engineeringUnit"] == "m" and kept["description"] == "Sump level"
    assert kept["scaling"] == edit["scaling"] and kept["diagnostics"]["kind"] == "4-20mA"
    assert tags[tid(did, "di", 0)]["alias"] == "PUMP1_RUN"
    assert tid(did, "ai", 31) in tags          # orphan kept until prune
    r = c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags?prune=true", headers=bearer(uid)).json()
    assert r["pruned"] == 1 and r["orphaned"] == []
    tags = {t["tagId"] for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    assert tid(did, "ai", 31) not in tags and ai in tags and len(tags) == 6 + 2 + 1


def test_sync_avoids_alias_collisions(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid, sync=False, di={"start": 0, "count": 2}, do={"start": 0, "count": 0}, ai={"start": 0, "count": 0})
    c.post(f"{P}/{pid}/plc-tags", json={"deviceId": did, "area": "di", "address": 0, "alias": "PH_DI1"}, headers=bearer(uid))
    c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags", headers=bearer(uid))
    aliases = sorted(t["alias"] for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json())
    assert aliases == ["PH_DI1", "PH_DI1_2"]


def test_manual_tag_create_and_edit_rules(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid, sync=False)
    base = {"deviceId": did, "area": "ai", "address": 31}
    r = c.post(f"{P}/{pid}/plc-tags", json={**base, "alias": "FLOW", "engineeringUnit": "m3/h"}, headers=bearer(uid))
    assert r.status_code == 201 and r.json()["tagId"] == tid(did, "ai", 31)
    assert c.post(f"{P}/{pid}/plc-tags", json=base, headers=bearer(uid)).json()["detail"]["code"] == "TAG_EXISTS"
    assert c.post(f"{P}/{pid}/plc-tags", json={**base, "address": 30, "alias": "FLOW"}, headers=bearer(uid)).json()["detail"]["code"] == "ALIAS_TAKEN"
    r = c.post(f"{P}/{pid}/plc-tags", json={**base, "address": 99}, headers=bearer(uid))
    assert r.status_code == 422 and r.json()["detail"]["code"] == "ADDRESS_NOT_ON_DEVICE"
    r = c.post(f"{P}/{pid}/plc-tags", json={"deviceId": did, "area": "di", "address": 1, "scaling": {"rawMin": 0, "rawMax": 1, "euMin": 0, "euMax": 1}}, headers=bearer(uid))
    assert r.status_code == 422 and r.json()["detail"]["code"] == "INVALID_TAG"
    for bad in ({"scaling": {"rawMin": 5, "rawMax": 5, "euMin": 0, "euMax": 1}}, {"alias": "bad alias"},
                {"diagnostics": {"kind": "0-10V"}}, {"area": "di"}, {"tagId": "x"}, {"historyDeadband": -1}):
        assert c.put(f"{P}/{pid}/plc-tags/{tid(did, 'ai', 31)}", json=bad, headers=bearer(uid)).status_code == 422, bad
    assert c.put(f"{P}/{pid}/plc-tags/{tid(did, 'ai', 7)}", json={"alias": "X"}, headers=bearer(uid)).status_code == 404
    assert c.put(f"{P}/{pid}/plc-tags/not-a-tag", json={"alias": "X"}, headers=bearer(uid)).status_code == 404


def test_registry_is_owner_and_project_isolated(plc_client, raw_db):
    c = plc_client
    a, b = scada_user(raw_db), scada_user(raw_db)
    pa, pa2, pb = new_project(c, a), new_project(c, a, "Second"), new_project(c, b)
    da = new_device(c, a, pa)
    # another user: their own project id does not unlock a's device; a's project is 404
    for method, path in (("get", f"{P}/{pa}/plc-devices"), ("get", f"{P}/{pa}/plc-tags"), ("get", f"{P}/{pa}/plc-devices/{da}"),
                         ("delete", f"{P}/{pa}/plc-devices/{da}"), ("post", f"{P}/{pa}/plc-devices/{da}/sync-tags")):
        r = getattr(c, method)(path, headers=bearer(b))
        assert r.status_code == 404 and r.json()["detail"]["code"] == "PROJECT_NOT_FOUND", path
    assert c.get(f"{P}/{pb}/plc-devices/{da}", headers=bearer(b)).status_code == 404
    r = c.post(f"{P}/{pb}/plc-tags", json={"deviceId": da, "area": "di", "address": 0}, headers=bearer(b))
    assert r.status_code == 404 and r.json()["detail"]["code"] == "DEVICE_NOT_FOUND"
    # same owner, other project: the device belongs to one project only
    assert c.get(f"{P}/{pa2}/plc-devices/{da}", headers=bearer(a)).status_code == 404
    assert c.get(f"{P}/{pa2}/plc-tags", headers=bearer(a)).json() == []
    # the same tag prefix is fine in another project
    new_device(c, b, pb, sync=False)
    assert raw_db.scada_plc_devices.count_documents({"owner": ObjectId(a)}) == 1


def test_registry_requires_auth_and_scada_page(plc_client, raw_db):
    c = plc_client
    uid = scada_user(raw_db)
    pid = new_project(c, uid)
    assert c.get(f"{P}/{pid}/plc-devices").status_code == 401
    no_page = add_user(raw_db, permissions=["dashboard", "reports"])
    r = c.get(f"{P}/{pid}/plc-devices", headers=bearer(no_page))
    assert r.status_code == 403 and r.json()["detail"]["code"] == "PAGE_FORBIDDEN"


def test_registry_never_touches_core_collections(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    before = {n: raw_db[n].count_documents({}) for n in ("networkdevices", "groundsites", "devices")}
    did = new_device(c, uid, pid)
    c.delete(f"{P}/{pid}/plc-devices/{did}", headers=bearer(uid))
    assert {n: raw_db[n].count_documents({}) for n in before} == before
    assert all(n.startswith("scada_") or n == "users" for n in raw_db.list_collection_names())


def test_evaluate_scaling_and_diagnostics():
    ai = {"area": "ai", "scaling": {"rawMin": 4000, "rawMax": 20000, "euMin": 0, "euMax": 10}, "diagnostics": {"kind": "4-20mA", "wireBreakBelowMa": 3.6, "overRangeAboveMa": 21.0}}
    assert evaluate(ai, 12000) .value == 5 and evaluate(ai, 12000).quality == "GOOD"
    assert evaluate(ai, 4000).value == 0 and evaluate(ai, 20000).value == 10
    wb = evaluate(ai, 0)
    assert wb.quality == "BAD" and wb.reason == "wire_break" and wb.value is None
    # 3.7 mA: above the 3.6 mA wire-break threshold but below 4 mA: UNCERTAIN under_range, clamped (Batch 2, P1-1)
    under = evaluate(ai, 3700)
    assert (under.quality, under.reason, under.value) == ("UNCERTAIN", "under_range", 0) and under.unclamped < 0
    assert evaluate(ai, 21500).reason == "out_of_range"                 # 21.5 mA
    assert evaluate({**ai, "diagnostics": {"kind": "none"}}, 0).quality == "GOOD"
    assert evaluate(ai, True).reason == "invalid_raw"
    assert evaluate(ai, None, "timeout").reason == "timeout"
    di = {"area": "di"}
    assert evaluate(di, 1).value is True and evaluate(di, False).value is False and evaluate(di, 2).quality == "BAD"
