"""Phase 3A route: POST /projects/vidc-demo builds the VIDC Lift Irrigation Pump House for the caller.

Same permission as creating a project (a SpaceIoT user with the `scada` page). Idempotent: the caller's
project with metadata.template = "vidc-pump-house-v1" is reused, and only what it lacks is added (devices
matched by `templateDevice`, tags by tag id, alarm rules by ruleKey). Nothing an engineer changed is
overwritten. Read-only supervision: no PLC is contacted and nothing is written to one.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from bson import ObjectId
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import ValidationError
from pymongo.errors import BulkWriteError, DuplicateKeyError

from .api import API_PREFIX, _out, scada_user
from .api_alarms import apply_template
from .api_plc import _device_out, _new_tag, err
from .auth import CurrentUser, get_db
from .db import OwnedDatabase
from .models import SCHEMA_VERSION
from .plc import PlcDeviceIn, PlcTagEdit, check_bit_tag, check_tag_fields, merge_encoding, DEFAULT_ENCODING
from .scope import TenantScope
from .vidc_plant import TAGS
from .vidc_template import PROJECT_DESCRIPTION, PROJECT_NAME, TEMPLATE_KEY, device_bodies, tag_specs

vidc = APIRouter(prefix=API_PREFIX, tags=["vidc"])
TEMPLATE_VERSION = 1


def _project_for(db: OwnedDatabase, user: CurrentUser) -> tuple[dict[str, Any], bool]:
    coll = db.scada("scada_projects")
    owner = ObjectId(user.id)
    project = coll.find_one({"owner": owner, "metadata.template": TEMPLATE_KEY})
    if project is not None:
        return project, False
    if coll.find_one({"owner": owner, "nameKey": PROJECT_NAME.casefold()}, {"_id": 1}):
        raise HTTPException(status_code=409, detail={"code": "PROJECT_NAME_TAKEN", "message":
                            f"You already have a project named '{PROJECT_NAME}' that was not built from the VIDC template; rename it first"})
    now = datetime.now(timezone.utc)
    doc = {"owner": owner, "name": PROJECT_NAME, "nameKey": PROJECT_NAME.casefold(), "description": PROJECT_DESCRIPTION,
           "schemaVersion": SCHEMA_VERSION, "metadata": {"template": TEMPLATE_KEY, "templateVersion": TEMPLATE_VERSION},
           "createdAt": now, "updatedAt": now}
    try:
        doc["_id"] = coll.insert_one(doc).inserted_id
    except DuplicateKeyError:   # a concurrent call created it
        project = coll.find_one({"owner": owner, "metadata.template": TEMPLATE_KEY})
        if project is None:
            raise HTTPException(status_code=409, detail={"code": "PROJECT_NAME_TAKEN", "message": "You already have a project with this name"})
        return project, False
    return doc, True


def _ensure_devices(db: OwnedDatabase, scope: TenantScope, project: dict[str, Any]) -> dict[str, dict[str, Any]]:
    coll = db.scada("scada_plc_devices")
    existing = list(coll.find(scope.project_filter(project["_id"])))
    by_key = {d["templateDevice"]: d for d in existing if d.get("templateDevice")}
    by_name = {d.get("nameKey"): d for d in existing}
    out: dict[str, dict[str, Any]] = {}
    now = datetime.now(timezone.utc)
    for body in device_bodies():
        key = body["templateDevice"]
        dev = PlcDeviceIn.model_validate({k: v for k, v in body.items() if k != "templateDevice"})
        found = by_key.get(key) or by_name.get(dev.name.casefold())
        if found is not None:
            out[key] = found
            continue
        doc = {**dev.model_dump(), "owner": scope.owner, "projectId": project["_id"], "nameKey": dev.name.casefold(),
               "templateDevice": key, "createdAt": now, "updatedAt": now}
        try:
            doc["_id"] = coll.insert_one(doc).inserted_id
        except DuplicateKeyError:
            raise err(409, "TAG_PREFIX_TAKEN", f"This project already has a PLC with the tag prefix {dev.tagPrefix}")
        out[key] = doc
    return out


def _ensure_tags(db: OwnedDatabase, scope: TenantScope, project: dict[str, Any],
                 devices: dict[str, dict[str, Any]]) -> dict[str, int]:
    coll = db.scada("scada_plc_tags")
    existing = {t["tagId"]: t for t in coll.find(scope.project_filter(project["_id"]), {"tagId": 1, "alias": 1})}
    taken = {t["alias"] for t in existing.values()}
    now = datetime.now(timezone.utc)
    docs, kept, skipped = [], 0, 0
    for key, device in devices.items():
        for spec in tag_specs(key):
            area, address = spec["area"], spec["address"]
            edit = PlcTagEdit.model_validate({k: v for k, v in spec.items() if k not in ("area", "address")})
            check_tag_fields(area, edit)
            if area == "ai":
                check_bit_tag(merge_encoding(dict(DEFAULT_ENCODING), edit, edit.model_fields_set), None,
                              edit.diagnostics.model_dump() if edit.diagnostics else None)
            doc = _new_tag(scope, project, device, area, address, spec["alias"], now, edit)
            if doc["tagId"] in existing:
                kept += 1
                continue
            if spec["alias"] in taken:   # an engineer reused this alias elsewhere: leave their tag alone
                skipped += 1
                continue
            taken.add(spec["alias"])
            docs.append(doc)
    if docs:
        try:
            coll.insert_many(docs, ordered=False)
        except (BulkWriteError, DuplicateKeyError):
            raise err(409, "SYNC_CONFLICT", "Another change created some of these tags; call vidc-demo again")
    return {"created": len(docs), "existing": kept, "skipped": skipped, "templateTags": len(TAGS)}


@vidc.post("/projects/vidc-demo")
def create_vidc_demo(request: Request, response: Response, user: CurrentUser = Depends(scada_user),
                     db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """201 when the project was created, 200 when the caller's VIDC project already existed."""
    project, created = _project_for(db, user)
    scope = TenantScope(user).for_project(project)
    key = (str(project["owner"]), str(project["_id"]))
    try:
        devices = _ensure_devices(db, scope, project)
        tags = _ensure_tags(db, scope, project, devices)
    except (ValidationError, ValueError) as e:   # the template itself is broken: a bug, never user input
        raise err(500, "TEMPLATE_INVALID", f"VIDC template failed validation: {type(e).__name__}")
    request.app.state.live.invalidate(key)
    rules = apply_template(request, key, user.id, TEMPLATE_KEY)
    counts: dict[Any, int] = {}
    for t in db.scada("scada_plc_tags").find(scope.project_filter(project["_id"]), {"deviceId": 1}):
        counts[t["deviceId"]] = counts.get(t["deviceId"], 0) + 1
    response.status_code = 201 if created else 200
    return {"project": _out(project, "owner", user.id).model_dump(mode="json"), "created": created, "template": TEMPLATE_KEY,
            "devices": [{**_device_out(d, counts.get(d["_id"], 0)), "templateDevice": k} for k, d in devices.items()],
            "tags": tags, "alarmRules": rules}
