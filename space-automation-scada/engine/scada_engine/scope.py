"""Tenant / owner / project isolation, aligned with SpaceIoT Core's real data model.

Core has no organization model (audit section 3): data belongs to a USER (`owner`), and teams are
not a data boundary. So the engine's tenant key is the Core user id, named `owner` in every scada_*
document. Contracts expose it as `organizationId` (= Core owner user id) until Core gains a real
organization model; that mapping is marked pending in contracts/api/API_CONTRACTS.md.

Rules (each mirrors Core; nothing here grants more than Core does):
  * scada_* documents: every query carries {owner: <user>} and, below a project, {projectId}.
    Another owner's project or binding is indistinguishable from a missing one (404).
  * Controllers: owner-only, exactly like Core's loadOwnedController (no admin bypass), plus the
    module `scada.controllers` (Core's requireModule on /api/controllers).
  * Ground Monitoring sites: Core's canAccessGroundSite: admin / super_admin see all, others need
    owner or allowedUsers; plus the module `scada.ground_monitoring`.
  * A controller channel must exist on that controller: Core's effectiveIo (stored controller.io when
    valid, else the single model's 4 DI / 4 DO / 2 AI / 2 AO).
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

from bson import ObjectId

from .auth import CurrentUser
from .db import OwnedDatabase


class NotFound(Exception):
    """Missing, or not visible to this user (deliberately the same answer)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


class Forbidden(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


# Core controllerProtocol IO_LIMITS / DEFAULT_IO (single model 'io-4di4do-2ai2ao').
IO_LIMITS = {"di": 16, "do": 16, "ai": 8, "ao": 2}
DEFAULT_IO = {"di": 4, "do": 4, "ai": 2, "ao": 2}
GROUND_ALL_SITES_ROLES = ("super_admin", "admin")


def normalize_io(raw: Any) -> dict[str, int] | None:
    """Core normalizeIoCounts: integers within the limits and at least one channel, else None."""
    if not isinstance(raw, Mapping):
        return None
    out: dict[str, int] = {}
    for k, limit in IO_LIMITS.items():
        v = raw.get(k)
        if isinstance(v, bool) or not isinstance(v, int) or v < 0 or v > limit:
            return None
        out[k] = v
    return out if sum(out.values()) >= 1 else None


def effective_io(controller: Mapping[str, Any] | None) -> dict[str, int]:
    return normalize_io((controller or {}).get("io")) or dict(DEFAULT_IO)


def channel_exists(io: Mapping[str, int], channel: str) -> bool:
    kind, num = channel[:2].lower(), channel[2:]
    return kind in io and num.isdigit() and 1 <= int(num) <= io[kind]


@dataclass(frozen=True)
class TenantScope:
    user: CurrentUser

    @property
    def owner(self) -> ObjectId:
        return ObjectId(self.user.id)

    def owner_filter(self, **extra: Any) -> dict[str, Any]:
        return {"owner": self.owner, **extra}

    def project_filter(self, project_id: ObjectId, **extra: Any) -> dict[str, Any]:
        return {"owner": self.owner, "projectId": project_id, **extra}

    # ── scada_* ──────────────────────────────────────────────────────────────
    def load_project(self, db: OwnedDatabase, project_id: str) -> dict[str, Any]:
        if not (isinstance(project_id, str) and len(project_id) == 24 and ObjectId.is_valid(project_id)):
            raise NotFound("PROJECT_NOT_FOUND", "Project not found")
        doc = db.scada("scada_projects").find_one(self.owner_filter(_id=ObjectId(project_id)))
        if doc is None:
            raise NotFound("PROJECT_NOT_FOUND", "Project not found")
        return doc

    # ── Core devices (read-only) ─────────────────────────────────────────────
    def resolve_controller(self, db: OwnedDatabase, controller_id: str) -> dict[str, Any]:
        if not self.user.can_access_module("scada.controllers"):
            raise Forbidden("MODULE_FORBIDDEN", "You do not have access to 4G Controllers")
        doc = db.core("networkdevices").find_one(
            {"controller.controllerId": controller_id, "owner": self.owner},
            {"_id": 1, "name": 1, "controller.controllerId": 1, "controller.io": 1, "controller.model": 1},
        )
        if doc is None:
            raise NotFound("DEVICE_NOT_FOUND", "Controller not found")
        return doc

    def resolve_ground_site(self, db: OwnedDatabase, site_topic: str) -> dict[str, Any]:
        if not self.user.can_access_module("scada.ground_monitoring"):
            raise Forbidden("MODULE_FORBIDDEN", "You do not have access to Ground Monitoring")
        query: dict[str, Any] = {"siteTopic": site_topic}
        if self.user.role not in GROUND_ALL_SITES_ROLES:
            query["$or"] = [{"owner": self.owner}, {"allowedUsers": self.owner}]
        doc = db.core("groundsites").find_one(query, {"_id": 1, "siteTopic": 1, "displayName": 1})
        if doc is None:
            raise NotFound("DEVICE_NOT_FOUND", "Ground Monitoring site not found")
        return doc
