"""Shared fixtures: a virtual PLC on an ephemeral port, and a real SCADA Engine (uvicorn, ephemeral
port, in-memory mongomock database) for end-to-end tests over real sockets."""
from __future__ import annotations

import logging
import socket
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import pytest

from scada_gateway.mock_plc import MockPlc
from scada_gateway.plant import PumpHousePlant

ENGINE_DIR = Path(__file__).resolve().parents[2] / "engine"
JWT_SECRET = "desktop-test-jwt-secret-0123456789abcdef0123456789"
INTERNAL = "desktop-test-internal-token-0123456789abcdef"
GATEWAY_TOKEN = "desktop-test-gateway-credential-0123456789abcdef"

logging.getLogger("pymodbus").setLevel(logging.CRITICAL)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
async def mock_plc():
    """Virtual Pump House PLC on 127.0.0.1:<ephemeral>; ticks only when a test calls step()."""
    plc = MockPlc(PumpHousePlant(seed=3, faults=False), host="127.0.0.1", port=0)
    await plc.start(tick=False)
    yield plc
    await plc.stop()


# ─── real engine ─────────────────────────────────────────────────────────────

def _import_engine():
    if str(ENGINE_DIR) not in sys.path:
        sys.path.insert(0, str(ENGINE_DIR))
    try:
        import jwt  # noqa: F401
        import mongomock  # noqa: F401
        import uvicorn  # noqa: F401
        from scada_engine.config import Settings  # noqa: F401
    except ImportError as e:   # pragma: no cover
        pytest.skip(f"SCADA engine not importable ({e}); pip install -r requirements-dev.txt")


class EngineHandle:
    def __init__(self, url: str, app, raw_db):
        self.url, self.app, self.raw_db = url, app, raw_db

    def user_token(self, user_id: str) -> str:
        import jwt
        now = int(time.time())
        return jwt.encode({"_id": user_id, "type": "access", "iat": now, "exp": now + 900, "iss": "spaceiot-api",
                           "aud": "spaceiot:access", "jti": str(uuid.uuid4())}, JWT_SECRET, algorithm="HS256")

    def add_user(self, role: str = "ews") -> str:
        from bson import ObjectId
        uid = ObjectId()
        self.raw_db.users.insert_one({"_id": uid, "name": "Gateway Test", "email": f"{uid}@example.invalid", "role": role,
                                      "isActive": True, "authProvider": "google", "permissions": ["dashboard", "scada"],
                                      "createdAt": datetime(2025, 1, 1, tzinfo=timezone.utc)})
        return str(uid)


@pytest.fixture
def engine():
    _import_engine()
    import mongomock
    import uvicorn
    from scada_engine.config import Settings
    from scada_engine.db import OwnedDatabase
    from scada_engine.main import create_app

    raw_db = mongomock.MongoClient(tz_aware=True)["scada-gateway-test"]
    settings = Settings(SCADA_ENV="test", SPACEIOT_JWT_SECRET=JWT_SECRET, SPACEIOT_INTERNAL_SERVICE_TOKEN=INTERNAL,
                        SCADA_INGEST_SERVICE_TOKEN=GATEWAY_TOKEN, MONGODB_URI="mongodb://127.0.0.1:27017/scada-gateway-test",
                        SCADA_STREAM_INTERVAL_MS=50, SCADA_STREAM_HEARTBEAT_SECONDS=5, SCADA_HISTORY_HEARTBEAT_SECONDS=60)
    app = create_app(settings, OwnedDatabase(raw_db))
    port = free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", lifespan="on"))
    thread = threading.Thread(target=server.run, name="scada-engine-test", daemon=True)
    thread.start()
    deadline = time.monotonic() + 15
    while not server.started:
        if time.monotonic() > deadline or not thread.is_alive():
            raise RuntimeError("engine did not start")
        time.sleep(0.05)
    yield EngineHandle(f"http://127.0.0.1:{port}", app, raw_db)
    server.should_exit = True
    thread.join(timeout=10)
