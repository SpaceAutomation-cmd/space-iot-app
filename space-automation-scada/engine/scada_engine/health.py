"""Dependency health: every status comes from a real check, never from configuration alone.

  mongodb      ping on the shared MongoDB          ok | unavailable | not_configured
  mqtt         the engine's own MQTT adapter       disabled (Phase 0 has none; Core owns device MQTT)
  spaceiotApi  GET {SPACEIOT_API_BASE_URL}/api/health
                                                   ok | degraded (Core answered 503) | unreachable | not_configured
               Core's own view of its database and broker is passed on as `reported` (Core's words, not ours).

Results are cached briefly so the public health endpoints cannot be used to hammer MongoDB or Core.
"""
from __future__ import annotations

import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable

import httpx

from . import __version__
from .config import Settings

SERVICE = "space-automation-scada-engine"
CACHE_SECONDS = 5.0
_CORE_STATES = {"connected", "disconnected"}


def _ms(start: float) -> int:
    return round((time.perf_counter() - start) * 1000)


def check_mongodb(db: Any) -> dict[str, Any]:
    if db is None:
        return {"status": "not_configured"}
    start = time.perf_counter()
    try:
        db.ping()
    except Exception as e:   # any driver / network error means "not healthy"
        return {"status": "unavailable", "error": type(e).__name__, "latencyMs": _ms(start)}
    return {"status": "ok", "latencyMs": _ms(start)}


def check_mqtt() -> dict[str, Any]:
    from .integrations.mqtt_consumer import DisabledMqttConsumer
    return DisabledMqttConsumer().status()


def check_core_api(settings: Settings, get: Callable[..., httpx.Response] | None = None) -> dict[str, Any]:
    base = settings.SPACEIOT_API_BASE_URL
    if not base:
        return {"status": "not_configured"}
    get = get or httpx.get
    start = time.perf_counter()
    try:
        r = get(f"{base}/api/health", timeout=settings.SCADA_HEALTH_TIMEOUT_MS / 1000, follow_redirects=False)
    except httpx.HTTPError as e:
        return {"status": "unreachable", "error": type(e).__name__, "latencyMs": _ms(start)}
    out: dict[str, Any] = {"latencyMs": _ms(start), "httpStatus": r.status_code}
    if r.status_code == 200:
        out["status"] = "ok"
    elif r.status_code == 503:
        out["status"] = "degraded"
    else:
        out["status"] = "unreachable"
        return out
    try:
        services = r.json().get("services", {})
        reported = {k: services[k] for k in ("database", "mqtt") if services.get(k) in _CORE_STATES}
        if reported:
            out["reported"] = reported
    except (ValueError, AttributeError):
        pass
    return out


def overall(deps: dict[str, dict[str, Any]]) -> str:
    if deps["mongodb"]["status"] != "ok":
        return "unavailable"   # without MongoDB the engine cannot serve anything
    if deps["spaceiotApi"]["status"] != "ok":
        return "degraded"
    return "ok"


class HealthMonitor:
    def __init__(self, settings: Settings, db_getter: Callable[[], Any], core_get: Callable[..., httpx.Response] | None = None,
                 extras: Callable[[], dict[str, Any]] | None = None):
        self._settings, self._db_getter, self._core_get = settings, db_getter, core_get
        self._extras = extras   # live counters (never cached), e.g. alarm persistence (Batch 2)
        self._lock = threading.Lock()
        self._cached: tuple[float, dict[str, Any]] | None = None

    def report(self) -> dict[str, Any]:
        rep = dict(self._checked())
        if self._extras is not None:
            rep.update(self._extras())
        return rep

    def _checked(self) -> dict[str, Any]:
        with self._lock:
            now = time.monotonic()
            if self._cached and now - self._cached[0] < CACHE_SECONDS:
                return self._cached[1]
            deps = {"mongodb": check_mongodb(self._db_getter()), "mqtt": check_mqtt(),
                    "spaceiotApi": check_core_api(self._settings, self._core_get)}
            rep = {"status": overall(deps), "service": SERVICE, "version": __version__,
                   "checkedAt": datetime.now(timezone.utc).isoformat(), "dependencies": deps}
            self._cached = (now, rep)
            return rep
