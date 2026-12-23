"""Phase 2A routes: alarm rules, active alarms, alarm journal and acknowledgement.

Every route needs a SpaceIoT access token, the 'scada' page and a project the caller owns or is a
member of (anyone else's project is 404 PROJECT_NOT_FOUND), exactly like the PLC routes. The caller's
PROJECT role (scope.py, Batch 2 P1-7) decides the rest (403 ROLE_FORBIDDEN otherwise):
  * rule create / edit / delete / template: engineer (the owner and admin / super_admin have it)
  * acknowledge / acknowledge all: operator or engineer
  * reading rules, alarms and events: viewer (anyone who can open the project)
Single-user mode (Core SystemConfig.mode = 'single') opens everything, as in Core.
An acknowledgement is answered only after it is stored: if MongoDB refuses it the answer is
503 ALARM_PERSISTENCE_FAILED and the alarm stays unacknowledged (alarms.py).
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal

from bson import ObjectId
from fastapi import APIRouter, Body, Depends, Query, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pymongo.errors import DuplicateKeyError, PyMongoError

from .alarms import (ANALOG_TYPES, EVENT_TYPES, MAX_RULES_PER_PROJECT, OPEN_STATES, RULE_FIELDS, SEVERITIES,
                     TEMPLATES, AlarmEngine, AlarmError, AlarmRuleIn, AlarmRulePatch, RuleProblem, alarm_counts,
                     event_out, resolve_rule_target, rule_out)
from .api import API_PREFIX, scada_user
from .api_plc import _oid, _project, _runtime, err
from .auth import CurrentUser, get_db
from .db import OwnedDatabase
from .live_runtime import iso

alarms = APIRouter(prefix=API_PREFIX, tags=["alarms"])
MAX_EVENTS_PAGE = 500


def _engine(request: Request) -> AlarmEngine:
    return request.app.state.alarms


def _problem(e: RuleProblem) -> Exception:
    return err(404 if e.code.endswith("_NOT_FOUND") else 422, e.code, e.message)


def _invalid(e: ValidationError) -> Exception:
    msgs = "; ".join(f"{'.'.join(str(p) for p in x['loc']) or 'body'}: {x['msg']}" for x in e.errors(include_url=False, include_input=False))
    return err(422, "INVALID_RULE", msgs[:500])


def _aliases(request: Request, key: tuple[str, str]) -> dict[str, str]:
    return {tid: t["alias"] for tid, t in _runtime(request).config(key).tags.items()}


def _db_call(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")


# ─── Rules ───────────────────────────────────────────────────────────────────

@alarms.get("/projects/{project_id}/alarm-rules")
def list_alarm_rules(project_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                     db: OwnedDatabase = Depends(get_db)) -> list[dict[str, Any]]:
    _, _, key = _project(db, user, project_id)
    engine = _engine(request)
    docs = _db_call(engine.repo.list_rules, ObjectId(key[0]), ObjectId(key[1]))
    aliases = _aliases(request, key)
    return [rule_out(d, aliases) for d in docs]


def _store_rule(request: Request, key: tuple[str, str], body: AlarmRuleIn) -> dict[str, Any]:
    """Rule fields to store: the validated body plus the tag / device it resolves to in this project."""
    cfg = _runtime(request).config(key)
    try:
        target = resolve_rule_target(body, cfg.tags, cfg.devices)
    except RuleProblem as e:
        raise _problem(e)
    return {**body.model_dump(), **target}


@alarms.post("/projects/{project_id}/alarm-rules", status_code=201)
def create_alarm_rule(project_id: str, body: AlarmRuleIn, request: Request, user: CurrentUser = Depends(scada_user),
                      db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id, "engineer")
    engine = _engine(request)
    owner, pid = ObjectId(key[0]), ObjectId(key[1])
    if _db_call(engine.repo.count_rules, owner, pid) >= MAX_RULES_PER_PROJECT:
        raise err(409, "RULE_LIMIT", f"A project can have at most {MAX_RULES_PER_PROJECT} alarm rules")
    if body.ruleKey and _db_call(engine.repo.find_rule_by_key, owner, pid, body.ruleKey):
        raise err(409, "RULE_KEY_TAKEN", "This project already has a rule with this ruleKey")
    now = datetime.now(timezone.utc)
    doc = {"_id": ObjectId(), "owner": owner, "projectId": pid, **_store_rule(request, key, body),
           "createdBy": user.id, "createdAt": now, "updatedAt": now}
    try:
        _db_call(engine.repo.insert_rule, doc)
    except DuplicateKeyError:
        raise err(409, "RULE_KEY_TAKEN", "This project already has a rule with this ruleKey")
    engine.invalidate_rules(key)
    return rule_out(doc, _aliases(request, key))


def _load_rule(engine: AlarmEngine, key: tuple[str, str], rule_id: str) -> dict[str, Any]:
    oid = _oid(rule_id, "RULE_NOT_FOUND", "Alarm rule not found")
    doc = _db_call(engine.repo.get_rule, ObjectId(key[0]), ObjectId(key[1]), oid)
    if doc is None:
        raise err(404, "RULE_NOT_FOUND", "Alarm rule not found")
    return doc


@alarms.patch("/projects/{project_id}/alarm-rules/{rule_id}")
def update_alarm_rule(project_id: str, rule_id: str, body: AlarmRulePatch, request: Request,
                      user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Partial edit; the merged rule is validated as a whole. Disabling clears and archives its open alarm."""
    _, _, key = _project(db, user, project_id, "engineer")
    engine = _engine(request)
    doc = _load_rule(engine, key, rule_id)
    # Start from the stored input. deviceId is input only for COMM_LOSS (other rules derive it from the tag).
    merged = {f: doc.get(f) for f in RULE_FIELDS}
    merged["deviceId"] = doc.get("deviceId") if doc["type"] == "COMM_LOSS" else None
    changes = body.model_dump(exclude_unset=True)
    merged.update(changes)
    new_type = merged.get("type")
    if new_type not in ANALOG_TYPES:            # fields that do not apply to the new type are dropped
        if "threshold" not in changes:
            merged["threshold"] = None
        if "deadband" not in changes:
            merged["deadband"] = 0
    if new_type == "COMM_LOSS" and doc["type"] != "COMM_LOSS" and not ({"tagId", "deviceId"} & changes.keys()):
        merged["deviceId"], merged["tagId"] = doc.get("deviceId"), None   # same PLC as the old tag
    if new_type == "COMM_LOSS" and "deviceId" in changes and "tagId" not in changes:
        merged["tagId"] = None
    try:
        rule = AlarmRuleIn.model_validate(merged)
    except ValidationError as e:
        raise _invalid(e)
    owner, pid = ObjectId(key[0]), ObjectId(key[1])
    if rule.ruleKey and rule.ruleKey != doc.get("ruleKey"):
        other = _db_call(engine.repo.find_rule_by_key, owner, pid, rule.ruleKey)
        if other and other["_id"] != doc["_id"]:
            raise err(409, "RULE_KEY_TAKEN", "This project already has a rule with this ruleKey")
    fields = {**_store_rule(request, key, rule), "updatedAt": datetime.now(timezone.utc)}
    try:
        _db_call(engine.repo.update_rule, owner, pid, doc["_id"], fields)
    except DuplicateKeyError:
        raise err(409, "RULE_KEY_TAKEN", "This project already has a rule with this ruleKey")
    engine.invalidate_rules(key, str(doc["_id"]))
    if doc.get("enabled", True) and not fields["enabled"]:
        engine.retire_rule(key, str(doc["_id"]), "rule_disabled")
    elif any(doc.get(f) != fields.get(f) for f in ("type", "tagId", "deviceId")):
        engine.retire_rule(key, str(doc["_id"]), "rule_changed")
    return rule_out({**doc, **fields}, _aliases(request, key))


@alarms.delete("/projects/{project_id}/alarm-rules/{rule_id}")
def delete_alarm_rule(project_id: str, rule_id: str, request: Request, user: CurrentUser = Depends(scada_user),
                      db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id, "engineer")
    engine = _engine(request)
    doc = _load_rule(engine, key, rule_id)
    _db_call(engine.repo.delete_rule, ObjectId(key[0]), ObjectId(key[1]), doc["_id"])
    engine.invalidate_rules(key, str(doc["_id"]))
    engine.retire_rule(key, str(doc["_id"]), "rule_deleted")
    return {"deleted": True, "id": str(doc["_id"])}


class TemplateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    template: Literal["pump-house", "vidc-pump-house-v1"] = "pump-house"


@alarms.post("/projects/{project_id}/alarm-rules/defaults")
def apply_rule_template(project_id: str, request: Request, body: TemplateIn = Body(default_factory=TemplateIn),
                        user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Idempotent: creates the template's rules that the project does not have yet (matched by ruleKey,
    tags matched by alias). Existing rules are left untouched, even if an engineer edited them."""
    _, _, key = _project(db, user, project_id, "engineer")
    return apply_template(request, key, user.id, body.template)


def apply_template(request: Request, key: tuple[str, str], user_id: str, template: str) -> dict[str, Any]:
    """Create the template's missing rules for a project (shared by POST .../alarm-rules/defaults and
    POST /projects/vidc-demo)."""
    engine = _engine(request)
    owner, pid = ObjectId(key[0]), ObjectId(key[1])
    cfg = _runtime(request).config(key)
    by_alias = {t["alias"]: tid for tid, t in cfg.tags.items()}
    existing = {r.get("ruleKey") for r in _db_call(engine.repo.list_rules, owner, pid)}
    created, kept, skipped = [], [], []
    now = datetime.now(timezone.utc)
    for spec in TEMPLATES[template]:
        if spec["ruleKey"] in existing:
            kept.append(spec["ruleKey"])
            continue
        tag = by_alias.get(spec["alias"])
        if tag is None:
            skipped.append(spec["ruleKey"])
            continue
        fields = {k: v for k, v in spec.items() if k != "alias"}
        if spec["type"] == "COMM_LOSS":
            fields["deviceId"] = str(cfg.tags[tag]["deviceId"])
        else:
            fields["tagId"] = tag
        rule = AlarmRuleIn.model_validate(fields)
        doc = {"_id": ObjectId(), "owner": owner, "projectId": pid, **_store_rule(request, key, rule),
               "createdBy": user_id, "createdAt": now, "updatedAt": now}
        try:
            _db_call(engine.repo.insert_rule, doc)
        except DuplicateKeyError:
            kept.append(spec["ruleKey"])
            continue
        created.append(spec["ruleKey"])
    engine.invalidate_rules(key)
    return {"template": template, "created": created, "existing": kept, "skipped": skipped}


# ─── Alarms and events ───────────────────────────────────────────────────────

def _csv(value: str | None, allowed: tuple[str, ...], name: str) -> set[str] | None:
    if not value:
        return None
    items = {v.strip().upper() for v in value.split(",") if v.strip()}
    bad = items - set(allowed)
    if bad:
        raise err(422, "INVALID_FILTER", f"{name} must be one of {', '.join(allowed)}")
    return items


@alarms.get("/projects/{project_id}/alarms")
def list_alarms(project_id: str, request: Request, severity: str | None = Query(default=None), state: str | None = Query(default=None),
                user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Open alarms (ACTIVE_UNACK, ACTIVE_ACK, CLEARED_UNACK): unacknowledged first, then severity, then newest."""
    _, _, key = _project(db, user, project_id)
    sev = _csv(severity, SEVERITIES, "severity")
    st = _csv(state, OPEN_STATES, "state")
    every = _db_call(_engine(request).active, key)
    items = [a for a in every if (sev is None or a["severity"] in sev) and (st is None or a["state"] in st)]
    return {"projectId": key[1], "serverTime": _iso_now(request), "alarms": items, "counts": alarm_counts(every)}


def _iso_now(request: Request) -> str | None:
    return iso(_runtime(request).clock())


@alarms.get("/projects/{project_id}/alarm-events")
def list_alarm_events(project_id: str, request: Request, limit: int = Query(default=100, ge=1, le=MAX_EVENTS_PAGE),
                      offset: int = Query(default=0, ge=0, le=100000), event: str | None = Query(default=None),
                      alarmId: str | None = Query(default=None), user: CurrentUser = Depends(scada_user),
                      db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    """Alarm journal, newest first, paginated with limit / offset."""
    _, _, key = _project(db, user, project_id)
    query: dict[str, Any] = {}
    kinds = _csv(event, EVENT_TYPES, "event")
    if kinds:
        query["event"] = next(iter(kinds)) if len(kinds) == 1 else {"$in": sorted(kinds)}
    if alarmId is not None:
        query["alarmId"] = _oid(alarmId, "ALARM_NOT_FOUND", "Alarm not found")
    engine = _engine(request)
    if engine.outbox.pending():   # read your own writes: store queued events first (skipped while backing off)
        engine.outbox.flush()
    docs, total = _db_call(engine.repo.list_events, ObjectId(key[0]), ObjectId(key[1]), query, limit, offset)
    nxt = offset + len(docs)
    return {"projectId": key[1], "events": [event_out(d) for d in docs], "total": total, "limit": limit, "offset": offset,
            "nextOffset": nxt if nxt < total else None}


class AckIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    note: str | None = Field(default=None, max_length=500)


def _who(db: OwnedDatabase, user: CurrentUser) -> dict[str, Any]:
    """Audit attribution. The email is read for this purpose only (it is never part of the session user)."""
    try:
        doc = db.core("users").find_one({"_id": ObjectId(user.id)}, {"email": 1}) or {}
    except PyMongoError:
        doc = {}
    return {"id": user.id, "name": user.name, "email": doc.get("email"), "role": user.role}


@alarms.post("/projects/{project_id}/alarms/ack-all")
def acknowledge_all(project_id: str, request: Request, body: AckIn = Body(default_factory=AckIn),
                    user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id, "operator")
    try:
        acked = _db_call(_engine(request).acknowledge_all, key, _who(db, user), body.note or None)
    except AlarmError as e:
        raise err(e.status, e.code, e.message)
    return {"projectId": key[1], "acknowledged": len(acked), "alarms": acked}


@alarms.post("/projects/{project_id}/alarms/{alarm_id}/ack")
def acknowledge(project_id: str, alarm_id: str, request: Request, body: AckIn = Body(default_factory=AckIn),
                user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, _, key = _project(db, user, project_id, "operator")
    _oid(alarm_id, "ALARM_NOT_FOUND", "Alarm not found")
    try:
        return _db_call(_engine(request).acknowledge, key, alarm_id, _who(db, user), body.note or None)
    except AlarmError as e:
        raise err(e.status, e.code, e.message)

