"""Phase 2B: pump / motor run-hours and start counters.

Tracked tags: boolean tags (DI / DO, or an AI `bit` tag) whose alias ends in `.Run`, `.Running` or
`.RunFeedback` (also `_Run`, `-Running`, ...), such as the demo's PH01.P01.Run .. PH01.P03.Run, plus any
tag with `trackRunHours: true`. `trackRunHours: false` turns tracking off for a matching alias.

Live tracking (a LiveRuntime listener, so simulator and gateway values count the same way), per tag,
on the gateway capture time (sourceTime) of each sample:

  * GOOD True after GOOD False is a start (rising edge). The first sample after a restart is compared
    with the stored isRunning, so a pump that kept running is not counted again.
  * While running, the time between two consecutive samples is added. A gap longer than
    SCADA_TAG_STALE_SECONDS is an outage (gateway, network or engine down) and adds nothing, so an
    outage never inflates run-hours.
  * A BAD / UNCERTAIN sample closes the interval at its time; time is counted again from the next GOOD
    sample.

Persistence (scada_run_hours, unique (projectId, tagId)): increments are kept in memory and written by a
background task every SCADA_RUN_HOURS_FLUSH_SECONDS with $inc / $max (asyncio.to_thread, never on the
event loop, and never under the lock), so totals are correct even if the start-up load failed. A failed
write keeps the increments for the next attempt. Totals read = stored totals + increments not yet
written.

Period figures (reports, GET /run-hours?from=&to=) are rebuilt from scada_history transitions. History
keeps a sample at least every SCADA_HISTORY_HEARTBEAT_SECONDS while a value is steady, so there a gap
counts as an outage only beyond heartbeat + stale seconds (`history_gap_limit`).
"""
from __future__ import annotations

import asyncio
import logging
import re
import threading
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable

from bson import ObjectId
from pymongo.errors import PyMongoError

from .live_runtime import iso
from .plc import GOOD, value_kind

log = logging.getLogger("scada_engine.run_hours")
RUN_ALIAS = re.compile(r"(^|[._-])(run|running|run[_-]?feedback)$", re.IGNORECASE)
COLLECTION = "scada_run_hours"
Key = tuple[str, str]


def is_run_tag(tag: dict[str, Any]) -> bool:
    explicit = tag.get("trackRunHours")
    if explicit is not None:
        return bool(explicit) and value_kind(tag) == "bool"
    return value_kind(tag) == "bool" and bool(RUN_ALIAS.search(str(tag.get("alias") or "")))


@dataclass
class TagState:
    alias: str
    running: bool | None = None          # last known GOOD state (None: never seen, nothing stored)
    last_ts: datetime | None = None      # last GOOD sample while the chain is unbroken
    pending_seconds: float = 0.0         # not yet written to scada_run_hours
    pending_starts: int = 0
    last_start_at: datetime | None = None
    last_stop_at: datetime | None = None
    dirty: bool = False
    updated_at: datetime | None = None


@dataclass
class _Flush:
    key: Key
    tag_id: str
    seconds: float
    starts: int
    doc: dict[str, Any] = field(default_factory=dict)


class RunHoursTracker:
    def __init__(self, settings: Any, db_getter: Callable[[], Any], config: Callable[[Key], Any],
                 clock: Callable[[], datetime] | None = None):
        self.settings = settings
        self._db_getter = db_getter
        self._config = config
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self._lock = threading.RLock()
        self._states: dict[tuple[str, str, str], TagState] = {}
        self.loaded = False
        self.write_failures = 0
        self.flushes = 0

    @property
    def stale_limit(self) -> float:
        return float(self.settings.SCADA_TAG_STALE_SECONDS)

    # ── live samples ─────────────────────────────────────────────────────────
    def observe(self, key: Key, entries: list[dict[str, Any]]) -> None:
        """LiveRuntime listener: memory only, no I/O."""
        tags = self._config(key).tags
        now = self.clock()
        with self._lock:
            for e in entries:
                tag = tags.get(e["tagId"])
                if tag is None or not is_run_tag(tag):
                    continue
                skey = (key[0], key[1], e["tagId"])
                st = self._states.get(skey)
                if st is None:
                    st = self._states[skey] = TagState(alias=tag["alias"])
                st.alias = tag["alias"]
                self._step(st, e["sourceTime"], e.get("value"), e.get("quality"))
                st.updated_at = now

    def _step(self, st: TagState, ts: datetime, value: Any, quality: str | None) -> None:
        if st.last_ts is not None and ts < st.last_ts:
            return   # older than what was counted already
        if st.running and st.last_ts is not None:
            gap = (ts - st.last_ts).total_seconds()
            if 0 < gap <= self.stale_limit:
                st.pending_seconds += gap
                st.dirty = True
        if quality != GOOD or not isinstance(value, bool):
            st.last_ts = None    # unknown state: count again from the next GOOD sample
            return
        if value and st.running is False:
            st.pending_starts += 1
            st.last_start_at = ts
            st.dirty = True
        elif not value and st.running:
            st.last_stop_at = ts
            st.dirty = True
        if st.running is not value:
            st.dirty = True
        st.running = value
        st.last_ts = ts

    # ── persistence ──────────────────────────────────────────────────────────
    def load(self) -> int:
        """Restore isRunning (edge detection across restarts) from scada_run_hours. Blocking; call in a thread."""
        docs = list(self._db_getter().scada(COLLECTION).find({}, {"owner": 1, "projectId": 1, "tagId": 1, "alias": 1, "isRunning": 1}))
        with self._lock:
            for d in docs:
                skey = (str(d["owner"]), str(d["projectId"]), d["tagId"])
                if skey not in self._states:   # a sample seen since start-up is newer than the stored state
                    self._states[skey] = TagState(alias=d.get("alias") or d["tagId"], running=d.get("isRunning"))
            self.loaded = True
        return len(docs)

    def pending(self) -> int:
        with self._lock:
            return sum(1 for st in self._states.values() if st.dirty)

    def flush(self) -> int:
        """Write every changed tag (blocking; call in a thread). Returns how many were written."""
        with self._lock:
            batch: list[_Flush] = []
            for (owner, pid, tag_id), st in self._states.items():
                if not st.dirty:
                    continue
                doc: dict[str, Any] = {"$inc": {"totalRunSeconds": round(st.pending_seconds, 3), "totalStarts": st.pending_starts},
                                       "$set": {"alias": st.alias, "isRunning": bool(st.running), "updatedAt": st.updated_at or self.clock()},
                                       "$setOnInsert": {"createdAt": self.clock()}}
                maxes = {k: v for k, v in (("lastStartAt", st.last_start_at), ("lastStopAt", st.last_stop_at)) if v is not None}
                if maxes:
                    doc["$max"] = maxes
                batch.append(_Flush((owner, pid), tag_id, st.pending_seconds, st.pending_starts, doc))
                st.pending_seconds, st.pending_starts, st.dirty = 0.0, 0, False
        written = 0
        coll = None
        for i, item in enumerate(batch):
            try:
                coll = coll or self._db_getter().scada(COLLECTION)
                coll.update_one({"owner": ObjectId(item.key[0]), "projectId": ObjectId(item.key[1]), "tagId": item.tag_id},
                                item.doc, upsert=True)
                written += 1
            except PyMongoError as e:
                self.write_failures += 1
                log.warning("run-hours write failed (%s); %d tag(s) retried later", type(e).__name__, len(batch) - i)
                self._restore(batch[i:])
                break
        self.flushes += 1 if written else 0
        return written

    def _restore(self, items: list[_Flush]) -> None:
        with self._lock:
            for item in items:
                st = self._states.get((item.key[0], item.key[1], item.tag_id))
                if st is not None:
                    st.pending_seconds += item.seconds
                    st.pending_starts += item.starts
                    st.dirty = True

    async def run(self, interval: float) -> None:
        """Background writer (app lifespan): load once, then flush every `interval` seconds."""
        while True:
            try:
                if not self.loaded:
                    await asyncio.to_thread(self.load)
                if self.pending():
                    await asyncio.to_thread(self.flush)
            except asyncio.CancelledError:
                raise
            except Exception as e:   # MongoDB down at start-up: retried next round
                log.warning("run-hours background task: %s (retrying)", type(e).__name__)
            await asyncio.sleep(interval)

    # ── reading ──────────────────────────────────────────────────────────────
    def totals(self, db: Any, key: Key) -> dict[str, dict[str, Any]]:
        """Cumulative totals per tracked tag of a project: stored + not yet written. Blocking (reads MongoDB)."""
        stored = {d["tagId"]: d for d in db.scada(COLLECTION).find({"owner": ObjectId(key[0]), "projectId": ObjectId(key[1])})}
        with self._lock:
            mem = {skey[2]: st for skey, st in self._states.items() if skey[:2] == key}
            out: dict[str, dict[str, Any]] = {}
            for tag_id in set(stored) | set(mem):
                d, st = stored.get(tag_id, {}), mem.get(tag_id)
                seconds = float(d.get("totalRunSeconds") or 0) + (st.pending_seconds if st else 0.0)
                starts = int(d.get("totalStarts") or 0) + (st.pending_starts if st else 0)
                last_start = _latest(d.get("lastStartAt"), st.last_start_at if st else None)
                last_stop = _latest(d.get("lastStopAt"), st.last_stop_at if st else None)
                running = st.running if st and st.running is not None else d.get("isRunning")
                out[tag_id] = {"totalRunSeconds": round(seconds, 3), "totalRunHours": round(seconds / 3600, 4),
                               "totalStarts": starts, "isRunning": bool(running), "lastStartAt": iso(last_start),
                               "lastStopAt": iso(last_stop), "updatedAt": iso(_latest(d.get("updatedAt"), st.updated_at if st else None))}
        return out

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {"trackedTags": len(self._states), "pending": sum(1 for s in self._states.values() if s.dirty),
                    "loaded": self.loaded, "writeFailures": self.write_failures}


def _aware(dt: datetime | None) -> datetime | None:
    return dt if dt is None or dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _latest(a: datetime | None, b: datetime | None) -> datetime | None:
    a, b = _aware(a), _aware(b)
    if a is None or b is None:
        return a or b
    return max(a, b)


# ─── period figures from history ─────────────────────────────────────────────

def history_gap_limit(settings: Any) -> float:
    return float(settings.SCADA_HISTORY_HEARTBEAT_SECONDS + settings.SCADA_TAG_STALE_SECONDS)


def period_from_history(samples: Iterable[dict[str, Any]], start: datetime, end: datetime, gap_limit: float,
                        now: datetime | None = None) -> dict[str, Any]:
    """Run seconds and starts inside [start, end] from sorted history samples. Samples before `start`
    only set the state at the start of the window (fetch them from start - gap_limit)."""
    horizon = min(end, now) if now else end
    running: bool | None = None
    last_ts: datetime | None = None
    seconds, starts = 0.0, 0

    def overlap(a: datetime, b: datetime) -> float:
        lo, hi = max(a, start), min(b, horizon)
        return max(0.0, (hi - lo).total_seconds())

    for s in samples:
        ts = _aware(s["ts"])
        if ts > end:
            break
        if running and last_ts is not None and (ts - last_ts).total_seconds() <= gap_limit:
            seconds += overlap(last_ts, ts)
        value, quality = s.get("value"), s.get("quality")
        if quality != GOOD or not isinstance(value, bool):
            last_ts = None
            continue
        if value and running is False and start <= ts <= end:
            starts += 1
        running, last_ts = value, ts
    if running and last_ts is not None and (horizon - last_ts).total_seconds() <= gap_limit:
        seconds += overlap(last_ts, horizon)
    return {"periodRunSeconds": round(seconds, 3), "periodRunHours": round(seconds / 3600, 4), "periodStarts": starts}


def period_samples(db: Any, owner: Any, project_id: Any, tag_id: str, start: datetime, end: datetime,
                   gap_limit: float, limit: int = 200_000) -> list[dict[str, Any]]:
    cur = (db.scada("scada_history")
           .find({"owner": owner, "projectId": project_id, "tagId": tag_id,
                  "ts": {"$gte": start - timedelta(seconds=gap_limit), "$lte": end}},
                 {"_id": 0, "ts": 1, "value": 1, "quality": 1})
           .sort("ts", 1).limit(limit))
    return list(cur)
