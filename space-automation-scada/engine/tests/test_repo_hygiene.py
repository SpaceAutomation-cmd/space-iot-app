"""Acceptance criterion 8: .venv/, __pycache__/ and .env are git-ignored; .env.example is not."""
from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]   # space-automation-scada/
GIT = shutil.which("git")
pytestmark = pytest.mark.skipif(not GIT, reason="git not installed")


def ignored(rel: str) -> bool:
    return subprocess.run([GIT, "check-ignore", "-q", "--no-index", rel], cwd=ROOT).returncode == 0


@pytest.mark.parametrize("rel", ["engine/.venv/pyvenv.cfg", ".venv/x", "engine/scada_engine/__pycache__/api.cpython-313.pyc",
                                 "engine/tests/__pycache__/x.pyc", "engine/.env", ".env", "desktop/.env.local",
                                 "engine/.pytest_cache/README.md",
                                 "web/node_modules/react/index.js", "web/dist/index.html", "web/.env", "web/.env.local",
                                 "web/.env.production",
                                 "desktop/.venv/pyvenv.cfg", "desktop/__pycache__/x.pyc", "desktop/scada_gateway/__pycache__/poller.cpython-313.pyc",
                                 "desktop/.env", "desktop/.env.production", "desktop/gateway.json"])
def test_ignored(rel):
    assert ignored(rel), rel


@pytest.mark.parametrize("rel", ["engine/.env.example", "engine/scada_engine/api.py", "contracts/tags/tag-binding.schema.json",
                                 "web/.env.example", "web/package.json", "web/package-lock.json", "web/src/App.tsx",
                                 "desktop/.env.example", "desktop/pyproject.toml", "desktop/scada_gateway/poller.py",
                                 "desktop/tests/test_gateway_e2e.py", "desktop/README.md"])
def test_not_ignored(rel):
    assert not ignored(rel), rel


# Naming rule (README.md): the forbidden brand names may appear only inside the README's rule block.
# Built from pieces so this file itself never contains them.
_FORBIDDEN = re.compile("|".join(("wa" + "arta", "wi" + "dyut")), re.IGNORECASE)
_SKIP_DIRS = {".venv", "__pycache__", ".pytest_cache", "node_modules", ".git"}


def test_no_forbidden_brand_names():
    hits = []
    for path in ROOT.rglob("*"):
        if not path.is_file() or _SKIP_DIRS & set(path.relative_to(ROOT).parts):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        if path == ROOT / "README.md":
            text = re.sub(r"<!-- naming-rule:start -->.*?<!-- naming-rule:end -->", "", text, flags=re.DOTALL)
        hits += [f"{path.relative_to(ROOT)}:{i}" for i, line in enumerate(text.splitlines(), 1) if _FORBIDDEN.search(line)]
    assert not hits, hits
