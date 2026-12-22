"""Gateway settings from the environment (or a git-ignored .env next to where it runs).

The token is read ONLY from the environment (SCADA_GATEWAY_TOKEN), never from a command-line
argument, so it does not show up in process lists or shell history.

It must be a project-bound gateway token (sgw_..., created in the engine with
POST /api/v1/scada/projects/{id}/gateways). A SpaceIoT user access token (a JWT) is refused at
start-up: it expires after about 15 minutes, after which every push would fail.
"""
from __future__ import annotations

import os
import re
import socket
from dataclasses import dataclass, field
from pathlib import Path

_GATEWAY_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_JWT = re.compile(r"^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$")
GATEWAY_TOKEN_PREFIX = "sgw_"


def looks_like_jwt(token: str) -> bool:
    """Three dot-separated base64url segments: a (short-lived) user access token, not a gateway token."""
    return bool(_JWT.match(token.strip()))


def _default_gateway_id() -> str:
    host = re.sub(r"[^A-Za-z0-9_.-]", "-", socket.gethostname())[:40] or "local"
    return f"gw-{host}"


def load_dotenv_file(path: str | Path = ".env") -> None:
    """Minimal .env loader: KEY=VALUE lines; existing environment variables win."""
    p = Path(path)
    if not p.is_file():
        return
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


@dataclass
class GatewaySettings:
    engine_url: str = "http://127.0.0.1:8001"
    project_id: str = ""
    token: str = field(default="", repr=False)
    gateway_id: str = field(default_factory=_default_gateway_id)
    poll_interval_ms: int = 1000
    modbus_timeout_s: float = 2.0
    reconnect_min_s: float = 1.0
    reconnect_max_s: float = 30.0
    engine_timeout_s: float = 5.0
    profile_refresh_s: float = 60.0
    config_path: str = ""          # local JSON profile: fallback, or the only source with offline=True
    offline: bool = False          # use config_path only, never fetch the profile from the engine
    save_config_path: str = ""     # write the fetched profile here (for later offline/fallback use)
    plc_address_map: str = ""      # FROM_HOST[:PORT]=TO_HOST[:PORT],...
    max_gap: int = 0

    def validate(self) -> None:
        if not self.engine_url.startswith(("http://", "https://")):
            raise ValueError("SCADA_ENGINE_URL must start with http:// or https://")
        if not _GATEWAY_ID.match(self.gateway_id):
            raise ValueError("SCADA_GATEWAY_ID may use letters, digits and _ . : - (max 64)")
        if not 100 <= self.poll_interval_ms <= 60000:
            raise ValueError("SCADA_POLL_INTERVAL_MS must be 100..60000")
        if self.modbus_timeout_s <= 0 or self.reconnect_min_s <= 0 or self.reconnect_max_s < self.reconnect_min_s:
            raise ValueError("timeouts must be positive and SCADA_RECONNECT_MAX_S >= SCADA_RECONNECT_MIN_S")
        if self.offline and not self.config_path:
            raise ValueError("offline mode needs SCADA_GATEWAY_CONFIG")
        if not self.token:
            raise ValueError("SCADA_GATEWAY_TOKEN is not set: create a project-bound gateway token in the engine "
                             "(POST /api/v1/scada/projects/{id}/gateways) and set it here")
        if looks_like_jwt(self.token):
            raise ValueError("SCADA_GATEWAY_TOKEN looks like a SpaceIoT user access token (a JWT). It expires after about "
                             "15 minutes and the gateway would then stop delivering data: use a project-bound gateway "
                             "token (sgw_..., POST /api/v1/scada/projects/{id}/gateways) instead")

    @property
    def uses_gateway_token(self) -> bool:
        return self.token.startswith(GATEWAY_TOKEN_PREFIX)

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "GatewaySettings":
        e = os.environ if env is None else env
        s = cls()
        s.engine_url = e.get("SCADA_ENGINE_URL", s.engine_url).rstrip("/")
        s.project_id = e.get("SCADA_PROJECT_ID", "").strip()
        s.token = e.get("SCADA_GATEWAY_TOKEN", "").strip()
        s.gateway_id = e.get("SCADA_GATEWAY_ID", "").strip() or s.gateway_id
        s.poll_interval_ms = int(e.get("SCADA_POLL_INTERVAL_MS", s.poll_interval_ms))
        s.modbus_timeout_s = float(e.get("SCADA_MODBUS_TIMEOUT_S", s.modbus_timeout_s))
        s.reconnect_min_s = float(e.get("SCADA_RECONNECT_MIN_S", s.reconnect_min_s))
        s.reconnect_max_s = float(e.get("SCADA_RECONNECT_MAX_S", s.reconnect_max_s))
        s.engine_timeout_s = float(e.get("SCADA_ENGINE_TIMEOUT_S", s.engine_timeout_s))
        s.profile_refresh_s = float(e.get("SCADA_PROFILE_REFRESH_S", s.profile_refresh_s))
        s.config_path = e.get("SCADA_GATEWAY_CONFIG", "").strip()
        s.plc_address_map = e.get("SCADA_PLC_ADDRESS_MAP", "").strip()
        return s
