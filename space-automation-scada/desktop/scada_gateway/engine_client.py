"""SCADA Engine client: fetch the PLC profile and push readings.

Authentication: `Authorization: Bearer <token>`, where the token is a SpaceIoT access token or the
engine's gateway credential (SCADA_INGEST_SERVICE_TOKEN). The token is never logged, never put in a
URL, and redirects are not followed (so the header can never travel to another host).
"""
from __future__ import annotations

import logging
from typing import Any

import httpx

from .profile import GatewayProfile, from_engine

log = logging.getLogger("scada_gateway.engine")
API = "/api/v1/scada"


class EngineError(Exception):
    """Transient: network error, timeout or 5xx. The gateway keeps polling and tries again."""


class EngineAuthError(EngineError):
    """401 / 403: the token is wrong, expired or lacks access. Still not fatal to the poll loop."""


class EngineRejected(EngineError):
    """4xx other than auth (e.g. 404 project, 422 payload)."""


def _detail(r: httpx.Response) -> str:
    try:
        d = r.json().get("detail")
        if isinstance(d, dict):
            return f"{d.get('code')}: {d.get('message')}"
        return str(d)[:200]
    except Exception:
        return r.text[:200]


class EngineClient:
    def __init__(self, base_url: str, token: str, *, timeout_s: float = 5.0, http: httpx.AsyncClient | None = None):
        if not token:
            raise ValueError("SCADA_GATEWAY_TOKEN is empty")
        self.base_url = base_url.rstrip("/")
        self._headers = {"Authorization": f"Bearer {token}", "User-Agent": "spaceiot-scada-gateway"}
        self._http = http or httpx.AsyncClient(timeout=timeout_s, follow_redirects=False)
        self._own_http = http is None

    def __repr__(self) -> str:   # never show the token
        return f"EngineClient({self.base_url!r})"

    async def _request(self, method: str, path: str, **kw: Any) -> Any:
        try:
            r = await self._http.request(method, f"{self.base_url}{API}{path}", headers=self._headers, **kw)
        except httpx.HTTPError as e:
            raise EngineError(f"engine unreachable ({type(e).__name__})") from None
        if r.status_code in (401, 403):
            raise EngineAuthError(f"engine refused the gateway token: HTTP {r.status_code} {_detail(r)}")
        if r.status_code >= 500:
            raise EngineError(f"engine error HTTP {r.status_code} {_detail(r)}")
        if r.status_code >= 400:
            raise EngineRejected(f"HTTP {r.status_code} {_detail(r)}")
        return r.json()

    async def fetch_profile(self, project_id: str) -> GatewayProfile:
        plcs = await self._request("GET", f"/projects/{project_id}/plcs")
        tags = await self._request("GET", f"/projects/{project_id}/tags")
        return from_engine(project_id, plcs, tags)

    async def push(self, project_id: str, batch: dict[str, Any]) -> dict[str, Any]:
        return await self._request("POST", f"/projects/{project_id}/ingest", json=batch)

    async def aclose(self) -> None:
        if self._own_http:
            await self._http.aclose()
