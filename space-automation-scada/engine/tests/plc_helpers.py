"""Helpers shared by the Phase 1A tests."""
from __future__ import annotations

from conftest import add_user, bearer, ingest_headers

P = "/api/v1/scada/projects"
PUMP_HOUSE = {"name": "Pump House PLC", "tagPrefix": "PH", "host": "192.168.10.20", "port": 502, "unitId": 1,
              "di": {"start": 0, "count": 4}, "do": {"start": 0, "count": 2}, "ai": {"start": 30, "count": 2}}


def scada_user(raw_db, **kw) -> str:
    kw.setdefault("permissions", ["dashboard", "scada"])
    return add_user(raw_db, **kw)


def new_project(c, uid, name="Pump House") -> str:
    r = c.post(P, json={"name": name}, headers=bearer(uid))
    assert r.status_code == 201, r.text
    return r.json()["id"]


def share(c, owner, pid, member, role) -> dict:
    """Batch 2 (P1-7): the owner adds `member` to the project with a project role."""
    r = c.post(f"{P}/{pid}/members", json={"userId": member, "role": role}, headers=bearer(owner))
    assert r.status_code in (200, 201), r.text
    return r.json()["member"]


def new_device(c, uid, pid, sync=True, **over) -> str:
    r = c.post(f"{P}/{pid}/plc-devices", json={**PUMP_HOUSE, **over}, headers=bearer(uid))
    assert r.status_code == 201, r.text
    did = r.json()["id"]
    if sync:
        s = c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags", headers=bearer(uid))
        assert s.status_code == 200, s.text
    return did


def tid(did: str, area: str, address: int) -> str:
    return f"modbus:{did}:{area}:{address}"


def ingest(c, pid, did, points, captured_at, **extra):
    body = {"format": "spaceiot-plc-tags-v1", "projectId": pid, "deviceId": did,
            "capturedAt": captured_at.isoformat(), "points": points, **extra}
    return c.post("/api/v1/scada/ingest/plc-tags", json=body, headers=ingest_headers())


def setup_scaled_ai(c, uid, pid, did, address=30, kind="4-20mA", unit="bar"):
    r = c.put(f"{P}/{pid}/plc-tags/{tid(did, 'ai', address)}", headers=bearer(uid), json={
        "alias": "DISCHARGE_PRESSURE", "engineeringUnit": unit,
        "scaling": {"rawMin": 4000, "rawMax": 20000, "euMin": 0, "euMax": 10},
        "diagnostics": {"kind": kind}})
    assert r.status_code == 200, r.text
    return r.json()


def live(c, uid, pid) -> dict:
    r = c.get(f"{P}/{pid}/live", headers=bearer(uid))
    assert r.status_code == 200, r.text
    return r.json()


def by_id(snapshot: dict) -> dict:
    return {t["tagId"]: t for t in snapshot["tags"]}
