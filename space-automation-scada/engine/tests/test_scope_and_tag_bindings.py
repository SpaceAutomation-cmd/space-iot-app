"""Task 4: tenant / owner / project isolation for tag bindings, aligned with Core's real rules."""
from __future__ import annotations

import pytest
from bson import ObjectId

from conftest import add_user, bearer
from scada_engine.scope import DEFAULT_IO, channel_exists, effective_io, normalize_io

SCADA_ALL = ["dashboard", "scada"]


def user(raw_db, **kw):
    kw.setdefault("permissions", SCADA_ALL)
    return add_user(raw_db, **kw)


def project(client, uid, name="Plant"):
    r = client.post("/api/v1/scada/projects", json={"name": name}, headers=bearer(uid))
    assert r.status_code == 201, r.text
    return r.json()["id"]


def controller(raw_db, owner, cid="c4g-0123456789abcdef", io=None):
    doc = {"_id": ObjectId(), "owner": ObjectId(owner), "name": "C1", "protocol": "4g",
           "controller": {"controllerId": cid, **({"io": io} if io else {}), "mqttPassword": "never-read"}}
    raw_db.networkdevices.insert_one(doc)
    return doc


def site(raw_db, owner, topic="capuf/site-01", allowed=()):
    doc = {"_id": ObjectId(), "owner": ObjectId(owner), "siteTopic": topic, "siteId": "site-01",
           "allowedUsers": [ObjectId(a) for a in allowed]}
    raw_db.groundsites.insert_one(doc)
    return doc


def bind(client, uid, pid, **body):
    return client.post(f"/api/v1/scada/projects/{pid}/tag-bindings", json=body, headers=bearer(uid))


CTRL = dict(tag="PUMP1_RUN", deviceKind="controller", controllerId="c4g-0123456789abcdef", sourceField="DI1")
GROUND = dict(tag="WELL1_LEVEL", deviceKind="ground", siteTopic="capuf/site-01", sourceField="waterLevelBglM", engineeringUnit="m")


def test_io_rules_match_core():
    assert effective_io(None) == DEFAULT_IO
    assert effective_io({"io": {"di": 0, "do": 0, "ai": 8, "ao": 0}}) == {"di": 0, "do": 0, "ai": 8, "ao": 0}
    for bad in ({"di": 17, "do": 0, "ai": 0, "ao": 0}, {"di": 0, "do": 0, "ai": 0, "ao": 0}, {"di": True, "do": 1, "ai": 0, "ao": 0}, {"di": 1}):
        assert normalize_io(bad) is None
    io = {"di": 4, "do": 4, "ai": 2, "ao": 2}
    assert channel_exists(io, "DI4") and not channel_exists(io, "DI5") and not channel_exists(io, "AO3")


def test_controller_binding_derives_server_fields(client, raw_db):
    uid = user(raw_db)
    pid = project(client, uid)
    dev = controller(raw_db, uid)
    r = bind(client, uid, pid, **CTRL)
    assert r.status_code == 201, r.text
    b = r.json()
    assert b["deviceId"] == str(dev["_id"]) and b["projectId"] == pid and b["dataType"] == "bool" and b["access"] == "read"
    stored = raw_db.scada_tag_bindings.find_one()
    assert stored["owner"] == ObjectId(uid) and stored["projectId"] == ObjectId(pid) and stored["deviceId"] == dev["_id"]
    assert bind(client, uid, pid, **CTRL).status_code == 409
    listed = client.get(f"/api/v1/scada/projects/{pid}/tag-bindings", headers=bearer(uid)).json()
    assert [x["tag"] for x in listed] == ["PUMP1_RUN"]


def test_client_cannot_supply_server_fields(client, raw_db):
    uid = user(raw_db)
    pid = project(client, uid)
    controller(raw_db, uid)
    other = str(ObjectId())
    for extra in ({"deviceId": other}, {"projectId": other}, {"dataType": "number"}, {"owner": other}):
        assert bind(client, uid, pid, **CTRL, **extra).status_code == 422


def test_other_owners_controller_is_invisible_even_to_admin(client, raw_db):
    owner = user(raw_db)
    admin = user(raw_db, role="admin")
    controller(raw_db, owner)
    pid = project(client, admin)
    r = bind(client, admin, pid, **CTRL)
    assert r.status_code == 404 and r.json()["detail"]["code"] == "DEVICE_NOT_FOUND"


def test_other_owners_project_is_invisible(client, raw_db):
    a, b = user(raw_db), user(raw_db)
    pid = project(client, a)
    controller(raw_db, b)
    assert bind(client, b, pid, **CTRL).status_code == 404
    r = client.get(f"/api/v1/scada/projects/{pid}/tag-bindings", headers=bearer(b))
    assert r.status_code == 404 and r.json()["detail"]["code"] == "PROJECT_NOT_FOUND"
    assert client.get("/api/v1/scada/projects/not-an-id/tag-bindings", headers=bearer(a)).status_code == 404


def test_bindings_are_listed_per_project_and_owner(client, raw_db):
    a, b = user(raw_db), user(raw_db)
    pa, pa2, pb = project(client, a), project(client, a, "Second"), project(client, b)
    controller(raw_db, a)
    controller(raw_db, b, cid="c4g-fedcba9876543210")
    assert bind(client, a, pa, **CTRL).status_code == 201
    assert bind(client, b, pb, **{**CTRL, "controllerId": "c4g-fedcba9876543210"}).status_code == 201
    assert client.get(f"/api/v1/scada/projects/{pa2}/tag-bindings", headers=bearer(a)).json() == []
    assert len(client.get(f"/api/v1/scada/projects/{pb}/tag-bindings", headers=bearer(b)).json()) == 1


def test_channel_must_exist_on_the_controller(client, raw_db):
    uid = user(raw_db)
    pid = project(client, uid)
    controller(raw_db, uid, io={"di": 0, "do": 0, "ai": 4, "ao": 0})
    r = bind(client, uid, pid, **CTRL)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "CHANNEL_NOT_ON_DEVICE"
    assert bind(client, uid, pid, **{**CTRL, "sourceField": "AI4", "engineeringUnit": "V"}).status_code == 201


def test_writable_tags_refused_in_phase0(client, raw_db):
    uid = user(raw_db)
    pid = project(client, uid)
    controller(raw_db, uid)
    r = bind(client, uid, pid, **{**CTRL, "sourceField": "DO1", "access": "read_write"})
    assert r.status_code == 403 and r.json()["detail"]["code"] == "CONTROL_DISABLED"
    assert raw_db.scada_tag_bindings.count_documents({}) == 0


def test_controller_module_required(client, raw_db):
    uid = user(raw_db, subpagePermissions=["scada.ground_monitoring"], subpagePermissionsExplicit=True)
    pid = project(client, uid)
    controller(raw_db, uid)
    r = bind(client, uid, pid, **CTRL)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "MODULE_FORBIDDEN"


@pytest.mark.parametrize("who,expect", [("owner", 201), ("allowed", 201), ("admin", 201), ("stranger", 404)])
def test_ground_site_access_matches_core(client, raw_db, who, expect):
    owner, allowed = user(raw_db), user(raw_db)
    caller = {"owner": owner, "allowed": allowed, "admin": user(raw_db, role="admin"), "stranger": user(raw_db)}[who]
    site(raw_db, owner, allowed=[allowed])
    pid = project(client, caller)
    r = bind(client, caller, pid, **GROUND)
    assert r.status_code == expect, r.text
    if expect == 201:
        assert r.json()["dataType"] == "number" and r.json()["engineeringUnit"] == "m"


def test_ground_module_and_field_rules(client, raw_db):
    uid = user(raw_db, subpagePermissions=["scada.controllers"], subpagePermissionsExplicit=True)
    site(raw_db, uid)
    pid = project(client, uid)
    assert bind(client, uid, pid, **GROUND).status_code == 403
    uid2 = user(raw_db)
    site(raw_db, uid2, topic="capuf/site-02")
    pid2 = project(client, uid2)
    g2 = {**GROUND, "siteTopic": "capuf/site-02"}
    assert bind(client, uid2, pid2, **{**g2, "sourceField": "water_level_bgl_m"}).status_code == 422
    assert bind(client, uid2, pid2, **{**g2, "controllerId": "c4g-0123456789abcdef"}).status_code == 422
    r = bind(client, uid2, pid2, **{**g2, "tag": "WELL1_STATUS", "sourceField": "levelStatus", "engineeringUnit": None})
    assert r.status_code == 201 and r.json()["dataType"] == "string"


def test_tag_bindings_need_scada_page(client, raw_db):
    uid = add_user(raw_db, permissions=["dashboard", "reports"])
    r = client.get(f"/api/v1/scada/projects/{ObjectId()}/tag-bindings", headers=bearer(uid))
    assert r.status_code == 403 and r.json()["detail"]["code"] == "PAGE_FORBIDDEN"
    assert client.get(f"/api/v1/scada/projects/{ObjectId()}/tag-bindings").status_code == 401
