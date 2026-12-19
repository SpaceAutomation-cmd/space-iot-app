"""Task 6: the Core client uses only Core's existing API, forwards the user's own token, and refuses
commands in Phase 0; the internal-event consumer is honestly disabled and parses defensively."""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone

import httpx
import pytest

from scada_engine.contract import CONTRACTS_DIR
from scada_engine.contracts import CommandRequestInput, build_command_request
from scada_engine.integrations.mqtt_consumer import (COMMAND_EVENTS_TOPIC, DEVICE_STATUS_TOPIC, INTERNAL_TOPICS,
                                                     TELEMETRY_TOPIC, DisabledMqttConsumer, parse_internal_message)
from scada_engine.integrations.spaceiot_client import CommandsDisabledError, SpaceIoTClient, SpaceIoTError

DEV = "64b7f0c2a1b2c3d4e5f60719"


def client_with(handler, **kw):
    return SpaceIoTClient("http://core.test", transport=httpx.MockTransport(handler), **kw)


def test_get_controller_forwards_user_token_to_existing_route():
    seen = {}

    def handler(req: httpx.Request):
        seen.update(method=req.method, path=req.url.path, auth=req.headers.get("authorization"))
        return httpx.Response(200, json={"controller": {"_id": DEV}, "live": {}})

    with client_with(handler) as c:
        assert c.get_controller(DEV, "user.jwt.token")["controller"]["_id"] == DEV
    assert seen == {"method": "GET", "path": f"/api/controllers/{DEV}", "auth": "Bearer user.jwt.token"}


def test_core_errors_are_passed_through_not_widened():
    with client_with(lambda r: httpx.Response(404, json={"error": "Controller not found", "code": "NOT_FOUND"})) as c:
        with pytest.raises(SpaceIoTError) as e:
            c.get_controller(DEV, "t")
    assert e.value.status == 404 and e.value.code == "NOT_FOUND"
    with client_with(lambda r: httpx.Response(500)) as c:
        with pytest.raises(SpaceIoTError):
            c.get_controller("../admin", "t")        # never sent: not an ObjectId
        with pytest.raises(SpaceIoTError) as e:
            c.get_controller(DEV, "")                # no token
    assert e.value.code == "NO_TOKEN"


def test_redirects_are_not_followed():
    with client_with(lambda r: httpx.Response(302, headers={"location": "http://evil.test/"})) as c:
        with pytest.raises(SpaceIoTError) as e:
            c.get_controller(DEV, "t")
    assert e.value.status == 302


def test_unreachable_core():
    def boom(req):
        raise httpx.ConnectError("refused")
    with client_with(boom) as c:
        with pytest.raises(SpaceIoTError) as e:
            c.health()
    assert e.value.code == "CORE_UNREACHABLE"


def _req():
    inp = CommandRequestInput(tag="PUMP1_START", action="write", value=True, idempotencyKey="k1")
    return build_command_request(inp, user_id="64b7f0c2a1b2c3d4e5f60718", project_id="64b7f0c2a1b2c3d4e5f60720",
                                 device_id=DEV, channel="DO1", command_id=str(uuid.uuid4()))


def test_commands_refused_in_phase0_without_network():
    calls = []
    with client_with(lambda r: calls.append(r) or httpx.Response(202, json={})) as c:
        with pytest.raises(CommandsDisabledError):
            c.submit_command(_req(), "t")
    assert calls == []


def test_command_body_matches_core_zod_schema_when_enabled():
    seen = {}

    def handler(req):
        seen.update(path=req.url.path, body=json.loads(req.content))
        return httpx.Response(202, json={"command": {"status": "PENDING"}})

    with client_with(handler, commands_enabled=True) as c:
        c.submit_command(_req(), "t")
    assert seen == {"path": f"/api/controllers/{DEV}/commands", "body": {"channel": "DO1", "value": True, "clientRequestId": "k1"}}


def test_consumer_is_disabled_and_reported(client):
    assert DisabledMqttConsumer().status()["status"] == "disabled"
    assert client.get("/api/v1/scada/health").json()["dependencies"]["mqtt"]["status"] == "disabled"
    assert all(t.startswith("spaceiot/internal/v1/") for t in INTERNAL_TOPICS)


def ex(rel):
    return (CONTRACTS_DIR / rel).read_bytes()


def test_parse_internal_messages():
    assert parse_internal_message(TELEMETRY_TOPIC, ex("telemetry/examples/controller-state.json")).eventType == "telemetry.controller.state"
    assert parse_internal_message(COMMAND_EVENTS_TOPIC, ex("events/examples/command-status.json")).eventType == "command.status"
    assert parse_internal_message(DEVICE_STATUS_TOPIC, ex("events/examples/device-presence.json")).eventType == "device.presence"
    # wrong event type for the topic, unknown topic, malformed, oversize, device topics
    assert parse_internal_message(DEVICE_STATUS_TOPIC, ex("events/examples/command-status.json")) is None
    assert parse_internal_message("spaceiot/internal/v1/other", ex("events/examples/command-status.json")) is None
    assert parse_internal_message("controllers/c4g-0123456789abcdef/state", b'{"di":[1]}') is None
    assert parse_internal_message(TELEMETRY_TOPIC, b"{not json") is None
    assert parse_internal_message(TELEMETRY_TOPIC, b" " * (64 * 1024 + 1)) is None
