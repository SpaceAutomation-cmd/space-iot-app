"""Phase 2A hardening routes: per-gateway, project-bound credentials (scada_gateways).

  POST /projects/{id}/gateways                     create; the plaintext token is in this response ONLY
  GET  /projects/{id}/gateways                     list (metadata, lastSeenAt, revoked; never a token or hash)
  POST /projects/{id}/gateways/{gatewayId}/revoke  revoke now (idempotent)

Every route needs a SpaceIoT access token, the 'scada' page and a project the caller owns or is a
member of (anyone else's is 404). Create and revoke need the engineer PROJECT role (the owner and
admin / super_admin have it; 403 ROLE_FORBIDDEN otherwise, Batch 2 P1-7); single-user mode opens them,
as in Core. The token is bound to the project and its owner, never to the member who created it.
"""
from __future__ import annotations

from typing import Any

from bson import ObjectId
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field
from pymongo.errors import PyMongoError

from .api import API_PREFIX, scada_user
from .api_plc import _oid, _project, err
from .auth import CurrentUser, get_db
from .db import OwnedDatabase
from .gateways import MAX_GATEWAYS_PER_PROJECT, GatewayCredentials, gateway_out
from .live_runtime import iso

gateways = APIRouter(prefix=API_PREFIX, tags=["gateways"])


class GatewayIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=80, description="e.g. 'PH-01 control room PC'")


def _creds(request: Request) -> GatewayCredentials:
    return request.app.state.gateways


def _db(fn, *a):
    try:
        return fn(*a)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")


@gateways.post("/projects/{project_id}/gateways", status_code=201)
def create_gateway(project_id: str, body: GatewayIn, request: Request, user: CurrentUser = Depends(scada_user),
                   db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id, "engineer")
    creds = _creds(request)
    owner, pid = ObjectId(key[0]), ObjectId(key[1])
    if _db(creds.store.count_for_project, owner, pid) >= MAX_GATEWAYS_PER_PROJECT:
        raise err(409, "GATEWAY_LIMIT", f"A project can have at most {MAX_GATEWAYS_PER_PROJECT} gateway credentials")
    doc, token = _db(creds.create, owner, pid, body.name, user.id)
    return {"gateway": gateway_out(doc, iso), "token": token,
            "notice": "Copy this token now: it is shown only once and stored only as a hash. "
                      "Set it as SCADA_GATEWAY_TOKEN on the gateway PC."}


@gateways.get("/projects/{project_id}/gateways")
def list_gateways(project_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                  db: OwnedDatabase = Depends(get_db)) -> list[dict[str, Any]]:
    _, _, key = _project(db, user, project_id)
    docs = _db(_creds(request).store.list_for_project, ObjectId(key[0]), ObjectId(key[1]))
    return [gateway_out(d, iso) for d in docs]


@gateways.post("/projects/{project_id}/gateways/{gateway_id}/revoke")
def revoke_gateway(project_id: str, gateway_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                   db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id, "engineer")
    gid = _oid(gateway_id, "GATEWAY_NOT_FOUND", "Gateway not found")
    creds = _creds(request)
    doc = _db(creds.store.revoke, ObjectId(key[0]), ObjectId(key[1]), gid, creds.clock(), user.id)
    if doc is None:
        raise err(404, "GATEWAY_NOT_FOUND", "Gateway not found")
    return gateway_out(doc, iso)
