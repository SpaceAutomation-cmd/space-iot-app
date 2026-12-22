"""Port of SpaceIoT Core's page-permission rule (read-only use of Core data).

Source of truth (TypeScript, unchanged):
  backend/src/models/modulePermissions.ts  ALL_PAGES, ROLE_DEFAULT_PAGES, SUBPAGE_DEFINITIONS,
                                           ROLE_DEFAULT_SCADA_MODULES, ENGINEERING_DEFAULT_MODULES,
                                           SUBPAGE_CATALOGUE_VERSION, SUBPAGE_ADDED_IN,
                                           defaultSubpagesForRole, bypassesPermissions, effectivePages,
                                           effectiveSubpages, canAccessPage, canAccessSubpage
  backend/src/models/User.ts               requiresEmailVerification, EMAIL_VERIFICATION_REQUIRED_SINCE
  backend/src/models/SystemConfig.ts       mode ('single' | 'team'), adminAccessMode ('super' | 'rbac')

tests/test_core_parity.py runs the TypeScript functions and this module on the same users
and fails on any difference, so a change in Core is caught here.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping

ALL_PAGES: tuple[str, ...] = (
    "dashboard", "devices", "scada", "oms", "reports",
    "tickets", "documents", "billing_view", "admin", "super_admin", "console",
)

ROLE_DEFAULT_PAGES: dict[str, tuple[str, ...]] = {
    "super_admin": ("dashboard", "devices", "scada", "oms", "reports", "tickets", "documents", "billing_view", "admin", "super_admin", "console"),
    "admin": ("dashboard", "devices", "scada", "oms", "reports", "tickets", "documents", "billing_view", "admin", "console"),
    "ews": ("dashboard", "devices", "scada", "console"),
    "ows": ("dashboard", "devices", "scada", "oms", "console"),
    "wua": ("dashboard", "oms", "reports"),
    "survey": ("dashboard", "tickets"),
    "executive_mechanic": ("dashboard", "tickets"),
    "executive_electrical": ("dashboard", "tickets"),
    "executive_civil": ("dashboard", "tickets"),
    "supervisor": ("dashboard", "devices", "scada", "oms", "tickets", "console"),
    "quality_assurance": ("dashboard", "tickets", "oms", "reports"),
    "engineer": ("dashboard", "devices", "scada", "oms", "reports", "console"),
    "operator": ("dashboard", "reports"),
}

# Module keys per parent page, in catalogue order (effectiveSubpages walks every page).
SUBPAGE_DEFINITIONS: dict[str, tuple[str, ...]] = {
    "admin": ("admin.users", "admin.roles", "admin.teams", "admin.system", "admin.infrastructure", "admin.activity"),
    "scada": ("scada.controllers", "scada.hierarchy", "scada.provisioning", "scada.ground_monitoring", "scada.ground_calibration"),
    "reports": ("reports.controllers", "reports.ground_monitoring", "reports.pump", "reports.electrical", "reports.oms", "reports.rssi"),
    "devices": ("devices.lorawan", "devices.wifi", "devices.gsm", "devices.bluetooth", "devices.esp32"),
}
ALL_SUBPAGES: tuple[str, ...] = tuple(k for keys in SUBPAGE_DEFINITIONS.values() for k in keys)

FULL_SCADA_MODULES: tuple[str, ...] = SUBPAGE_DEFINITIONS["scada"]
VIEW_SCADA_MODULES: tuple[str, ...] = ("scada.controllers", "scada.ground_monitoring")
ROLE_DEFAULT_SCADA_MODULES: dict[str, tuple[str, ...]] = {
    "super_admin": FULL_SCADA_MODULES,
    "admin": FULL_SCADA_MODULES,
    "engineer": FULL_SCADA_MODULES,
    "operator": (*VIEW_SCADA_MODULES, "scada.ground_calibration"),
}
ENGINEERING_DEFAULT_MODULES: tuple[str, ...] = ("reports.ground_monitoring",)
ENGINEERING_DEFAULT_ROLES: tuple[str, ...] = ("super_admin", "admin", "engineer")

# A module added in catalogue version N follows the role default until the user's module list is
# saved at version N or later (users.subpagePermissionsVersion; missing = 1).
SUBPAGE_CATALOGUE_VERSION = 2
SUBPAGE_ADDED_IN: dict[str, int] = {"scada.ground_calibration": 2}

EMAIL_VERIFICATION_REQUIRED_SINCE = datetime(2026, 4, 7, 20, 53, 15, tzinfo=timezone.utc)

DEFAULT_CONTEXT = {"systemMode": "team", "adminAccessMode": "super"}


def bypasses_permissions(user: Mapping[str, Any], ctx: Mapping[str, Any]) -> bool:
    if ctx.get("systemMode") == "single":
        return True
    return user.get("role") in ("admin", "super_admin") and ctx.get("adminAccessMode") != "rbac"


def effective_pages(user: Mapping[str, Any]) -> list[str]:
    raw = user.get("permissions")
    stored = [p for p in raw if isinstance(p, str)] if isinstance(raw, list) else []
    defaults = list(ROLE_DEFAULT_PAGES.get(user.get("role") or "", ()))
    legacy_dashboard_only = len(stored) == 1 and stored[0] == "dashboard" and len(defaults) > 1
    return defaults if (len(stored) == 0 or legacy_dashboard_only) else stored


def can_access_page(user: Mapping[str, Any], page: str, ctx: Mapping[str, Any] | None = None) -> bool:
    ctx = ctx or DEFAULT_CONTEXT
    if bypasses_permissions(user, ctx):
        return True
    return page in ALL_PAGES and page in effective_pages(user)


def default_subpages_for_role(role: Any) -> list[str]:
    scada = ROLE_DEFAULT_SCADA_MODULES.get(role or "", VIEW_SCADA_MODULES) if isinstance(role, str) or role is None else VIEW_SCADA_MODULES
    engineering = role in ENGINEERING_DEFAULT_ROLES
    return [k for k in ALL_SUBPAGES
            if (k in scada if k.startswith("scada.") else engineering or k not in ENGINEERING_DEFAULT_MODULES)]


def effective_subpages(user: Mapping[str, Any]) -> list[str]:
    raw = user.get("subpagePermissions")
    stored = {k for k in raw if isinstance(k, str) and k in ALL_SUBPAGES} if isinstance(raw, list) else set()
    version = user.get("subpagePermissionsVersion")
    saved_at = version if isinstance(version, (int, float)) and not isinstance(version, bool) else 1

    def newer(k: str) -> bool:
        return SUBPAGE_ADDED_IN.get(k, 1) > saved_at

    role_default = set(default_subpages_for_role(user.get("role")))
    on = {k for k in ALL_SUBPAGES if newer(k) and k in role_default}
    if user.get("subpagePermissionsExplicit") is True:
        on |= {k for k in stored if not newer(k)}
    else:
        for keys in SUBPAGE_DEFINITIONS.values():
            known = [k for k in keys if not newer(k)]
            own = [k for k in known if k in stored]
            on.update(own if own else known)
    return [k for k in ALL_SUBPAGES if k in on]


def can_access_subpage(user: Mapping[str, Any], key: str, ctx: Mapping[str, Any] | None = None) -> bool:
    """Core's canAccessSubpage: the module's page must be on AND the module granted (requireModule)."""
    ctx = ctx or DEFAULT_CONTEXT
    if bypasses_permissions(user, ctx):
        return True
    if key not in ALL_SUBPAGES:
        return False
    if key.split(".")[0] not in effective_pages(user):
        return False
    return key in effective_subpages(user)


def _aware(d: Any) -> datetime | None:
    if not isinstance(d, datetime):
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)   # PyMongo returns naive UTC


def requires_email_verification(user: Mapping[str, Any]) -> bool:
    if user.get("authProvider") != "local":
        return False
    if user.get("isEmailVerified") is True:
        return False
    if user.get("roleAssignedBy"):
        return False
    created = _aware(user.get("createdAt"))
    if created is None or created < EMAIL_VERIFICATION_REQUIRED_SINCE:
        return False
    return True


def permission_context(doc: Mapping[str, Any] | None) -> dict[str, str]:
    """SystemConfig document -> context (Core defaults: team / super)."""
    doc = doc or {}
    mode = doc.get("mode") if doc.get("mode") in ("single", "team") else "team"
    admin = doc.get("adminAccessMode") if doc.get("adminAccessMode") in ("super", "rbac") else "super"
    return {"systemMode": mode, "adminAccessMode": admin}
