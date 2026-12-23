import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from pymongo.errors import ServerSelectionTimeoutError

from scada_engine.config import Settings
from scada_engine.db import database_name
from scada_engine.main import create_app


PROD = dict(SCADA_ENV="production", SPACEIOT_JWT_SECRET="tEst-Only-jwt-9f8e7d6c5b4a3210-QwErTyUiOp",
            SPACEIOT_INTERNAL_SERVICE_TOKEN="tEst-Only-int-0a1b2c3d4e5f6789-AsDfGhJkLz",
            SPACEIOT_API_BASE_URL="https://api.example.invalid",
            # Phase 3B: production requires an explicit MONGODB_URI (no silent local default).
            MONGODB_URI="mongodb://db.example.invalid:27017/iot-space")


def test_production_requires_strong_secrets_and_core_url():
    with pytest.raises(ValidationError, match="SPACEIOT_JWT_SECRET"):
        Settings(**{**PROD, "SPACEIOT_JWT_SECRET": "short"})
    with pytest.raises(ValidationError, match="SPACEIOT_INTERNAL_SERVICE_TOKEN"):
        Settings(**{**PROD, "SPACEIOT_INTERNAL_SERVICE_TOKEN": ""})
    with pytest.raises(ValidationError, match="CORS"):
        Settings(**{**PROD, "SCADA_CORS_ORIGINS": "*"})
    with pytest.raises(ValidationError, match="SPACEIOT_API_BASE_URL"):
        Settings(**{**PROD, "SPACEIOT_API_BASE_URL": ""})
    ok = Settings(**PROD)
    assert ok.auth_enabled and ok.internal_auth_enabled


@pytest.mark.parametrize("weak,needle", [
    ("x" * 40, "repetitive"), ("ab" * 20, "repetitive"), ("change_me_to_a_long_random_value_please_1234", "placeholder"),
    ("<the backend's JWT_SECRET goes right here ok>", "placeholder"), ("0123456789abcdef", "at least 32"),
])
def test_production_rejects_weak_secrets(weak, needle):
    for name in ("SPACEIOT_JWT_SECRET", "SPACEIOT_INTERNAL_SERVICE_TOKEN"):
        with pytest.raises(ValidationError, match=needle) as e:
            Settings(**{**PROD, name: weak})
        assert weak not in str(e.value).split("input_value")[0]   # the message names the problem, not the value
    with pytest.raises(ValidationError, match="must differ"):
        Settings(**{**PROD, "SPACEIOT_INTERNAL_SERVICE_TOKEN": PROD["SPACEIOT_JWT_SECRET"]})


def test_task4_env_names(monkeypatch):
    monkeypatch.setenv("MONGODB_URI", "mongodb://db.internal:27017/iot-space")
    monkeypatch.setenv("MONGODB_DATABASE", "")
    monkeypatch.setenv("SCADA_SERVICE_PORT", "8001")
    monkeypatch.setenv("SPACEIOT_API_BASE_URL", "http://127.0.0.1:5000/")
    monkeypatch.setenv("SPACEIOT_INTERNAL_SERVICE_TOKEN", "z" * 40)
    s = Settings()
    assert s.MONGODB_URI.endswith("/iot-space") and s.MONGODB_DATABASE is None
    assert database_name(s.MONGODB_URI, s.MONGODB_DATABASE) == "iot-space"
    assert s.SCADA_SERVICE_PORT == 8001 and s.SPACEIOT_API_BASE_URL == "http://127.0.0.1:5000"
    assert s.internal_auth_enabled
    monkeypatch.setenv("MONGODB_DATABASE", "other")
    assert database_name(Settings().MONGODB_URI, Settings().MONGODB_DATABASE) == "other"


def test_secrets_and_mongo_uri_never_in_repr():
    s = Settings(SPACEIOT_JWT_SECRET="super-secret-value-abcdefghijklmnopqrstuvwxyz",
                 SPACEIOT_INTERNAL_SERVICE_TOKEN="another-secret-value-abcdefghijklmnop",
                 MONGODB_URI="mongodb://dbuser:dbpass-should-hide@db.internal:27017/iot-space")
    text = repr(s)
    assert "super-secret-value" not in text and "another-secret-value" not in text and "dbpass-should-hide" not in text


def test_defaults_and_validation():
    s = Settings()
    assert s.SCADA_SERVICE_HOST == "127.0.0.1" and s.SCADA_SERVICE_PORT == 8001 and s.cors_origins == []
    for bad in ({"MONGODB_URI": "http://example.com"}, {"SPACEIOT_API_BASE_URL": "ftp://x"},
                {"SPACEIOT_API_BASE_URL": "http://user:pw@core:5000"}, {"SPACEIOT_API_BASE_URL": "core:5000"}):
        with pytest.raises(ValidationError):
            Settings(**bad)


def test_database_name_follows_the_uri_like_mongoose():
    assert database_name("mongodb://localhost:27017/iot-space", None) == "iot-space"
    assert database_name("mongodb://localhost:27017/iot-space", "other") == "other"
    with pytest.raises(ValueError):
        database_name("mongodb://localhost:27017", None)


def test_health_is_public_and_has_no_secrets(client, settings):
    r = client.get("/health")
    # MongoDB (mongomock) answers the ping; Core API is not configured in tests -> degraded, never "ok".
    assert r.status_code == 200 and r.json()["status"] == "degraded"
    assert settings.SPACEIOT_JWT_SECRET not in r.text
    assert r.headers["x-content-type-options"] == "nosniff" and r.headers["x-frame-options"] == "DENY"


class _DownDb:
    def ping(self):
        raise ServerSelectionTimeoutError("down")


class _UpDb:
    def ping(self):
        return True


def test_ready_reports_database_state(settings):
    with TestClient(create_app(settings, _DownDb())) as c:
        r = c.get("/ready")
        assert r.status_code == 503 and r.json()["detail"]["code"] == "DB_UNAVAILABLE"
    with TestClient(create_app(settings, _UpDb())) as c:
        assert c.get("/ready").json() == {"status": "ready"}


def test_docs_hidden_in_production(db):
    s = Settings(**PROD)
    with TestClient(create_app(s, db)) as c:
        assert c.get("/docs").status_code == 404 and c.get("/openapi.json").status_code == 404


def test_cors_only_for_listed_origins(settings, db):
    with TestClient(create_app(settings, db)) as c:   # no origins configured
        assert "access-control-allow-origin" not in c.get("/health", headers={"Origin": "https://evil.example"}).headers
    s = settings.model_copy(update={"SCADA_CORS_ORIGINS": "https://iot.spaceautotech.com"})
    with TestClient(create_app(s, db)) as c:
        ok = c.get("/health", headers={"Origin": "https://iot.spaceautotech.com"})
        bad = c.get("/health", headers={"Origin": "https://evil.example"})
        assert ok.headers.get("access-control-allow-origin") == "https://iot.spaceautotech.com"
        assert "access-control-allow-origin" not in bad.headers
