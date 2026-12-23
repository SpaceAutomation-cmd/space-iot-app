"""MongoDB access with strict collection ownership.

The engine shares SpaceIoT's MongoDB but may only WRITE its own scada_* collections. Core
collections are reachable read-only, through an allow-list, and only via read methods.
Collection names are the real Mongoose names (verified from backend/src/models, see
docs/EXISTING_SYSTEM_AUDIT.md section 3).
"""
from __future__ import annotations

import logging
from typing import Any, Iterable, Mapping

from pymongo import ASCENDING, DESCENDING
from pymongo.collection import Collection
from pymongo.database import Database

SCADA_OWNED_COLLECTIONS: frozenset[str] = frozenset({
    "scada_projects",
    "scada_screens",
    "scada_tag_bindings",
    "scada_alarms",
    "scada_events",
    "scada_history",
    "scada_plc_devices",   # Phase 1A: standalone PLC registry (not Core's device registry)
    "scada_plc_tags",
    "scada_alarm_rules",   # Phase 2A: alarm rules
    "scada_alarm_events",  # Phase 2A: alarm journal (RAISED / ACKNOWLEDGED / CLEARED); scada_alarms holds instances
    "scada_gateways",      # Phase 2A hardening: per-gateway, project-bound credentials (token hash only)
    "scada_run_hours",     # Phase 2B: cumulative pump / motor run-hours and start counters per tag
})

# Core-owned collections the engine may READ. Anything else (refresh tokens live inside users,
# OTPs, provisioning tokens, Wi-Fi secrets...) is not reachable at all.
CORE_READABLE_COLLECTIONS: frozenset[str] = frozenset({
    "users",                   # identity / role / page permissions (secrets projected out)
    "systemconfigs",           # system mode + admin access mode (page-permission context)
    "projects", "plants", "sites",  # hierarchy (Project -> Plant -> Site)
    "teams",
    "networkdevices",          # 4G controllers live here (controller sub-document)
    "controllertelemetries",   # 4G controller telemetry history (TTL)
    "controllercommands",      # 4G controller command audit trail
    "alarms",                  # Core alarm engine output
    "groundsites", "groundtelemetries",  # Ground Monitoring (GLT500T)
    "devices", "devicedatas",  # ESP32 Wi-Fi devices + their data
})

# users fields the engine may ever see. Passwords, refresh tokens, 2FA secrets, reset tokens
# and similar are never requested.
USER_SAFE_FIELDS: tuple[str, ...] = (
    "name", "role", "isActive", "permissions", "subpagePermissions", "subpagePermissionsExplicit", "subpagePermissionsVersion",
    "authProvider", "isEmailVerified", "roleAssignedBy", "createdAt",
)

_WRITE_STAGES = ("$out", "$merge")
log = logging.getLogger("scada_engine.db")
DAY_SECONDS = 86400
# Batch 2 (P1-5) retention: (collection, TTL field, index name, partial filter). Archived alarms only:
# an open alarm (ACTIVE_UNACK, ACTIVE_ACK, CLEARED_UNACK) is never removed by TTL.
TTL_INDEXES = {
    "history": ("scada_history", "ts", "ttl_ts", None),
    "alarmEvents": ("scada_alarm_events", "ts", "ttl_ts", None),
    "archivedAlarms": ("scada_alarms", "clearedAt", "ttl_cleared_archived", {"state": "CLEARED"}),
}
DEFAULT_RETENTION_DAYS = {"history": 90, "alarmEvents": 365, "archivedAlarms": 365}


class CollectionOwnershipError(PermissionError):
    """A write to a Core collection, or access to a collection outside the allow-lists."""


class ReadOnlyCollection:
    """Read-only view of a Core collection: find / find_one / count / aggregate (no $out/$merge)."""

    def __init__(self, coll: Collection):
        self._coll = coll
        self.name = coll.name

    def find(self, *args: Any, **kwargs: Any):
        return self._coll.find(*args, **kwargs)

    def find_one(self, *args: Any, **kwargs: Any):
        return self._coll.find_one(*args, **kwargs)

    def count_documents(self, *args: Any, **kwargs: Any) -> int:
        return self._coll.count_documents(*args, **kwargs)

    def aggregate(self, pipeline: Iterable[Mapping[str, Any]], **kwargs: Any):
        stages = list(pipeline)
        for stage in stages:
            if any(k in stage for k in _WRITE_STAGES):
                raise CollectionOwnershipError(f"{self.name}: $out / $merge are not allowed on a Core collection")
        return self._coll.aggregate(stages, **kwargs)

    def __getattr__(self, item: str):
        raise CollectionOwnershipError(f"{self.name} is owned by SpaceIoT Core: '{item}' is not allowed (read-only)")


class OwnedDatabase:
    def __init__(self, db: Database):
        self._db = db

    @property
    def name(self) -> str:
        return self._db.name

    def scada(self, name: str) -> Collection:
        if name not in SCADA_OWNED_COLLECTIONS:
            raise CollectionOwnershipError(f"{name} is not a SCADA Engine collection")
        return self._db[name]

    def core(self, name: str) -> ReadOnlyCollection:
        if name not in CORE_READABLE_COLLECTIONS:
            raise CollectionOwnershipError(f"{name} is not readable by the SCADA Engine")
        return ReadOnlyCollection(self._db[name])

    def ping(self) -> bool:
        self._db.client.admin.command("ping")
        return True

    def ensure_indexes(self, retention_days: Mapping[str, int] | None = None) -> list[str]:
        """Create the engine's indexes (idempotent). Touches scada_* collections only. `retention_days`
        sets the TTL indexes (0 = no expiry: the TTL index is removed); default 90 / 365 / 365 days."""
        made = [
            self.scada("scada_projects").create_index([("owner", ASCENDING), ("updatedAt", DESCENDING)], name="owner_updated"),
            self.scada("scada_projects").create_index([("owner", ASCENDING), ("nameKey", ASCENDING)], name="owner_name_unique", unique=True),
            self.scada("scada_screens").create_index([("projectId", ASCENDING), ("order", ASCENDING)], name="project_order"),
            self.scada("scada_tag_bindings").create_index([("projectId", ASCENDING), ("tag", ASCENDING)], name="project_tag_unique", unique=True),
            self.scada("scada_tag_bindings").create_index([("owner", ASCENDING), ("deviceId", ASCENDING)], name="owner_device"),
            self.scada("scada_alarms").create_index([("projectId", ASCENDING), ("active", ASCENDING), ("raisedAt", DESCENDING)], name="project_active_raised"),
            self.scada("scada_events").create_index([("projectId", ASCENDING), ("ts", DESCENDING)], name="project_ts"),
            self.scada("scada_history").create_index([("owner", ASCENDING), ("projectId", ASCENDING), ("tagId", ASCENDING), ("ts", DESCENDING)], name="owner_project_tag_ts"),
            self.scada("scada_plc_devices").create_index([("owner", ASCENDING), ("projectId", ASCENDING), ("nameKey", ASCENDING)], name="owner_project_name_unique", unique=True),
            self.scada("scada_plc_devices").create_index([("projectId", ASCENDING), ("tagPrefix", ASCENDING)], name="project_prefix_unique", unique=True),
            self.scada("scada_plc_tags").create_index([("projectId", ASCENDING), ("tagId", ASCENDING)], name="project_tagid_unique", unique=True),
            self.scada("scada_plc_tags").create_index([("projectId", ASCENDING), ("alias", ASCENDING)], name="project_alias_unique", unique=True),
            self.scada("scada_plc_tags").create_index([("owner", ASCENDING), ("deviceId", ASCENDING), ("area", ASCENDING), ("address", ASCENDING)], name="owner_device_address"),
            # Phase 2A alarms
            self.scada("scada_alarm_rules").create_index([("owner", ASCENDING), ("projectId", ASCENDING), ("createdAt", ASCENDING)], name="owner_project_created"),
            self.scada("scada_alarm_rules").create_index([("projectId", ASCENDING), ("ruleKey", ASCENDING)], name="project_rulekey_unique", unique=True,
                                                         partialFilterExpression={"ruleKey": {"$type": "string"}}),
            self.scada("scada_alarms").create_index([("owner", ASCENDING), ("projectId", ASCENDING), ("state", ASCENDING), ("raisedAt", DESCENDING)], name="owner_project_state_raised"),
            self.scada("scada_alarm_events").create_index([("owner", ASCENDING), ("projectId", ASCENDING), ("ts", DESCENDING), ("seq", DESCENDING)], name="owner_project_ts"),
            # Phase 2A hardening: the periodic COMM_LOSS sweep finds projects with enabled COMM_LOSS rules
            self.scada("scada_alarm_rules").create_index([("type", ASCENDING), ("enabled", ASCENDING)], name="type_enabled"),
            # Phase 2A hardening: per-gateway credentials
            self.scada("scada_gateways").create_index([("owner", ASCENDING), ("projectId", ASCENDING), ("createdAt", ASCENDING)], name="owner_project_created"),
            self.scada("scada_gateways").create_index([("tokenHash", ASCENDING)], name="token_hash_unique", unique=True),
            # Batch 2: projects shared with a member (P1-7); journal sequence seeding at start-up (P2-7)
            self.scada("scada_projects").create_index([("members.userId", ASCENDING)], name="members_user"),
            self.scada("scada_alarm_events").create_index([("seq", DESCENDING)], name="seq_desc"),
            # Phase 2B: one run-hours record per tracked tag
            self.scada("scada_run_hours").create_index([("projectId", ASCENDING), ("tagId", ASCENDING)], name="project_tag_unique", unique=True),
        ]
        days = {**DEFAULT_RETENTION_DAYS, **(retention_days or {})}
        for kind, (coll, field, name, partial) in TTL_INDEXES.items():
            ttl = self._ttl_index(coll, field, name, int(days[kind]), partial)
            if ttl:
                made.append(ttl)
        return made

    def _ttl_index(self, coll: str, field: str, name: str, days: int, partial: dict[str, Any] | None) -> str | None:
        """Create / update / remove one TTL index so it matches `days`."""
        c = self.scada(coll)
        existing = c.index_information().get(name)
        if days <= 0:
            if existing:
                c.drop_index(name)
                log.info("%s: retention disabled, TTL index %s removed", coll, name)
            return None
        seconds = days * DAY_SECONDS
        if existing:
            same_shape = existing.get("key") == [(field, ASCENDING)] and existing.get("partialFilterExpression") == partial
            if same_shape and existing.get("expireAfterSeconds") == seconds:
                return name
            if same_shape:
                try:   # change the expiry in place, without rebuilding the index
                    self._db.command("collMod", coll, index={"name": name, "expireAfterSeconds": seconds})
                    return name
                except Exception:
                    pass
            c.drop_index(name)
        opts: dict[str, Any] = {"name": name, "expireAfterSeconds": seconds}
        if partial:
            opts["partialFilterExpression"] = partial
        return c.create_index([(field, ASCENDING)], **opts)


def database_name(uri: str, explicit: str | None) -> str:
    """The URI's default database (as Mongoose uses it), or the explicit override."""
    if explicit:
        return explicit
    from pymongo.uri_parser import parse_uri

    db = parse_uri(uri).get("database")
    if not db:
        raise ValueError("MONGODB_URI has no database name; set MONGODB_DATABASE")
    return db
