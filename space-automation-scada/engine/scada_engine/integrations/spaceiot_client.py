"""HTTP client for SpaceIoT Core's EXISTING API. No new Core endpoint is assumed.

  health()                    GET  /api/health                      (public)
  get_controller(id, token)   GET  /api/controllers/:id             (the USER's bearer token, so
                                   Core applies its own auth, requireModule('scada.controllers')
                                   and owner-only loadOwnedController; the engine never widens it)
  submit_command(req, token)  POST /api/controllers/:id/commands    Phase 0: always refused here
                                   (CommandsDisabledError) before any network call.

The user's token is forwarded only to SPACEIOT_API_BASE_URL, never logged, and redirects are not
followed (a redirect could carry the Authorization header elsewhere).
"""
from __future__ import annotations

from typing import Any

import httpx

from ..contracts import CommandRequest, core_command_body

OBJECT_ID_LEN = 24


class SpaceIoTError(Exception):
    def __init__(self, code: str, message: str, status: int | None = None):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


class CommandsDisabledError(SpaceIoTError):
    def __init__(self) -> None:
        super().__init__("CONTROL_DISABLED", "Device commands are disabled in Phase 0")


class SpaceIoTClient:
    def __init__(self, base_url: str, *, timeout_s: float = 5.0, transport: httpx.BaseTransport | None = None,
                 commands_enabled: bool = False):
        if not base_url.startswith(("http://", "https://")):
            raise ValueError("base_url must be an absolute http(s) URL")
        self._client = httpx.Client(base_url=base_url.rstrip("/"), timeout=timeout_s, follow_redirects=False,
                                    transport=transport, headers={"User-Agent": "space-automation-scada-engine"})
        self._commands_enabled = commands_enabled

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "SpaceIoTClient":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    @staticmethod
    def _bearer(token: str) -> dict[str, str]:
        if not token or any(c.isspace() for c in token):
            raise SpaceIoTError("NO_TOKEN", "A SpaceIoT access token is required")
        return {"Authorization": f"Bearer {token}"}

    def _send(self, method: str, path: str, **kw: Any) -> httpx.Response:
        try:
            return self._client.request(method, path, **kw)
        except httpx.HTTPError as e:
            raise SpaceIoTError("CORE_UNREACHABLE", f"SpaceIoT Core is not reachable ({type(e).__name__})") from None

    @staticmethod
    def _error(r: httpx.Response) -> SpaceIoTError:
        code = "CORE_ERROR"
        try:
            body = r.json()
            if isinstance(body, dict) and isinstance(body.get("code"), str):
                code = body["code"][:48]
        except ValueError:
            pass
        return SpaceIoTError(code, f"SpaceIoT Core answered {r.status_code}", r.status_code)

    def health(self) -> dict[str, Any]:
        r = self._send("GET", "/api/health")
        if r.status_code not in (200, 503):
            raise self._error(r)
        return r.json()

    def get_controller(self, device_id: str, user_token: str) -> dict[str, Any]:
        if not (isinstance(device_id, str) and len(device_id) == OBJECT_ID_LEN and all(c in "0123456789abcdef" for c in device_id)):
            raise SpaceIoTError("NOT_FOUND", "Controller not found", 404)
        r = self._send("GET", f"/api/controllers/{device_id}", headers=self._bearer(user_token))
        if r.status_code != 200:
            raise self._error(r)
        return r.json()

    def submit_command(self, req: CommandRequest, user_token: str) -> dict[str, Any]:
        if not self._commands_enabled:
            raise CommandsDisabledError()
        r = self._send("POST", f"/api/controllers/{req.deviceId}/commands", json=core_command_body(req),
                       headers=self._bearer(user_token))
        if r.status_code not in (200, 202):
            raise self._error(r)
        return r.json()
