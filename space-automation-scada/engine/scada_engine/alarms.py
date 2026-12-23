"""Phase 2A: alarm rules, ISA-18.2 alarm state machine and alarm events.

Collections (engine-owned, every document carries owner + projectId):
  scada_alarm_rules   one rule per document (type, tag or device, threshold, deadband, delay, severity)
  scada_alarms        alarm instances; state ACTIVE_UNACK | ACTIVE_ACK | CLEARED_UNACK | CLEARED
                      (CLEARED documents are the archive; the active list is every other state)
  scada_alarm_events  append-only journal: RAISED | ACKNOWLEDGED | CLEARED

Evaluation runs on every tag update of the live runtime (simulator, /ingest/plc-tags and the
Phase 1C /projects/{id}/ingest gateway pipeline alike), through LiveRuntime.listeners.

State machine per (project, rule), ISA-18.2:
  normal        --condition-->        ACTIVE_UNACK   (RAISED)
  ACTIVE_UNACK  --acknowledge-->      ACTIVE_ACK     (ACKNOWLEDGED)
  ACTIVE_UNACK  --condition clears--> CLEARED_UNACK  (CLEARED; stays listed until acknowledged)
  ACTIVE_ACK    --condition clears--> CLEARED        (CLEARED; archived)
  CLEARED_UNACK --acknowledge-->      CLEARED        (ACKNOWLEDGED; archived)
  CLEARED_UNACK --condition returns-> ACTIVE_UNACK   (RAISED; same alarm, raiseCount + 1)

Conditions:
  HIHI / HI   value >= threshold raises; clears once value < threshold - deadband
  LO / LOLO   value <= threshold raises; clears once value > threshold + deadband
  DIGITAL_TRUE / DIGITAL_FALSE  value is true / false
  WIRE_BREAK  qualityReason wire_break or out_of_range (4-20 mA diagnostics); clears on GOOD
  COMM_LOSS   any tag of the device reports comm_error; clears on the device's next non-comm_error update.
              Also raised WITHOUT incoming data by the periodic sweep (sweeper.py) when the device has
              delivered nothing for SCADA_TAG_STALE_SECONDS: a dead gateway PC, network or process
              (journal reason gateway_silent / no_data). Fresh data clears it the usual way.
A value of BAD / STALE quality never raises or clears a value rule (the alarm holds its state), and
restarts a pending delaySeconds timer (Batch 2, P2-2). UNCERTAIN (4-20 mA under_range / over_range,
value clamped to euMin / euMax) is evaluated like GOOD: the clamped value is the best known bound.
delaySeconds: the raise condition must hold continuously for that long before the alarm is raised.

Persistence (Batch 2, P1-3 / P1-6 / P2-7): routine writes go through a background outbox
(alarm_outbox.py) and never block under the lock; acknowledgements are stored before they count
(503 ALARM_PERSISTENCE_FAILED otherwise); alarm documents carry a revision so an older snapshot never
overwrites a newer one; the journal sequence continues after the highest stored seq on restart.
Read-only supervision: nothing here writes to a PLC.
"""
from __future__ import annotations

import logging
import math
import threading
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Literal, Protocol

from bson import ObjectId
from pydantic import BaseModel, ConfigDict, Field, model_validator
from pymongo import DESCENDING
from pymongo.errors import DuplicateKeyError, PyMongoError

from .alarm_outbox import AlarmOutbox
from .plc import GOOD, UNCERTAIN

log = logging.getLogger("scada_engine.alarms")

Key = tuple[str, str]   # (ownerId, projectId)

ANALOG_TYPES = ("HIHI", "HI", "LO", "LOLO")
DIGITAL_TYPES = ("DIGITAL_TRUE", "DIGITAL_FALSE")
RULE_TYPES = (*ANALOG_TYPES, *DIGITAL_TYPES, "WIRE_BREAK", "COMM_LOSS")
SEVERITIES = ("CRITICAL", "HIGH", "MEDIUM", "LOW")
SEVERITY_RANK = {s: i for i, s in enumerate(SEVERITIES)}
ACTIVE_UNACK, ACTIVE_ACK, CLEARED_UNACK, CLEARED = "ACTIVE_UNACK", "ACTIVE_ACK", "CLEARED_UNACK", "CLEARED"
OPEN_STATES = (ACTIVE_UNACK, ACTIVE_ACK, CLEARED_UNACK)
UNACKED_STATES = (ACTIVE_UNACK, CLEARED_UNACK)
EVENT_TYPES = ("RAISED", "ACKNOWLEDGED", "CLEARED")
WIRE_REASONS = ("wire_break", "out_of_range")
MAX_RULES_PER_PROJECT = 2000
RULES_TTL_SECONDS = 30.0
CHANGE_BUFFER = 1000
SEED_RETRY_SECONDS = 5.0

# Roles (SpaceIoT Core role names). Single-user mode opens everything, as in Core.
RULE_MANAGER_ROLES = frozenset({"engineer", "admin", "super_admin"})
ACK_ROLES = frozenset({"operator", "engineer", "admin", "super_admin"})

TAG_ID_PATTERN = r"^modbus:[0-9a-f]{24}:(di|do|ai):\d{1,5}$"
OBJECT_ID_PATTERN = r"^[0-9a-f]{24}$"


def _iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# ─── Rule models ─────────────────────────────────────────────────────────────

class AlarmRuleIn(BaseModel):
    """Create body (POST) and the merged result of a PATCH."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    type: Literal["HIHI", "HI", "LO", "LOLO", "DIGITAL_TRUE", "DIGITAL_FALSE", "WIRE_BREAK", "COMM_LOSS"]
    tagId: str | None = Field(default=None, pattern=TAG_ID_PATTERN)
    deviceId: str | None = Field(default=None, pattern=OBJECT_ID_PATTERN, description="COMM_LOSS only")
    threshold: float | None = Field(default=None, description="HIHI / HI / LO / LOLO, in engineering units")
    deadband: float = Field(default=0, ge=0, description="Clear hysteresis for analog rules, in engineering units")
    delaySeconds: float = Field(default=0, ge=0, le=3600, description="On-delay before raising")
    severity: Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"] = "MEDIUM"
    enabled: bool = True
    message: str = Field(min_length=1, max_length=200)
    ruleKey: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.:-]{1,64}$",
                                description="Optional stable key, unique per project (used by templates)")

    @model_validator(mode="after")
    def _shape(self) -> "AlarmRuleIn":
        if self.threshold is not None and not math.isfinite(self.threshold):
            raise ValueError("threshold must be a finite number")
        if not math.isfinite(self.deadband) or not math.isfinite(self.delaySeconds):
            raise ValueError("deadband and delaySeconds must be finite")
        if self.type in ANALOG_TYPES:
            if self.threshold is None:
                raise ValueError(f"{self.type} needs a threshold")
        else:
            if self.threshold is not None:
                raise ValueError(f"{self.type} takes no threshold")
            if self.deadband:
                raise ValueError("deadband applies to HIHI / HI / LO / LOLO rules only")
        if self.type == "COMM_LOSS":
            if not self.deviceId and not self.tagId:
                raise ValueError("COMM_LOSS needs deviceId (or a tagId of that PLC)")
        else:
            if not self.tagId:
                raise ValueError(f"{self.type} needs a tagId")
            if self.deviceId:
                raise ValueError("deviceId is for COMM_LOSS rules only (other rules derive it from tagId)")
        return self


class AlarmRulePatch(BaseModel):
    """PATCH body: any subset of the rule fields."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    type: Literal["HIHI", "HI", "LO", "LOLO", "DIGITAL_TRUE", "DIGITAL_FALSE", "WIRE_BREAK", "COMM_LOSS"] | None = None
    tagId: str | None = Field(default=None, pattern=TAG_ID_PATTERN)
    deviceId: str | None = Field(default=None, pattern=OBJECT_ID_PATTERN)
    threshold: float | None = None
    deadband: float | None = Field(default=None, ge=0)
    delaySeconds: float | None = Field(default=None, ge=0, le=3600)
    severity: Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"] | None = None
    enabled: bool | None = None
    message: str | None = Field(default=None, min_length=1, max_length=200)
    ruleKey: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.:-]{1,64}$")


RULE_FIELDS = tuple(AlarmRuleIn.model_fields)


class RuleProblem(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


def resolve_rule_target(rule: AlarmRuleIn, tags: dict[str, dict[str, Any]], devices: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Check the rule against the project's tags / devices. Returns {tagId, deviceId} to store."""
    if rule.type == "COMM_LOSS":
        device_id = rule.deviceId
        if rule.tagId:
            tag = tags.get(rule.tagId)
            if tag is None:
                raise RuleProblem("TAG_NOT_FOUND", "PLC tag not found in this project")
            if device_id and device_id != str(tag["deviceId"]):
                raise RuleProblem("INVALID_RULE", "tagId belongs to another PLC than deviceId")
            device_id = str(tag["deviceId"])
        if device_id not in devices:
            raise RuleProblem("DEVICE_NOT_FOUND", "PLC device not found in this project")
        return {"tagId": None, "deviceId": device_id}
    tag = tags.get(rule.tagId or "")
    if tag is None:
        raise RuleProblem("TAG_NOT_FOUND", "PLC tag not found in this project")
    area = tag["area"]
    if rule.type in ANALOG_TYPES and area != "ai":
        raise RuleProblem("INVALID_RULE", f"{rule.type} needs an analog (ai) tag")
    if rule.type in DIGITAL_TYPES and area not in ("di", "do"):
        raise RuleProblem("INVALID_RULE", f"{rule.type} needs a digital (di / do) tag")
    if rule.type == "WIRE_BREAK" and area != "ai":
        raise RuleProblem("INVALID_RULE", "WIRE_BREAK needs an analog (ai) tag with 4-20 mA diagnostics")
    return {"tagId": rule.tagId, "deviceId": str(tag["deviceId"])}


# ─── Storage ─────────────────────────────────────────────────────────────────

class AlarmRepository(Protocol):
    def list_rules(self, owner: ObjectId, project: ObjectId) -> list[dict[str, Any]]: ...
    def get_rule(self, owner: ObjectId, project: ObjectId, rule_id: ObjectId) -> dict[str, Any] | None: ...
    def find_rule_by_key(self, owner: ObjectId, project: ObjectId, rule_key: str) -> dict[str, Any] | None: ...
    def count_rules(self, owner: ObjectId, project: ObjectId) -> int: ...
    def insert_rule(self, doc: dict[str, Any]) -> None: ...
    def update_rule(self, owner: ObjectId, project: ObjectId, rule_id: ObjectId, fields: dict[str, Any]) -> None: ...
    def delete_rule(self, owner: ObjectId, project: ObjectId, rule_id: ObjectId) -> bool: ...
    def open_alarms(self, owner: ObjectId, project: ObjectId) -> list[dict[str, Any]]: ...
    def save_alarm(self, doc: dict[str, Any]) -> None: ...
    def insert_event(self, doc: dict[str, Any]) -> None: ...
    def list_events(self, owner: ObjectId, project: ObjectId, query: dict[str, Any], limit: int, offset: int) -> tuple[list[dict[str, Any]], int]: ...
    def comm_loss_keys(self) -> list[tuple[str, str]]: ...
    def max_event_seq(self) -> int: ...


def _newer(doc: dict[str, Any]) -> int:
    return int(doc.get("rev") or 0)


class MongoAlarmRepository:
    """scada_alarm_rules / scada_alarms / scada_alarm_events through the engine's OwnedDatabase."""

    def __init__(self, db_getter: Callable[[], Any]):
        self._db_getter = db_getter

    def _c(self, name: str):
        return self._db_getter().scada(name)

    def list_rules(self, owner, project):
        return list(self._c("scada_alarm_rules").find({"owner": owner, "projectId": project})
                    .sort([("createdAt", 1), ("_id", 1)]).limit(MAX_RULES_PER_PROJECT))

    def get_rule(self, owner, project, rule_id):
        return self._c("scada_alarm_rules").find_one({"owner": owner, "projectId": project, "_id": rule_id})

    def find_rule_by_key(self, owner, project, rule_key):
        return self._c("scada_alarm_rules").find_one({"owner": owner, "projectId": project, "ruleKey": rule_key})

    def count_rules(self, owner, project):
        return self._c("scada_alarm_rules").count_documents({"owner": owner, "projectId": project})

    def insert_rule(self, doc):
        self._c("scada_alarm_rules").insert_one(doc)

    def update_rule(self, owner, project, rule_id, fields):
        self._c("scada_alarm_rules").update_one({"owner": owner, "projectId": project, "_id": rule_id}, {"$set": fields})

    def delete_rule(self, owner, project, rule_id):
        return self._c("scada_alarm_rules").delete_one({"owner": owner, "projectId": project, "_id": rule_id}).deleted_count > 0

    def open_alarms(self, owner, project):
        return list(self._c("scada_alarms").find({"owner": owner, "projectId": project, "state": {"$in": list(OPEN_STATES)}}))

    def save_alarm(self, doc):
        """Store a snapshot unless a newer revision is already stored (retries arrive in any order)."""
        flt = {"_id": doc["_id"], "owner": doc["owner"], "projectId": doc["projectId"],
               "$or": [{"rev": {"$lt": _newer(doc)}}, {"rev": {"$exists": False}}]}
        try:
            self._c("scada_alarms").replace_one(flt, doc, upsert=True)
        except DuplicateKeyError:
            pass   # the stored revision is newer: keep it

    def insert_event(self, doc):
        self._c("scada_alarm_events").insert_one(doc)

    def list_events(self, owner, project, query, limit, offset):
        q = {"owner": owner, "projectId": project, **query}
        coll = self._c("scada_alarm_events")
        docs = list(coll.find(q).sort([("ts", DESCENDING), ("seq", DESCENDING)]).skip(offset).limit(limit))
        return docs, coll.count_documents(q)

    def comm_loss_keys(self):
        cur = self._c("scada_alarm_rules").find({"type": "COMM_LOSS", "enabled": {"$ne": False}}, {"owner": 1, "projectId": 1})
        return sorted({(str(d["owner"]), str(d["projectId"])) for d in cur.limit(100000)})

    def max_event_seq(self):
        doc = self._c("scada_alarm_events").find_one({}, {"seq": 1}, sort=[("seq", DESCENDING)])
        return int(doc["seq"]) if doc and doc.get("seq") is not None else 0


class MemoryAlarmRepository:
    """In-memory repository for unit tests (same contract as MongoAlarmRepository)."""

    def __init__(self) -> None:
        self.rules: dict[ObjectId, dict[str, Any]] = {}
        self.alarms: dict[ObjectId, dict[str, Any]] = {}
        self.events: list[dict[str, Any]] = []
        self.fail_writes = False

    def _mine(self, doc, owner, project):
        return doc["owner"] == owner and doc["projectId"] == project

    def _check(self):
        if self.fail_writes:
            raise PyMongoError("simulated outage")

    def list_rules(self, owner, project):
        return [dict(r) for r in self.rules.values() if self._mine(r, owner, project)]

    def get_rule(self, owner, project, rule_id):
        r = self.rules.get(rule_id)
        return dict(r) if r and self._mine(r, owner, project) else None

    def find_rule_by_key(self, owner, project, rule_key):
        return next((dict(r) for r in self.rules.values() if self._mine(r, owner, project) and r.get("ruleKey") == rule_key), None)

    def count_rules(self, owner, project):
        return len(self.list_rules(owner, project))

    def insert_rule(self, doc):
        self._check()
        self.rules[doc["_id"]] = dict(doc)

    def update_rule(self, owner, project, rule_id, fields):
        self._check()
        if rule_id in self.rules and self._mine(self.rules[rule_id], owner, project):
            self.rules[rule_id].update(fields)

    def delete_rule(self, owner, project, rule_id):
        self._check()
        if rule_id in self.rules and self._mine(self.rules[rule_id], owner, project):
            del self.rules[rule_id]
            return True
        return False

    def open_alarms(self, owner, project):
        return [dict(a) for a in self.alarms.values() if self._mine(a, owner, project) and a["state"] in OPEN_STATES]

    def save_alarm(self, doc):
        self._check()
        cur = self.alarms.get(doc["_id"])
        if cur is None or "rev" not in cur or _newer(cur) < _newer(doc):
            self.alarms[doc["_id"]] = dict(doc)

    def insert_event(self, doc):
        self._check()
        if any(e["_id"] == doc["_id"] for e in self.events):
            raise DuplicateKeyError("duplicate event _id")
        self.events.append(dict(doc))

    def list_events(self, owner, project, query, limit, offset):
        def match(e, k, v):
            return e.get(k) in v["$in"] if isinstance(v, dict) and "$in" in v else e.get(k) == v
        rows = [e for e in self.events if self._mine(e, owner, project) and all(match(e, k, v) for k, v in query.items())]
        rows.sort(key=lambda e: (e["ts"], e["seq"]), reverse=True)
        return [dict(e) for e in rows[offset:offset + limit]], len(rows)

    def comm_loss_keys(self):
        return sorted({(str(r["owner"]), str(r["projectId"])) for r in self.rules.values()
                       if r["type"] == "COMM_LOSS" and r.get("enabled", True) is not False})

    def max_event_seq(self):
        self._check()
        return max((int(e["seq"]) for e in self.events), default=0)


# ─── Output shapes ───────────────────────────────────────────────────────────

def rule_out(doc: dict[str, Any], aliases: dict[str, str] | None = None) -> dict[str, Any]:
    tag = doc.get("tagId")
    return {"id": str(doc["_id"]), "projectId": str(doc["projectId"]), "ruleKey": doc.get("ruleKey"),
            "type": doc["type"], "tagId": tag, "alias": (aliases or {}).get(tag) if tag else None,
            "deviceId": doc.get("deviceId"), "threshold": doc.get("threshold"), "deadband": doc.get("deadband", 0),
            "delaySeconds": doc.get("delaySeconds", 0), "severity": doc["severity"], "enabled": bool(doc.get("enabled", True)),
            "message": doc["message"], "createdAt": _iso(doc.get("createdAt")), "updatedAt": _iso(doc.get("updatedAt"))}


def alarm_out(doc: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(doc["_id"]), "projectId": str(doc["projectId"]), "ruleId": str(doc["ruleId"]),
            "ruleKey": doc.get("ruleKey"), "type": doc["type"], "severity": doc["severity"], "state": doc["state"],
            "message": doc["message"], "tagId": doc.get("tagId"), "alias": doc.get("alias"), "deviceId": doc.get("deviceId"),
            "value": doc.get("value"), "engineeringUnit": doc.get("engineeringUnit"), "qualityReason": doc.get("qualityReason"),
            "threshold": doc.get("threshold"), "simulation": bool(doc.get("simulation")),
            "raisedAt": _iso(doc.get("raisedAt")), "clearedAt": _iso(doc.get("clearedAt")), "ackedAt": _iso(doc.get("ackedAt")),
            "ackedBy": doc.get("ackedBy"), "ackNote": doc.get("ackNote"), "raiseCount": doc.get("raiseCount", 1),
            "updatedAt": _iso(doc.get("updatedAt"))}


def event_out(doc: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(doc["_id"]), "projectId": str(doc["projectId"]), "alarmId": str(doc["alarmId"]),
            "ruleId": str(doc["ruleId"]), "event": doc["event"], "state": doc["state"], "ts": _iso(doc["ts"]),
            "type": doc["type"], "severity": doc["severity"], "message": doc["message"], "tagId": doc.get("tagId"),
            "alias": doc.get("alias"), "deviceId": doc.get("deviceId"), "value": doc.get("value"),
            "user": doc.get("user"), "note": doc.get("note"), "reason": doc.get("reason"), "simulation": bool(doc.get("simulation"))}


def sort_alarms(alarms: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Unacknowledged first, then severity, then newest raise."""
    newest_first = sorted(alarms, key=lambda a: a.get("raisedAt") or "", reverse=True)
    return sorted(newest_first, key=lambda a: (0 if a["state"] in UNACKED_STATES else 1, SEVERITY_RANK.get(a["severity"], 9)))


def alarm_counts(alarms: Iterable[dict[str, Any]]) -> dict[str, Any]:
    by = {s: 0 for s in SEVERITIES}
    unacked = {s: 0 for s in SEVERITIES}
    total = un = 0
    for a in alarms:
        if a["state"] not in OPEN_STATES:
            continue
        total += 1
        by[a["severity"]] = by.get(a["severity"], 0) + 1
        if a["state"] in UNACKED_STATES:
            un += 1
            unacked[a["severity"]] = unacked.get(a["severity"], 0) + 1
    return {"total": total, "unacked": un, "bySeverity": by, "unackedBySeverity": unacked}


# ─── Engine ──────────────────────────────────────────────────────────────────

class AlarmError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


class AlarmEngine:
    """Per-project rule cache, open alarm instances, delay timers and a change feed for the stream.

    Locking (Batch 2, P1-3): the RLock guards memory only. Rules and open alarms are loaded from
    MongoDB before the lock is taken; routine writes go to the outbox (alarm_outbox.py); an
    acknowledgement is written outside the lock and applied only once stored. So seq(),
    changes_since() and active() (called from the WebSocket loop) never wait on MongoDB I/O."""

    def __init__(self, repo: AlarmRepository, clock: Callable[[], datetime] | None = None, outbox: AlarmOutbox | None = None):
        self.repo = repo
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.outbox = outbox or AlarmOutbox(repo)
        self._lock = threading.RLock()
        self._rules: dict[Key, tuple[float, list[dict[str, Any]]]] = {}
        self._open: dict[Key, dict[str, dict[str, Any]]] = {}      # ruleId -> alarm doc
        self._pending: dict[tuple[Key, str], datetime] = {}         # delaySeconds timers
        self._changes: dict[Key, deque[tuple[int, str, dict[str, Any]]]] = {}
        self._acking: set[Any] = set()                              # alarm _ids with an acknowledgement being stored
        self._seq = 0              # journal sequence (scada_alarm_events.seq), seeded from MongoDB (P2-7)
        self._feed = 0             # change-feed position for stream clients (memory only)
        self.seq_seeded = False
        self._seed_retry_at = 0.0
        self.ack_failures = 0
        self.evaluated = 0

    # ── helpers ──────────────────────────────────────────────────────────────
    @staticmethod
    def _oids(key: Key) -> tuple[ObjectId, ObjectId]:
        return ObjectId(key[0]), ObjectId(key[1])

    @property
    def write_failures(self) -> int:
        """Failed alarm writes: background attempts plus refused acknowledgements."""
        return self.outbox.failures + self.ack_failures

    def _flush_inline(self) -> None:
        """Standalone engine (no background writer started, e.g. unit tests or tools): write now, outside the lock."""
        if not self.outbox.background:
            self.outbox.flush()

    def seed_sequence(self) -> bool:
        """P2-7: continue the journal sequence after the highest stored seq (not from 0 after a restart).
        Returns True once seeded; retried by the background writer while MongoDB is down."""
        if self.seq_seeded:
            return True
        if time.monotonic() < self._seed_retry_at:
            return False
        try:
            stored = int(self.repo.max_event_seq() or 0)
        except Exception as e:   # MongoDB down (or not configured): never fatal, retried every SEED_RETRY_SECONDS
            if self._seed_retry_at == 0.0:
                log.warning("alarm journal sequence not seeded yet (%s); retrying every %.0f s", type(e).__name__, SEED_RETRY_SECONDS)
            self._seed_retry_at = time.monotonic() + SEED_RETRY_SECONDS
            return False
        with self._lock:
            used = self._seq   # events created before seeding (MongoDB down at start-up) move after the stored ones
            if used:
                self.outbox.renumber_events(stored)
            self._seq = stored + used
            self.seq_seeded = True
        log.info("alarm journal sequence continues after %d", stored)
        return True

    def rules(self, key: Key) -> list[dict[str, Any]]:
        with self._lock:
            hit = self._rules.get(key)
            if hit and time.monotonic() - hit[0] < RULES_TTL_SECONDS:
                return hit[1]
        docs = self.repo.list_rules(*self._oids(key))
        with self._lock:
            self._rules[key] = (time.monotonic(), docs)
        return docs

    def invalidate_rules(self, key: Key, rule_id: str | None = None) -> None:
        with self._lock:
            self._rules.pop(key, None)
            if rule_id:
                self._pending.pop((key, rule_id), None)

    def _ensure_loaded(self, key: Key) -> None:
        """Load the project's open alarms once (MongoDB read OUTSIDE the lock)."""
        with self._lock:
            if key in self._open:
                return
        loaded = {str(a["ruleId"]): a for a in self.repo.open_alarms(*self._oids(key))}
        with self._lock:
            self._open.setdefault(key, loaded)

    def _open_for(self, key: Key) -> dict[str, dict[str, Any]]:
        """Under the lock, after _ensure_loaded()."""
        return self._open.setdefault(key, {})

    def _event_doc(self, alarm: dict[str, Any], event: str, now: datetime, *, user: dict[str, Any] | None = None,
                   note: str | None = None, reason: str | None = None) -> dict[str, Any]:
        self._seq += 1   # journal order
        return {"_id": ObjectId(), "owner": alarm["owner"], "projectId": alarm["projectId"], "alarmId": alarm["_id"],
                "ruleId": alarm["ruleId"], "event": event, "state": alarm["state"], "ts": now, "seq": self._seq,
                "type": alarm["type"], "severity": alarm["severity"], "message": alarm["message"], "tagId": alarm.get("tagId"),
                "alias": alarm.get("alias"), "deviceId": alarm.get("deviceId"), "value": alarm.get("value"),
                "user": user, "note": note, "reason": reason, "simulation": bool(alarm.get("simulation"))}

    def _publish(self, key: Key, event: str, alarm: dict[str, Any]) -> None:
        self._feed += 1
        self._changes.setdefault(key, deque(maxlen=CHANGE_BUFFER)).append((self._feed, event, alarm_out(alarm)))

    def _event(self, key: Key, alarm: dict[str, Any], event: str, now: datetime, *, user: dict[str, Any] | None = None,
               note: str | None = None, reason: str | None = None) -> None:
        """Under the lock: a routine state change. Memory and stream now; MongoDB through the outbox."""
        alarm["rev"] = int(alarm.get("rev") or 0) + 1
        doc = self._event_doc(alarm, event, now, user=user, note=note, reason=reason)
        self.outbox.put_alarm(dict(alarm))
        self.outbox.put_event(doc)
        self._publish(key, event, alarm)

    # ── reading ──────────────────────────────────────────────────────────────
    def active(self, key: Key) -> list[dict[str, Any]]:
        self._ensure_loaded(key)
        with self._lock:
            return sort_alarms(alarm_out(a) for a in self._open_for(key).values())

    def seq(self) -> int:
        """Change-feed position (pass it back to changes_since)."""
        with self._lock:
            return self._feed

    def journal_seq(self) -> int:
        with self._lock:
            return self._seq

    def changes_since(self, key: Key, seq: int) -> tuple[int, list[tuple[str, dict[str, Any]]]]:
        with self._lock:
            buf = self._changes.get(key)
            if not buf:
                return max(seq, 0), []
            out = [(ev, a) for s, ev, a in buf if s > seq]
            return buf[-1][0], out

    # ── evaluation ───────────────────────────────────────────────────────────
    def evaluate(self, key: Key, entries: list[dict[str, Any]]) -> None:
        """LiveRuntime listener: called after every applied batch with the evaluated tag entries."""
        if not entries:
            return
        rules = [r for r in self.rules(key) if r.get("enabled", True)]
        if not rules:
            return
        self._ensure_loaded(key)
        by_tag = {e["tagId"]: e for e in entries}
        by_device: dict[str, list[dict[str, Any]]] = {}
        for e in entries:
            by_device.setdefault(e["deviceId"], []).append(e)
        now = self.clock()
        with self._lock:
            opened = self._open_for(key)
            for rule in rules:
                rid = str(rule["_id"])
                if rule["type"] == "COMM_LOSS":
                    dev_entries = by_device.get(rule.get("deviceId") or "")
                    if not dev_entries:
                        continue
                    lost = [e for e in dev_entries if e.get("qualityReason") == "comm_error"]
                    cond: bool | None = bool(lost)
                    entry = (lost or dev_entries)[0]
                else:
                    entry = by_tag.get(rule.get("tagId") or "")
                    if entry is None:
                        continue
                    inst = opened.get(rid)
                    in_alarm = bool(inst and inst["state"] in (ACTIVE_UNACK, ACTIVE_ACK))
                    cond = condition(rule, entry, in_alarm)
                self.evaluated += 1
                self._step(key, rule, cond, entry, now, opened)
        self._flush_inline()

    def _step(self, key: Key, rule: dict[str, Any], cond: bool | None, entry: dict[str, Any], now: datetime,
              opened: dict[str, dict[str, Any]]) -> None:
        rid = str(rule["_id"])
        inst = opened.get(rid)
        in_alarm = bool(inst and inst["state"] in (ACTIVE_UNACK, ACTIVE_ACK))
        if cond is None:
            # P2-2: unknown condition (BAD / STALE value): the alarm holds its state, but a pending
            # on-delay restarts, so the fault must hold continuously on good data before it raises.
            self._pending.pop((key, rid), None)
            return
        if cond and not in_alarm:
            delay = float(rule.get("delaySeconds") or 0)
            if delay > 0:
                since = self._pending.setdefault((key, rid), now)
                if now - since < timedelta(seconds=delay):
                    return
            self._pending.pop((key, rid), None)
            self._raise(key, rule, entry, now, opened, reason=entry.get("raiseReason"))
        elif not cond:
            self._pending.pop((key, rid), None)
            if in_alarm:
                self._clear(key, inst, now, opened)

    def _raise(self, key: Key, rule: dict[str, Any], entry: dict[str, Any], now: datetime, opened: dict[str, dict[str, Any]],
               reason: str | None = None) -> None:
        rid = str(rule["_id"])
        inst = opened.get(rid)
        value = None if rule["type"] == "COMM_LOSS" else entry.get("value")
        fields = {"state": ACTIVE_UNACK, "raisedAt": now, "clearedAt": None, "ackedAt": None, "ackedBy": None, "ackNote": None,
                  "value": value, "qualityReason": entry.get("qualityReason"), "simulation": bool(entry.get("simulation")),
                  "severity": rule["severity"], "message": rule["message"], "threshold": rule.get("threshold"), "updatedAt": now}
        if inst is not None:   # CLEARED_UNACK whose condition came back: same alarm, raised again
            inst.update(fields)
            inst["raiseCount"] = int(inst.get("raiseCount", 1)) + 1
        else:
            inst = {"_id": ObjectId(), "owner": ObjectId(key[0]), "projectId": ObjectId(key[1]), "ruleId": rule["_id"],
                    "ruleKey": rule.get("ruleKey"), "type": rule["type"],
                    "tagId": rule.get("tagId"), "alias": entry.get("alias") if rule.get("tagId") else None,
                    "deviceId": rule.get("deviceId") or entry.get("deviceId"),
                    "engineeringUnit": entry.get("engineeringUnit") if rule.get("tagId") else None,
                    "raiseCount": 1, "rev": 0, **fields}
            opened[rid] = inst
        self._event(key, inst, "RAISED", now, reason=reason)

    def _clear(self, key: Key, inst: dict[str, Any], now: datetime, opened: dict[str, dict[str, Any]], reason: str | None = None) -> None:
        inst["state"] = CLEARED if inst["state"] == ACTIVE_ACK or reason else CLEARED_UNACK
        inst["clearedAt"], inst["updatedAt"] = now, now
        if inst["state"] == CLEARED:
            opened.pop(str(inst["ruleId"]), None)
        self._event(key, inst, "CLEARED", now, reason=reason)

    # ── periodic sweep (no incoming data) ────────────────────────────────────
    def comm_loss_devices(self, key: Key) -> set[str]:
        """Device ids watched by this project's enabled COMM_LOSS rules."""
        return {str(r.get("deviceId")) for r in self.rules(key)
                if r["type"] == "COMM_LOSS" and r.get("enabled", True) and r.get("deviceId")}

    def raise_silent(self, key: Key, silent: dict[str, str], now: datetime | None = None) -> int:
        """Raise COMM_LOSS for devices that delivered nothing for too long. `silent` maps a device id
        to the journal reason (gateway_silent: data stopped; no_data: never received since the engine
        started watching). Only raises (delaySeconds honoured); fresh data clears through evaluate().
        Returns the number of alarms raised."""
        if not silent:
            return 0
        rules = [r for r in self.rules(key) if r["type"] == "COMM_LOSS" and r.get("enabled", True)
                 and str(r.get("deviceId")) in silent]
        if not rules:
            return 0
        self._ensure_loaded(key)
        now = now or self.clock()
        raised = 0
        with self._lock:
            opened = self._open_for(key)
            for rule in rules:
                dev = str(rule["deviceId"])
                entry = {"tagId": None, "deviceId": dev, "value": None, "quality": "STALE", "qualityReason": "stale",
                         "simulation": False, "raiseReason": silent[dev]}
                before = self._feed
                self._step(key, rule, True, entry, now, opened)
                raised += 1 if self._feed != before else 0
        self._flush_inline()
        return raised

    # ── operator actions (stored before they count, P1-6) ─────────────────────
    def acknowledge(self, key: Key, alarm_id: str, user: dict[str, Any], note: str | None = None) -> dict[str, Any]:
        """Acknowledge one alarm. The acknowledgement is written to MongoDB (outside the lock) and only
        then applied; if MongoDB refuses it, AlarmError 503 ALARM_PERSISTENCE_FAILED and nothing changes."""
        self._ensure_loaded(key)
        now = self.clock()
        with self._lock:
            opened = self._open_for(key)
            inst = next((a for a in opened.values() if str(a["_id"]) == alarm_id), None)
            if inst is None:
                raise AlarmError(404, "ALARM_NOT_FOUND", "Alarm not found or already cleared")
            if inst["state"] not in UNACKED_STATES:
                raise AlarmError(409, "ALARM_ALREADY_ACKED", "This alarm is already acknowledged")
            if inst["_id"] in self._acking:
                raise AlarmError(409, "ACK_IN_PROGRESS", "This alarm is being acknowledged by someone else")
            plan = self._plan_ack(inst, user, note, now)
            self._acking.add(inst["_id"])
        try:
            self._store_ack(plan)
        except PyMongoError as e:
            with self._lock:
                self._acking.discard(inst["_id"])
            self.ack_failures += 1
            log.warning("acknowledgement not stored (%s): alarm stays unacknowledged", type(e).__name__)
            raise AlarmError(503, "ALARM_PERSISTENCE_FAILED",
                             "The acknowledgement could not be stored (MongoDB unavailable): the alarm is still unacknowledged. Try again.")
        with self._lock:
            self._acking.discard(inst["_id"])
            out = self._commit_ack(key, inst, plan, user, note, now)
        self._flush_inline()
        return out

    def acknowledge_all(self, key: Key, user: dict[str, Any], note: str | None = None) -> list[dict[str, Any]]:
        """Acknowledge every unacknowledged alarm of the project, each stored before it counts. If MongoDB
        fails part way, the ones stored so far stay acknowledged and AlarmError 503 reports the rest."""
        self._ensure_loaded(key)
        now = self.clock()
        with self._lock:
            opened = self._open_for(key)
            targets = [a for a in opened.values() if a["state"] in UNACKED_STATES and a["_id"] not in self._acking]
            plans = [(inst, self._plan_ack(inst, user, note, now)) for inst in targets]
            self._acking.update(inst["_id"] for inst in targets)
        stored: list[tuple[dict[str, Any], dict[str, Any]]] = []
        failed: Exception | None = None
        for inst, plan in plans:
            try:
                self._store_ack(plan)
            except PyMongoError as e:
                failed = e
                break
            stored.append((inst, plan))
        with self._lock:
            self._acking.difference_update(inst["_id"] for inst in targets)
            done = [self._commit_ack(key, inst, plan, user, note, now) for inst, plan in stored]
        self._flush_inline()
        if failed is not None:
            self.ack_failures += 1
            log.warning("acknowledge all stopped (%s): %d of %d stored", type(failed).__name__, len(done), len(plans))
            raise AlarmError(503, "ALARM_PERSISTENCE_FAILED",
                             f"MongoDB is unavailable: {len(done)} of {len(plans)} alarm(s) were acknowledged and stored; "
                             f"the other {len(plans) - len(done)} are still unacknowledged. Try again.")
        return done

    def _plan_ack(self, inst: dict[str, Any], user: dict[str, Any], note: str | None, now: datetime) -> dict[str, Any]:
        """Under the lock: the acknowledged copy of `inst` and its journal event (nothing applied yet)."""
        acked = dict(inst)
        acked["state"] = ACTIVE_ACK if inst["state"] == ACTIVE_UNACK else CLEARED
        acked["ackedAt"], acked["ackedBy"], acked["ackNote"], acked["updatedAt"] = now, user, note, now
        acked["rev"] = int(inst.get("rev") or 0) + 1
        return {"base_rev": int(inst.get("rev") or 0), "raisedAt": inst.get("raisedAt"), "alarm": acked,
                "event": self._event_doc(acked, "ACKNOWLEDGED", now, user=user, note=note)}

    def _store_ack(self, plan: dict[str, Any]) -> None:
        """Outside the lock. Raises PyMongoError when MongoDB refuses."""
        self.repo.save_alarm(dict(plan["alarm"]))
        try:
            self.repo.insert_event(plan["event"])
        except DuplicateKeyError:
            pass

    def _commit_ack(self, key: Key, inst: dict[str, Any], plan: dict[str, Any], user: dict[str, Any], note: str | None,
                    now: datetime) -> dict[str, Any]:
        """Under the lock, after the acknowledgement was stored."""
        opened = self._open_for(key)
        acked = plan["alarm"]
        if int(inst.get("rev") or 0) == plan["base_rev"]:   # unchanged while it was being stored
            for f in ("state", "ackedAt", "ackedBy", "ackNote", "updatedAt", "rev"):
                inst[f] = acked[f]
        else:
            # The alarm changed meanwhile (e.g. it cleared). Acknowledge the same occurrence in its current
            # state; a re-raise (new occurrence) stays unacknowledged. The newest state is then stored.
            if inst["state"] in UNACKED_STATES and inst.get("raisedAt") == plan["raisedAt"]:
                inst["state"] = ACTIVE_ACK if inst["state"] == ACTIVE_UNACK else CLEARED
                inst["ackedAt"], inst["ackedBy"], inst["ackNote"], inst["updatedAt"] = now, user, note, now
            inst["rev"] = max(int(inst.get("rev") or 0), acked["rev"]) + 1
            self.outbox.put_alarm(dict(inst))
        if inst["state"] == CLEARED and opened.get(str(inst["ruleId"])) is inst:
            opened.pop(str(inst["ruleId"]), None)
        self._publish(key, "ACKNOWLEDGED", inst)
        return alarm_out(inst)

    def retire_rule(self, key: Key, rule_id: str, reason: str) -> None:
        """A rule was disabled or deleted: its open alarm (if any) is cleared and archived."""
        self._ensure_loaded(key)
        now = self.clock()
        with self._lock:
            self._pending.pop((key, rule_id), None)
            opened = self._open_for(key)
            inst = opened.get(rule_id)
            if inst is not None:
                self._clear(key, inst, now, opened, reason=reason)
        self._flush_inline()

    def stats(self) -> dict[str, Any]:
        with self._lock:
            out = {"projects": len(self._open), "open": sum(len(v) for v in self._open.values()),
                   "evaluated": self.evaluated, "journalSeq": self._seq, "seqSeeded": self.seq_seeded}
        out.update(writeFailures=self.write_failures, ackFailures=self.ack_failures, outbox=self.outbox.stats())
        return out


def condition(rule: dict[str, Any], entry: dict[str, Any], in_alarm: bool) -> bool | None:
    """Is the rule's condition true for this tag entry? None = unknown (bad / stale data): hold state."""
    t = rule["type"]
    if t == "WIRE_BREAK":
        if entry.get("qualityReason") in WIRE_REASONS:
            return True
        return False if entry.get("quality") in (GOOD, UNCERTAIN) else None   # UNCERTAIN: the loop is alive
    if entry.get("quality") not in (GOOD, UNCERTAIN) or entry.get("value") is None:
        return None
    v = entry["value"]
    if t in DIGITAL_TYPES:
        if not isinstance(v, bool):
            return None
        return v is (t == "DIGITAL_TRUE")
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    th, db = float(rule["threshold"]), float(rule.get("deadband") or 0)
    if t in ("HIHI", "HI"):
        return v > th - db if in_alarm else v >= th
    return v < th + db if in_alarm else v <= th


# ─── Pump House template ─────────────────────────────────────────────────────

LOOPS = (("PH01.Sump.Level", "LT-101 sump level"), ("PH01.Discharge.Pressure", "PT-101 discharge pressure"),
         ("PH01.Header.Flow", "FT-101 header flow"), ("PH01.P01.MotorCurrent", "P-01 motor current"),
         ("PH01.P02.MotorCurrent", "P-02 motor current"), ("PH01.P03.MotorCurrent", "P-03 motor current"))

PUMP_HOUSE_RULES: tuple[dict[str, Any], ...] = (
    {"ruleKey": "ph01.sump.hihi", "alias": "PH01.Sump.Level", "type": "HIHI", "threshold": 4.6, "deadband": 0.05,
     "severity": "CRITICAL", "message": "Sump level HIHI: overflow risk (>= 4.6 m)"},
    {"ruleKey": "ph01.sump.hi", "alias": "PH01.Sump.Level", "type": "HI", "threshold": 4.3, "deadband": 0.05,
     "severity": "HIGH", "message": "Sump level HI (>= 4.3 m)"},
    {"ruleKey": "ph01.sump.lo", "alias": "PH01.Sump.Level", "type": "LO", "threshold": 1.6, "deadband": 0.05,
     "severity": "HIGH", "message": "Sump level LO (<= 1.6 m)"},
    {"ruleKey": "ph01.sump.lolo", "alias": "PH01.Sump.Level", "type": "LOLO", "threshold": 1.2, "deadband": 0.05,
     "severity": "CRITICAL", "message": "Sump level LOLO: pump dry-run risk (<= 1.2 m)"},
    *({"ruleKey": f"ph01.p0{n}.fault", "alias": f"PH01.P0{n}.Fault", "type": "DIGITAL_TRUE", "severity": "CRITICAL",
       "message": f"Pump P-0{n} fault / trip"} for n in (1, 2, 3)),
    {"ruleKey": "ph01.pressure.hi", "alias": "PH01.Discharge.Pressure", "type": "HI", "threshold": 6.0, "deadband": 0.2,
     "severity": "HIGH", "message": "Discharge header pressure HI (>= 6.0 bar)"},
    *({"ruleKey": f"ph01.loop.{alias.split('.', 1)[1].lower().replace('.', '_')}.wirebreak", "alias": alias, "type": "WIRE_BREAK",
       "severity": "HIGH", "message": f"{label} 4-20 mA loop: wire break / out of range"} for alias, label in LOOPS),
    {"ruleKey": "ph01.plc.commloss", "alias": "PH01.Sump.Level", "type": "COMM_LOSS", "severity": "CRITICAL",
     "message": "PH-01 PLC-1 communication lost"},
)
# Phase 3A: the VIDC lift irrigation pump house rules (vidc_template.py).
from .vidc_template import TEMPLATE_KEY as VIDC_TEMPLATE_KEY, VIDC_RULES  # noqa: E402

TEMPLATES = {"pump-house": PUMP_HOUSE_RULES, VIDC_TEMPLATE_KEY: VIDC_RULES}
