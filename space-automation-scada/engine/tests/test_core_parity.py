"""Parity with SpaceIoT Core's real TypeScript (read-only: nothing in backend/ is changed).

Runs backend/src/utils/tokens.ts and backend/src/models/modulePermissions.ts / User.ts through
ts-node and compares with the Python port. Skipped when Node or backend/node_modules is missing.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import pytest

from conftest import TEST_SECRET, make_token
from scada_engine.auth import AuthError, verify_access_token
from scada_engine.permissions import (ALL_PAGES, ALL_SUBPAGES, ROLE_DEFAULT_PAGES, SUBPAGE_DEFINITIONS, can_access_page,
                                     can_access_subpage, effective_subpages, requires_email_verification)

BACKEND = Path(__file__).resolve().parents[3] / "backend"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(not NODE or not (BACKEND / "node_modules" / "ts-node").is_dir(), reason="Node / backend deps not installed")


def run_node(script: str, payload: dict) -> dict:
    env = {**os.environ, "JWT_SECRET": TEST_SECRET, "TS_NODE_TRANSPILE_ONLY": "true", "PARITY_INPUT": json.dumps(payload)}
    out = subprocess.run([NODE, "-r", "ts-node/register", "-e", script], cwd=BACKEND, env=env,
                         capture_output=True, text=True, timeout=180)
    assert out.returncode == 0, out.stderr[-2000:]
    return json.loads(out.stdout.strip().splitlines()[-1])


ROLES = sorted(ROLE_DEFAULT_PAGES) + ["unknown_role", None]
PERMISSION_SETS = [None, [], ["dashboard"], ["dashboard", "scada"], ["scada"], ["reports", "oms"], ["dashboard", "admin"], [1, "scada"]]
CONTEXTS = [{"systemMode": "team", "adminAccessMode": "super"}, {"systemMode": "team", "adminAccessMode": "rbac"}, {"systemMode": "single", "adminAccessMode": "rbac"}]


def test_page_permissions_match_core():
    users = [{"role": r, "permissions": p} for r in ROLES for p in PERMISSION_SETS]
    cases = [{"user": u, "ctx": c, "page": pg} for u in users for c in CONTEXTS for pg in (*ALL_PAGES, "nope")]
    script = """
      const m = require('./src/models/modulePermissions.ts');
      const input = JSON.parse(process.env.PARITY_INPUT);
      const res = input.cases.map((k) => m.canAccessPage(k.user, k.page, k.ctx));
      console.log(JSON.stringify({ res, pages: m.ALL_PAGES, defaults: m.ROLE_DEFAULT_PAGES }));
    """
    out = run_node(script, {"cases": cases})
    assert tuple(out["pages"]) == ALL_PAGES
    assert {k: tuple(v) for k, v in out["defaults"].items()} == ROLE_DEFAULT_PAGES
    py = [can_access_page(k["user"], k["page"], k["ctx"]) for k in cases]
    diffs = [cases[i] for i, (a, b) in enumerate(zip(py, out["res"])) if a != b]
    assert not diffs, diffs[:5]
    assert len(cases) > 3000


def test_email_verification_rule_matches_core():
    dates = [None, "2025-01-01T00:00:00Z", "2026-04-07T20:53:14Z", "2026-04-07T20:53:15Z", "2026-06-01T00:00:00Z"]
    users = [{"authProvider": ap, "isEmailVerified": v, "roleAssignedBy": rb, "createdAt": d}
             for ap in ("local", "google", None) for v in (True, False, None) for rb in (None, "507f1f77bcf86cd799439011") for d in dates]
    script = """
      const { requiresEmailVerification } = require('./src/models/User.ts');
      const input = JSON.parse(process.env.PARITY_INPUT);
      console.log(JSON.stringify({ res: input.users.map((u) => requiresEmailVerification({ ...u, createdAt: u.createdAt ? new Date(u.createdAt) : undefined })) }));
    """
    out = run_node(script, {"users": users})
    def conv(u):
        d = u["createdAt"]
        return {**u, "createdAt": datetime.fromisoformat(d.replace("Z", "+00:00")) if d else None}
    py = [requires_email_verification(conv(u)) for u in users]
    assert py == out["res"]


def test_tokens_interoperate_with_core():
    uid = "507f1f77bcf86cd799439011"
    py_access = make_token(uid)
    py_refresh = make_token(uid, type_="refresh", aud="spaceiot:refresh")
    script = """
      const t = require('./src/utils/tokens.ts');
      const input = JSON.parse(process.env.PARITY_INPUT);
      const verdict = (tok) => { try { return t.verifyAccessToken(tok).userId; } catch (e) { return 'ERR:' + e.code; } };
      console.log(JSON.stringify({
        access: t.signAccessToken(input.uid), refresh: t.signRefreshToken(input.uid), totp: t.signTotpChallengeToken(input.uid),
        coreOnPyAccess: verdict(input.pyAccess), coreOnPyRefresh: verdict(input.pyRefresh),
      }));
    """
    out = run_node(script, {"uid": uid, "pyAccess": py_access, "pyRefresh": py_refresh})
    # Core accepts the engine's test tokens the same way, so the claim format is identical.
    assert out["coreOnPyAccess"] == uid
    assert out["coreOnPyRefresh"].startswith("ERR:")
    # The engine accepts Core's real access tokens and refuses its refresh / TOTP tokens.
    assert verify_access_token(out["access"], TEST_SECRET) == uid
    for kind in ("refresh", "totp"):
        with pytest.raises(AuthError) as e:
            verify_access_token(out[kind], TEST_SECRET)
        assert e.value.status == 401, kind


def test_collection_names_match_mongoose():
    script = """
      const p = require('mongoose').pluralize();
      const input = JSON.parse(process.env.PARITY_INPUT);
      console.log(JSON.stringify(Object.fromEntries(input.models.map((m) => [m, p(m)]))));
    """
    from scada_engine.db import CORE_READABLE_COLLECTIONS
    models = {"User": "users", "SystemConfig": "systemconfigs", "Project": "projects", "Plant": "plants", "Site": "sites",
              "Team": "teams", "NetworkDevice": "networkdevices", "ControllerTelemetry": "controllertelemetries",
              "ControllerCommand": "controllercommands", "Alarm": "alarms", "GroundSite": "groundsites",
              "GroundTelemetry": "groundtelemetries", "Device": "devices", "DeviceData": "devicedatas"}
    out = run_node(script, {"models": list(models)})
    assert out == models
    assert set(models.values()) == CORE_READABLE_COLLECTIONS
    for m in models:
        assert (BACKEND / "src" / "models" / f"{m}.ts").is_file(), m


def test_module_permissions_match_core():
    """canAccessSubpage / effectiveSubpages (Core's requireModule rule) over roles x pages x stored modules."""
    sub_sets = [None, [], ["scada.controllers"], ["scada.ground_monitoring"], ["scada.controllers", "reports.ground_monitoring"],
                ["nope.x", 3], list(ALL_SUBPAGES)]
    sub_sets.append(["scada.ground_monitoring", "scada.ground_calibration"])
    users = [{"role": r, "permissions": p, "subpagePermissions": s, "subpagePermissionsExplicit": e, "subpagePermissionsVersion": v}
             for r in ("admin", "engineer", "operator", "ews", None) for p in (None, ["dashboard", "scada"], ["reports"], ["scada", "reports"])
             for s in sub_sets for e in (True, False, None) for v in (None, 1, 2)]
    keys = [*ALL_SUBPAGES, "scada.nope", "scada"]
    cases = [{"user": u, "ctx": c, "key": k} for u in users for c in CONTEXTS for k in keys]
    script = """
      const m = require('./src/models/modulePermissions.ts');
      const input = JSON.parse(process.env.PARITY_INPUT);
      const res = input.cases.map((k) => m.canAccessSubpage(k.user, k.key, k.ctx));
      const eff = input.users.map((u) => m.effectiveSubpages(u));
      console.log(JSON.stringify({ res, eff, defs: m.SUBPAGE_DEFINITIONS }));
    """
    out = run_node(script, {"cases": cases, "users": users})
    assert {k: tuple(v) for k, v in out["defs"].items()} == SUBPAGE_DEFINITIONS
    assert [effective_subpages(u) for u in users] == out["eff"]
    py = [can_access_subpage(k["user"], k["key"], k["ctx"]) for k in cases]
    diffs = [cases[i] for i, (a, b) in enumerate(zip(py, out["res"])) if a != b]
    assert not diffs, diffs[:5]
    assert len(cases) > 10000
