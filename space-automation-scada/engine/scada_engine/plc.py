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
      Register encoding per tag (Phase 2A hardening Batch 2): dataType uint16 (default) | int16 | uint32 |
      int32 | float32 | bit, wordOrder for the 32-bit types, bitIndex for bit. The local gateway decodes
      the registers; the engine checks the decoded value fits the type and scales it.

Quality: GOOD | UNCERTAIN | BAD here; STALE is decided by the live runtime. 4-20 mA loops (NAMUR NE 43):
  below wireBreakBelowMa (3.6)          BAD wire_break          value null
  wireBreakBelowMa .. 4 mA              UNCERTAIN under_range   value clamped to euMin
  4 .. 20 mA                            GOOD
  20 mA .. overRangeAboveMa (21)        UNCERTAIN over_range    value clamped to euMax
  above overRangeAboveMa                BAD out_of_range        value null
  The scaled value before clamping is kept as unclampedValue.

Stable tag id: modbus:<device_id>:<area>:<address>, e.g. modbus:64b7f0c2a1b2c3d4e5f60719:ai:30.
"""
from __future__ import annotations

import ipaddress
import math
import re
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator, model_validator

from .contracts import FLOAT32_MAX, REGISTER_WIDTH, ModbusDataType, WordOrder, check_encoding
from .models import TAG_PATTERN

AREAS = ("di", "do", "ai")
Area = Literal["di", "do", "ai"]
MAX_ADDRESS = 65535
MAX_COUNTS = {"di": 1024, "do": 1024, "ai": 512}
MAX_DEVICES_PER_PROJECT = 64
MAX_TAGS_PER_PROJECT = 10000

# Quality codes of the live runtime.
GOOD, UNCERTAIN, BAD, STALE = "GOOD", "UNCERTAIN", "BAD", "STALE"
POINT_ERRORS = ("read_error", "timeout", "illegal_address", "device_busy", "invalid_raw")
DEFAULT_ENCODING = {"dataType": "uint16", "wordOrder": "ABCD", "bitIndex": None}
# Decoded value ranges of the integer types (uint16 keeps its Phase 1A behaviour: any finite number).
INT_RANGES = {"int16": (-32768, 32767), "uint32": (0, 2 ** 32 - 1), "int32": (-2 ** 31, 2 ** 31 - 1)}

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
    break, one above overRangeAboveMa is out of range (both BAD, no value); between them and the 4..20 mA
    span the value is UNCERTAIN (under_range / over_range) and clamped to euMin / euMax (NAMUR NE 43
    defaults). wireBreakLowMa / overRangeHighMa are accepted as input aliases."""
    kind: Literal["none", "4-20mA"] = "none"
    wireBreakBelowMa: float = Field(default=3.6, ge=0, le=4, validation_alias=AliasChoices("wireBreakBelowMa", "wireBreakLowMa"))
    overRangeAboveMa: float = Field(default=21.0, ge=20, le=24, validation_alias=AliasChoices("overRangeAboveMa", "overRangeHighMa"))


class PlcTagEdit(_Strict):
    """Editable fields (PUT). Area, address and tag id never change."""
    alias: str | None = Field(default=None, pattern=TAG_PATTERN)
    description: str | None = Field(default=None, max_length=200)
    engineeringUnit: str | None = Field(default=None, max_length=16)
    scaling: Scaling | None = None
    diagnostics: Diagnostics | None = None
    historyDeadband: float | None = Field(default=None, ge=0, description="Absolute EU deadband; default = SCADA_HISTORY_DEADBAND_PERCENT of the EU span")
    dataType: ModbusDataType | None = Field(default=None, description="AI register encoding (default uint16); 32-bit types use address and address + 1")
    wordOrder: WordOrder | None = Field(default=None, description="Byte order of a 32-bit value (default ABCD, big-endian)")
    bitIndex: int | None = Field(default=None, ge=0, le=15, description="Bit of the register (0 = least significant); dataType bit only")
    trackRunHours: bool | None = Field(default=None, description="Phase 2B: count run-hours / starts of this boolean tag "
                                                                  "(null = automatic: aliases ending in .Run / .Running / .RunFeedback)")


class PlcTagCreate(PlcTagEdit):
    deviceId: str = Field(pattern=r"^[0-9a-f]{24}$")
    area: Area
    address: int = Field(ge=0, le=MAX_ADDRESS)


def check_tag_fields(area: str, edit: PlcTagEdit) -> None:
    if area != "ai" and (edit.scaling is not None or (edit.diagnostics and edit.diagnostics.kind != "none")
                         or edit.historyDeadband is not None):
        raise ValueError("scaling, diagnostics and historyDeadband apply to AI tags only")
    if area != "ai" and (edit.dataType is not None or edit.wordOrder is not None or edit.bitIndex is not None):
        raise ValueError("dataType, wordOrder and bitIndex apply to AI (register) tags only")


def encoding_of(tag: dict[str, Any]) -> dict[str, Any]:
    """The stored register encoding of a tag (tags stored before Batch 2 are uint16)."""
    enc = tag.get("encoding") or {}
    return {**DEFAULT_ENCODING, **{k: enc[k] for k in DEFAULT_ENCODING if k in enc}}


def merge_encoding(current: dict[str, Any], edit: PlcTagEdit, fields: set[str]) -> dict[str, Any]:
    """Apply the encoding fields of a create / edit to the current encoding and check the result.
    Changing dataType resets wordOrder / bitIndex that no longer apply, unless they are sent too."""
    out = dict(current)
    if "dataType" in fields and edit.dataType is not None and edit.dataType != current["dataType"]:
        out["dataType"] = edit.dataType
        if "wordOrder" not in fields and REGISTER_WIDTH[edit.dataType] == 1:
            out["wordOrder"] = "ABCD"
        if "bitIndex" not in fields and edit.dataType != "bit":
            out["bitIndex"] = None
    if "wordOrder" in fields:
        out["wordOrder"] = edit.wordOrder or "ABCD"
    if "bitIndex" in fields:
        out["bitIndex"] = edit.bitIndex
    check_encoding(out["dataType"], out["wordOrder"], out["bitIndex"])
    return out


def check_bit_tag(encoding: dict[str, Any], scaling: dict[str, Any] | None, diagnostics: dict[str, Any] | None) -> None:
    if encoding["dataType"] == "bit" and (diagnostics or {}).get("kind", "none") != "none":
        raise ValueError("a bit tag is digital: 4-20 mA diagnostics do not apply")


def value_kind(tag: dict[str, Any]) -> str:
    """bool for DI / DO and bit tags, number otherwise (the live item's dataType)."""
    if tag["area"] in ("di", "do"):
        return "bool"
    return "bool" if encoding_of(tag)["dataType"] == "bit" else "number"


def registers_of(tag: dict[str, Any]) -> int:
    return REGISTER_WIDTH[encoding_of(tag)["dataType"]] if tag["area"] == "ai" else 1


# ─── Evaluation (pure) ───────────────────────────────────────────────────────

@dataclass(frozen=True)
class Evaluated:
    value: bool | float | None
    quality: str
    reason: str | None
    unclamped: float | None = None   # 4-20 mA: the scaled value before clamping (UNCERTAIN / BAD range)


def evaluate(tag: dict[str, Any], raw: Any, error: str | None = None) -> Evaluated:
    """Raw point -> engineering value + quality (GOOD / UNCERTAIN / BAD). STALE is decided by the runtime.

    Never raises: any numeric problem (NaN, Infinity, an integer too large for a float, an overflow
    while scaling, a malformed scaling record) yields BAD invalid_raw with no value, so a bad reading
    can never break /live or the WebSocket stream."""
    try:
        return _evaluate(tag, raw, error)
    except (ArithmeticError, TypeError, ValueError, KeyError):
        return Evaluated(None, BAD, "invalid_raw")


def _evaluate(tag: dict[str, Any], raw: Any, error: str | None) -> Evaluated:
    if error:
        return Evaluated(None, BAD, error)
    if tag["area"] in ("di", "do"):
        if isinstance(raw, bool):
            return Evaluated(raw, GOOD, None)
        if isinstance(raw, int) and raw in (0, 1):
            return Evaluated(bool(raw), GOOD, None)
        return Evaluated(None, BAD, "invalid_raw")
    data_type = encoding_of(tag)["dataType"]
    if data_type == "bit":
        if isinstance(raw, bool):
            return Evaluated(raw, GOOD, None)
        if isinstance(raw, int) and raw in (0, 1):
            return Evaluated(bool(raw), GOOD, None)
        return Evaluated(None, BAD, "invalid_raw")
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
        return Evaluated(None, BAD, "invalid_raw")
    if not raw_fits(data_type, raw):
        return Evaluated(None, BAD, "invalid_raw")
    sc = tag.get("scaling") or Scaling().model_dump()
    frac = (raw - sc["rawMin"]) / (sc["rawMax"] - sc["rawMin"])
    value = sc["euMin"] + frac * (sc["euMax"] - sc["euMin"])
    if not math.isfinite(value):
        return Evaluated(None, BAD, "invalid_raw")
    value = round(value, 6)
    diag = tag.get("diagnostics") or {}
    if diag.get("kind") == "4-20mA":
        ma = 4 + frac * 16
        if ma < diag.get("wireBreakBelowMa", 3.6):
            return Evaluated(None, BAD, "wire_break", value)
        if ma > diag.get("overRangeAboveMa", 21.0):
            return Evaluated(None, BAD, "out_of_range", value)
        if ma < 4.0:
            return Evaluated(round(float(sc["euMin"]), 6), UNCERTAIN, "under_range", value)
        if ma > 20.0:
            return Evaluated(round(float(sc["euMax"]), 6), UNCERTAIN, "over_range", value)
    return Evaluated(value, GOOD, None)


def raw_fits(data_type: str, raw: int | float) -> bool:
    """Does a decoded raw value fit its register type? (uint16 keeps the Phase 1A rule: any finite number.)"""
    if data_type == "float32":
        return abs(raw) <= FLOAT32_MAX
    bounds = INT_RANGES.get(data_type)
    if bounds is None:
        return True
    if isinstance(raw, float) and not raw.is_integer():
        return False
    return bounds[0] <= raw <= bounds[1]


def deadband_for(tag: dict[str, Any], percent: float) -> float:
    if tag.get("historyDeadband") is not None:
        return float(tag["historyDeadband"])
    sc = tag.get("scaling") or Scaling().model_dump()
    return abs(sc["euMax"] - sc["euMin"]) * percent / 100.0
