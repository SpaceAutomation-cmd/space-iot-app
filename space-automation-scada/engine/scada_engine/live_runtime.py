"""Live PLC tag runtime (Phase 1A): in-memory cache, quality, staleness and history throttling.

  * Cache: per (ownerId, projectId) -> tagId -> latest value. One process holds it, so run the
    engine as a single worker (documented in the README).
  * Quality: GOOD / BAD come from plc.evaluate() (scaling plus 4-20 mA wire-break and out-of-range
    rules, point read errors, device comm_error). STALE is decided when the value is read: no fresh
    value for SCADA_TAG_STALE_SECONDS (default 90), counted from min(server receive time, gateway
    capture time), so late data is stale on arrival. Tags never received are STALE with reason no_data.
  * History: written to scada_history only when the value moves by more than the deadband, the
    quality or reason changes, or SCADA_HISTORY_HEARTBEAT_SECONDS passed since the last write.
    If MongoDB is unavailable the points are dropped and counted; the live cache keeps working.
  * Config (devices + tags) is read from scada_plc_devices / scada_plc_tags and cached for
    CONFIG_TTL_SECONDS; every registry write invalidates it at once.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable

from bson import ObjectId
from pymongo.errors import PyMongoError

from .config import Settings
from .plc import BAD, GOOD, STALE, deadband_for, evaluate

log = logging.getLogger("scada_engine.live")
CONFIG_TTL_SECONDS = 30.0
Key = tuple[str, str]   # (ownerId, projectId), both 24-hex strings


def iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class ProjectConfig:
    def __init__(self, devices: list[dict[str, Any]], tags: list[dict[str, Any]]):
        self.devices = {str(d["_id"]): d for d in devices}
        self.tags = {t["tagId"]: t for t in tags}
        self.by_point: dict[str, dict[tuple[str, int], dict[str, Any]]] = {}
        for t in tags:
            self.by_point.setdefault(str(t["deviceId"]), {})[(t["area"], int(t["address"]))] = t


class LiveRuntime:
    def __init__(self, settings: Settings, db_getter: Callable[[], Any], clock: Callable[[], datetime] | None = None):
        self.settings = settings
        self._db_getter = db_getter
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self._lock = threading.RLock()
        self._values: dict[Key, dict[str, dict[str, Any]]] = {}
        self._versions: dict[Key, int] = {}
        self._config: dict[Key, tuple[float, ProjectConfig]] = {}
        self._history_state: dict[tuple[str, str, str], tuple[datetime, Any, str, str | None]] = {}
        self._subscribers: dict[Key, int] = {}
        self.history_written = 0
        self.history_dropped = 0

    # ── config ──────────────────────────────────────────────────────────────
    def config(self, key: Key) -> ProjectConfig:
        with self._lock:
            hit = self._config.get(key)
            if hit and time.monotonic() - hit[0] < CONFIG_TTL_SECONDS:
                return hit[1]
        owner, pid = ObjectId(key[0]), ObjectId(key[1])
        db = self._db_getter()
        devices = list(db.scada("scada_plc_devices").find({"owner": owner, "projectId": pid}))
        tags = list(db.scada("scada_plc_tags").find({"owner": owner, "projectId": pid}))
        cfg = ProjectConfig(devices, tags)
        with self._lock:
            self._config[key] = (time.monotonic(), cfg)
        return cfg

    def invalidate(self, key: Key, *, drop_device: str | None = None, drop_tags: Iterable[str] = ()) -> None:
        with self._lock:
            self._config.pop(key, None)
            vals = self._values.get(key, {})
            gone = {t for t, v in vals.items() if drop_device and v["deviceId"] == drop_device} | set(drop_tags)
            for t in gone:
                vals.pop(t, None)
                self._history_state.pop((key[0], key[1], t), None)
            if gone:
                self._versions[key] = self._versions.get(key, 0) + 1

    # ── ingestion ───────────────────────────────────────────────────────────
    def apply(self, key: Key, device_id: str, points: Iterable[tuple[str, int, Any, str | None]], *,
              captured_at: datetime, simulation: bool, comm_error: bool = False) -> dict[str, Any]:
        cfg = self.config(key)
        point_map = cfg.by_point.get(device_id, {})
        received = self.clock()
        fresh_at = min(received, captured_at)
        updates: list[tuple[dict[str, Any], Any, Any, str | None]] = []
        unmapped: list[str] = []
        if comm_error:
            updates = [(t, None, None, "comm_error") for t in point_map.values()]
        for area, address, raw, error in points:
            tag = point_map.get((area, address))
            if tag is None:
                if len(unmapped) < 50:
                    unmapped.append(f"{area}:{address}")
                continue
            updates.append((tag, raw, error, None))
        history_docs: list[dict[str, Any]] = []
        with self._lock:
            vals = self._values.setdefault(key, {})
            for tag, raw, error, forced in updates:
                ev = evaluate(tag, raw, forced or error)
                entry = {
                    "tagId": tag["tagId"], "alias": tag["alias"], "deviceId": str(tag["deviceId"]),
                    "area": tag["area"], "address": int(tag["address"]),
                    "dataType": "bool" if tag["area"] in ("di", "do") else "number",
                    "value": ev.value, "raw": raw, "engineeringUnit": tag.get("engineeringUnit"),
                    "quality": ev.quality, "qualityReason": ev.reason,
                    "sourceTime": captured_at, "receivedAt": received, "freshAt": fresh_at, "simulation": simulation,
                }
                vals[tag["tagId"]] = entry
                doc = self._history_candidate(key, tag, entry)
                if doc:
                    history_docs.append(doc)
            self._versions[key] = self._versions.get(key, 0) + 1
        self._write_history(history_docs)
        return {"accepted": len(updates), "unmapped": unmapped, "historyPoints": len(history_docs)}

    def _history_candidate(self, key: Key, tag: dict[str, Any], entry: dict[str, Any]) -> dict[str, Any] | None:
        hkey = (key[0], key[1], tag["tagId"])
        prev = self._history_state.get(hkey)
        ts, value, quality, reason = entry["sourceTime"], entry["value"], entry["quality"], entry["qualityReason"]
        write = prev is None or prev[2] != quality or prev[3] != reason
        if not write and ts - prev[0] >= timedelta(seconds=self.settings.SCADA_HISTORY_HEARTBEAT_SECONDS):
            write = True
        if not write and value != prev[1]:
            if isinstance(value, bool) or isinstance(prev[1], bool) or value is None or prev[1] is None:
                write = True
            else:
                write = abs(value - prev[1]) > deadband_for(tag, self.settings.SCADA_HISTORY_DEADBAND_PERCENT)
        if not write:
            return None
        self._history_state[hkey] = (ts, value, quality, reason)
        return {"owner": ObjectId(key[0]), "projectId": ObjectId(key[1]), "tagId": tag["tagId"], "ts": ts,
                "value": value, "quality": quality, "qualityReason": reason, "simulation": entry["simulation"]}

    def _write_history(self, docs: list[dict[str, Any]]) -> None:
        if not docs:
            return
        try:
            self._db_getter().scada("scada_history").insert_many(docs, ordered=False)
            self.history_written += len(docs)
        except PyMongoError as e:
            self.history_dropped += len(docs)
            log.warning("history write failed (%s): %d points dropped", type(e).__name__, len(docs))

    # ── reading ─────────────────────────────────────────────────────────────
    def version(self, key: Key) -> int:
        with self._lock:
            return self._versions.get(key, 0)

    def snapshot(self, key: Key, cfg: ProjectConfig | None = None) -> list[dict[str, Any]]:
        """Every registered tag of the project with its current value and quality (STALE applied)."""
        cfg = cfg or self.config(key)
        now = self.clock()
        stale_after = timedelta(seconds=self.settings.SCADA_TAG_STALE_SECONDS)
        with self._lock:
            vals = dict(self._values.get(key, {}))
        out = []
        for tid, tag in sorted(cfg.tags.items(), key=lambda kv: kv[1]["alias"]):
            e = vals.get(tid)
            if e is None:
                out.append({"tagId": tid, "alias": tag["alias"], "deviceId": str(tag["deviceId"]), "area": tag["area"],
                            "address": int(tag["address"]), "dataType": "bool" if tag["area"] in ("di", "do") else "number",
                            "value": None, "raw": None, "engineeringUnit": tag.get("engineeringUnit"),
                            "quality": STALE, "qualityReason": "no_data", "sourceTime": None, "receivedAt": None,
                            "simulation": False})
                continue
            item = {k: v for k, v in e.items() if k != "freshAt"}
            item["alias"], item["engineeringUnit"] = tag["alias"], tag.get("engineeringUnit")
            if now - e["freshAt"] > stale_after:
                item["quality"], item["qualityReason"] = STALE, "stale"
            item["sourceTime"], item["receivedAt"] = iso(e["sourceTime"]), iso(e["receivedAt"])
            out.append(item)
        return out

    # ── stream subscribers ──────────────────────────────────────────────────
    def subscribe(self, key: Key) -> None:
        with self._lock:
            self._subscribers[key] = self._subscribers.get(key, 0) + 1

    def unsubscribe(self, key: Key) -> None:
        with self._lock:
            n = self._subscribers.get(key, 0) - 1
            if n > 0:
                self._subscribers[key] = n
            else:
                self._subscribers.pop(key, None)

    def subscribers(self, key: Key | None = None) -> int:
        with self._lock:
            return self._subscribers.get(key, 0) if key else sum(self._subscribers.values())

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {"projects": len(self._values), "tags": sum(len(v) for v in self._values.values()),
                    "subscribers": sum(self._subscribers.values()),
                    "historyWritten": self.history_written, "historyDropped": self.history_dropped}


__all__ = ["LiveRuntime", "ProjectConfig", "iso", "GOOD", "BAD", "STALE"]
