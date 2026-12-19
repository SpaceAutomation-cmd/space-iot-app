"""Authentication: SpaceIoT access tokens only (no separate SCADA login).

Token format (backend/src/utils/tokens.ts, unchanged): HS256 signed with JWT_SECRET,
iss 'spaceiot-api', aud 'spaceiot:access', claims {_id: <user id>, type: 'access'}, exp, jti.
Refresh and TOTP-challenge tokens are refused. Pre-2026 "legacy" access tokens without
type/iss/aud are refused here too (Core still accepts them; they expire within the access TTL).

After the signature, the user is loaded read-only from `users` (secrets never projected), and the
same account checks as Core's auth middleware apply: missing -> 401 USER_NOT_FOUND, disabled ->
403 ACCOUNT_DISABLED, unverified self-registration -> 403 EMAIL_NOT_VERIFIED. Error codes match Core.
"""
from __future__ import annotations

import hmac
import re
from dataclasses import dataclass, field
from typing import Any

import jwt
from bson import ObjectId
from fastapi import Depends, Header, HTTPException, Request

from .db import USER_SAFE_FIELDS, OwnedDatabase
from .permissions import can_access_page, can_access_subpage, permission_context, requires_email_verification

ALGORITHM = "HS256"
ISSUER = "spaceiot-api"
ACCESS_AUDIENCE = "spaceiot:access"
_OBJECT_ID = re.compile(r"^[0-9a-f]{24}$")


class AuthError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def verify_access_token(token: str, secret: str) -> str:
    """Return the user id of a valid SpaceIoT access token, else raise AuthError (401)."""
    if not secret:
        raise AuthError(503, "AUTH_NOT_CONFIGURED", "SPACEIOT_JWT_SECRET is not set")
    try:
        payload = jwt.decode(
            token, secret, algorithms=[ALGORITHM], issuer=ISSUER, audience=ACCESS_AUDIENCE,
            options={"require": ["exp", "iss", "aud"]},
        )
    except jwt.ExpiredSignatureError:
        raise AuthError(401, "TOKEN_EXPIRED", "Your session has expired. Please login again.")
    except jwt.InvalidAudienceError:
        raise AuthError(401, "INVALID_TOKEN_TYPE", "This token cannot be used to access the API")
    except jwt.PyJWTError:
        raise AuthError(401, "INVALID_TOKEN", "Authentication token is invalid")
    if payload.get("type") != "access":
        raise AuthError(401, "INVALID_TOKEN_TYPE", "This token cannot be used to access the API")
    uid = payload.get("_id")
    if not isinstance(uid, str) or not _OBJECT_ID.match(uid):
        raise AuthError(401, "INVALID_TOKEN", "Token has no subject")
    return uid


@dataclass(frozen=True)
class CurrentUser:
    id: str
    role: str | None
    name: str | None
    doc: dict[str, Any] = field(repr=False)
    context: dict[str, str] = field(repr=False)

    def can_access_page(self, page: str) -> bool:
        return can_access_page(self.doc, page, self.context)

    def can_access_module(self, key: str) -> bool:
        return can_access_subpage(self.doc, key, self.context)


def load_user(db: OwnedDatabase, user_id: str) -> CurrentUser:
    doc = db.core("users").find_one({"_id": ObjectId(user_id)}, {f: 1 for f in USER_SAFE_FIELDS})
    if doc is None:
        raise AuthError(401, "USER_NOT_FOUND", "User account no longer exists")
    if doc.get("isActive") is False:
        raise AuthError(403, "ACCOUNT_DISABLED", "Your account has been disabled. Please contact the administrator.")
    if requires_email_verification(doc):
        raise AuthError(403, "EMAIL_NOT_VERIFIED", "Verify your email address before using the API.")
    ctx = permission_context(db.core("systemconfigs").find_one({}, {"mode": 1, "adminAccessMode": 1}))
    return CurrentUser(id=user_id, role=doc.get("role"), name=doc.get("name"), doc=doc, context=ctx)


def _http(err: AuthError) -> HTTPException:
    headers = {"WWW-Authenticate": "Bearer"} if err.status == 401 else None
    return HTTPException(status_code=err.status, detail={"code": err.code, "message": err.message}, headers=headers)


def get_db(request: Request) -> OwnedDatabase:
    return request.app.state.db


def current_user(request: Request, authorization: str | None = Header(default=None), db: OwnedDatabase = Depends(get_db)) -> CurrentUser:
    if not authorization or not authorization.startswith("Bearer "):
        raise _http(AuthError(401, "NO_TOKEN", "No authentication token provided"))
    try:
        uid = verify_access_token(authorization[len("Bearer "):].strip(), request.app.state.settings.SPACEIOT_JWT_SECRET)
        return load_user(db, uid)
    except AuthError as e:
        raise _http(e)


def require_page(page: str):
    """Same rule as Core's requirePage (403 PAGE_FORBIDDEN)."""
    def dep(user: CurrentUser = Depends(current_user)) -> CurrentUser:
        if not user.can_access_page(page):
            raise HTTPException(status_code=403, detail={"code": "PAGE_FORBIDDEN", "message": f"You do not have access to the {page} page"})
        return user
    return dep


def require_internal_token(request: Request, x_internal_token: str | None = Header(default=None, alias="X-Internal-Token")) -> None:
    """Service-to-service calls (SpaceIoT Core -> Engine). Constant-time comparison."""
    settings = request.app.state.settings
    if not settings.internal_auth_enabled:
        raise HTTPException(status_code=503, detail={"code": "INTERNAL_AUTH_NOT_CONFIGURED", "message": "SPACEIOT_INTERNAL_SERVICE_TOKEN is not set"})
    if not x_internal_token or not hmac.compare_digest(x_internal_token.encode(), settings.SPACEIOT_INTERNAL_SERVICE_TOKEN.encode()):
        raise HTTPException(status_code=401, detail={"code": "INVALID_INTERNAL_TOKEN", "message": "Invalid service token"})
