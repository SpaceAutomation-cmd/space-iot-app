"""Versioned integration contracts (Phase 0 Task 5). The JSON Schemas in ../contracts/ are generated
from these models (python -m scada_engine.contract); a test fails if they are stale.

Every field maps to a real SpaceIoT Core field (see contracts/api/API_CONTRACTS.md). Mappings that
need a Core change are marked PENDING there; no device or MQTT field is invented.
"""
from __future__ import annotations

import re as _re
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictFloat, StrictInt, model_validator

from .models import CHANNEL_PATTERN, CONTROLLER_ID_PATTERN, GROUND_FIELDS, TAG_PATTERN

CONTRACT_VERSION = 1
OBJECT_ID = r"^[0-9a-f]{24}$"
UUID = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
SITE_TOPIC = r"^[A-Za-z0-9_./-]{1,160}$"

DIGITAL = r"^(DI|DO)([1-9]|1[0-6])$"
ANALOG = r"^(AI[1-8]|AO[12])$"
WRITABLE = r"^(DO([1-9]|1[0-6])|AO[12])$"
GROUND_STRING_FIELDS = {"levelStatus", "temperatureStatus"}

# Core models/ControllerCommand.ts and services/controllerPresence.ts
COMMAND_STATUSES = ("PENDING", "SENT", "ACKNOWLEDGED", "CONFIRMED", "REJECTED", "TIMEOUT", "FAILED", "SUPERSEDED", "CANCELLED")
COMMAND_FAILURE_REASONS = ("publish_failed", "broker_disconnected", "controller_rebooted", "device_deleted")
PRESENCE_STATES = ("never_connected", "connected", "disconnected")
MAX_COMMAND_EXPIRY = timedelta(minutes=5)

_DIGITAL, _ANALOG, _WRITABLE, _CHANNEL = (_re.compile(p) for p in (DIGITAL, ANALOG, WRITABLE, CHANNEL_PATTERN))
Scalar = Union[StrictBool, StrictInt, StrictFloat, str, None]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


# ─── Telemetry event ─────────────────────────────────────────────────────────

class TelemetryEvent(_Strict):
    """A normalized reading, produced by SpaceIoT Core AFTER its own validation (PENDING: Core
    does not publish these yet). Rejected device payloads are never turned into events."""
    model_config = ConfigDict(extra="forbid", title="TelemetryEvent")

    eventId: str = Field(pattern=UUID)
    eventType: Literal["telemetry.controller.state", "telemetry.ground.reading"]
    version: Literal[1] = 1
    organizationId: str = Field(pattern=OBJECT_ID, description="Tenant = SpaceIoT Core owner user id (Core has no organization model yet)")
    deviceId: str = Field(pattern=OBJECT_ID, description="networkdevices._id (controller) or groundsites._id (ground)")
    occurredAt: datetime = Field(description="When the reading was taken. Current firmware has no clock, so this is Core's receive time (timeSource=server)")
    serverReceivedAt: datetime
    timeSource: Literal["server", "device"] = "server"
    values: dict[str, Scalar] = Field(max_length=64, description="Controller: DI*/DO* booleans, AI*/AO* volts. Ground: Core's stored field names")
    quality: Literal["good", "uncertain", "bad"]
    qualityReason: str | None = Field(default=None, max_length=48, description="e.g. reboot, stale, under_range, adc_error")
    controllerId: str | None = Field(default=None, pattern=CONTROLLER_ID_PATTERN)
    siteTopic: str | None = Field(default=None, pattern=SITE_TOPIC)
    reason: Literal["interval", "change", "reboot"] | None = None
    uptimeS: int | None = Field(default=None, ge=0)
    protocolVersion: int | None = Field(default=None, ge=1, le=9)
    seq: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _by_type(self) -> "TelemetryEvent":
        if not self.values:
            raise ValueError("values must not be empty")
        if self.eventType == "telemetry.controller.state":
            if not self.controllerId or self.siteTopic:
                raise ValueError("a controller event needs controllerId and no siteTopic")
            for k, v in self.values.items():
                if _DIGITAL.match(k):
                    if not isinstance(v, bool):
                        raise ValueError(f"{k} must be a boolean")
                elif _ANALOG.match(k):
                    if isinstance(v, bool) or not isinstance(v, (int, float)):
                        raise ValueError(f"{k} must be a number (volts)")
                else:
                    raise ValueError(f"unknown controller channel {k}")
        else:
            if not self.siteTopic or self.controllerId:
                raise ValueError("a ground event needs siteTopic and no controllerId")
            for k, v in self.values.items():
                if k not in GROUND_FIELDS:
                    raise ValueError(f"unknown ground field {k}")
                if k in GROUND_STRING_FIELDS:
                    if v is not None and not isinstance(v, str):
                        raise ValueError(f"{k} must be a string")
                elif v is not None and (isinstance(v, bool) or not isinstance(v, (int, float))):
                    raise ValueError(f"{k} must be a number")
        if self.serverReceivedAt < self.occurredAt - timedelta(minutes=5):
            raise ValueError("serverReceivedAt is before occurredAt")
        return self


# ─── Tag binding ─────────────────────────────────────────────────────────────

class TagBinding(_Strict):
    """A stored binding (scada_tag_bindings) from a project tag to a Core data point."""
    model_config = ConfigDict(extra="forbid", title="TagBinding")

    projectId: str = Field(pattern=OBJECT_ID)
    deviceId: str = Field(pattern=OBJECT_ID)
    deviceKind: Literal["controller", "ground"]
    tag: str = Field(pattern=TAG_PATTERN)
    sourceField: str = Field(min_length=2, max_length=32, description="Controller channel DI1..AO2, or a ground field")
    dataType: Literal["bool", "number", "string"]
    engineeringUnit: str | None = Field(max_length=16, description="Required key; null when the value has no unit")
    access: Literal["read", "read_write"]
    controllerId: str | None = Field(default=None, pattern=CONTROLLER_ID_PATTERN)
    siteTopic: str | None = Field(default=None, pattern=SITE_TOPIC)
    description: str | None = Field(default=None, max_length=200)
    decimals: int | None = Field(default=None, ge=0, le=4)

    @model_validator(mode="after")
    def _consistent(self) -> "TagBinding":
        if self.deviceKind == "controller":
            if not self.controllerId or self.siteTopic:
                raise ValueError("a controller binding needs controllerId and no siteTopic")
            if not _CHANNEL.match(self.sourceField):
                raise ValueError("sourceField must be a controller channel (DI1-DI16, DO1-DO16, AI1-AI8, AO1-AO2)")
            want = "bool" if _DIGITAL.match(self.sourceField) else "number"
            if self.dataType != want:
                raise ValueError(f"{self.sourceField} is {want}")
            if self.access == "read_write" and not _WRITABLE.match(self.sourceField):
                raise ValueError("only DO and AO channels can be read_write")
        else:
            if not self.siteTopic or self.controllerId:
                raise ValueError("a ground binding needs siteTopic and no controllerId")
            if self.sourceField not in GROUND_FIELDS:
                raise ValueError(f"sourceField must be one of {', '.join(GROUND_FIELDS)}")
            want = "string" if self.sourceField in GROUND_STRING_FIELDS else "number"
            if self.dataType != want:
                raise ValueError(f"{self.sourceField} is {want}")
            if self.access != "read":
                raise ValueError("ground fields are read-only")
        return self


# ─── Command request ─────────────────────────────────────────────────────────

class RequestedBy(_Strict):
    userId: str = Field(pattern=OBJECT_ID)
    source: Literal["server"] = Field(default="server", description="Always set by the engine from the verified access token, never from client input")


class Idempotency(_Strict):
    key: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.:-]+$", description="Core clientRequestId (unique per device)")
    scope: Literal["device"] = "device"


class CommandRequest(_Strict):
    """A request to write a DO/AO channel through SpaceIoT Core's command API (Phase 0: contract
    only; the engine does not send commands)."""
    model_config = ConfigDict(extra="forbid", title="CommandRequest")

    commandId: str = Field(pattern=UUID)
    deviceId: str = Field(pattern=OBJECT_ID)
    projectId: str = Field(pattern=OBJECT_ID)
    tag: str = Field(pattern=TAG_PATTERN)
    action: Literal["write"]
    value: StrictBool | StrictInt | StrictFloat
    requestedBy: RequestedBy
    expiry: datetime = Field(description="Request is void after this time (max 5 min ahead). Core then applies its own 15 s confirmation timeout")
    idempotency: Idempotency
    channel: str | None = Field(default=None, pattern=WRITABLE, description="Resolved from the tag binding (DO1..DO16, AO1..AO2)")

    @model_validator(mode="after")
    def _value_matches_channel(self) -> "CommandRequest":
        if self.channel and self.channel.startswith("DO"):
            if not (isinstance(self.value, bool) or self.value in (0, 1)):
                raise ValueError("a DO value is true/false (or 0/1)")
        if self.expiry.tzinfo is None:
            raise ValueError("expiry must include a timezone")
        return self


class CommandRequestInput(_Strict):
    """What a client may send. requestedBy, commandId and expiry are never taken from clients."""
    tag: str = Field(pattern=TAG_PATTERN)
    action: Literal["write"]
    value: StrictBool | StrictInt | StrictFloat
    idempotencyKey: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.:-]+$")


def build_command_request(inp: CommandRequestInput, *, user_id: str, project_id: str, device_id: str,
                          channel: str, command_id: str, now: datetime | None = None,
                          ttl: timedelta = timedelta(seconds=60)) -> CommandRequest:
    if ttl <= timedelta(0) or ttl > MAX_COMMAND_EXPIRY:
        raise ValueError("ttl must be between 0 and 5 minutes")
    now = now or datetime.now(timezone.utc)
    return CommandRequest(commandId=command_id, deviceId=device_id, projectId=project_id, tag=inp.tag, action=inp.action,
                          value=inp.value, requestedBy=RequestedBy(userId=user_id), expiry=now + ttl,
                          idempotency=Idempotency(key=inp.idempotencyKey), channel=channel)


def core_command_body(req: CommandRequest) -> dict[str, Any]:
    """Body for Core's existing POST /api/controllers/:deviceId/commands (strict zod schema there:
    {channel, value, clientRequestId})."""
    if not req.channel:
        raise ValueError("channel must be resolved from the tag binding first")
    return {"channel": req.channel, "value": req.value, "clientRequestId": req.idempotency.key}


# ─── Event envelope ──────────────────────────────────────────────────────────

class CommandStatusData(_Strict):
    commandId: str = Field(pattern=UUID)
    status: Literal[COMMAND_STATUSES]  # type: ignore[valid-type]
    channel: str | None = Field(default=None, pattern=WRITABLE)
    failureReason: Literal[COMMAND_FAILURE_REASONS] | None = None  # type: ignore[valid-type]
    rejectCode: str | None = Field(default=None, pattern=r"^[a-z0-9_]{1,32}$")
    observedValue: float | None = None


class DevicePresenceData(_Strict):
    state: Literal[PRESENCE_STATES]  # type: ignore[valid-type]
    online: bool


class EventEnvelope(_Strict):
    """Wrapper for internal events (device status, command status, engine audit events)."""
    model_config = ConfigDict(extra="forbid", title="EventEnvelope")

    eventId: str = Field(pattern=UUID)
    eventType: Literal["device.presence", "command.status", "scada.event"]
    version: Literal[1] = 1
    source: Literal["spaceiot-core", "scada-engine"]
    occurredAt: datetime
    organizationId: str = Field(pattern=OBJECT_ID)
    deviceId: str | None = Field(default=None, pattern=OBJECT_ID)
    projectId: str | None = Field(default=None, pattern=OBJECT_ID)
    correlationId: str | None = Field(default=None, max_length=64, description="e.g. the commandId")
    data: dict[str, Any] = Field(max_length=50)

    @model_validator(mode="after")
    def _data_shape(self) -> "EventEnvelope":
        if self.eventType == "command.status":
            if self.source != "spaceiot-core" or not self.deviceId:
                raise ValueError("command.status comes from spaceiot-core and names a deviceId")
            CommandStatusData.model_validate(self.data)
        elif self.eventType == "device.presence":
            if self.source != "spaceiot-core" or not self.deviceId:
                raise ValueError("device.presence comes from spaceiot-core and names a deviceId")
            DevicePresenceData.model_validate(self.data)
        elif self.source != "scada-engine" or not self.projectId:
            raise ValueError("scada.event comes from scada-engine and names a projectId")
        return self


# ─── PLC tag snapshot (Phase 1A) ─────────────────────────────────────────────

PLC_TAGS_FORMAT = "spaceiot-plc-tags-v1"
MAX_SNAPSHOT_POINTS = 4096
# Largest magnitude a raw PLC value may have (a 32-bit register pair, signed or unsigned, fits).
# NaN, Infinity and anything larger are rejected with 422 (never a 500 or invalid JSON on the stream).
RAW_LIMIT = 4_294_967_296
# Largest magnitude of a decoded float32 register pair (Phase 2A hardening Batch 2: float32 tags, e.g.
# energy meter kWh). Anything larger cannot come from a float32 and is rejected with 422.
FLOAT32_MAX = 3.4028234663852886e38
RawInt = Annotated[StrictInt, Field(ge=-RAW_LIMIT, le=RAW_LIMIT)]
RawFloat = Annotated[StrictFloat, Field(ge=-FLOAT32_MAX, le=FLOAT32_MAX, allow_inf_nan=False)]
RawValue = Union[StrictBool, RawInt, RawFloat, None]
RAW_DESCRIPTION = ("di/do: bool or 0/1; ai: the decoded register value (integer within +/-4294967296, or a finite "
                   "float32), 0/1 for a bit tag")
# Point errors a gateway may report. invalid_raw: the register(s) decoded to no usable number (e.g. a float32 NaN).
POINT_ERRORS = ("read_error", "timeout", "illegal_address", "device_busy", "invalid_raw")
PointError = Literal["read_error", "timeout", "illegal_address", "device_busy", "invalid_raw"]


# ─── Modbus register encoding of an AI tag (Phase 2A hardening Batch 2, P1-9) ──

MODBUS_DATA_TYPES = ("uint16", "int16", "uint32", "int32", "float32", "bit")
WORD_ORDERS = ("ABCD", "CDAB", "BADC", "DCBA")
REGISTER_WIDTH = {"uint16": 1, "int16": 1, "uint32": 2, "int32": 2, "float32": 2, "bit": 1}
ModbusDataType = Literal["uint16", "int16", "uint32", "int32", "float32", "bit"]
WordOrder = Literal["ABCD", "CDAB", "BADC", "DCBA"]


def check_encoding(data_type: str, word_order: str, bit_index: int | None) -> None:
    """Raise ValueError when an AI tag's register encoding is inconsistent."""
    if data_type == "bit":
        if bit_index is None:
            raise ValueError("bitIndex (0..15) is required when dataType is bit")
    elif bit_index is not None:
        raise ValueError("bitIndex applies to dataType bit only")
    if REGISTER_WIDTH[data_type] == 1 and word_order != "ABCD":
        raise ValueError("wordOrder applies to 32-bit types (uint32, int32, float32) only")


class ModbusEncoding(_Strict):
    """How a local gateway decodes an AI tag from Modbus registers.

    uint16 / int16 / bit read one register at the tag address; uint32 / int32 / float32 read two
    consecutive registers (address and address + 1). wordOrder names the byte order of the value as it
    sits in those two registers, A being the most significant byte: ABCD = big-endian (Modbus default),
    CDAB = word swapped, BADC = byte swapped, DCBA = little-endian. bit extracts bit bitIndex (0 = least
    significant) of the register as 0 / 1."""
    dataType: ModbusDataType = "uint16"
    wordOrder: WordOrder = "ABCD"
    bitIndex: int | None = Field(default=None, ge=0, le=15)

    @model_validator(mode="after")
    def _consistent(self) -> "ModbusEncoding":
        check_encoding(self.dataType, self.wordOrder, self.bitIndex)
        return self

    @property
    def registers(self) -> int:
        return REGISTER_WIDTH[self.dataType]


class PlcPoint(_Strict):
    area: Literal["di", "do", "ai"]
    address: int = Field(ge=0, le=65535, description="0-based Modbus protocol address")
    raw: RawValue = Field(default=None, description=RAW_DESCRIPTION)
    error: PointError | None = None

    @model_validator(mode="after")
    def _raw_or_error(self) -> "PlcPoint":
        if self.error is None and self.raw is None:
            raise ValueError("a point needs raw or error")
        if self.error is None and self.area in ("di", "do") and not (isinstance(self.raw, bool) or self.raw in (0, 1)):
            raise ValueError("di/do raw must be true/false or 0/1")
        if self.error is None and self.area == "ai" and isinstance(self.raw, bool):
            raise ValueError("ai raw must be a number")
        return self


class PlcTagsSnapshot(_Strict):
    """What a local SpaceIoT PLC gateway or desktop collector pushes to
    POST /api/v1/scada/ingest/plc-tags. The tenant is derived from the registered device,
    never from this payload."""
    model_config = ConfigDict(extra="forbid", title="PlcTagsSnapshot")

    format: Literal["spaceiot-plc-tags-v1"]
    projectId: str = Field(pattern=OBJECT_ID)
    deviceId: str = Field(pattern=OBJECT_ID, description="scada_plc_devices._id")
    capturedAt: datetime = Field(description="Gateway read time, with timezone")
    gatewayId: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.:-]{1,64}$")
    sequence: int | None = Field(default=None, ge=0)
    commStatus: Literal["ok", "comm_error"] = "ok"
    simulation: bool = False
    points: list[PlcPoint] = Field(default_factory=list, max_length=MAX_SNAPSHOT_POINTS)

    @model_validator(mode="after")
    def _checks(self) -> "PlcTagsSnapshot":
        if self.capturedAt.tzinfo is None:
            raise ValueError("capturedAt must include a timezone")
        if self.commStatus == "ok" and not self.points:
            raise ValueError("points must not be empty unless commStatus is comm_error")
        seen = set()
        for p in self.points:
            k = (p.area, p.address)
            if k in seen:
                raise ValueError(f"duplicate point {p.area}:{p.address}")
            seen.add(k)
        return self


PLC_READINGS_FORMAT = "spaceiot-plc-readings-v1"
TAG_ID_PATTERN = r"^modbus:[0-9a-f]{24}:(di|do|ai):\d{1,5}$"
MAX_BATCH_DEVICES = 64


class PlcReading(_Strict):
    """One raw reading addressed by its stable tag id (modbus:<device_id>:<area>:<address>)."""
    tagId: str = Field(pattern=TAG_ID_PATTERN)
    raw: RawValue = Field(default=None, description=RAW_DESCRIPTION)
    error: PointError | None = None
    quality: Literal["GOOD", "BAD"] | None = Field(default=None, description="Gateway hint; BAD without error means read_error. "
                                                                              "The engine decides the final quality.")
    ts: datetime | None = Field(default=None, description="Read time of this value (with timezone); default capturedAt")

    @model_validator(mode="after")
    def _raw_or_error(self) -> "PlcReading":
        if self.quality == "BAD" and self.error is None:
            self.error = "read_error"
        if self.error is None and self.raw is None:
            raise ValueError("a reading needs raw or error")
        area = self.tagId.split(":")[2]
        if self.error is None and area in ("di", "do") and not (isinstance(self.raw, bool) or self.raw in (0, 1)):
            raise ValueError("di/do raw must be true/false or 0/1")
        if self.error is None and area == "ai" and isinstance(self.raw, bool):
            raise ValueError("ai raw must be a number")
        if self.ts is not None and self.ts.tzinfo is None:
            raise ValueError("ts must include a timezone")
        return self


class PlcDeviceStatus(_Strict):
    deviceId: str = Field(pattern=OBJECT_ID, description="scada_plc_devices._id")
    commStatus: Literal["ok", "comm_error"] = "ok"


class PlcReadingsBatch(_Strict):
    """What a local SpaceIoT PLC gateway pushes to POST /api/v1/scada/projects/{id}/ingest
    (Authorization: Bearer <SpaceIoT access token or gateway token>). The project comes from the URL;
    the tenant from the project, never from this payload."""
    model_config = ConfigDict(extra="forbid", title="PlcReadingsBatch")

    format: Literal["spaceiot-plc-readings-v1"] = PLC_READINGS_FORMAT
    capturedAt: datetime = Field(description="Gateway poll time, with timezone")
    gatewayId: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.:-]{1,64}$")
    sequence: int | None = Field(default=None, ge=0)
    simulation: bool = Field(default=False, description="false for real PLC values")
    devices: list[PlcDeviceStatus] = Field(default_factory=list, max_length=MAX_BATCH_DEVICES,
                                           description="Per-PLC link status; comm_error marks every tag of that PLC BAD")
    readings: list[PlcReading] = Field(default_factory=list, max_length=MAX_SNAPSHOT_POINTS)

    @model_validator(mode="after")
    def _checks(self) -> "PlcReadingsBatch":
        if self.capturedAt.tzinfo is None:
            raise ValueError("capturedAt must include a timezone")
        if not self.readings and not any(d.commStatus == "comm_error" for d in self.devices):
            raise ValueError("readings must not be empty unless a device reports comm_error")
        ids = [r.tagId for r in self.readings]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate tagId in readings")
        devs = [d.deviceId for d in self.devices]
        if len(devs) != len(set(devs)):
            raise ValueError("duplicate deviceId in devices")
        return self


class GatewayTagMapping(_Strict):
    """One entry of GET /api/v1/scada/projects/{id}/tags: where a tag lives on its PLC and how the local
    gateway decodes it. dataType is the value kind (bool / number, unchanged since Phase 1C); encoding
    is the Modbus register encoding of an AI tag (null for DI / DO)."""
    model_config = ConfigDict(extra="forbid", title="GatewayTagMapping")

    tagId: str = Field(pattern=TAG_ID_PATTERN)
    alias: str = Field(pattern=TAG_PATTERN)
    deviceId: str = Field(pattern=OBJECT_ID)
    area: Literal["di", "do", "ai"]
    address: int = Field(ge=0, le=65535)
    dataType: Literal["bool", "number"]
    encoding: ModbusEncoding | None = None

    @model_validator(mode="after")
    def _ai_only(self) -> "GatewayTagMapping":
        if self.encoding is not None and self.area != "ai":
            raise ValueError("encoding applies to AI tags only")
        if self.encoding is not None and self.address + self.encoding.registers - 1 > 65535:
            raise ValueError("a 32-bit tag needs two registers within 0..65535")
        return self


SCHEMAS: dict[str, type[BaseModel]] = {
    "telemetry/plc-tags-v1.schema.json": PlcTagsSnapshot,
    "telemetry/plc-readings-v1.schema.json": PlcReadingsBatch,
    "telemetry/telemetry-event.schema.json": TelemetryEvent,
    "tags/tag-binding.schema.json": TagBinding,
    "tags/plc-tag-map-v1.schema.json": GatewayTagMapping,
    "commands/command-request.schema.json": CommandRequest,
    "events/event-envelope.schema.json": EventEnvelope,
}
