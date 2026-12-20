from __future__ import annotations

import time
import uuid
from datetime import datetime, timezone

import jwt
import mongomock
import pytest
from bson import ObjectId
from fastapi.testclient import TestClient

from scada_engine.config import Settings
from scada_engine.db import OwnedDatabase
from scada_engine.main import create_app

TEST_SECRET = "test-only-jwt-secret-0123456789abcdef-not-real"
TEST_INTERNAL = "test-only-internal-token-0123456789abcdef"


def make_token(user_id: str, *, secret: str = TEST_SECRET, type_: str = "access", aud: str = "spaceiot:access",
               iss: str = "spaceiot-api", exp_in: int = 900, **extra) -> str:
    now = int(time.time())
    claims = {"_id": user_id, "type": type_, "iat": now, "exp": now + exp_in, "iss": iss, "aud": aud, "jti": str(uuid.uuid4()), **extra}
    return jwt.encode(claims, secret, algorithm="HS256")


@pytest.fixture
def settings() -> Settings:
    return Settings(SCADA_ENV="test", SPACEIOT_JWT_SECRET=TEST_SECRET, SPACEIOT_INTERNAL_SERVICE_TOKEN=TEST_INTERNAL,
                    MONGODB_URI="mongodb://127.0.0.1:27017/scada-test")


@pytest.fixture
def raw_db():
    return mongomock.MongoClient(tz_aware=True)["scada-test"]


@pytest.fixture
def db(raw_db) -> OwnedDatabase:
    return OwnedDatabase(raw_db)


@pytest.fixture
def client(settings, db):
    with TestClient(create_app(settings, db)) as c:
        yield c


def add_user(raw_db, **fields) -> str:
    doc = {"_id": ObjectId(), "name": "Test", "email": "t@example.invalid", "role": "ews", "isActive": True,
           "authProvider": "google", "password": "hash-must-never-be-read", "refreshTokens": [{"token": "x"}],
           "twoFactorSecret": "secret-must-never-be-read", "createdAt": datetime(2025, 1, 1, tzinfo=timezone.utc)}
    doc.update(fields)
    raw_db.users.insert_one(doc)
    return str(doc["_id"])


def bearer(user_id: str, **kw) -> dict[str, str]:
    return {"Authorization": f"Bearer {make_token(user_id, **kw)}"}


# ─── Phase 1A fixtures ───────────────────────────────────────────────────────

TEST_INGEST = "test-only-ingest-token-9f8e7d6c5b4a3210-plc"


class FakeClock:
    """Controllable UTC clock for the live runtime (quality / staleness / history throttling)."""

    def __init__(self, start: datetime | None = None):
        self.now = start or datetime.now(timezone.utc).replace(microsecond=0)

    def __call__(self) -> datetime:
        return self.now

    def advance(self, seconds: float) -> None:
        from datetime import timedelta
        self.now = self.now + timedelta(seconds=seconds)


@pytest.fixture
def plc_settings() -> Settings:
    return Settings(SCADA_ENV="test", SPACEIOT_JWT_SECRET=TEST_SECRET, SPACEIOT_INTERNAL_SERVICE_TOKEN=TEST_INTERNAL,
                    SCADA_INGEST_SERVICE_TOKEN=TEST_INGEST, MONGODB_URI="mongodb://127.0.0.1:27017/scada-test",
                    SCADA_STREAM_INTERVAL_MS=50, SCADA_STREAM_HEARTBEAT_SECONDS=0.3, SCADA_WS_AUTH_TIMEOUT_SECONDS=1,
                    SCADA_SIMULATOR_INTERVAL_MS=50, SCADA_HISTORY_HEARTBEAT_SECONDS=60, SCADA_CORS_ORIGINS="http://localhost:4000")


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def plc_client(plc_settings, db, clock):
    app = create_app(plc_settings, db)
    app.state.live.clock = clock
    with TestClient(app) as c:
        c.app_state = app.state
        yield c


def ingest_headers(token: str = TEST_INGEST) -> dict[str, str]:
    return {"X-SpaceIoT-Service-Token": token}
