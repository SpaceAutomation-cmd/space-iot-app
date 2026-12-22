"""Per-gateway, project-bound credentials (Phase 2A hardening, P0-2 / P1-8).

A local SpaceIoT Modbus TCP gateway authenticates with its OWN token, created by an engineer for
ONE project (POST /projects/{id}/gateways). The token:
  * is shown once, at creation, and stored only as a SHA-256 hash (`tokenHash`);
  * opens only that project's ingest and profile routes (another project id: 403);
  * stops working the moment it is revoked (401 GATEWAY_REVOKED).

Token format: sgw_<gatewayId: 24 hex>_<43 url-safe characters (256 random bits)>. It has no dots,
so it can never be mistaken for a SpaceIoT access token (a JWT), and the gateway id inside it
lets the engine find the one record to compare against (constant-time) without scanning.

Collection scada_gateways (engine-owned):
  {_id = gatewayId, owner, projectId, name, tokenHash, revoked, revokedAt, revokedBy,
   createdAt, createdBy, lastSeenAt}
"""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Callable, Protocol

from bson import ObjectId
from pymongo import ASCENDING

TOKEN_PREFIX = "sgw_"
_TOKEN = re.compile(r"^sgw_([0-9a-f]{24})_([A-Za-z0-9_-]{43})$")
MAX_GATEWAYS_PER_PROJECT = 50
LAST_SEEN_WRITE_EVERY = timedelta(seconds=30)   # at most one lastSeenAt write per gateway per 30 s


def new_token(gateway_id: str) -> str:
    return f"{TOKEN_PREFIX}{gateway_id}_{secrets.token_urlsafe(32)}"


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def gateway_id_of(token: str) -> str | None:
    """The gateway id inside a gateway token, or None if the value is not a gateway token."""
    m = _TOKEN.match(token or "")
    return m.group(1) if m else None


def looks_like_gateway_token(token: str) -> bool:
    return (token or "").startswith(TOKEN_PREFIX)


class GatewayAuthError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


@dataclass(frozen=True)
class GatewayPrincipal:
    gateway_id: str
    owner: str        # 24 hex: the project owner (tenant)
    project_id: str   # 24 hex: the ONLY project this credential opens
    name: str


# ─── storage ─────────────────────────────────────────────────────────────────

class GatewayStore(Protocol):
    def insert(self, doc: dict[str, Any]) -> None: ...
    def get(self, gateway_id: ObjectId) -> dict[str, Any] | None: ...
    def list_for_project(self, owner: ObjectId, project: ObjectId) -> list[dict[str, Any]]: ...
    def count_for_project(self, owner: ObjectId, project: ObjectId) -> int: ...
    def revoke(self, owner: ObjectId, project: ObjectId, gateway_id: ObjectId, at: datetime, by: str) -> dict[str, Any] | None: ...
    def touch(self, gateway_id: ObjectId, at: datetime) -> None: ...


class MongoGatewayStore:
    COLLECTION = "scada_gateways"

    def __init__(self, db_getter: Callable[[], Any]):
        self._db_getter = db_getter

    def _c(self):
        return self._db_getter().scada(self.COLLECTION)

    def insert(self, doc):
        self._c().insert_one(doc)

    def get(self, gateway_id):
        return self._c().find_one({"_id": gateway_id})

    def list_for_project(self, owner, project):
        return list(self._c().find({"owner": owner, "projectId": project}, {"tokenHash": 0})
                    .sort([("createdAt", ASCENDING), ("_id", ASCENDING)]).limit(MAX_GATEWAYS_PER_PROJECT))

    def count_for_project(self, owner, project):
        return self._c().count_documents({"owner": owner, "projectId": project})

    def revoke(self, owner, project, gateway_id, at, by):
        q = {"_id": gateway_id, "owner": owner, "projectId": project}
        doc = self._c().find_one(q, {"tokenHash": 0})
        if doc is None:
            return None
        if not doc.get("revoked"):
            self._c().update_one(q, {"$set": {"revoked": True, "revokedAt": at, "revokedBy": by}})
            doc.update(revoked=True, revokedAt=at, revokedBy=by)
        return doc

    def touch(self, gateway_id, at):
        self._c().update_one({"_id": gateway_id}, {"$set": {"lastSeenAt": at}})


class MemoryGatewayStore:
    """In-memory store for unit tests (same contract as MongoGatewayStore)."""

    def __init__(self) -> None:
        self.docs: dict[ObjectId, dict[str, Any]] = {}

    def insert(self, doc):
        self.docs[doc["_id"]] = dict(doc)

    def get(self, gateway_id):
        d = self.docs.get(gateway_id)
        return dict(d) if d else None

    def list_for_project(self, owner, project):
        rows = [d for d in self.docs.values() if d["owner"] == owner and d["projectId"] == project]
        rows.sort(key=lambda d: (d["createdAt"], d["_id"]))
        return [{k: v for k, v in d.items() if k != "tokenHash"} for d in rows]

    def count_for_project(self, owner, project):
        return len(self.list_for_project(owner, project))

    def revoke(self, owner, project, gateway_id, at, by):
        d = self.docs.get(gateway_id)
        if d is None or d["owner"] != owner or d["projectId"] != project:
            return None
        if not d.get("revoked"):
            d.update(revoked=True, revokedAt=at, revokedBy=by)
        return {k: v for k, v in d.items() if k != "tokenHash"}

    def touch(self, gateway_id, at):
        if gateway_id in self.docs:
            self.docs[gateway_id]["lastSeenAt"] = at


# ─── service ─────────────────────────────────────────────────────────────────

def gateway_out(doc: dict[str, Any], iso: Callable[[datetime | None], str | None]) -> dict[str, Any]:
    """Public shape: metadata only, never the token or its hash."""
    return {"gatewayId": str(doc["_id"]), "projectId": str(doc["projectId"]), "name": doc["name"],
            "revoked": bool(doc.get("revoked")), "revokedAt": iso(doc.get("revokedAt")), "revokedBy": doc.get("revokedBy"),
            "createdAt": iso(doc.get("createdAt")), "createdBy": doc.get("createdBy"), "lastSeenAt": iso(doc.get("lastSeenAt"))}


class GatewayCredentials:
    def __init__(self, store: GatewayStore, clock: Callable[[], datetime]):
        self.store = store
        self.clock = clock
        self._lock = threading.Lock()
        self._last_touch: dict[ObjectId, datetime] = {}

    def create(self, owner: ObjectId, project: ObjectId, name: str, created_by: str) -> tuple[dict[str, Any], str]:
        """Returns (stored document without the hash, plaintext token). The token is never stored."""
        gid = ObjectId()
        token = new_token(str(gid))
        now = self.clock()
        doc = {"_id": gid, "owner": owner, "projectId": project, "name": name, "tokenHash": hash_token(token),
               "revoked": False, "revokedAt": None, "revokedBy": None, "createdAt": now, "createdBy": created_by, "lastSeenAt": None}
        self.store.insert(doc)
        return {k: v for k, v in doc.items() if k != "tokenHash"}, token

    def authenticate(self, token: str) -> GatewayPrincipal:
        """A gateway token -> its principal. 401 for an unknown, malformed or revoked token."""
        gid = gateway_id_of(token)
        if gid is None:
            raise GatewayAuthError(401, "INVALID_GATEWAY_TOKEN", "Invalid gateway token")
        doc = self.store.get(ObjectId(gid))
        # Compare even when the record is missing, so timing does not reveal which ids exist.
        stored = (doc or {}).get("tokenHash") or "0" * 64
        if not hmac.compare_digest(hash_token(token).encode(), str(stored).encode()) or doc is None:
            raise GatewayAuthError(401, "INVALID_GATEWAY_TOKEN", "Invalid gateway token")
        if doc.get("revoked"):
            raise GatewayAuthError(401, "GATEWAY_REVOKED", "This gateway token has been revoked")
        self._touch(doc["_id"])
        return GatewayPrincipal(gateway_id=gid, owner=str(doc["owner"]), project_id=str(doc["projectId"]), name=doc.get("name", ""))

    def _touch(self, gid: ObjectId) -> None:
        now = self.clock()
        with self._lock:
            last = self._last_touch.get(gid)
            if last is not None and now - last < LAST_SEEN_WRITE_EVERY:
                return
            self._last_touch[gid] = now
        try:
            self.store.touch(gid, now)
        except Exception:   # lastSeenAt is informational: it must never block ingestion
            pass
