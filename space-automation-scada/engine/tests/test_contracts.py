"""Task 5: the four versioned contracts accept their examples, reject invalid payloads, and the
committed JSON Schemas match the models."""
from __future__ import annotations

import copy
import json
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from scada_engine.contract import CONTRACTS_DIR, all_schemas
from scada_engine.contracts import (SCHEMAS, CommandRequest, CommandRequestInput, EventEnvelope, PlcReadingsBatch, PlcTagsSnapshot, TagBinding,
                                    TelemetryEvent, build_command_request, core_command_body)

EXAMPLES = {
    TelemetryEvent: ["telemetry/examples/controller-state.json", "telemetry/examples/ground-reading.json"],
    TagBinding: ["tags/examples/controller-input.json", "tags/examples/ground-level.json"],
    CommandRequest: ["commands/examples/do-write.json"],
    EventEnvelope: ["events/examples/command-status.json", "events/examples/device-presence.json"],
    PlcTagsSnapshot: ["telemetry/examples/plc-tags-v1.json"],
    PlcReadingsBatch: ["telemetry/examples/plc-readings-v1.json"],
}


def load(rel: str) -> dict:
    return json.loads((CONTRACTS_DIR / rel).read_text(encoding="utf-8"))


@pytest.mark.parametrize("model,rel", [(m, r) for m, rels in EXAMPLES.items() for r in rels])
def test_examples_are_valid(model, rel):
    model.model_validate(load(rel))


def test_every_schema_is_committed_and_current():
    for rel, schema in all_schemas().items():
        path = CONTRACTS_DIR / rel
        assert path.is_file(), f"missing {rel}: python -m scada_engine.contract"
        assert json.loads(path.read_text(encoding="utf-8")) == schema, f"stale {rel}: python -m scada_engine.contract"
    assert set(SCHEMAS) == {"telemetry/plc-tags-v1.schema.json", "telemetry/plc-readings-v1.schema.json", "telemetry/telemetry-event.schema.json", "tags/tag-binding.schema.json",
                            "tags/plc-tag-map-v1.schema.json",
                            "commands/command-request.schema.json", "events/event-envelope.schema.json"}


REQUIRED = {
    "telemetry/telemetry-event.schema.json": {"eventId", "eventType", "version", "organizationId", "deviceId", "occurredAt", "serverReceivedAt", "values", "quality"},
    "tags/tag-binding.schema.json": {"projectId", "deviceId", "tag", "sourceField", "dataType", "engineeringUnit", "access"},
    "commands/command-request.schema.json": {"commandId", "deviceId", "projectId", "tag", "action", "value", "requestedBy", "expiry", "idempotency"},
    "events/event-envelope.schema.json": {"eventId", "eventType", "source", "occurredAt", "organizationId", "data"},
    "telemetry/plc-tags-v1.schema.json": {"format", "projectId", "deviceId", "capturedAt"},
    "telemetry/plc-readings-v1.schema.json": {"capturedAt"},
}


@pytest.mark.parametrize("rel", sorted(REQUIRED))
def test_required_fields_and_closed_objects(rel):
    schema = load(rel)
    assert REQUIRED[rel] <= set(schema["required"]) | ({"version"} if "version" in schema["properties"] else set())
    assert schema["additionalProperties"] is False
    assert schema["x-contract-version"] == 1 and schema["$id"].endswith(rel)


def mutated(rel, fn):
    d = copy.deepcopy(load(rel))
    fn(d)
    return d


TEL_C, TEL_G = EXAMPLES[TelemetryEvent]
TAG_C, TAG_G = EXAMPLES[TagBinding]
CMD = EXAMPLES[CommandRequest][0]
EV_CMD, EV_PRES = EXAMPLES[EventEnvelope]

INVALID = [
    (TelemetryEvent, TEL_C, lambda d: d.pop("serverReceivedAt")),
    (TelemetryEvent, TEL_C, lambda d: d.update(extra="x")),
    (TelemetryEvent, TEL_C, lambda d: d["values"].update(DI1="true")),          # string, not bool
    (TelemetryEvent, TEL_C, lambda d: d["values"].update(AI1=True)),            # bool, not volts
    (TelemetryEvent, TEL_C, lambda d: d["values"].update(DI17=True)),           # beyond IO_LIMITS
    (TelemetryEvent, TEL_C, lambda d: d["values"].update(temperature=1)),       # invented field
    (TelemetryEvent, TEL_C, lambda d: d.update(values={})),
    (TelemetryEvent, TEL_C, lambda d: d.update(organizationId="acme")),
    (TelemetryEvent, TEL_C, lambda d: d.update(quality="perfect")),
    (TelemetryEvent, TEL_C, lambda d: d.update(version=2)),
    (TelemetryEvent, TEL_C, lambda d: d.update(siteTopic="capuf/x")),
    (TelemetryEvent, TEL_G, lambda d: d["values"].update(bgl_m=1.0)),           # wire name, not Core's stored name
    (TelemetryEvent, TEL_G, lambda d: d["values"].update(levelStatus=3)),
    (TelemetryEvent, TEL_G, lambda d: d.pop("siteTopic")),
    (TagBinding, TAG_C, lambda d: d.update(dataType="number")),
    (TagBinding, TAG_C, lambda d: d.update(access="read_write")),               # DI is not writable
    (TagBinding, TAG_C, lambda d: d.update(sourceField="DO17")),
    (TagBinding, TAG_C, lambda d: d.pop("engineeringUnit")),
    (TagBinding, TAG_C, lambda d: d.pop("controllerId")),
    (TagBinding, TAG_C, lambda d: d.update(tag="bad tag!")),
    (TagBinding, TAG_G, lambda d: d.update(access="read_write")),
    (TagBinding, TAG_G, lambda d: d.update(sourceField="water_level_bgl_m")),
    (CommandRequest, CMD, lambda d: d.update(value=5)),                         # DO is 0/1
    (CommandRequest, CMD, lambda d: d.update(value="on")),
    (CommandRequest, CMD, lambda d: d.update(channel="DI1")),
    (CommandRequest, CMD, lambda d: d.update(action="pulse")),
    (CommandRequest, CMD, lambda d: d["requestedBy"].update(source="client")),
    (CommandRequest, CMD, lambda d: d.update(expiry="2026-12-19T08:31:00")),    # no timezone
    (CommandRequest, CMD, lambda d: d["idempotency"].update(key="x" * 65)),
    (CommandRequest, CMD, lambda d: d.pop("idempotency")),
    (EventEnvelope, EV_CMD, lambda d: d.update(source="scada-engine")),
    (EventEnvelope, EV_CMD, lambda d: d["data"].update(status="DONE")),
    (EventEnvelope, EV_CMD, lambda d: d["data"].update(failureReason="gremlins")),
    (EventEnvelope, EV_CMD, lambda d: d.pop("deviceId")),
    (EventEnvelope, EV_PRES, lambda d: d["data"].update(state="online")),
    (EventEnvelope, EV_PRES, lambda d: d.update(eventType="scada.event")),      # needs projectId + engine source
]


@pytest.mark.parametrize("model,rel,fn", INVALID)
def test_invalid_payloads_rejected(model, rel, fn):
    with pytest.raises(ValidationError):
        model.model_validate(mutated(rel, fn))


def test_command_request_is_built_server_side():
    uid, pid, did = "64b7f0c2a1b2c3d4e5f60718", "64b7f0c2a1b2c3d4e5f60720", "64b7f0c2a1b2c3d4e5f60719"
    now = datetime(2026, 12, 19, tzinfo=timezone.utc)
    inp = CommandRequestInput(tag="PUMP1_START", action="write", value=True, idempotencyKey="k1")
    req = build_command_request(inp, user_id=uid, project_id=pid, device_id=did, channel="DO1",
                                command_id=str(uuid.uuid4()), now=now)
    assert req.requestedBy.userId == uid and req.requestedBy.source == "server"
    assert req.expiry == now + timedelta(seconds=60)
    assert core_command_body(req) == {"channel": "DO1", "value": True, "clientRequestId": "k1"}
    with pytest.raises(ValidationError):   # clients cannot supply requestedBy
        CommandRequestInput.model_validate({**inp.model_dump(), "requestedBy": {"userId": uid}})
    with pytest.raises(ValueError):
        build_command_request(inp, user_id=uid, project_id=pid, device_id=did, channel="DO1",
                              command_id=str(uuid.uuid4()), ttl=timedelta(minutes=6))
