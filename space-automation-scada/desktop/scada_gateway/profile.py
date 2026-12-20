"""PLC profiles the gateway polls: built from the engine (GET .../plcs + .../tags) or a local JSON file.

Local config (`spaceiot-gateway-config-v1`), used offline or as a fallback when the engine is down:

    {"format": "spaceiot-gateway-config-v1", "projectId": "<24 hex>",
     "plcs": [{"id": "<scada_plc_devices._id>", "name": "PH-01 PLC-1", "host": "192.168.10.10", "port": 502,
               "unitId": 1, "enabled": true,
               "points": [{"table": "DISCRETE_INPUT", "address": 0}, {"table": "INPUT_REGISTER", "address": 0}]}]}

Each point's tag id is modbus:<plc id>:<area>:<address>, with the area derived from the table
(COIL -> do, DISCRETE_INPUT -> di, INPUT_REGISTER / HOLDING_REGISTER -> ai), exactly as the engine names it.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from .modbus_map import Block, ModbusTable, area_for, parse_tag_id, plan_blocks, table_for, tag_id

CONFIG_FORMAT = "spaceiot-gateway-config-v1"
_OBJECT_ID = re.compile(r"^[0-9a-f]{24}$")


@dataclass(frozen=True)
class TagPoint:
    tag_id: str
    table: ModbusTable
    address: int


@dataclass(frozen=True)
class PlcProfile:
    id: str
    name: str
    host: str
    port: int = 502
    unit_id: int = 1
    enabled: bool = True
    points: tuple[TagPoint, ...] = field(default_factory=tuple)

    def blocks(self, max_gap: int = 0) -> list[Block]:
        out: list[Block] = []
        for table in ModbusTable:
            addrs = [p.address for p in self.points if p.table is table]
            if addrs:
                out.extend(plan_blocks(table, addrs, max_gap))
        return out

    def signature(self) -> tuple[Any, ...]:
        return (self.id, self.host, self.port, self.unit_id, self.enabled,
                tuple(sorted((p.tag_id, p.table.label, p.address) for p in self.points)))


@dataclass(frozen=True)
class GatewayProfile:
    project_id: str
    plcs: tuple[PlcProfile, ...]

    @property
    def tag_count(self) -> int:
        return sum(len(p.points) for p in self.plcs)

    def signature(self) -> tuple[Any, ...]:
        return (self.project_id, tuple(p.signature() for p in self.plcs))


class ProfileError(ValueError):
    pass


# ─── from the engine ─────────────────────────────────────────────────────────

def from_engine(project_id: str, plcs: list[dict[str, Any]], tags: list[dict[str, Any]]) -> GatewayProfile:
    by_device: dict[str, list[dict[str, Any]]] = {}
    for t in tags:
        by_device.setdefault(str(t["deviceId"]), []).append(t)
    out = []
    for d in plcs:
        ai_register = d.get("aiRegister") or "input"
        points = []
        for t in by_device.get(str(d["id"]), []):
            parsed = parse_tag_id(t["tagId"])
            if parsed is None:
                continue
            _, area, address = parsed
            points.append(TagPoint(t["tagId"], table_for(area, ai_register), address))
        out.append(PlcProfile(id=str(d["id"]), name=str(d.get("name") or d["id"]), host=str(d["host"]),
                              port=int(d.get("port") or 502), unit_id=int(d.get("unitId") if d.get("unitId") is not None else 1),
                              enabled=bool(d.get("enabled", True)),
                              points=tuple(sorted(points, key=lambda p: (p.table.function_code, p.address)))))
    return GatewayProfile(project_id, tuple(out))


# ─── local JSON config ───────────────────────────────────────────────────────

def to_config(profile: GatewayProfile) -> dict[str, Any]:
    return {"format": CONFIG_FORMAT, "projectId": profile.project_id, "plcs": [
        {"id": p.id, "name": p.name, "host": p.host, "port": p.port, "unitId": p.unit_id, "enabled": p.enabled,
         "points": [{"table": pt.table.label, "address": pt.address} for pt in p.points]} for p in profile.plcs]}


def from_config(data: dict[str, Any]) -> GatewayProfile:
    if data.get("format") != CONFIG_FORMAT:
        raise ProfileError(f"config format must be {CONFIG_FORMAT!r}")
    pid = str(data.get("projectId", ""))
    if not _OBJECT_ID.match(pid):
        raise ProfileError("projectId must be a 24-character hex id")
    plcs = []
    for raw in data.get("plcs") or []:
        did = str(raw.get("id", ""))
        if not _OBJECT_ID.match(did):
            raise ProfileError("each plc needs the engine's 24-character hex device id")
        points = []
        for p in raw.get("points") or []:
            try:
                table = ModbusTable.parse(str(p["table"]))
                address = int(p["address"])
            except (KeyError, TypeError, ValueError) as e:
                raise ProfileError(f"plc {did}: bad point {p!r}: {e}") from None
            if not 0 <= address <= 65535:
                raise ProfileError(f"plc {did}: address {address} out of range")
            points.append(TagPoint(tag_id(did, area_for(table), address), table, address))
        port = int(raw.get("port", 502))
        unit = int(raw.get("unitId", 1))
        if not 1 <= port <= 65535 or not 0 <= unit <= 255:
            raise ProfileError(f"plc {did}: port must be 1..65535 and unitId 0..255")
        plcs.append(PlcProfile(id=did, name=str(raw.get("name") or did), host=str(raw["host"]), port=port,
                               unit_id=unit, enabled=bool(raw.get("enabled", True)), points=tuple(points)))
    return GatewayProfile(pid, tuple(plcs))


def load_config(path: str | Path) -> GatewayProfile:
    try:
        return from_config(json.loads(Path(path).read_text(encoding="utf-8")))
    except (OSError, json.JSONDecodeError) as e:
        raise ProfileError(f"cannot read gateway config {path}: {e}") from None


def save_config(profile: GatewayProfile, path: str | Path) -> None:
    Path(path).write_text(json.dumps(to_config(profile), indent=2) + "\n", encoding="utf-8")


# ─── address override (e.g. point the demo profile at the local mock PLC) ────

def parse_address_map(spec: str | None) -> dict[tuple[str, int], tuple[str, int]]:
    """"192.168.10.10:502=127.0.0.1:5020,10.0.0.5=10.0.0.6" -> {(host, port): (host, port)}."""
    out: dict[tuple[str, int], tuple[str, int]] = {}
    for item in (spec or "").split(","):
        item = item.strip()
        if not item:
            continue
        if "=" not in item:
            raise ProfileError(f"bad PLC address map entry {item!r}: use FROM_HOST[:PORT]=TO_HOST[:PORT]")
        src, dst = (part.strip() for part in item.split("=", 1))
        out[_host_port(src)] = _host_port(dst)
    return out


def _host_port(value: str) -> tuple[str, int]:
    host, _, port = value.rpartition(":") if value.count(":") == 1 else (value, "", "")
    if not host:
        raise ProfileError(f"bad host {value!r}")
    try:
        return host, int(port) if port else 502
    except ValueError:
        raise ProfileError(f"bad port in {value!r}") from None


def apply_address_map(profile: GatewayProfile, mapping: dict[tuple[str, int], tuple[str, int]]) -> GatewayProfile:
    if not mapping:
        return profile
    plcs = []
    for p in profile.plcs:
        target = mapping.get((p.host, p.port))
        plcs.append(replace(p, host=target[0], port=target[1]) if target else p)
    return GatewayProfile(profile.project_id, tuple(plcs))
