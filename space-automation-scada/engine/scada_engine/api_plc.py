"""Phase 1A routes: standalone PLC registry, live tag ingestion, simulator, live snapshot, history
and WebSocket stream. Read-only supervision: nothing here writes to a PLC (`control: false`).

Isolation: every project route loads a project the caller owns or is a member of first (404 for
anyone else's), and every scada_plc_* / scada_history query carries the project's owner + projectId.
Ingestion derives the tenant from the registered device, never from the payload.

Project roles (Batch 2, P1-7, scope.py): reading needs viewer; PLC devices, tags, tag sync, the
simulator and ingest with a user token need engineer (the owner and admin / super_admin have it).

Gateway credentials (Phase 2A hardening): ingest and the gateway profile routes accept
  * a project-bound gateway token (scada_gateways): only its own project, else 403;
  * a SpaceIoT access token: only the caller's own projects (404 otherwise);
  * the shared SCADA_INGEST_SERVICE_TOKEN, outside production only (development fallback).
Simulator and live gateway never mix on one project: simulator/start answers 409 LIVE_INGEST_ACTIVE
while gateway data arrived within SCADA_TAG_STALE_SECONDS, and ingest answers 409 SIMULATOR_RUNNING
while the project's simulator runs.
"""
from __future__ import annotations

import asyncio
import hmac
import json
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from bson import ObjectId
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pymongo.errors import BulkWriteError, DuplicateKeyError, PyMongoError

from .api import API_PREFIX, scada_user
from .auth import AuthError, CurrentUser, get_db, load_user, verify_access_token
from .contracts import PlcReadingsBatch, PlcTagsSnapshot
from .alarms import alarm_counts
from .db import OwnedDatabase
from .gateways import GatewayAuthError, GatewayCredentials, GatewayPrincipal, looks_like_gateway_token
from .live_runtime import LiveRuntime, iso
from .plc import (AREAS, DEFAULT_ENCODING, MAX_DEVICES_PER_PROJECT, MAX_TAGS_PER_PROJECT, PlcDeviceIn, PlcTagCreate, PlcTagEdit,
                  Scaling, Diagnostics, address_in_device, check_bit_tag, check_tag_fields, default_alias, encoding_of,
                  merge_encoding, parse_tag_id, registers_of, tag_id, value_kind)
from .scope import NotFound, TenantScope, role_allows
from .run_hours import is_run_tag
from .simulator import SimulatorLimit, SimulatorManager
from .vidc_plant import SCENARIOS as VIDC_SCENARIOS, TEMPLATE_KEY as VIDC_TEMPLATE

plc = APIRouter(prefix=API_PREFIX, tags=["plc"])
MAX_INGEST_BYTES = 1024 * 1024
MAX_HISTORY_RANGE = timedelta(days=31)
MAX_HISTORY_POINTS = 5000
FUTURE_TOLERANCE = timedelta(minutes=5)


def err(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _runtime(request: Request) -> LiveRuntime:
    return request.app.state.live


ROLE_NEEDS = {
    "viewer": "You cannot open this project",
    "operator": "Your role in this project is read-only: acknowledging alarms needs the operator or engineer project role",
    "engineer": "Your role in this project does not allow configuration changes: this needs the engineer project role (or the project owner)",
    "owner": "Only the project owner, admin or super_admin can manage project members",
}


def _access(db: OwnedDatabase, user: CurrentUser, project_id: str,
            need: str = "viewer") -> tuple[TenantScope, dict[str, Any], tuple[str, str], str]:
    """Load a project the caller owns or is a member of (404 otherwise) and check their project role
    (403 ROLE_FORBIDDEN). The scope and key carry the PROJECT owner, so members see the owner's data."""
    scope = TenantScope(user)
    try:
        project, role = scope.load_accessible_project(db, project_id)
    except NotFound as e:
        raise err(404, e.code, e.message)
    if not role_allows(role, need):
        raise err(403, "ROLE_FORBIDDEN", ROLE_NEEDS[need])
    return scope.for_project(project), project, (str(project["owner"]), str(project["_id"])), role


def _project(db: OwnedDatabase, user: CurrentUser, project_id: str,
             need: str = "viewer") -> tuple[TenantScope, dict[str, Any], tuple[str, str]]:
    scope, project, key, _ = _access(db, user, project_id, need)
    return scope, project, key


def _oid(value: str, code: str, message: str) -> ObjectId:
    if not (isinstance(value, str) and len(value) == 24 and ObjectId.is_valid(value) and value == value.lower()):
        raise err(404, code, message)
    return ObjectId(value)


# ─── Devices ─────────────────────────────────────────────────────────────────

def _device_out(d: dict[str, Any], tag_count: int | None = None) -> dict[str, Any]:
    out = {"id": str(d["_id"]), "projectId": str(d["projectId"]),
           **{k: d.get(k) for k in PlcDeviceIn.model_fields},
           "createdAt": iso(d.get("createdAt")), "updatedAt": iso(d.get("updatedAt"))}
    out["aiRegister"] = d.get("aiRegister") or "input"   # devices stored before Phase 1C
    if tag_count is not None:
        out["tagCount"] = tag_count
    return out


def _load_device(db: OwnedDatabase, scope: TenantScope, project: dict[str, Any], device_id: str) -> dict[str, Any]:
    oid = _oid(device_id, "DEVICE_NOT_FOUND", "PLC device not found")
    d = db.scada("scada_plc_devices").find_one(scope.project_filter(project["_id"], _id=oid))
    if d is None:
        raise err(404, "DEVICE_NOT_FOUND", "PLC device not found")
    return d


def _device_conflicts(db: OwnedDatabase, scope: TenantScope, project: dict[str, Any], body: PlcDeviceIn,
                      exclude: ObjectId | None = None) -> None:
    coll = db.scada("scada_plc_devices")
    not_me = {"_id": {"$ne": exclude}} if exclude else {}
    if coll.find_one(scope.project_filter(project["_id"], nameKey=body.name.casefold(), **not_me), {"_id": 1}):
        raise err(409, "DEVICE_NAME_TAKEN", "This project already has a PLC with this name")
    if coll.find_one({"projectId": project["_id"], "tagPrefix": body.tagPrefix, **not_me}, {"_id": 1}):
        raise err(409, "TAG_PREFIX_TAKEN", "This project already has a PLC with this tag prefix")


@plc.get("/projects/{project_id}/plc-devices")
def list_plc_devices(project_id: str, user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> list[dict[str, Any]]:
    scope, project, _ = _project(db, user, project_id)
    devices = list(db.scada("scada_plc_devices").find(scope.project_filter(project["_id"])).sort("nameKey", 1).limit(MAX_DEVICES_PER_PROJECT))
    counts: dict[Any, int] = {}
    for t in db.scada("scada_plc_tags").find(scope.project_filter(project["_id"]), {"deviceId": 1}):
        counts[t["deviceId"]] = counts.get(t["deviceId"], 0) + 1
    return [_device_out(d, counts.get(d["_id"], 0)) for d in devices]


@plc.get("/projects/{project_id}/plc-devices/{device_id}")
def get_plc_device(project_id: str, device_id: str, user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    scope, project, _ = _project(db, user, project_id)
    d = _load_device(db, scope, project, device_id)
    return _device_out(d, db.scada("scada_plc_tags").count_documents(scope.project_filter(project["_id"], deviceId=d["_id"])))


@plc.post("/projects/{project_id}/plc-devices", status_code=201)
def create_plc_device(project_id: str, body: PlcDeviceIn, request: Request, user: CurrentUser = Depends(scada_user),
                      db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    scope, project, key = _project(db, user, project_id, "engineer")
    coll = db.scada("scada_plc_devices")
    if coll.count_documents(scope.project_filter(project["_id"])) >= MAX_DEVICES_PER_PROJECT:
        raise err(409, "DEVICE_LIMIT", f"A project can have at most {MAX_DEVICES_PER_PROJECT} PLC devices")
    _device_conflicts(db, scope, project, body)
    now = _now()
    doc = {**body.model_dump(), "owner": scope.owner, "projectId": project["_id"], "nameKey": body.name.casefold(),
           "createdAt": now, "updatedAt": now}
    try:
        doc["_id"] = coll.insert_one(doc).inserted_id
    except DuplicateKeyError:
        raise err(409, "DEVICE_NAME_TAKEN", "This project already has a PLC with this name or tag prefix")
    _runtime(request).invalidate(key)
    return _device_out(doc, 0)


@plc.put("/projects/{project_id}/plc-devices/{device_id}")
def update_plc_device(project_id: str, device_id: str, body: PlcDeviceIn, request: Request,
                      user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    scope, project, key = _project(db, user, project_id, "engineer")
    d = _load_device(db, scope, project, device_id)
    _device_conflicts(db, scope, project, body, exclude=d["_id"])
    update = {**body.model_dump(), "nameKey": body.name.casefold(), "updatedAt": _now()}
    try:
        db.scada("scada_plc_devices").update_one(scope.project_filter(project["_id"], _id=d["_id"]), {"$set": update})
    except DuplicateKeyError:
        raise err(409, "DEVICE_NAME_TAKEN", "This project already has a PLC with this name or tag prefix")
    _runtime(request).invalidate(key)
    return _device_out({**d, **update})


@plc.delete("/projects/{project_id}/plc-devices/{device_id}")
def delete_plc_device(project_id: str, device_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                      db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Deletes the device and its tags (engine-owned only). Its history stays in scada_history."""
    scope, project, key = _project(db, user, project_id, "engineer")
    d = _load_device(db, scope, project, device_id)
    tags = db.scada("scada_plc_tags").delete_many(scope.project_filter(project["_id"], deviceId=d["_id"])).deleted_count
    db.scada("scada_plc_devices").delete_one(scope.project_filter(project["_id"], _id=d["_id"]))
    _runtime(request).invalidate(key, drop_device=str(d["_id"]))
    return {"deleted": True, "id": str(d["_id"]), "tagsDeleted": tags}


# ─── Tags ────────────────────────────────────────────────────────────────────

def _tag_out(t: dict[str, Any]) -> dict[str, Any]:
    """dataType stays the value kind (bool / number) for Phase 1A clients; an AI tag's Modbus register
    encoding (Batch 2) is `encoding` {dataType, wordOrder, bitIndex} plus `registers` (1 or 2)."""
    out = {"tagId": t["tagId"], "alias": t["alias"], "deviceId": str(t["deviceId"]), "area": t["area"],
           "address": int(t["address"]), "dataType": value_kind(t),
           "access": "read", "description": t.get("description"), "engineeringUnit": t.get("engineeringUnit"),
           "createdAt": iso(t.get("createdAt")), "updatedAt": iso(t.get("updatedAt")),
           "trackRunHours": t.get("trackRunHours"), "runHoursTracked": is_run_tag(t)}
    if t["area"] == "ai":
        out.update(scaling=t.get("scaling"), diagnostics=t.get("diagnostics"), historyDeadband=t.get("historyDeadband"),
                   encoding=encoding_of(t), registers=registers_of(t))
    return out


def _check_encoding_fits(device: dict[str, Any], address: int, encoding: dict[str, Any]) -> None:
    if registers_of({"area": "ai", "encoding": encoding}) == 2 and not address_in_device(device, "ai", address + 1):
        raise err(422, "ADDRESS_NOT_ON_DEVICE", f"{encoding['dataType']} uses two registers (ai:{address} and ai:{address + 1}); "
                                                f"ai:{address + 1} is outside this PLC's configured range")


def _new_tag(scope: TenantScope, project: dict[str, Any], device: dict[str, Any], area: str, address: int,
             alias: str, now: datetime, edit: PlcTagEdit | None = None) -> dict[str, Any]:
    edit = edit or PlcTagEdit()
    doc = {"tagId": tag_id(str(device["_id"]), area, address), "owner": scope.owner, "projectId": project["_id"],
           "deviceId": device["_id"], "area": area, "address": address, "alias": alias,
           "description": edit.description, "engineeringUnit": edit.engineeringUnit, "createdAt": now, "updatedAt": now}
    if area == "ai":
        doc["scaling"] = (edit.scaling or Scaling()).model_dump()
        doc["diagnostics"] = (edit.diagnostics or Diagnostics()).model_dump()
        doc["historyDeadband"] = edit.historyDeadband
        doc["encoding"] = merge_encoding(dict(DEFAULT_ENCODING), edit, edit.model_fields_set)
    if edit.trackRunHours is not None:
        doc["trackRunHours"] = edit.trackRunHours
    return doc


def _check_run_hours(tag: dict[str, Any], track: bool | None) -> None:
    if track and value_kind(tag) != "bool":
        raise err(422, "INVALID_TAG", "trackRunHours applies to boolean tags (DI / DO, or an AI bit tag)")


@plc.get("/projects/{project_id}/plc-tags")
def list_plc_tags(project_id: str, deviceId: str | None = Query(default=None), area: str | None = Query(default=None),
                  user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> list[dict[str, Any]]:
    scope, project, _ = _project(db, user, project_id)
    q = scope.project_filter(project["_id"])
    if deviceId is not None:
        q["deviceId"] = _oid(deviceId, "DEVICE_NOT_FOUND", "PLC device not found")
    if area is not None:
        if area not in AREAS:
            raise err(422, "INVALID_AREA", "area must be di, do or ai")
        q["area"] = area
    cur = db.scada("scada_plc_tags").find(q).sort([("deviceId", 1), ("area", 1), ("address", 1)]).limit(MAX_TAGS_PER_PROJECT)
    return [_tag_out(t) for t in cur]


@plc.post("/projects/{project_id}/plc-tags", status_code=201)
def create_plc_tag(project_id: str, body: PlcTagCreate, request: Request, user: CurrentUser = Depends(scada_user),
                   db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    scope, project, key = _project(db, user, project_id, "engineer")
    device = _load_device(db, scope, project, body.deviceId)
    if not address_in_device(device, body.area, body.address):
        raise err(422, "ADDRESS_NOT_ON_DEVICE", f"{body.area}:{body.address} is outside this PLC's configured range")
    try:
        check_tag_fields(body.area, body)
        if body.area == "ai":
            encoding = merge_encoding(dict(DEFAULT_ENCODING), body, body.model_fields_set)
            check_bit_tag(encoding, None, body.diagnostics.model_dump() if body.diagnostics else None)
    except ValueError as e:
        raise err(422, "INVALID_TAG", str(e))
    if body.area == "ai":
        _check_encoding_fits(device, body.address, encoding)
    _check_run_hours({"area": body.area, "encoding": encoding if body.area == "ai" else None}, body.trackRunHours)
    coll = db.scada("scada_plc_tags")
    if coll.count_documents(scope.project_filter(project["_id"])) >= MAX_TAGS_PER_PROJECT:
        raise err(409, "TAG_LIMIT", f"A project can have at most {MAX_TAGS_PER_PROJECT} PLC tags")
    alias = body.alias or default_alias(device["tagPrefix"], body.area, body.address)
    doc = _new_tag(scope, project, device, body.area, body.address, alias, _now(), body)
    if coll.find_one(scope.project_filter(project["_id"], tagId=doc["tagId"]), {"_id": 1}):
        raise err(409, "TAG_EXISTS", "This point already has a tag")
    if coll.find_one(scope.project_filter(project["_id"], alias=alias), {"_id": 1}):
        raise err(409, "ALIAS_TAKEN", "This project already has a tag with this alias")
    try:
        coll.insert_one(doc)
    except DuplicateKeyError:
        raise err(409, "TAG_EXISTS", "This point or alias already has a tag")
    _runtime(request).invalidate(key)
    return _tag_out(doc)


@plc.put("/projects/{project_id}/plc-tags/{tag_ref}")
def update_plc_tag(project_id: str, tag_ref: str, body: PlcTagEdit, request: Request, user: CurrentUser = Depends(scada_user),
                   db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Edit alias, description, unit, scaling, diagnostics, deadband or (AI) register encoding.
    Area, address and tagId are fixed."""
    scope, project, key = _project(db, user, project_id, "engineer")
    if parse_tag_id(tag_ref) is None:
        raise err(404, "TAG_NOT_FOUND", "PLC tag not found")
    coll = db.scada("scada_plc_tags")
    tag = coll.find_one(scope.project_filter(project["_id"], tagId=tag_ref))
    if tag is None:
        raise err(404, "TAG_NOT_FOUND", "PLC tag not found")
    fields = body.model_fields_set
    update: dict[str, Any] = {}
    try:
        check_tag_fields(tag["area"], body)
        if tag["area"] == "ai":
            encoding = merge_encoding(encoding_of(tag), body, fields)
            diagnostics = (body.diagnostics or Diagnostics()).model_dump() if "diagnostics" in fields else tag.get("diagnostics")
            check_bit_tag(encoding, None, diagnostics)
    except ValueError as e:
        raise err(422, "INVALID_TAG", str(e))
    if tag["area"] == "ai" and fields & {"dataType", "wordOrder", "bitIndex"}:
        device = db.scada("scada_plc_devices").find_one(scope.project_filter(project["_id"], _id=tag["deviceId"])) or {}
        _check_encoding_fits(device, int(tag["address"]), encoding)
        update["encoding"] = encoding
    if "alias" in fields:
        if not body.alias:
            raise err(422, "INVALID_TAG", "alias cannot be empty")
        if body.alias != tag["alias"] and coll.find_one(scope.project_filter(project["_id"], alias=body.alias), {"_id": 1}):
            raise err(409, "ALIAS_TAKEN", "This project already has a tag with this alias")
        update["alias"] = body.alias
    for f in ("description", "engineeringUnit", "historyDeadband"):
        if f in fields:
            update[f] = getattr(body, f)
    if "trackRunHours" in fields:
        _check_run_hours({**tag, **({"encoding": update["encoding"]} if "encoding" in update else {})}, body.trackRunHours)
        update["trackRunHours"] = body.trackRunHours
    if "scaling" in fields:
        update["scaling"] = (body.scaling or Scaling()).model_dump()
    if "diagnostics" in fields:
        update["diagnostics"] = (body.diagnostics or Diagnostics()).model_dump()
    update["updatedAt"] = _now()
    try:
        coll.update_one(scope.project_filter(project["_id"], tagId=tag_ref), {"$set": update})
    except DuplicateKeyError:
        raise err(409, "ALIAS_TAKEN", "This project already has a tag with this alias")
    _runtime(request).invalidate(key)
    return _tag_out({**tag, **update})


@plc.post("/projects/{project_id}/plc-devices/{device_id}/sync-tags")
def sync_plc_tags(project_id: str, device_id: str, request: Request, prune: bool = Query(default=False),
                  user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Create one tag per configured DI / DO / AI address. Existing tags (aliases, scaling, units,
    diagnostics) are kept untouched. Tags outside the configured ranges are reported as orphaned,
    and deleted only with ?prune=true."""
    scope, project, key = _project(db, user, project_id, "engineer")
    device = _load_device(db, scope, project, device_id)
    coll = db.scada("scada_plc_tags")
    existing = {t["tagId"]: t for t in coll.find(scope.project_filter(project["_id"], deviceId=device["_id"]))}
    wanted = [(area, addr) for area in AREAS
              for addr in range(int(device[area]["start"]), int(device[area]["start"]) + int(device[area]["count"]))]
    wanted_ids = {tag_id(str(device["_id"]), a, n) for a, n in wanted}
    orphaned = sorted(t for t in existing if t not in wanted_ids)
    missing = [(a, n) for a, n in wanted if tag_id(str(device["_id"]), a, n) not in existing]
    total = coll.count_documents(scope.project_filter(project["_id"]))
    if total - (len(orphaned) if prune else 0) + len(missing) > MAX_TAGS_PER_PROJECT:
        raise err(409, "TAG_LIMIT", f"A project can have at most {MAX_TAGS_PER_PROJECT} PLC tags")
    taken = {t["alias"] for t in coll.find(scope.project_filter(project["_id"]), {"alias": 1})}
    if prune:
        taken -= {existing[t]["alias"] for t in orphaned}
    now = _now()
    docs = []
    for area, addr in missing:
        base = alias = default_alias(device["tagPrefix"], area, addr)
        n = 2
        while alias in taken:
            alias, n = f"{base}_{n}", n + 1
        taken.add(alias)
        docs.append(_new_tag(scope, project, device, area, addr, alias, now))
    pruned = 0
    if prune and orphaned:
        pruned = coll.delete_many(scope.project_filter(project["_id"], deviceId=device["_id"], tagId={"$in": orphaned})).deleted_count
    if docs:
        try:
            coll.insert_many(docs, ordered=False)
        except (BulkWriteError, DuplicateKeyError):
            raise err(409, "SYNC_CONFLICT", "Another change created some of these tags; run sync again")
    _runtime(request).invalidate(key, drop_tags=orphaned if prune else ())
    return {"deviceId": str(device["_id"]), "created": len(docs), "kept": len(existing) - len(orphaned),
            "orphaned": [] if prune else orphaned, "pruned": pruned,
            "tagCount": len(existing) - (pruned if prune else 0) + len(docs)}


# ─── Ingestion (local SpaceIoT PLC gateway / desktop collector) ──────────────

def _gateway_auth(request: Request, token: str) -> GatewayPrincipal:
    creds: GatewayCredentials = request.app.state.gateways
    try:
        return creds.authenticate(token)
    except GatewayAuthError as e:
        raise err(e.status, e.code, e.message)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")


def _legacy_token_ok(settings: Any, token: str) -> bool:
    """The development-only shared credential (never accepted in production)."""
    return settings.ingest_auth_enabled and hmac.compare_digest(token.encode(), settings.SCADA_INGEST_SERVICE_TOKEN.encode())


def require_ingest_token(request: Request, token: str | None = Header(default=None, alias="X-SpaceIoT-Service-Token")) -> GatewayPrincipal | None:
    """X-SpaceIoT-Service-Token: a project-bound gateway token (returned) or, outside production,
    the shared development credential (None)."""
    settings = request.app.state.settings
    if not token:
        raise err(401, "INVALID_SERVICE_TOKEN", "Invalid service token")
    if looks_like_gateway_token(token):
        return _gateway_auth(request, token)
    if _legacy_token_ok(settings, token):
        return None
    raise err(401, "INVALID_SERVICE_TOKEN", "Invalid service token")


def _refuse_while_simulating(request: Request, key: tuple[str, str]) -> None:
    if request.app.state.simulator.running(key):
        raise err(409, "SIMULATOR_RUNNING", "The offline simulator is running on this project: stop it before sending "
                                            "live PLC data, so simulated and real values never mix")


def _limit_body(request: Request) -> None:
    length = request.headers.get("content-length")
    if length is not None and (not length.isdigit() or int(length) > MAX_INGEST_BYTES):
        raise err(413, "PAYLOAD_TOO_LARGE", f"Snapshots are limited to {MAX_INGEST_BYTES} bytes")


@plc.post("/ingest/plc-tags", status_code=202, dependencies=[Depends(_limit_body)])
def ingest_plc_tags(body: PlcTagsSnapshot, request: Request, gateway: GatewayPrincipal | None = Depends(require_ingest_token),
                    db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    if gateway is not None and body.projectId != gateway.project_id:
        raise err(403, "GATEWAY_PROJECT_MISMATCH", "This gateway token belongs to another project")
    try:
        device = db.scada("scada_plc_devices").find_one({"_id": ObjectId(body.deviceId), "projectId": ObjectId(body.projectId)})
        project = device and db.scada("scada_projects").find_one({"_id": device["projectId"], "owner": device["owner"]}, {"_id": 1})
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    if not device or not project:
        raise err(404, "DEVICE_NOT_FOUND", "PLC device not found in this project")
    if not device.get("enabled", True):
        raise err(409, "DEVICE_DISABLED", "This PLC device is disabled")
    runtime = _runtime(request)
    if body.capturedAt > runtime.clock() + FUTURE_TOLERANCE:
        raise err(422, "CAPTURED_AT_IN_FUTURE", "capturedAt is more than 5 minutes ahead of the server clock")
    key = (str(device["owner"]), str(device["projectId"]))
    if gateway is not None and key[0] != gateway.owner:
        raise err(403, "GATEWAY_PROJECT_MISMATCH", "This gateway token belongs to another project")
    _refuse_while_simulating(request, key)
    try:
        result = runtime.apply(key, str(device["_id"]), [(p.area, p.address, p.raw, p.error) for p in body.points],
                               captured_at=body.capturedAt, simulation=body.simulation,
                               comm_error=body.commStatus == "comm_error", external=True)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    return {"format": body.format, "deviceId": body.deviceId, "sequence": body.sequence, **result}


# ─── Project ingest (Phase 1C: local SpaceIoT Modbus TCP gateway) ─────────────

class _Principal:
    """Who pushes a batch: a signed-in SpaceIoT user (their own projects only), a project-bound gateway
    token (that one project only), or, outside production, the shared development credential."""

    def __init__(self, user: CurrentUser | None, gateway: GatewayPrincipal | None = None):
        self.user = user
        self.gateway = gateway


def require_ingest_principal(request: Request, authorization: str | None = Header(default=None)) -> _Principal:
    settings = request.app.state.settings
    if not authorization or not authorization.startswith("Bearer ") or not authorization[7:].strip():
        raise err(401, "NO_TOKEN", "Send Authorization: Bearer <SpaceIoT access token or gateway token>")
    token = authorization[7:].strip()
    if looks_like_gateway_token(token):
        return _Principal(None, _gateway_auth(request, token))
    if _legacy_token_ok(settings, token):
        return _Principal(None)
    try:
        user = load_user(request.app.state.db, verify_access_token(token, settings.SPACEIOT_JWT_SECRET))
    except AuthError as e:
        raise err(e.status, e.code, e.message)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    if not user.can_access_page("scada"):
        raise err(403, "PAGE_FORBIDDEN", "You do not have access to the scada page")
    return _Principal(user)


def _ingest_key(db: OwnedDatabase, principal: _Principal, project_id: str) -> tuple[str, str]:
    if principal.user is not None:
        return _project(db, principal.user, project_id, "engineer")[2]
    oid = _oid(project_id, "PROJECT_NOT_FOUND", "Project not found")
    query: dict[str, Any] = {"_id": oid}
    if principal.gateway is not None:
        if project_id != principal.gateway.project_id:
            raise err(403, "GATEWAY_PROJECT_MISMATCH", "This gateway token belongs to another project")
        query["owner"] = ObjectId(principal.gateway.owner)
    try:
        project = db.scada("scada_projects").find_one(query, {"_id": 1, "owner": 1})
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    if project is None:
        raise err(404, "PROJECT_NOT_FOUND", "Project not found")
    return str(project["owner"]), str(project["_id"])


def _gateway_filter(key: tuple[str, str], **extra: Any) -> dict[str, Any]:
    return {"owner": ObjectId(key[0]), "projectId": ObjectId(key[1]), **extra}


@plc.get("/projects/{project_id}/plcs")
def gateway_plcs(project_id: str, principal: _Principal = Depends(require_ingest_principal),
                 db: OwnedDatabase = Depends(get_db)) -> list[dict[str, Any]]:
    """Read-only PLC profiles for a local gateway (Bearer access token or gateway credential)."""
    key = _ingest_key(db, principal, project_id)
    try:
        devices = list(db.scada("scada_plc_devices").find(_gateway_filter(key)).sort("nameKey", 1).limit(MAX_DEVICES_PER_PROJECT))
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    return [_device_out(d) for d in devices]


@plc.get("/projects/{project_id}/tags")
def gateway_tags(project_id: str, principal: _Principal = Depends(require_ingest_principal),
                 db: OwnedDatabase = Depends(get_db)) -> list[dict[str, Any]]:
    """Read-only tag map for a local gateway: which tag id lives at which PLC address."""
    key = _ingest_key(db, principal, project_id)
    try:
        cur = db.scada("scada_plc_tags").find(_gateway_filter(key), {"tagId": 1, "alias": 1, "deviceId": 1, "area": 1, "address": 1,
                                                                     "encoding": 1})
        tags = list(cur.sort([("deviceId", 1), ("area", 1), ("address", 1)]).limit(MAX_TAGS_PER_PROJECT))
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    # contracts/tags/plc-tag-map-v1.schema.json (GatewayTagMapping): encoding tells the gateway how to decode an AI tag.
    return [{"tagId": t["tagId"], "alias": t["alias"], "deviceId": str(t["deviceId"]), "area": t["area"],
             "address": int(t["address"]), "dataType": value_kind(t),
             "encoding": encoding_of(t) if t["area"] == "ai" else None} for t in tags]


@plc.post("/projects/{project_id}/ingest", status_code=202, dependencies=[Depends(_limit_body)])
def ingest_project_readings(project_id: str, body: PlcReadingsBatch, request: Request,
                            principal: _Principal = Depends(require_ingest_principal),
                            db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Batch of raw readings addressed by tag id (`spaceiot-plc-readings-v1`). Runs through the same
    runtime as the simulator and /ingest/plc-tags: scaling, 4-20 mA diagnostics, history and the
    WebSocket stream. A device with commStatus comm_error has every tag marked BAD. Read-only:
    nothing here writes to a PLC."""
    key = _ingest_key(db, principal, project_id)
    runtime = _runtime(request)
    _refuse_while_simulating(request, key)
    limit = runtime.clock() + FUTURE_TOLERANCE
    if body.capturedAt > limit or any(r.ts and r.ts > limit for r in body.readings):
        raise err(422, "CAPTURED_AT_IN_FUTURE", "A timestamp is more than 5 minutes ahead of the server clock")
    try:
        cfg = runtime.config(key)
        status = {d.deviceId: d.commStatus for d in body.devices}
        known = {dev: d for dev, d in cfg.devices.items()}
        unknown_devices = sorted({dev for dev in status if dev not in known})
        disabled = sorted({dev for dev, d in known.items() if not d.get("enabled", True)
                           and (dev in status or any(r.tagId.split(":")[1] == dev for r in body.readings))})
        runtime.note_external_ingest(key)
        groups: dict[tuple[str, datetime], list[tuple[str, int, Any, str | None]]] = {}
        unmapped: list[str] = []
        for r in body.readings:
            parsed = parse_tag_id(r.tagId)
            if parsed is None or parsed[0] not in known:
                unmapped.append(r.tagId)
                continue
            dev, area, address = parsed
            if dev in disabled or status.get(dev) == "comm_error":
                continue   # comm_error wins: every tag of that PLC is BAD
            groups.setdefault((dev, r.ts or body.capturedAt), []).append((area, address, r.raw, r.error))
        accepted = history = late = 0
        comm_errors = [dev for dev, st in status.items() if st == "comm_error" and dev in known and dev not in disabled]
        for dev in comm_errors:
            res = runtime.apply(key, dev, [], captured_at=body.capturedAt, simulation=body.simulation, comm_error=True, external=True)
            accepted, history = accepted + res["accepted"], history + res["historyPoints"]
        for (dev, ts), points in groups.items():
            res = runtime.apply(key, dev, points, captured_at=ts, simulation=body.simulation, external=True)
            accepted, history, late = accepted + res["accepted"], history + res["historyPoints"], late + res["outOfOrder"]
            unmapped.extend(f"modbus:{dev}:{u}" for u in res["unmapped"])
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    return {"format": body.format, "projectId": key[1], "sequence": body.sequence, "simulation": body.simulation,
            "accepted": accepted, "historyPoints": history, "outOfOrder": late, "unmapped": unmapped[:50],
            "commErrorDevices": comm_errors, "unknownDevices": unknown_devices, "disabledDevices": disabled}


# ─── Simulator ───────────────────────────────────────────────────────────────

def _sim(request: Request) -> SimulatorManager:
    return request.app.state.simulator


@plc.post("/projects/{project_id}/simulator/start")
async def start_simulator(project_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                          db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = await asyncio.to_thread(_project, db, user, project_id, "engineer")
    runtime = _runtime(request)
    last = runtime.external_ingest_at(key)
    window = timedelta(seconds=runtime.settings.SCADA_TAG_STALE_SECONDS)
    if last is not None and runtime.clock() - last < window and not _sim(request).running(key):
        raise err(409, "LIVE_INGEST_ACTIVE", "A live PLC gateway sent data to this project within the last "
                                             f"{runtime.settings.SCADA_TAG_STALE_SECONDS} s: the simulator cannot run "
                                             "on a live project (stop the gateway, or use a separate test project)")
    try:
        started = _sim(request).start(key)
    except SimulatorLimit:
        raise err(409, "SIMULATOR_LIMIT", "Too many simulators are running on this engine")
    return {"projectId": key[1], "running": True, "started": started, "simulation": True}


@plc.post("/projects/{project_id}/simulator/stop")
async def stop_simulator(project_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                         db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = await asyncio.to_thread(_project, db, user, project_id, "engineer")
    stopped = await _sim(request).stop(key)
    return {"projectId": key[1], "running": False, "stopped": stopped, "simulation": True}


class SimulatorFaultsIn(BaseModel):
    """Fault injection for alarm testing (Phase 2A). Empty lists clear it; stopping the simulator clears it too."""
    model_config = ConfigDict(extra="forbid")
    wireBreak: list[str] = Field(default_factory=list, max_length=512, description="AI tag ids to hold at a wire-break current")
    commLoss: list[str] = Field(default_factory=list, max_length=64, description="PLC device ids to report as comm_error")
    scenarios: list[str] = Field(default_factory=list, max_length=32,
                                 description="Phase 3A: VIDC process fault scenarios (VIDC projects only), e.g. power_cap, dc_undervoltage")


@plc.post("/projects/{project_id}/simulator/faults")
def set_simulator_faults(project_id: str, body: SimulatorFaultsIn, request: Request, user: CurrentUser = Depends(scada_user),
                         db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id, "engineer")
    cfg = _runtime(request).config(key)
    for t in body.wireBreak:
        tag = cfg.tags.get(t)
        if tag is None:
            raise err(404, "TAG_NOT_FOUND", f"PLC tag not found in this project: {t}"[:200])
        if tag["area"] != "ai":
            raise err(422, "INVALID_FAULT", "wireBreak applies to AI tags only")
    for d in body.commLoss:
        if d not in cfg.devices:
            raise err(404, "DEVICE_NOT_FOUND", "PLC device not found in this project")
    if body.scenarios:
        unknown = sorted(set(body.scenarios) - set(VIDC_SCENARIOS))
        if unknown:
            raise err(422, "INVALID_FAULT", f"unknown VIDC scenario: {', '.join(unknown)}"[:200])
        if _sim(request).template(key) != VIDC_TEMPLATE:
            raise err(422, "INVALID_FAULT", "scenarios apply to VIDC projects (template vidc-pump-house-v1) only")
    faults = _sim(request).set_faults(key, set(body.wireBreak), set(body.commLoss), set(body.scenarios))
    return {"projectId": key[1], "running": _sim(request).running(key), "faults": faults, "simulation": True}


# ─── Live snapshot and history ───────────────────────────────────────────────

def _live_body(request: Request, key: tuple[str, str]) -> dict[str, Any]:
    runtime = _runtime(request)
    tags = runtime.snapshot(key)
    return {"projectId": key[1], "serverTime": iso(runtime.clock()),
            "staleAfterSeconds": runtime.settings.SCADA_TAG_STALE_SECONDS,
            "heartbeatSeconds": runtime.settings.SCADA_STREAM_HEARTBEAT_SECONDS,
            "simulator": {"running": _sim(request).running(key), "faults": _sim(request).faults(key)},
            "tags": tags, "byAlias": {t["alias"]: t["tagId"] for t in tags}}


@plc.get("/projects/{project_id}/live")
def live_snapshot(project_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                  db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id)
    return _live_body(request, key)


def _aware(dt: datetime | None, name: str) -> datetime | None:
    if dt is not None and dt.tzinfo is None:
        raise err(422, "INVALID_TIME", f"{name} must include a timezone (e.g. 2026-12-19T08:00:00Z)")
    return dt


@plc.get("/projects/{project_id}/history")
def tag_history(project_id: str, request: Request, tagId: str = Query(...), from_: datetime | None = Query(default=None, alias="from"),
                to: datetime | None = Query(default=None), limit: int = Query(default=1000, ge=1, le=MAX_HISTORY_POINTS),
                user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    scope, project, _ = _project(db, user, project_id)
    if parse_tag_id(tagId) is None:
        raise err(422, "INVALID_TAG_ID", "tagId must look like modbus:<device_id>:<di|do|ai>:<address>")
    end = _aware(to, "to") or _runtime(request).clock()
    start = _aware(from_, "from") or end - timedelta(hours=1)
    if start >= end:
        raise err(422, "INVALID_TIME", "from must be before to")
    if end - start > MAX_HISTORY_RANGE:
        raise err(422, "RANGE_TOO_LARGE", "The time range is limited to 31 days")
    q = scope.project_filter(project["_id"], tagId=tagId, ts={"$gte": start, "$lte": end})
    try:
        docs = list(db.scada("scada_history").find(q, {"_id": 0, "ts": 1, "value": 1, "quality": 1, "qualityReason": 1, "simulation": 1})
                    .sort("ts", 1).limit(limit + 1))
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    truncated = len(docs) > limit
    points = [{"ts": iso(d["ts"]), "value": d.get("value"), "quality": d.get("quality"),
               "qualityReason": d.get("qualityReason"), "simulation": bool(d.get("simulation"))} for d in docs[:limit]]
    return {"projectId": str(project["_id"]), "tagId": tagId, "from": iso(start), "to": iso(end),
            "count": len(points), "truncated": truncated, "points": points}


# ─── WebSocket stream ────────────────────────────────────────────────────────

WS_CLOSE = {401: 4401, 403: 4403, 404: 4404, 503: 4503}
ACCESS_RECHECK_SECONDS = 30.0   # a member removed from the project loses an open stream within this time
_DIFF_KEYS = ("alias", "value", "quality", "qualityReason", "unclampedValue", "sourceTime", "simulation", "engineeringUnit")


async def _ws_fail(ws: WebSocket, status: int, code: str, message: str) -> None:
    try:
        await ws.send_json({"type": "error", "code": code, "message": message})
        await ws.close(code=WS_CLOSE.get(status, 4400), reason=code)
    except Exception:
        pass


async def _ws_token(ws: WebSocket, timeout: float) -> str | None:
    auth = ws.headers.get("authorization", "")
    if auth.startswith("Bearer "):
        return auth[len("Bearer "):].strip()
    try:
        msg = json.loads(await asyncio.wait_for(ws.receive_text(), timeout=timeout))
    except (asyncio.TimeoutError, ValueError, WebSocketDisconnect):
        return None
    if isinstance(msg, dict) and msg.get("type") == "auth" and isinstance(msg.get("token"), str):
        return msg["token"]
    return None


@plc.websocket("/projects/{project_id}/stream")
async def live_stream(ws: WebSocket, project_id: str) -> None:
    """Auth: `Authorization: Bearer <SpaceIoT access token>` header, or (browsers) a first message
    {"type": "auth", "token": "..."} within SCADA_WS_AUTH_TIMEOUT_SECONDS. Tokens are never put in the URL.
    Messages: snapshot, then alarm_snapshot (open alarms, Phase 2A), then update (changed tags only,
    coalesced every SCADA_STREAM_INTERVAL_MS), alarm_update (each raise / clear / acknowledge, checked
    every interval and sent before tag updates), heartbeat when idle, error + close (4401 auth,
    4403 forbidden or bad origin, 4404 not found)."""
    app = ws.app
    settings, db, runtime, sim = app.state.settings, app.state.db, app.state.live, app.state.simulator
    alarm_engine = app.state.alarms
    await ws.accept()
    origin = ws.headers.get("origin")
    if origin and origin not in settings.cors_origins:
        return await _ws_fail(ws, 403, "ORIGIN_FORBIDDEN", "This origin may not open the stream")
    token = await _ws_token(ws, settings.SCADA_WS_AUTH_TIMEOUT_SECONDS)
    if not token:
        return await _ws_fail(ws, 401, "NO_TOKEN", "No authentication token provided")
    try:
        uid = verify_access_token(token, settings.SPACEIOT_JWT_SECRET)
        expires = datetime.fromtimestamp(jwt.decode(token, options={"verify_signature": False})["exp"], timezone.utc)
        user = await asyncio.to_thread(load_user, db, uid)
    except AuthError as e:
        return await _ws_fail(ws, e.status, e.code, e.message)
    except PyMongoError:
        return await _ws_fail(ws, 503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    if not user.can_access_page("scada"):
        return await _ws_fail(ws, 403, "PAGE_FORBIDDEN", "You do not have access to the scada page")
    try:
        _, _, key = await asyncio.to_thread(_project, db, user, project_id)
    except HTTPException as e:
        return await _ws_fail(ws, e.status_code, e.detail["code"], e.detail["message"])

    runtime.subscribe(key)
    disconnected = asyncio.Event()

    async def receiver() -> None:
        try:
            while True:
                await ws.receive_text()   # client messages are ignored (read-only stream)
        except Exception:
            pass
        finally:
            disconnected.set()

    recv = asyncio.create_task(receiver())
    interval = settings.SCADA_STREAM_INTERVAL_MS / 1000
    try:
        tags = await asyncio.to_thread(runtime.snapshot, key)
        await ws.send_json({"type": "snapshot", "projectId": key[1], "serverTime": iso(runtime.clock()),
                            "staleAfterSeconds": settings.SCADA_TAG_STALE_SECONDS,
                            "heartbeatSeconds": settings.SCADA_STREAM_HEARTBEAT_SECONDS,
                            "simulator": {"running": sim.running(key)}, "tags": tags})
        alarm_seq = alarm_engine.seq()
        open_alarms = await asyncio.to_thread(alarm_engine.active, key)
        await ws.send_json({"type": "alarm_snapshot", "projectId": key[1], "serverTime": iso(runtime.clock()),
                            "alarms": open_alarms, "counts": alarm_counts(open_alarms)})
        sent = {t["tagId"]: tuple(t.get(k) for k in _DIFF_KEYS) for t in tags}
        last_send = asyncio.get_running_loop().time()
        next_access_check = last_send + ACCESS_RECHECK_SECONDS
        while not disconnected.is_set():
            try:
                await asyncio.wait_for(disconnected.wait(), timeout=interval)
                break
            except asyncio.TimeoutError:
                pass
            if runtime.clock() >= expires:
                return await _ws_fail(ws, 401, "TOKEN_EXPIRED", "Your session has expired; reconnect with a new token")
            if asyncio.get_running_loop().time() >= next_access_check:   # Batch 2: membership can be revoked
                next_access_check = asyncio.get_running_loop().time() + ACCESS_RECHECK_SECONDS
                try:
                    await asyncio.to_thread(_project, db, user, project_id)
                except HTTPException as e:
                    return await _ws_fail(ws, e.status_code, e.detail["code"], e.detail["message"])
                except PyMongoError:
                    pass   # keep streaming through a MongoDB blip; checked again next time
            alarm_seq, alarm_changes = alarm_engine.changes_since(key, alarm_seq)
            if alarm_changes:
                counts = alarm_counts(await asyncio.to_thread(alarm_engine.active, key))
                for event, alarm in alarm_changes:
                    await ws.send_json({"type": "alarm_update", "serverTime": iso(runtime.clock()), "event": event,
                                        "alarm": alarm, "counts": counts})
                last_send = asyncio.get_running_loop().time()
            tags = await asyncio.to_thread(runtime.snapshot, key)
            now_state = {t["tagId"]: tuple(t.get(k) for k in _DIFF_KEYS) for t in tags}
            changed = [t for t in tags if sent.get(t["tagId"]) != now_state[t["tagId"]]]
            removed = [tid for tid in sent if tid not in now_state]
            loop_now = asyncio.get_running_loop().time()
            if changed or removed:
                msg: dict[str, Any] = {"type": "update", "serverTime": iso(runtime.clock()), "tags": changed}
                if removed:
                    msg["removed"] = removed
                await ws.send_json(msg)
                sent, last_send = now_state, loop_now
            elif loop_now - last_send >= settings.SCADA_STREAM_HEARTBEAT_SECONDS:
                await ws.send_json({"type": "heartbeat", "serverTime": iso(runtime.clock())})
                last_send = loop_now
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        recv.cancel()
        runtime.unsubscribe(key)
