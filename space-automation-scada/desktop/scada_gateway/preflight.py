"""`python -m scada_gateway --check-config`: pre-flight check of a site PC's gateway configuration.

Checks, and prints one PASS / WARN / FAIL line each (exit 0 = no FAIL):
  - SCADA_ENGINE_URL set explicitly and http(s);
  - SCADA_GATEWAY_TOKEN set and a project-bound gateway token (sgw_...), not a user JWT;
  - SCADA_PROJECT_ID set (or offline mode with a local profile);
  - poll interval, timeouts and the other numbers (same rules as the running gateway);
  - SCADA_PLC_ADDRESS_MAP syntax, SCADA_GATEWAY_CONFIG file, log file settings;
  - unless --no-engine-check: GET {engine}/health (short timeout) and, with a project, that the
    engine accepts the token for that project (the PLC profile the gateway would load).

The token is NEVER printed, logged or put in a URL: lines only say whether it is set and of which kind.
Read-only: nothing here writes to a PLC or to the engine.
"""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping

import httpx

from .config import GATEWAY_TOKEN_PREFIX, GatewaySettings, looks_like_jwt
from .engine_client import EngineAuthError, EngineClient, EngineError
from .logsetup import log_settings_from_env
from .profile import ProfileError, load_config, parse_address_map

PASS, WARN, FAIL = "PASS", "WARN", "FAIL"


@dataclass
class Check:
    status: str
    name: str
    detail: str

    def line(self) -> str:
        return f"[{self.status}] {self.name}: {self.detail}"


def _settings_checks(env: Mapping[str, str], overrides: Callable[[GatewaySettings], None] | None) -> tuple[list[Check], GatewaySettings | None]:
    checks: list[Check] = []
    try:
        s = GatewaySettings.from_env(dict(env))
    except ValueError as e:   # a number that is not a number
        detail = str(e).split(":")[-1].strip() or "invalid number"
        return [Check(FAIL, "numeric settings", f"cannot read a number ({detail}): check SCADA_POLL_INTERVAL_MS and the *_S values")], None
    if overrides:
        overrides(s)

    url_set = bool((env.get("SCADA_ENGINE_URL") or "").strip())
    if not url_set:
        checks.append(Check(FAIL, "SCADA_ENGINE_URL", "not set: the SCADA Engine origin, e.g. https://scada-engine.example.com"))
    elif not s.engine_url.startswith(("http://", "https://")):
        checks.append(Check(FAIL, "SCADA_ENGINE_URL", "must start with http:// or https://"))
    else:
        note = "" if s.engine_url.startswith("https://") or _is_local(s.engine_url) else " (plain http to a remote host: use https)"
        checks.append(Check(WARN if note else PASS, "SCADA_ENGINE_URL", f"{s.engine_url}{note}"))

    if not s.token:
        checks.append(Check(FAIL, "SCADA_GATEWAY_TOKEN", "not set: create a project-bound gateway token "
                            "(POST /api/v1/scada/projects/{id}/gateways) and put it in the env file"))
    elif looks_like_jwt(s.token):
        checks.append(Check(FAIL, "SCADA_GATEWAY_TOKEN", "is a SpaceIoT user access token (JWT, expires in ~15 min): "
                            "use a project-bound gateway token (sgw_...)"))
    elif not s.token.startswith(GATEWAY_TOKEN_PREFIX):
        checks.append(Check(FAIL, "SCADA_GATEWAY_TOKEN", "is not a project-bound gateway token (sgw_...): production "
                            "engines refuse the shared development credential"))
    else:
        checks.append(Check(PASS, "SCADA_GATEWAY_TOKEN", "set (project-bound gateway token; value not shown)"))

    if s.project_id:
        checks.append(Check(PASS, "SCADA_PROJECT_ID", s.project_id))
    elif s.offline and s.config_path:
        checks.append(Check(WARN, "SCADA_PROJECT_ID", "not set: offline mode uses the local profile only"))
    else:
        checks.append(Check(FAIL, "SCADA_PROJECT_ID", "not set: the id of the SCADA project this gateway feeds"))

    # Ranges and the remaining rules of the running gateway (the token rules are reported above).
    probe = GatewaySettings(**{**s.__dict__, "token": "sgw_check-config-probe"})
    try:
        probe.validate()
        checks.append(Check(PASS, "poll / timeouts", f"poll every {s.poll_interval_ms} ms, Modbus timeout {s.modbus_timeout_s:g} s, "
                            f"reconnect {s.reconnect_min_s:g}..{s.reconnect_max_s:g} s, gateway id {s.gateway_id}"))
    except ValueError as e:
        checks.append(Check(FAIL, "poll / timeouts", str(e)))

    try:
        mapping = parse_address_map(s.plc_address_map)
        checks.append(Check(PASS, "SCADA_PLC_ADDRESS_MAP", f"{len(mapping)} entr{'y' if len(mapping) == 1 else 'ies'}" if mapping else "not set"))
    except ProfileError as e:
        checks.append(Check(FAIL, "SCADA_PLC_ADDRESS_MAP", str(e)))

    if s.config_path and not Path(s.config_path).is_file():
        # Only a fallback while online (it may be written later with --save-config); required offline.
        checks.append(Check(FAIL if s.offline else WARN, "SCADA_GATEWAY_CONFIG", f"{s.config_path} does not exist"))
    elif s.config_path:
        try:
            profile = load_config(s.config_path)
            checks.append(Check(PASS, "SCADA_GATEWAY_CONFIG", f"{s.config_path} ({len(profile.plcs)} PLC(s), {profile.tag_count} tag(s))"))
        except (ProfileError, ValueError, OSError) as e:
            checks.append(Check(FAIL, "SCADA_GATEWAY_CONFIG", f"{s.config_path} is not a valid gateway profile ({type(e).__name__})"))

    try:
        logs = log_settings_from_env(env)
        if logs.file:
            parent = Path(logs.file).expanduser().parent
            where = "will be created" if not parent.exists() else "exists"
            checks.append(Check(PASS, "log file", f"{logs.file} (folder {where}), {logs.max_mb} MB x {logs.backups} backups"))
        else:
            checks.append(Check(WARN, "log file", "SCADA_GATEWAY_LOG_FILE not set: logs go to the console only"))
    except ValueError as e:
        checks.append(Check(FAIL, "log file", str(e)))
    return checks, s


def _is_local(url: str) -> bool:
    host = httpx.URL(url).host
    return host in ("127.0.0.1", "localhost", "::1")


async def _engine_checks(s: GatewaySettings, timeout_s: float, http: httpx.AsyncClient | None) -> list[Check]:
    checks: list[Check] = []
    client = http or httpx.AsyncClient(timeout=timeout_s, follow_redirects=False)
    try:
        try:
            r = await client.get(f"{s.engine_url}/health", headers={"User-Agent": "spaceiot-scada-gateway"})
        except httpx.HTTPError as e:
            return [Check(FAIL, "engine /health", f"{s.engine_url} not reachable within {timeout_s:g} s ({type(e).__name__})")]
        try:
            status = str(r.json().get("status", "?"))
        except ValueError:
            status = "?"
        if r.status_code == 200:
            checks.append(Check(PASS, "engine /health", f"HTTP 200, status {status}"))
        elif r.status_code == 503:
            checks.append(Check(WARN, "engine /health", f"reachable but unavailable (HTTP 503, status {status}): check the engine's MongoDB"))
        else:
            return [Check(FAIL, "engine /health", f"HTTP {r.status_code}: is SCADA_ENGINE_URL the engine origin?")]

        if s.project_id and s.token and not looks_like_jwt(s.token):
            engine = EngineClient(s.engine_url, s.token, timeout_s=timeout_s, http=client)
            try:
                profile = await engine.fetch_profile(s.project_id)
                checks.append(Check(PASS, "engine accepts the token", f"project {s.project_id}: {len(profile.plcs)} PLC(s), {profile.tag_count} tag(s)"))
            except EngineAuthError as e:
                checks.append(Check(FAIL, "engine accepts the token", f"{e} (wrong project, revoked or mistyped token)"))
            except EngineError as e:
                checks.append(Check(FAIL, "engine accepts the token", str(e)))
            except (ProfileError, ValueError) as e:
                checks.append(Check(WARN, "engine accepts the token", f"token accepted, but the project's PLC profile is not usable yet ({e})"))
    finally:
        if http is None:
            await client.aclose()
    return checks


def run_checks(env: Mapping[str, str] | None = None, *, engine_check: bool = True, timeout_s: float = 5.0,
               overrides: Callable[[GatewaySettings], None] | None = None,
               http: httpx.AsyncClient | None = None) -> list[Check]:
    e = dict(os.environ if env is None else env)
    checks, s = _settings_checks(e, overrides)
    if engine_check and s is not None and not any(c.status == FAIL and c.name == "SCADA_ENGINE_URL" for c in checks):
        if s.offline:
            checks.append(Check(WARN, "engine", "offline mode: engine not contacted"))
        else:
            checks.extend(asyncio.run(_engine_checks(s, timeout_s, http)))
    return checks


def report(checks: list[Check], token: str = "") -> tuple[str, int]:
    """The printable report and the exit code (0: no FAIL, 1: at least one FAIL)."""
    lines = ["SpaceIoT SCADA gateway: configuration check (read-only Modbus TCP; nothing is written)"]
    lines += [c.line() for c in checks]
    failed = [c for c in checks if c.status == FAIL]
    lines.append(f"RESULT: {'FAIL' if failed else 'OK'} ({len(failed)} problem(s), "
                 f"{sum(c.status == WARN for c in checks)} warning(s))")
    text = "\n".join(lines)
    if token and len(token) >= 8:   # defence in depth: the token never appears in the report
        text = text.replace(token, "***")
    return text, 1 if failed else 0
