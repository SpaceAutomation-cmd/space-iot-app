"""Phase 3B: rotating file logs, --check-config, and the Windows deployment scripts."""
from __future__ import annotations

import logging
import os
import shutil
import subprocess
from logging.handlers import RotatingFileHandler
from pathlib import Path

import httpx
import pytest

from scada_gateway import preflight
from scada_gateway.__main__ import main
from scada_gateway.logsetup import LogSettings, configure_logging, log_settings_from_env

DESKTOP = Path(__file__).resolve().parents[1]
WINDOWS = DESKTOP / "deploy" / "windows"
SCRIPTS = ["run-gateway.ps1", "install-gateway-service.ps1", "uninstall-gateway-service.ps1",
           "gateway-status.ps1", "gateway-common.ps1"]
TOKEN = "sgw_phase3b-test-token-0123456789abcdefXYZ"
PID = "65f0c0ffee0000000000abcd"


@pytest.fixture
def gw_env():
    """No SCADA_* variables from the developer's shell; removes any the code under test loads."""
    before = {k: v for k, v in os.environ.items() if k.startswith("SCADA_")}
    for k in before:
        del os.environ[k]
    yield os.environ
    for k in [k for k in os.environ if k.startswith("SCADA_")]:
        del os.environ[k]
    os.environ.update(before)


@pytest.fixture
def restore_logging():
    root = logging.getLogger()
    handlers, level = list(root.handlers), root.level
    yield
    for h in list(root.handlers):
        if h not in handlers:
            root.removeHandler(h)
            h.close()
    root.setLevel(level)


# ── rotating file logs ──

def test_log_settings_defaults_and_env():
    assert log_settings_from_env({}) == LogSettings(file="", max_mb=10, backups=5)
    s = log_settings_from_env({"SCADA_GATEWAY_LOG_FILE": " C:/logs/gw.log ", "SCADA_GATEWAY_LOG_MAX_MB": "25",
                               "SCADA_GATEWAY_LOG_BACKUPS": "30"})
    assert (s.file, s.max_mb, s.backups, s.max_bytes) == ("C:/logs/gw.log", 25, 30, 25 * 1024 * 1024)
    assert log_settings_from_env({"SCADA_GATEWAY_LOG_MAX_MB": "1", "SCADA_GATEWAY_LOG_BACKUPS": "1"}).max_mb == 1


@pytest.mark.parametrize("name,value", [("SCADA_GATEWAY_LOG_MAX_MB", "0"), ("SCADA_GATEWAY_LOG_MAX_MB", "101"),
                                        ("SCADA_GATEWAY_LOG_MAX_MB", "ten"), ("SCADA_GATEWAY_LOG_BACKUPS", "0"),
                                        ("SCADA_GATEWAY_LOG_BACKUPS", "31"), ("SCADA_GATEWAY_LOG_BACKUPS", "2.5")])
def test_log_settings_out_of_range(name, value):
    with pytest.raises(ValueError, match=name):
        log_settings_from_env({name: value})


def test_rotating_file_handler_parameters(tmp_path, restore_logging):
    path = tmp_path / "nested" / "logs" / "gateway.log"
    handler = configure_logging("INFO", LogSettings(file=str(path), max_mb=3, backups=7), secrets=[TOKEN])
    assert isinstance(handler, RotatingFileHandler)
    assert handler.maxBytes == 3 * 1024 * 1024 and handler.backupCount == 7
    assert path.parent.is_dir()
    logging.getLogger("scada_gateway.test").info("pushing with %s", TOKEN)
    handler.flush()
    text = path.read_text(encoding="utf-8")
    assert "pushing with ***" in text and TOKEN not in text


def test_configure_logging_is_idempotent_and_console_only_without_file(tmp_path, restore_logging):
    root = logging.getLogger()
    configure_logging("INFO", LogSettings(file=str(tmp_path / "a.log")))
    assert configure_logging("DEBUG", LogSettings()) is None
    owned = [h for h in root.handlers if getattr(h, "_spaceiot_gateway_handler", False)]
    assert len(owned) == 1 and not isinstance(owned[0], RotatingFileHandler)
    assert root.level == logging.DEBUG


def test_log_file_rotates(tmp_path, restore_logging):
    path = tmp_path / "gw.log"
    handler = configure_logging("INFO", LogSettings(file=str(path), max_mb=1, backups=2))
    handler.maxBytes = 2000   # shrink for the test: same handler, same rotation logic
    log = logging.getLogger("scada_gateway.rotation")
    for i in range(200):
        log.info("poll cycle %04d %s", i, "x" * 40)
    handler.flush()
    assert (tmp_path / "gw.log.1").is_file() and (tmp_path / "gw.log.2").is_file()
    assert not (tmp_path / "gw.log.3").exists()


# ── --check-config ──

def _write_env(tmp_path: Path, **values: str) -> str:
    path = tmp_path / "gateway.env"
    path.write_text("".join(f"{k}={v}\n" for k, v in values.items()), encoding="utf-8")
    return str(path)


def test_check_config_passes_without_engine(gw_env, tmp_path, capsys):
    env_file = _write_env(tmp_path, SCADA_ENGINE_URL="https://scada-engine.example.invalid",
                          SCADA_PROJECT_ID=PID, SCADA_GATEWAY_TOKEN=f'"{TOKEN}"',
                          SCADA_GATEWAY_LOG_FILE=str(tmp_path / "logs" / "gw.log"))
    assert main(["--env-file", env_file, "--check-config", "--no-engine-check"]) == 0
    out = capsys.readouterr()
    assert "RESULT: OK" in out.out and "[FAIL]" not in out.out
    assert "value not shown" in out.out
    assert TOKEN not in out.out + out.err


def test_check_config_fails_on_missing_fields(gw_env, tmp_path, capsys):
    env_file = _write_env(tmp_path, SCADA_GATEWAY_LOG_MAX_MB="500")
    assert main(["--env-file", env_file, "--check-config", "--no-engine-check"]) == 1
    out = capsys.readouterr().out
    assert "RESULT: FAIL" in out
    for name in ("SCADA_ENGINE_URL", "SCADA_GATEWAY_TOKEN", "SCADA_PROJECT_ID", "SCADA_GATEWAY_LOG_MAX_MB"):
        assert f"[FAIL] {name}" in out or (name in out and "[FAIL]" in out), name


def test_check_config_refuses_jwt_without_printing_it(gw_env, tmp_path, capsys):
    jwt_like = "eyJhbGciOiJIUzI1NiJ9.eyJfaWQiOiJ1c2VyMTIzNDU2In0.c2lnbmF0dXJlLXRoYXQtaXMtbG9uZw"
    env_file = _write_env(tmp_path, SCADA_ENGINE_URL="http://127.0.0.1:8001", SCADA_PROJECT_ID=PID,
                          SCADA_GATEWAY_TOKEN=jwt_like)
    assert main(["--env-file", env_file, "--check-config", "--no-engine-check"]) == 1
    out = capsys.readouterr()
    assert "[FAIL] SCADA_GATEWAY_TOKEN" in out.out
    assert jwt_like not in out.out + out.err


def test_check_config_cli_flags_override_env(gw_env, tmp_path, capsys):
    env_file = _write_env(tmp_path, SCADA_GATEWAY_TOKEN=TOKEN)
    code = main(["--env-file", env_file, "--check-config", "--no-engine-check",
                 "--engine-url", "http://127.0.0.1:8001", "--project-id", PID])
    out = capsys.readouterr().out
    assert code == 0, out
    assert TOKEN not in out


def _engine_env() -> dict[str, str]:
    return {"SCADA_ENGINE_URL": "https://scada-engine.example.invalid", "SCADA_PROJECT_ID": PID,
            "SCADA_GATEWAY_TOKEN": TOKEN}


def _mock_http(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _by_name(checks: list[preflight.Check]) -> dict[str, preflight.Check]:
    return {c.name: c for c in checks}


def test_engine_check_health_ok_and_token_refused():
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req.url.path)
        if req.url.path == "/health":
            return httpx.Response(200, json={"status": "ok"})
        assert req.headers.get("authorization") == f"Bearer {TOKEN}"
        return httpx.Response(401, json={"detail": {"code": "GATEWAY_TOKEN_INVALID"}})

    checks = _by_name(preflight.run_checks(_engine_env(), http=_mock_http(handler)))
    assert checks["engine /health"].status == preflight.PASS
    assert checks["engine accepts the token"].status == preflight.FAIL
    assert "/health" in seen and any(p.endswith(f"/projects/{PID}/plcs") for p in seen)
    text, code = preflight.report(list(checks.values()), token=TOKEN)
    assert code == 1 and TOKEN not in text


def test_engine_check_health_503_is_a_warning():
    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/health":
            return httpx.Response(503, json={"status": "degraded"})
        return httpx.Response(200, json=[])

    checks = _by_name(preflight.run_checks(_engine_env(), http=_mock_http(handler)))
    assert checks["engine /health"].status == preflight.WARN


def test_engine_check_unreachable_fails():
    def handler(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=req)

    checks = _by_name(preflight.run_checks(_engine_env(), http=_mock_http(handler)))
    assert checks["engine /health"].status == preflight.FAIL
    assert "engine accepts the token" not in checks


def test_report_masks_token_even_if_a_check_echoed_it():
    text, code = preflight.report([preflight.Check(preflight.PASS, "x", f"token {TOKEN}")], token=TOKEN)
    assert code == 0 and TOKEN not in text and "***" in text


def test_main_rejects_bad_log_settings_with_exit_2(gw_env, tmp_path, capsys):
    env_file = _write_env(tmp_path, SCADA_ENGINE_URL="http://127.0.0.1:8001", SCADA_PROJECT_ID=PID,
                          SCADA_GATEWAY_TOKEN=TOKEN, SCADA_GATEWAY_LOG_BACKUPS="99")
    assert main(["--env-file", env_file, "--once"]) == 2
    err = capsys.readouterr().err
    assert "SCADA_GATEWAY_LOG_BACKUPS" in err and TOKEN not in err


# ── Windows deployment files ──

def test_windows_deploy_files_exist():
    for name in SCRIPTS + ["gateway.env.template", "README.md"]:
        assert (WINDOWS / name).is_file(), name


@pytest.mark.parametrize("name", SCRIPTS + ["gateway.env.template"])
def test_windows_files_are_ascii(name):
    (WINDOWS / name).read_bytes().decode("ascii")   # PowerShell 5.1 reads BOM-less files as ANSI


def test_template_has_no_token_and_documents_log_settings():
    text = (WINDOWS / "gateway.env.template").read_text(encoding="ascii")
    values = dict(line.split("=", 1) for line in text.splitlines() if "=" in line and not line.lstrip().startswith("#"))
    assert values["SCADA_GATEWAY_TOKEN"].strip() == ""
    for name in ("SCADA_ENGINE_URL", "SCADA_PROJECT_ID", "SCADA_GATEWAY_LOG_FILE", "SCADA_GATEWAY_LOG_MAX_MB",
                 "SCADA_GATEWAY_LOG_BACKUPS"):
        assert name in values
    assert "sgw_" not in "".join(values.values())


def test_install_script_contract():
    text = (WINDOWS / "install-gateway-service.ps1").read_text(encoding="ascii")
    for needle in ("SpaceAutomationScadaGateway", "-AtStartup", "-RestartCount 999", "New-TimeSpan -Minutes 1",
                   "ExecutionTimeLimit", "NssmPath", "SkipCheck", "--check-config"):
        assert needle in text or needle in (WINDOWS / "gateway-common.ps1").read_text(encoding="ascii"), needle
    assert "Purge" in (WINDOWS / "uninstall-gateway-service.ps1").read_text(encoding="ascii")


POWERSHELL = shutil.which("powershell") or shutil.which("pwsh")


@pytest.mark.skipif(POWERSHELL is None, reason="PowerShell not available")
@pytest.mark.parametrize("name", SCRIPTS)
def test_powershell_scripts_parse(name):
    path = str(WINDOWS / name).replace("'", "''")
    cmd = ("$e=$null; $t=$null; [void][System.Management.Automation.Language.Parser]::ParseFile("
           f"'{path}', [ref]$t, [ref]$e); if ($e.Count) {{ $e | ForEach-Object {{ $_.ToString() }}; exit 1 }}")
    r = subprocess.run([POWERSHELL, "-NoProfile", "-NonInteractive", "-Command", cmd],
                       capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stdout + r.stderr


def test_poller_stays_read_only():
    """Phase 3B adds no write path: only the four read function codes are mapped."""
    from scada_gateway.poller import ReadOnlyModbusClient  # noqa: F401  (import check)
    src = (DESKTOP / "scada_gateway" / "poller.py").read_text(encoding="utf-8")
    calls = {line.split('"')[1] for line in src.splitlines() if line.strip().startswith("ModbusTable.") and '"' in line}
    assert calls == {"read_coils", "read_discrete_inputs", "read_holding_registers", "read_input_registers"}

