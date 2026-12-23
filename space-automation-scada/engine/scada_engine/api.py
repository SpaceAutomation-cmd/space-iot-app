"""HTTP routes.

Public: /health, /ready, /api/v1/scada/health, /api/v1/scada/capabilities (no secrets, no URLs).
Everything else under /api/v1/scada needs a SpaceIoT access token and the 'scada' page (Core's
requirePage rule), except /internal/* which needs the service token."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal

from bson import ObjectId
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pymongo.errors import DuplicateKeyError, PyMongoError

from . import __version__
from .auth import CurrentUser, current_user, get_db, require_internal_token, require_page
from .db import SCADA_OWNED_COLLECTIONS, OwnedDatabase
from .health import SERVICE
from .contracts import TagBinding
from .models import (CONTROLLER_ID_PATTERN, PROJECT_FORMAT, SCHEMA_VERSION, TAG_PATTERN, ProjectCreate, ProjectFile,
                     ProjectOut, ValidationReport)
from .scope import Forbidden, NotFound, TenantScope, channel_exists, effective_io, project_role

API_PREFIX = "/api/v1/scada"

health = APIRouter(tags=["health"])
api = APIRouter(prefix=API_PREFIX)
scada_user = require_page("scada")


def _health_response(request: Request, full: bool) -> JSONResponse:
    rep = request.app.state.health.report()
    code = 503 if rep["status"] == "unavailable" else 200
    if not full:
        rep = {"status": rep["status"], "service": rep["service"], "version": rep["version"],
               "dependencies": {k: v["status"] for k, v in rep["dependencies"].items()},
               **{k: rep[k] for k in ("alarmWriteFailures", "alarmOutboxPending") if k in rep}}
    return JSONResponse(rep, status_code=code)


@health.get("/health")
def service_health(request: Request) -> JSONResponse:
    """Compact health: overall status + each dependency's checked status. 503 when MongoDB is down."""
    return _health_response(request, full=False)


@health.get("/ready")
def readiness(db: OwnedDatabase = Depends(get_db)) -> dict[str, str]:
    try:
        db.ping()
    except PyMongoError:
        raise HTTPException(status_code=503, detail={"code": "DB_UNAVAILABLE", "message": "MongoDB is not reachable"})
    return {"status": "ready"}


@api.get("/health")
def scada_health(request: Request) -> JSONResponse:
    """Full health: latency, Core's reported database/broker state, check time. 503 when MongoDB is down."""
    return _health_response(request, full=True)


CAPABILITIES = {
    "projects": True,            # create / list / get (owner-scoped)
    "projectValidation": True,   # shared project format v1
    "tagBindings": True,         # bind project tags to the caller's own controllers / visible ground sites (read-only)
    # Phase 1A: standalone PLC tag runtime
    "plcRegistry": True,         # scada_plc_devices / scada_plc_tags (Modbus TCP profiles)
    "plcIngest": True,           # POST /ingest/plc-tags (spaceiot-plc-tags-v1, gateway service token)
    "projectIngest": True,       # POST /projects/{id}/ingest (spaceiot-plc-readings-v1, Bearer access or gateway token)
    "liveTelemetry": True,       # GET /projects/{id}/live
    "websocketStream": True,     # WS /projects/{id}/stream
    "history": True,             # GET /projects/{id}/history (scada_history)
    "simulator": True,           # offline PLC simulator, values flagged simulation: true
    "control": False,            # read-only supervision: no writes to any PLC or device
    "deviceControl": False,      # (same as control; kept for Phase 0 clients)
    "plcDirectPoll": False,      # the engine never connects to a PLC; a local gateway pushes values
    "coreLiveValues": False,     # SpaceIoT Core device live values stay on Core's Socket.IO
    "screens": False,            # stored in the project format; screen storage API comes later
    "scadaAlarms": True,         # Phase 2A: alarm rules, ISA-18.2 states, acknowledge, journal, stream
    "gatewayCredentials": True,  # Phase 2A hardening: per-gateway, project-bound credentials (scada_gateways)
    "commLossSweep": True,       # Phase 2A hardening: COMM_LOSS raised when a PLC goes silent (no incoming data)
    "projectMembers": True,      # Batch 2: share a project with viewer / operator / engineer members
    "modbusDataTypes": True,     # Batch 2: uint16 / int16 / uint32 / int32 / float32 / bit AI tags
    "uncertainQuality": True,    # Batch 2: 4-20 mA under_range / over_range are UNCERTAIN (clamped)
    "alarmOutbox": True,         # Batch 2: alarm state persisted in the background; acknowledgements only when stored
    "trends": True,              # Phase 2B: GET /projects/{id}/trends (downsampled multi-tag buckets)
    "runHours": True,            # Phase 2B: GET /projects/{id}/run-hours (pump run-hours and starts)
    "shiftReports": True,        # Phase 2B: GET /projects/{id}/reports/shift (JSON / CSV)
    "vidcTemplate": True,        # Phase 3A: POST /projects/vidc-demo (VIDC lift irrigation pump house) + VIDC simulator
    "mqtt": False,               # the engine has no MQTT connection
}


@api.get("/capabilities")
def capabilities(request: Request) -> dict[str, Any]:
    """What this engine build can do. Public so a client can check compatibility before sign-in."""
    s = request.app.state.settings
    return {
        "service": SERVICE, "version": __version__, "apiVersion": "v1", "phase": "2A",
        "projectFormat": {"format": PROJECT_FORMAT, "schemaVersions": [SCHEMA_VERSION]},
        "auth": {"type": "spaceiot-access-token", "header": "Authorization: Bearer", "requiredPage": "scada"},
        # configured / gatewayCredentialConfigured: the shared DEVELOPMENT credential is accepted (never in production).
        "ingest": {"format": "spaceiot-plc-tags-v1", "header": "X-SpaceIoT-Service-Token", "configured": s.ingest_auth_enabled},
        "projectIngest": {"format": "spaceiot-plc-readings-v1", "path": f"{API_PREFIX}/projects/{{id}}/ingest",
                          "header": "Authorization: Bearer", "gatewayCredentialConfigured": s.ingest_auth_enabled},
        "gateways": {"path": f"{API_PREFIX}/projects/{{id}}/gateways", "projectBound": True,
                     "sharedDevelopmentCredential": s.ingest_auth_enabled},
        "stream": {"intervalMs": s.SCADA_STREAM_INTERVAL_MS, "heartbeatSeconds": s.SCADA_STREAM_HEARTBEAT_SECONDS, "auth": "Authorization header or first message {type: auth}"},
        "staleAfterSeconds": s.SCADA_TAG_STALE_SECONDS,
        "alarms": {"ruleTypes": ["HIHI", "HI", "LO", "LOLO", "DIGITAL_TRUE", "DIGITAL_FALSE", "WIRE_BREAK", "COMM_LOSS"],
                   "severities": ["CRITICAL", "HIGH", "MEDIUM", "LOW"], "states": ["ACTIVE_UNACK", "ACTIVE_ACK", "CLEARED_UNACK", "CLEARED"],
                   # PROJECT roles since Batch 2 (P1-7): owner covers the project owner and admin / super_admin.
                   "ruleManagerRoles": ["engineer", "owner"], "ackRoles": ["operator", "engineer", "owner"],
                   "templates": ["pump-house"]},  # unchanged for Phase 2A clients; VIDC is listed in projectTemplates
        "projectTemplates": ["vidc-pump-house-v1"],
        "projectRoles": {"roles": ["viewer", "operator", "engineer", "owner"],
                         "members": f"{API_PREFIX}/projects/{{id}}/members", "memberManagers": ["owner"]},
        "quality": ["GOOD", "UNCERTAIN", "BAD", "STALE"],
        "modbusDataTypes": ["uint16", "int16", "uint32", "int32", "float32", "bit"],
        "wordOrders": ["ABCD", "CDAB", "BADC", "DCBA"],
        "features": CAPABILITIES,
    }


@api.get("/me")
def me(user: CurrentUser = Depends(current_user)) -> dict[str, Any]:
    return {"id": user.id, "name": user.name, "role": user.role, "canAccessScada": user.can_access_page("scada")}


@api.get("/info")
def info(request: Request, _: CurrentUser = Depends(scada_user)) -> dict[str, Any]:
    return {
        "service": SERVICE, "version": __version__, "projectSchemaVersion": SCHEMA_VERSION,
        "ownedCollections": sorted(SCADA_OWNED_COLLECTIONS),
        "controlEnabled": CAPABILITIES["deviceControl"],
    }


def _out(doc: dict[str, Any], role: str = "owner", user_id: str | None = None) -> ProjectOut:
    return ProjectOut(id=str(doc["_id"]), name=doc["name"], description=doc.get("description"),
                      schemaVersion=doc["schemaVersion"], createdAt=doc["createdAt"], updatedAt=doc["updatedAt"],
                      role=role, shared=user_id is not None and str(doc.get("owner")) != user_id,
                      memberCount=len(doc.get("members") or []), template=(doc.get("metadata") or {}).get("template"))


@api.get("/projects", response_model=list[ProjectOut])
def list_projects(user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> list[ProjectOut]:
    """The caller's own projects and the projects shared with them (Batch 2, P1-7), with their role in each."""
    uid = ObjectId(user.id)
    cur = db.scada("scada_projects").find({"$or": [{"owner": uid}, {"members.userId": uid}]}).sort("updatedAt", -1).limit(500)
    out = []
    for d in cur:
        role = project_role(user, d)
        if role is not None:
            out.append(_out(d, role, user.id))
    return out


@api.post("/projects", response_model=ProjectOut, status_code=201)
def create_project(body: ProjectCreate, user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> ProjectOut:
    coll = db.scada("scada_projects")
    owner = ObjectId(user.id)
    name_key = body.name.casefold()
    if coll.find_one({"owner": owner, "nameKey": name_key}, {"_id": 1}):
        raise HTTPException(status_code=409, detail={"code": "PROJECT_NAME_TAKEN", "message": "You already have a project with this name"})
    now = datetime.now(timezone.utc)
    doc = {"owner": owner, "name": body.name, "nameKey": name_key, "description": body.description,
           "schemaVersion": SCHEMA_VERSION, "createdAt": now, "updatedAt": now}
    try:
        doc["_id"] = coll.insert_one(doc).inserted_id
    except DuplicateKeyError:   # race with the unique index (owner, nameKey)
        raise HTTPException(status_code=409, detail={"code": "PROJECT_NAME_TAKEN", "message": "You already have a project with this name"})
    return _out(doc, "owner", user.id)


@api.get("/projects/{project_id}", response_model=ProjectOut)
def get_project(project_id: str, user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> ProjectOut:
    try:   # a project neither owned nor shared is indistinguishable from a missing one
        doc, role = TenantScope(user).load_accessible_project(db, project_id)
    except NotFound as e:
        raise HTTPException(status_code=404, detail={"code": e.code, "message": e.message})
    return _out(doc, role, user.id)


@api.post("/projects/validate", response_model=ValidationReport)
def validate_project_file(payload: dict[str, Any], _: CurrentUser = Depends(scada_user)) -> ValidationReport:
    """Check a shared-format project file (Desktop or Web) without storing anything."""
    try:
        pf = ProjectFile.model_validate(payload)
    except ValidationError as e:
        errs = [{"loc": list(x["loc"]), "msg": x["msg"], "type": x["type"]} for x in e.errors(include_url=False, include_input=False)]
        return ValidationReport(valid=False, errors=errs[:100])
    return ValidationReport(valid=True, tagCount=len(pf.tagBindings), screenCount=len(pf.screens),
                            widgetCount=sum(len(s.widgets) for s in pf.screens))


@api.get("/internal/ping", dependencies=[Depends(require_internal_token)])
def internal_ping() -> dict[str, str]:
    return {"status": "ok", "service": SERVICE}


# ─── Tag bindings (Task 4: tenant + project isolation) ───────────────────────

class TagBindingCreate(BaseModel):
    """Client input. projectId, deviceId and dataType are derived by the server, never trusted."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    tag: str = Field(pattern=TAG_PATTERN)
    deviceKind: Literal["controller", "ground"]
    controllerId: str | None = Field(default=None, pattern=CONTROLLER_ID_PATTERN)
    siteTopic: str | None = Field(default=None, min_length=1, max_length=160)
    sourceField: str = Field(min_length=2, max_length=32)
    engineeringUnit: str | None = Field(default=None, max_length=16)
    access: Literal["read", "read_write"] = "read"
    description: str | None = Field(default=None, max_length=200)
    decimals: int | None = Field(default=None, ge=0, le=4)


def _scope_error(e: NotFound | Forbidden) -> HTTPException:
    return HTTPException(status_code=404 if isinstance(e, NotFound) else 403, detail={"code": e.code, "message": e.message})


def _binding_out(doc: dict[str, Any]) -> dict[str, Any]:
    out = {k: doc.get(k) for k in TagBinding.model_fields}
    out.update(id=str(doc["_id"]), projectId=str(doc["projectId"]), deviceId=str(doc["deviceId"]))
    return {k: v for k, v in out.items() if v is not None or k == "engineeringUnit"}


@api.get("/projects/{project_id}/tag-bindings")
def list_tag_bindings(project_id: str, user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> list[dict[str, Any]]:
    scope = TenantScope(user)
    try:
        project = scope.load_project(db, project_id)
    except NotFound as e:
        raise _scope_error(e)
    cur = db.scada("scada_tag_bindings").find(scope.project_filter(project["_id"])).sort("tag", 1).limit(2000)
    return [_binding_out(d) for d in cur]


@api.post("/projects/{project_id}/tag-bindings", status_code=201)
def create_tag_binding(project_id: str, body: TagBindingCreate, user: CurrentUser = Depends(scada_user),
                       db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    if body.access == "read_write" and not CAPABILITIES["deviceControl"]:
        raise HTTPException(status_code=403, detail={"code": "CONTROL_DISABLED", "message": "Writable tags are not available in Phase 0"})
    scope = TenantScope(user)
    try:
        project = scope.load_project(db, project_id)
        if body.deviceKind == "controller":
            if not body.controllerId or body.siteTopic:
                raise HTTPException(status_code=422, detail={"code": "INVALID_BINDING", "message": "A controller binding needs controllerId and no siteTopic"})
            device = scope.resolve_controller(db, body.controllerId)
            if not channel_exists(effective_io(device.get("controller")), body.sourceField):
                raise HTTPException(status_code=422, detail={"code": "CHANNEL_NOT_ON_DEVICE", "message": f"{body.sourceField} does not exist on this controller"})
            data_type = "bool" if body.sourceField[:2] in ("DI", "DO") else "number"
        else:
            if not body.siteTopic or body.controllerId:
                raise HTTPException(status_code=422, detail={"code": "INVALID_BINDING", "message": "A ground binding needs siteTopic and no controllerId"})
            device = scope.resolve_ground_site(db, body.siteTopic)
            data_type = "string" if body.sourceField in ("levelStatus", "temperatureStatus") else "number"
    except (NotFound, Forbidden) as e:
        raise _scope_error(e)
    try:
        binding = TagBinding(projectId=str(project["_id"]), deviceId=str(device["_id"]), dataType=data_type,
                             **body.model_dump(exclude_none=False))
    except ValidationError as e:
        errs = [{"loc": list(x["loc"]), "msg": x["msg"]} for x in e.errors(include_url=False, include_input=False)]
        raise HTTPException(status_code=422, detail={"code": "INVALID_BINDING", "errors": errs})
    now = datetime.now(timezone.utc)
    doc = {**binding.model_dump(), "owner": scope.owner, "projectId": project["_id"], "deviceId": device["_id"],
           "contractVersion": 1, "createdAt": now, "updatedAt": now}
    coll = db.scada("scada_tag_bindings")
    taken = HTTPException(status_code=409, detail={"code": "TAG_TAKEN", "message": "This project already has a tag with this name"})
    if coll.find_one(scope.project_filter(project["_id"], tag=binding.tag), {"_id": 1}):
        raise taken
    try:
        doc["_id"] = coll.insert_one(doc).inserted_id
    except DuplicateKeyError:
        raise taken
    return _binding_out(doc)
