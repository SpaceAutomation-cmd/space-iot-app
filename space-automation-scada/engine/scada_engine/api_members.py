"""Batch 2 (P1-7): project membership and shift sharing.

  GET    /projects/{id}/members            list members
  POST   /projects/{id}/members            add a member, or change an existing member's role:
                                           {"userId": "<24 hex>" | "email": "...", "role": "viewer" | "operator" | "engineer"}
  DELETE /projects/{id}/members/{userId}   remove a member

Only the project owner, and admin / super_admin who can open the project, manage members (owner
project role, 403 ROLE_FORBIDDEN otherwise; anyone who cannot open the project gets 404). The user is
resolved from SpaceIoT Core's `users` collection, read-only: the engine never creates or changes a
Core user. A member still needs the 'scada' page in Core to sign in to SCADA (`canAccessScada`).
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal

from bson import ObjectId
from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator
from pymongo.errors import PyMongoError

from .api import API_PREFIX, scada_user
from .api_plc import _oid, _project, err
from .auth import AuthError, CurrentUser, get_db, load_user
from .db import OwnedDatabase
from .live_runtime import iso
from .scope import MAX_MEMBERS_PER_PROJECT

members = APIRouter(prefix=API_PREFIX, tags=["members"])
EMAIL = r"^[^@\s]{1,128}@[^@\s]{1,255}$"


class MemberIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    userId: str | None = Field(default=None, pattern=r"^[0-9a-f]{24}$")
    email: str | None = Field(default=None, max_length=320, pattern=EMAIL)
    role: Literal["viewer", "operator", "engineer"]

    @model_validator(mode="after")
    def _one_of(self) -> "MemberIn":
        if (self.userId is None) == (self.email is None):
            raise ValueError("send exactly one of userId or email")
        return self


def member_out(m: dict[str, Any]) -> dict[str, Any]:
    return {"userId": str(m["userId"]), "role": m["role"], "email": m.get("email"), "name": m.get("name"),
            "addedBy": str(m["addedBy"]) if m.get("addedBy") else None, "addedAt": iso(m.get("addedAt")),
            "updatedAt": iso(m.get("updatedAt"))}


def _db(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")


def _find_user(db: OwnedDatabase, body: MemberIn) -> dict[str, Any]:
    users = db.core("users")
    query = {"_id": ObjectId(body.userId)} if body.userId else {"email": body.email.lower()}
    doc = _db(users.find_one, query, {"_id": 1, "name": 1, "email": 1, "isActive": 1})
    if doc is None and body.email:   # stored with other letter case
        doc = _db(users.find_one, {"email": body.email}, {"_id": 1, "name": 1, "email": 1, "isActive": 1})
    if doc is None or doc.get("isActive") is False:
        raise err(404, "USER_NOT_FOUND", "No active SpaceIoT user with this id or email")
    return doc


@members.get("/projects/{project_id}/members")
def list_members(project_id: str, user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, project, key = _project(db, user, project_id, "owner")
    return {"projectId": key[1], "ownerId": key[0], "members": [member_out(m) for m in project.get("members") or []]}


@members.post("/projects/{project_id}/members", status_code=201)
def add_member(project_id: str, body: MemberIn, response: Response,
               user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Add a member (201) or change an existing member's role (200)."""
    _, project, key = _project(db, user, project_id, "owner")
    target = _find_user(db, body)
    if target["_id"] == project["owner"]:
        raise err(409, "MEMBER_IS_OWNER", "The project owner already has full access")
    try:
        can_scada = load_user(db, str(target["_id"])).can_access_page("scada")
    except AuthError:
        can_scada = False
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    now = datetime.now(timezone.utc)
    coll = db.scada("scada_projects")
    current = next((m for m in project.get("members") or [] if m.get("userId") == target["_id"]), None)
    if current is not None:
        _db(coll.update_one, {"_id": project["_id"], "owner": project["owner"], "members.userId": target["_id"]},
            {"$set": {"members.$.role": body.role, "members.$.updatedAt": now, "members.$.email": target.get("email"),
                      "members.$.name": target.get("name")}})
        response.status_code = 200
        doc = {**current, "role": body.role, "updatedAt": now, "email": target.get("email"), "name": target.get("name")}
    else:
        if len(project.get("members") or []) >= MAX_MEMBERS_PER_PROJECT:
            raise err(409, "MEMBER_LIMIT", f"A project can have at most {MAX_MEMBERS_PER_PROJECT} members")
        doc = {"userId": target["_id"], "role": body.role, "addedBy": ObjectId(user.id), "addedAt": now, "updatedAt": now,
               "email": target.get("email"), "name": target.get("name")}
        # the filter keeps the add idempotent if two requests race
        _db(coll.update_one, {"_id": project["_id"], "owner": project["owner"], "members.userId": {"$ne": target["_id"]}},
            {"$push": {"members": doc}})
    return {"projectId": key[1], "member": {**member_out(doc), "canAccessScada": can_scada}}


@members.delete("/projects/{project_id}/members/{user_id}")
def remove_member(project_id: str, user_id: str, user: CurrentUser = Depends(scada_user),
                  db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, project, key = _project(db, user, project_id, "owner")
    uid = _oid(user_id, "MEMBER_NOT_FOUND", "This user is not a member of the project")
    if not any(m.get("userId") == uid for m in project.get("members") or []):
        raise err(404, "MEMBER_NOT_FOUND", "This user is not a member of the project")
    _db(db.scada("scada_projects").update_one, {"_id": project["_id"], "owner": project["owner"]},
        {"$pull": {"members": {"userId": uid}}})
    return {"projectId": key[1], "removed": True, "userId": user_id}
