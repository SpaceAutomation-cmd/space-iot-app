import json
from pathlib import Path

import pytest
from bson import ObjectId

from conftest import add_user, bearer
from scada_engine.db import CORE_READABLE_COLLECTIONS, SCADA_OWNED_COLLECTIONS, CollectionOwnershipError
from scada_engine.models import ProjectFile

EXAMPLE = Path(__file__).resolve().parents[2] / "contracts" / "examples" / "pump-station.project.json"


# ─── Collection ownership ────────────────────────────────────────────────────

def test_owned_and_core_sets_do_not_overlap():
    assert SCADA_OWNED_COLLECTIONS.isdisjoint(CORE_READABLE_COLLECTIONS)
    assert all(n.startswith("scada_") for n in SCADA_OWNED_COLLECTIONS)
    assert not any(n.startswith("scada_") for n in CORE_READABLE_COLLECTIONS)


def test_core_collections_are_read_only(db, raw_db):
    raw_db.networkdevices.insert_one({"name": "c1"})
    nd = db.core("networkdevices")
    assert nd.count_documents({}) == 1 and nd.find_one({})["name"] == "c1"
    for method in ("insert_one", "update_one", "delete_many", "replace_one", "drop", "create_index", "find_one_and_update", "bulk_write"):
        with pytest.raises(CollectionOwnershipError):
            getattr(nd, method)
    with pytest.raises(CollectionOwnershipError):
        nd.aggregate([{"$match": {}}, {"$out": "stolen"}])
    with pytest.raises(CollectionOwnershipError):
        nd.aggregate([{"$merge": {"into": "x"}}])
    assert len(list(nd.aggregate([{"$match": {}}]))) == 1


def test_unknown_or_sensitive_collections_unreachable(db):
    for name in ("otps", "provisioningtokens", "wificonfigs", "activitylogs", "secrets"):
        with pytest.raises(CollectionOwnershipError):
            db.core(name)
    for name in ("users", "networkdevices", "scada_unknown"):
        with pytest.raises(CollectionOwnershipError):
            db.scada(name)


def test_ensure_indexes_touches_scada_collections_only(db, raw_db):
    raw_db.users.insert_one({"x": 1})
    before = set(raw_db.list_collection_names())
    names = db.ensure_indexes()
    assert "owner_name_unique" in names
    created = set(raw_db.list_collection_names()) - before
    assert created and all(n.startswith("scada_") for n in created)
    assert raw_db.users.index_information().keys() == {"_id_"}


# ─── Projects API ─────────────────────────────────────────────────────────────

def test_project_crud_is_owner_scoped(client, raw_db):
    alice, bob = add_user(raw_db, role="ews"), add_user(raw_db, role="ews")
    r = client.post("/api/v1/scada/projects", json={"name": "Pump Station 1", "description": "Phase 0"}, headers=bearer(alice))
    assert r.status_code == 201, r.text
    pid = r.json()["id"]
    assert raw_db.scada_projects.find_one({"_id": ObjectId(pid)})["owner"] == ObjectId(alice)
    assert client.post("/api/v1/scada/projects", json={"name": "pump station 1"}, headers=bearer(alice)).json()["detail"]["code"] == "PROJECT_NAME_TAKEN"
    assert client.post("/api/v1/scada/projects", json={"name": "Pump Station 1"}, headers=bearer(bob)).status_code == 201
    assert [p["name"] for p in client.get("/api/v1/scada/projects", headers=bearer(alice)).json()] == ["Pump Station 1"]
    assert client.get(f"/api/v1/scada/projects/{pid}", headers=bearer(alice)).status_code == 200
    assert client.get(f"/api/v1/scada/projects/{pid}", headers=bearer(bob)).status_code == 404
    assert client.get("/api/v1/scada/projects/not-an-id", headers=bearer(alice)).status_code == 404


def test_project_create_validation_and_page_gate(client, raw_db):
    uid = add_user(raw_db, role="ews")
    assert client.post("/api/v1/scada/projects", json={"name": ""}, headers=bearer(uid)).status_code == 422
    assert client.post("/api/v1/scada/projects", json={"name": "x", "owner": "someone"}, headers=bearer(uid)).status_code == 422
    no_scada = add_user(raw_db, role="wua")
    assert client.post("/api/v1/scada/projects", json={"name": "x"}, headers=bearer(no_scada)).status_code == 403
    assert raw_db.scada_projects.count_documents({}) == 0


# ─── Shared project format ───────────────────────────────────────────────────

def test_example_project_file_is_valid(client, raw_db):
    data = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    pf = ProjectFile.model_validate(data)
    assert pf.schemaVersion == 1 and pf.tagBindings
    uid = add_user(raw_db, role="ews")
    r = client.post("/api/v1/scada/projects/validate", json=data, headers=bearer(uid))
    assert r.json()["valid"] is True and r.json()["widgetCount"] > 0
    assert raw_db.scada_projects.count_documents({}) == 0, "validate stores nothing"


@pytest.mark.parametrize("mutate, needle", [
    (lambda d: d["tagBindings"][0]["source"].update(channel="DO17"), "channel"),
    (lambda d: d["tagBindings"][0]["source"].update(channel="AO3"), "channel"),
    (lambda d: d["tagBindings"].append(dict(d["tagBindings"][0])), "duplicate tags"),
    (lambda d: d["screens"][0]["widgets"][0].update(tag="Nope"), "unknown tag"),
    (lambda d: d["screens"][0]["widgets"].append(dict(d["screens"][0]["widgets"][0])), "duplicate widget ids"),
    (lambda d: d["screens"][0]["widgets"][0].update(type="button"), "type"),
    (lambda d: d.update(schemaVersion=2), "schemaVersion"),
    (lambda d: d["tagBindings"][0]["source"].update(kind="plc"), "kind"),
    (lambda d: d.update(extra=1), "extra"),
])
def test_invalid_project_files(client, raw_db, mutate, needle):
    data = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    mutate(data)
    uid = add_user(raw_db, role="ews")
    body = client.post("/api/v1/scada/projects/validate", json=data, headers=bearer(uid)).json()
    assert body["valid"] is False
    assert needle.lower() in json.dumps(body["errors"]).lower()


def test_committed_json_schema_matches_models():
    schema_path = EXAMPLE.parents[1] / "scada-project.schema.json"
    committed = json.loads(schema_path.read_text(encoding="utf-8"))
    assert committed == ProjectFile.model_json_schema(), "regenerate: python -m scada_engine.contract"
