"""Standalone PLC device and tag registry models (Phase 1A).

Space Automation SCADA's own Modbus TCP PLC registry: `scada_plc_devices` and `scada_plc_tags`.
It is independent of SpaceIoT Core's device registry and of the 4G controller and Ground
Monitoring logic. The engine never connects to a PLC (`plcDirectPoll: false`). Values arrive from a
local SpaceIoT PLC gateway or desktop collector (`spaceiot-plc-tags-v1`) or from the offline
simulator.

Areas (Modbus TCP, 0-based protocol addresses):
  di  discrete inputs  (FC 2)  bool
  do  coils            (FC 1)  bool, read-only supervision in Phase 1A
  ai  input registers  (FC 4)  number, linear scaling rawMin/rawMax -> euMin/euMax
      or holding registers (FC 3) when the device sets aiRegister="holding" (Phase 1C, still read-only)

Stable tag id: modbus:<device_id>:<area>:<address>, e.g. modbus:64b7f0c2a1b2c3d4e5f60719:ai:30.
"""
from __future__ import annotations

import ipaddress
import math
import re
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .models import TAG_PATTERN

AREAS = ("di", "do", "ai")
Area = Literal["di", "do", "ai"]
MAX_ADDRESS = 65535
MAX_COUNTS = {"di": 1024, "do": 1024, "ai": 512}
MAX_DEVICES_PER_PROJECT = 64
MAX_TAGS_PER_PROJECT = 10000

# Quality codes of the live runtime.
GOOD, BAD, STALE = "GOOD", "BAD", "STALE"
POINT_ERRORS = ("read_error", "timeout", "illegal_address", "device_busy")

TAG_ID_RE = re.compile(r"^modbus:([0-9a-f]{24}):(di|do|ai):(\d{1,5})$")
PREFIX_PATTERN = r"^[A-Za-z][A-Za-z0-9_]{0,23}$"
_HOSTNAME = re.compile(r"^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")


def tag_id(device_id: str, area: str, address: int) -> str:
    return f"modbus:{device_id}:{area}:{address}"


def parse_tag_id(value: str) -> tuple[str, str, int] | None:
    m = TAG_ID_RE.match(value or "")
    if not m or int(m.group(3)) > MAX_ADDRESS:
        return None
    return m.group(1), m.group(2), int(m.group(3))


def default_alias(prefix: str, area: str, address: int) -> str:
    return f"{prefix}_{area.upper()}{address}"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


# ─── Devices ─────────────────────────────────────────────────────────────────

class ModbusArea(_Strict):
    start: int = Field(default=0, ge=0, le=MAX_ADDRESS, description="First 0-based protocol address")
    count: int = Field(default=0, ge=0)


class PlcDeviceIn(_Strict):
    """Create / replace (PUT) a Modbus TCP PLC profile."""
    name: str = Field(min_length=1, max_length=80)
    tagPrefix: str = Field(pattern=PREFIX_PATTERN, description="Prefix of generated aliases, unique per project")
    protocol: Literal["modbus_tcp"] = "modbus_tcp"
    host: str = Field(min_length=1, max_length=253, description="IP address or hostname as seen by the local gateway")
    port: int = Field(default=502, ge=1, le=65535)
    unitId: int = Field(default=1, ge=0, le=255)
    di: ModbusArea = Field(default_factory=ModbusArea)
    do: ModbusArea = Field(default_factory=ModbusArea)
    ai: ModbusArea = Field(default_factory=ModbusArea)
    aiRegister: Literal["input", "holding"] = Field(
        default="input", description="Modbus table the gateway reads for the AI area: input registers (FC 4) or holding registers (FC 3)")
    pollIntervalMs: int = Field(default=1000, ge=100, le=60000, description="Gateway poll interval (informational)")
    enabled: bool = True
    description: str | None = Field(default=None, max_length=200)

    @field_validator("host")
    @classmethod
    def _host(cls, v: str) -> str:
        try:
            ipaddress.ip_address(v)
            return v
        except ValueError:
            pass
        if not _HOSTNAME.match(v):
            raise ValueError("host must be an IP address or a hostname (no scheme, port or path)")
        return v.lower()

    @model_validator(mode="after")
    def _ranges(self) -> "PlcDeviceIn":
        for area in AREAS:
            a: ModbusArea = getattr(self, area)
            if a.count > MAX_COUNTS[area]:
                raise ValueError(f"{area}.count must be at most {MAX_COUNTS[area]}")
            if a.count and a.start + a.count - 1 > MAX_ADDRESS:
                raise ValueError(f"{area} range ends beyond address {MAX_ADDRESS}")
        if not any(getattr(self, a).count for a in AREAS):
            raise ValueError("a PLC needs at least one DI, DO or AI point")
        return self


def address_in_device(device: dict[str, Any], area: str, address: int) -> bool:
    a = device.get(area) or {}
    start, count = int(a.get("start", 0)), int(a.get("count", 0))
    return count > 0 and start <= address < start + count


# ─── Tags ────────────────────────────────────────────────────────────────────

class Scaling(_Strict):
    rawMin: float = 0
    rawMax: float = 65535
    euMin: float = 0
    euMax: float = 65535

    @model_validator(mode="after")
    def _spans(self) -> "Scaling":
        vals = (self.rawMin, self.rawMax, self.euMin, self.euMax)
        if not all(math.isfinite(v) for v in vals):
            raise ValueError("scaling values must be finite")
        if self.rawMin == self.rawMax:
            raise ValueError("rawMin and rawMax must differ")
        if self.euMin == self.euMax:
            raise ValueError("euMin and euMax must differ")
        return self


class Diagnostics(_Strict):
    """kind '4-20mA': rawMin is 4 mA and rawMax is 20 mA. A current below wireBreakBelowMa is a wire
    break, one above overRangeAboveMa is out of range (both BAD; NAMUR NE 43 defaults)."""
    kind: Literal["none", "4-20mA"] = "none"
    wireBreakBelowMa: float = Field(default=3.6, ge=0, le=4)
    overRangeAboveMa: float = Field(default=21.0, ge=20, le=24)


class PlcTagEdit(_Strict):
    """Editable fields (PUT). Area, address and tag id never change."""
    alias: str | None = Field(default=None, pattern=TAG_PATTERN)
    description: str | None = Field(default=None, max_length=200)
    engineeringUnit: str | None = Field(default=None, max_length=16)
    scaling: Scaling | None = None
    diagnostics: Diagnostics | None = None
    historyDeadband: float | None = Field(default=None, ge=0, description="Absolute EU deadband; default = SCADA_HISTORY_DEADBAND_PERCENT of the EU span")


class PlcTagCreate(PlcTagEdit):
    deviceId: str = Field(pattern=r"^[0-9a-f]{24}$")
    area: Area
    address: int = Field(ge=0, le=MAX_ADDRESS)


def check_tag_fields(area: str, edit: PlcTagEdit) -> None:
    if area != "ai" and (edit.scaling is not None or (edit.diagnostics and edit.diagnostics.kind != "none")
                         or edit.historyDeadband is not None):
        raise ValueError("scaling, diagnostics and historyDeadband apply to AI tags only")


# ─── Evaluation (pure) ───────────────────────────────────────────────────────

@dataclass(frozen=True)
class Evaluated:
    value: bool | float | None
    quality: str
    reason: str | None


def evaluate(tag: dict[str, Any], raw: Any, error: str | None = None) -> Evaluated:
    """Raw point -> engineering value + quality (GOOD / BAD). STALE is decided by the runtime."""
    if error:
        return Evaluated(None, BAD, error)
    if tag["area"] in ("di", "do"):
        if isinstance(raw, bool):
            return Evaluated(raw, GOOD, None)
        if isinstance(raw, int) and raw in (0, 1):
            return Evaluated(bool(raw), GOOD, None)
        return Evaluated(None, BAD, "invalid_raw")
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
        return Evaluated(None, BAD, "invalid_raw")
    sc = tag.get("scaling") or Scaling().model_dump()
    frac = (raw - sc["rawMin"]) / (sc["rawMax"] - sc["rawMin"])
    value = sc["euMin"] + frac * (sc["euMax"] - sc["euMin"])
    value = round(value, 6)
    diag = tag.get("diagnostics") or {}
    if diag.get("kind") == "4-20mA":
        ma = 4 + frac * 16
        if ma < diag.get("wireBreakBelowMa", 3.6):
            return Evaluated(value, BAD, "wire_break")
        if ma > diag.get("overRangeAboveMa", 21.0):
            return Evaluated(value, BAD, "out_of_range")
    return Evaluated(value, GOOD, None)


def deadband_for(tag: dict[str, Any], percent: float) -> float:
    if tag.get("historyDeadband") is not None:
        return float(tag["historyDeadband"])
    sc = tag.get("scaling") or Scaling().model_dump()
    return abs(sc["euMax"] - sc["euMin"]) * percent / 100.0
