"""Opt-in: against a real MongoDB. Set SCADA_TEST_MONGODB_URI (e.g. mongodb://127.0.0.1:27017).

Uses a fresh throwaway database named scada_engine_test_<random> and drops only that database.
It never opens SpaceIoT's own database.
"""
from __future__ import annotations

import os
import uuid

import pytest
from fastapi.testclient import TestClient
from pymongo import MongoClient

from conftest import add_user, bearer
from scada_engine.db import OwnedDatabase
from scada_engine.main import create_app

URI = os.environ.get("SCADA_TEST_MONGODB_URI")
pytestmark = pytest.mark.skipif(not URI, reason="SCADA_TEST_MONGODB_URI not set")


@pytest.fixture
def real_db():
    client = MongoClient(URI, serverSelectionTimeoutMS=3000, tz_aware=True)
    name = f"scada_engine_test_{uuid.uuid4().hex[:12]}"
    assert name not in client.list_database_names()
    try:
        yield client[name]
    finally:
        assert name.startswith("scada_engine_test_")
        client.drop_database(name)
        client.close()


def test_real_mongo_ready_indexes_and_projects(settings, real_db):
    db = OwnedDatabase(real_db)
    s = settings.model_copy(update={"SCADA_ENSURE_INDEXES": True})
    uid = add_user(real_db, role="ews")
    with TestClient(create_app(s, db)) as c:
        assert c.get("/ready").json() == {"status": "ready"}
        assert "owner_name_unique" in real_db.scada_projects.index_information()
        assert c.post("/api/v1/scada/projects", json={"name": "Real Mongo"}, headers=bearer(uid)).status_code == 201
        # The unique index (owner, nameKey) holds even if the pre-check is bypassed.
        from pymongo.errors import DuplicateKeyError
        doc = real_db.scada_projects.find_one({})
        with pytest.raises(DuplicateKeyError):
            real_db.scada_projects.insert_one({**{k: v for k, v in doc.items() if k != "_id"}})
        assert [p["name"] for p in c.get("/api/v1/scada/projects", headers=bearer(uid)).json()] == ["Real Mongo"]
    assert set(real_db.list_collection_names()) - {"users"} <= {n for n in real_db.list_collection_names() if n.startswith("scada_")}


def test_real_mongo_tag_bindings_and_isolation(settings, real_db):
    from bson import ObjectId
    db = OwnedDatabase(real_db)
    s = settings.model_copy(update={"SCADA_ENSURE_INDEXES": True})
    a, b = add_user(real_db, permissions=["dashboard", "scada"]), add_user(real_db, permissions=["dashboard", "scada"])
    real_db.networkdevices.insert_one({"_id": ObjectId(), "owner": ObjectId(a), "controller": {"controllerId": "c4g-0123456789abcdef"}})
    body = {"tag": "PUMP1_RUN", "deviceKind": "controller", "controllerId": "c4g-0123456789abcdef", "sourceField": "DI1"}
    with TestClient(create_app(s, db)) as c:
        assert {"project_tag_unique", "owner_device"} <= set(real_db.scada_tag_bindings.index_information())
        pa = c.post("/api/v1/scada/projects", json={"name": "A"}, headers=bearer(a)).json()["id"]
        pb = c.post("/api/v1/scada/projects", json={"name": "B"}, headers=bearer(b)).json()["id"]
        assert c.post(f"/api/v1/scada/projects/{pa}/tag-bindings", json=body, headers=bearer(a)).status_code == 201
        assert c.post(f"/api/v1/scada/projects/{pa}/tag-bindings", json=body, headers=bearer(a)).status_code == 409
        assert c.post(f"/api/v1/scada/projects/{pb}/tag-bindings", json=body, headers=bearer(b)).status_code == 404
        assert c.get(f"/api/v1/scada/projects/{pa}/tag-bindings", headers=bearer(b)).status_code == 404
    assert real_db.networkdevices.count_documents({}) == 1   # Core collection untouched
