"""Internal event consumer: Phase 0 adapter, honestly DISABLED.

Proposed internal topics (published ONLY by SpaceIoT Core after its own validation; see
contracts/api/API_CONTRACTS.md section 5 for the broker evaluation):

  spaceiot/internal/v1/telemetry        TelemetryEvent        (contracts/telemetry/)
  spaceiot/internal/v1/device-status    EventEnvelope device.presence
  spaceiot/internal/v1/command-events   EventEnvelope command.status

Not live: Core does not publish them yet, and the engine has no broker identity (Core's local
broker refuses anonymous clients; its internal identity is an in-process secret). Wiring is Phase 1.
"""
from __future__ import annotations

from typing import Any, Protocol

from pydantic import ValidationError

from ..contracts import EventEnvelope, TelemetryEvent

TOPIC_ROOT = "spaceiot/internal/v1"
TELEMETRY_TOPIC = f"{TOPIC_ROOT}/telemetry"
DEVICE_STATUS_TOPIC = f"{TOPIC_ROOT}/device-status"
COMMAND_EVENTS_TOPIC = f"{TOPIC_ROOT}/command-events"
INTERNAL_TOPICS = (TELEMETRY_TOPIC, DEVICE_STATUS_TOPIC, COMMAND_EVENTS_TOPIC)
_EXPECTED_EVENT = {DEVICE_STATUS_TOPIC: "device.presence", COMMAND_EVENTS_TOPIC: "command.status"}
MAX_PAYLOAD_BYTES = 64 * 1024


class InternalEventConsumer(Protocol):
    def start(self) -> None: ...
    def stop(self) -> None: ...
    def status(self) -> dict[str, Any]: ...


class DisabledMqttConsumer:
    """The only consumer in Phase 0. start() does nothing; status() says so."""

    def start(self) -> None:
        return None

    def stop(self) -> None:
        return None

    def status(self) -> dict[str, Any]:
        return {"status": "disabled",
                "detail": "Phase 0: the engine has no MQTT connection; SpaceIoT Core owns device MQTT",
                "plannedTopics": list(INTERNAL_TOPICS)}


def parse_internal_message(topic: str, payload: bytes) -> TelemetryEvent | EventEnvelope | None:
    """Validate one internal message. Returns None (never raises) for unknown topics, oversize or
    malformed payloads, or an event type that does not belong on the topic."""
    if topic not in INTERNAL_TOPICS or not isinstance(payload, (bytes, bytearray)) or len(payload) > MAX_PAYLOAD_BYTES:
        return None
    try:
        if topic == TELEMETRY_TOPIC:
            return TelemetryEvent.model_validate_json(payload)
        env = EventEnvelope.model_validate_json(payload)
    except (ValidationError, ValueError):
        return None
    return env if env.eventType == _EXPECTED_EVENT[topic] else None
