"""Health reports come from real checks: MongoDB ping, Core API GET, and the MQTT adapter (disabled)."""
from __future__ import annotations

import httpx
import pytest
from fastapi.testclient import TestClient
from pymongo.errors import ServerSelectionTimeoutError

from scada_engine import health as health_mod
from scada_engine.health import HealthMonitor, check_core_api, check_mongodb
from scada_engine.main import create_app


class _DownDb:
    def ping(self):
        raise ServerSelectionTimeoutError("down")


class _CountingDb:
    def __init__(self):
        self.pings = 0

    def ping(self):
        self.pings += 1
        return True


def fake_core(status: int | None, body: object = None, raise_exc: Exception | None = None, calls: list | None = None):
    def get(url, **kw):
        if calls is not None:
            calls.append((url, kw))
        if raise_exc:
            raise raise_exc
        return httpx.Response(status, json=body, request=httpx.Request("GET", url))
    return get


def app_with(settings, db, core_get=None, **overrides):
    s = settings.model_copy(update=overrides)
    app = create_app(s, db)
    app.state.health = HealthMonitor(s, lambda: app.state.db, core_get)
    return app


@pytest.fixture(autouse=True)
def no_cache(monkeypatch):
    monkeypatch.setattr(health_mod, "CACHE_SECONDS", 0.0)


# ─── individual checks ───────────────────────────────────────────────────────

def test_mongodb_check_is_a_real_ping(db):
    assert check_mongodb(db)["status"] == "ok"
    down = check_mongodb(_DownDb())
    assert down["status"] == "unavailable" and down["error"] == "ServerSelectionTimeoutError"
    assert check_mongodb(None)["status"] == "not_configured"


def test_core_check_states(settings):
    assert check_core_api(settings)["status"] == "not_configured"
    s = settings.model_copy(update={"SPACEIOT_API_BASE_URL": "http://core.internal:5000"})
    calls: list = []
    ok = check_core_api(s, fake_core(200, {"status": "ok", "services": {"database": "connected", "mqtt": "disconnected"}}, calls=calls))
    assert ok["status"] == "ok" and ok["reported"] == {"database": "connected", "mqtt": "disconnected"}
    assert calls[0][0] == "http://core.internal:5000/api/health"
    assert calls[0][1]["follow_redirects"] is False and calls[0][1]["timeout"] == 2.0
    assert check_core_api(s, fake_core(503, {"services": {"database": "disconnected"}}))["status"] == "degraded"
    assert check_core_api(s, fake_core(404, {}))["status"] == "unreachable"
    assert check_core_api(s, fake_core(None, raise_exc=httpx.ConnectError("refused")))["status"] == "unreachable"
    # Unexpected values Core might send are not passed on.
    weird = check_core_api(s, fake_core(200, {"services": {"database": "<script>", "mqtt": 1}}))
    assert weird["status"] == "ok" and "reported" not in weird


# ─── endpoints ────────────────────────────────────────────────────────────────

def test_health_all_ok(settings, db):
    core = fake_core(200, {"services": {"database": "connected", "mqtt": "connected"}})
    with TestClient(app_with(settings, db, core, SPACEIOT_API_BASE_URL="http://core.internal:5000")) as c:
        compact = c.get("/health")
        assert compact.status_code == 200
        assert compact.json()["status"] == "ok"
        assert compact.json()["dependencies"] == {"mongodb": "ok", "mqtt": "disabled", "spaceiotApi": "ok"}
        full = c.get("/api/v1/scada/health").json()
        assert full["dependencies"]["spaceiotApi"]["reported"]["mqtt"] == "connected"
        assert "latencyMs" in full["dependencies"]["mongodb"] and full["checkedAt"]
        assert "core.internal" not in c.get("/health").text + c.get("/api/v1/scada/health").text, "no URLs leaked"


def test_mqtt_is_never_reported_healthy(settings, db):
    with TestClient(app_with(settings, db)) as c:
        body = c.get("/api/v1/scada/health").json()
        assert body["dependencies"]["mqtt"]["status"] == "disabled"


def test_mongodb_down_is_unavailable_503(settings):
    core = fake_core(200, {})
    with TestClient(app_with(settings, _DownDb(), core, SPACEIOT_API_BASE_URL="http://core.internal:5000")) as c:
        for path in ("/health", "/api/v1/scada/health"):
            r = c.get(path)
            assert r.status_code == 503 and r.json()["status"] == "unavailable", path


def test_core_down_or_unset_is_degraded_not_ok(settings, db):
    with TestClient(app_with(settings, db)) as c:   # not configured
        assert c.get("/health").json()["status"] == "degraded"
    core = fake_core(None, raise_exc=httpx.ConnectTimeout("t"))
    with TestClient(app_with(settings, db, core, SPACEIOT_API_BASE_URL="http://core.internal:5000")) as c:
        r = c.get("/api/v1/scada/health")
        assert r.status_code == 200 and r.json()["status"] == "degraded"
        assert r.json()["dependencies"]["spaceiotApi"]["status"] == "unreachable"


def test_health_results_are_cached(settings, monkeypatch):
    monkeypatch.setattr(health_mod, "CACHE_SECONDS", 60.0)
    db = _CountingDb()
    with TestClient(app_with(settings, db)) as c:
        for _ in range(5):
            c.get("/health")
            c.get("/api/v1/scada/health")
    assert db.pings == 1


def test_capabilities_public_and_honest(client):
    r = client.get("/api/v1/scada/capabilities")
    assert r.status_code == 200
    body = r.json()
    assert body["apiVersion"] == "v1" and body["phase"] == "1A"
    assert body["projectFormat"] == {"format": "space-automation-scada.project", "schemaVersions": [1]}
    f = body["features"]
    assert f["projects"] and f["projectValidation"]
    for on in ("plcRegistry", "plcIngest", "projectIngest", "liveTelemetry", "websocketStream", "history", "simulator"):
        assert f[on] is True, on
    for off in ("control", "deviceControl", "plcDirectPoll", "coreLiveValues", "mqtt"):
        assert f[off] is False, off
    assert body["ingest"] == {"format": "spaceiot-plc-tags-v1", "header": "X-SpaceIoT-Service-Token", "configured": False}
    assert body["projectIngest"] == {"format": "spaceiot-plc-readings-v1", "path": "/api/v1/scada/projects/{id}/ingest",
                                     "header": "Authorization: Bearer", "gatewayCredentialConfigured": False}
    assert body["staleAfterSeconds"] == 90
    assert "token" not in r.text.lower().replace("x-spaceiot-service-token", "").replace("spaceiot-access-token", "")
