"""Background persistence of routine alarm writes (Phase 2A hardening Batch 2, P1-3 / P1-6).

The alarm engine never talks to MongoDB while it holds its lock. A raise, clear or retirement
updates the in-memory state, publishes the change to the stream at once, and puts two writes here:
the alarm instance snapshot (scada_alarms) and the journal event (scada_alarm_events). A background
task (`run`) writes them; if MongoDB refuses, the write stays queued and is retried with exponential
backoff (0.5 s .. 30 s), so a MongoDB outage never blocks ingestion, the WebSocket stream or other
projects.

  * Bounded: at most `max_pending` writes are queued (default 50 000). Past that the oldest are
    dropped and counted (`dropped`); the live alarm state in memory is unaffected.
  * Coalesced: only the newest snapshot of an alarm is kept, at its first queue position.
  * Order-safe: every snapshot carries a revision (`rev`), and the repository never replaces a stored
    alarm with an older revision, so a retried snapshot can never overwrite a newer acknowledgement.
  * Idempotent: a journal event that was stored before a failed acknowledgement of the driver
    (DuplicateKeyError on its _id) counts as written.

Operator acknowledgements do not go through here: they are written synchronously, outside the lock,
and only applied when stored (alarms.AlarmEngine.acknowledge).
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import deque
from typing import Any, Callable

from pymongo.errors import DuplicateKeyError, PyMongoError

log = logging.getLogger("scada_engine.alarms.outbox")
MAX_PENDING = 50_000
BACKOFF_MIN_S, BACKOFF_MAX_S = 0.5, 30.0
FLUSH_BATCH = 2000
IDLE_INTERVAL_S = 0.25


class AlarmOutbox:
    def __init__(self, repo: Any, *, max_pending: int = MAX_PENDING, monotonic: Callable[[], float] = time.monotonic):
        self.repo = repo
        self.max_pending = max_pending
        self._monotonic = monotonic
        self._lock = threading.Lock()   # guards the queue only; never held during I/O
        self._queue: deque[tuple[str, Any]] = deque()     # ("alarm", alarm _id) | ("event", event doc)
        self._alarms: dict[Any, dict[str, Any]] = {}      # newest pending snapshot per alarm
        self.written = 0
        self.failures = 0
        self.dropped = 0
        self.consecutive_failures = 0
        self.next_attempt = 0.0
        self.last_error: str | None = None
        self.background = False   # True once run() is writing; standalone engines flush inline

    # ── producers (called under the alarm engine's lock: memory only) ───────────
    def put_alarm(self, doc: dict[str, Any]) -> None:
        with self._lock:
            if doc["_id"] not in self._alarms:
                self._queue.append(("alarm", doc["_id"]))
            self._alarms[doc["_id"]] = doc
            self._trim()

    def put_event(self, doc: dict[str, Any]) -> None:
        with self._lock:
            self._queue.append(("event", doc))
            self._trim()

    def _trim(self) -> None:
        while len(self._queue) > self.max_pending:
            kind, item = self._queue.popleft()
            if kind == "alarm":
                self._alarms.pop(item, None)
            self.dropped += 1
            if self.dropped == 1 or self.dropped % 1000 == 0:
                log.error("alarm outbox full (%d): oldest writes dropped (%d so far)", self.max_pending, self.dropped)

    def renumber_events(self, offset: int) -> None:
        """Journal sequence seeded late (MongoDB was down at start-up): shift the queued events."""
        with self._lock:
            for kind, item in self._queue:
                if kind == "event":
                    item["seq"] = int(item["seq"]) + offset

    # ── consumer ────────────────────────────────────────────────────────────────
    def pending(self) -> int:
        with self._lock:
            return len(self._queue)

    def in_backoff(self) -> bool:
        return self._monotonic() < self.next_attempt

    def flush(self, max_items: int = FLUSH_BATCH, *, force: bool = False) -> int:
        """Write queued items in order until the queue is empty, `max_items` were written or MongoDB
        refuses one (then back off). Returns the number written. Never raises a PyMongoError."""
        if not force and self.in_backoff():
            return 0
        done = 0
        while done < max_items:
            with self._lock:
                if not self._queue:
                    break
                kind, item = self._queue.popleft()
                doc = self._alarms.pop(item) if kind == "alarm" else item
            try:
                if kind == "alarm":
                    self.repo.save_alarm(doc)
                else:
                    try:
                        self.repo.insert_event(doc)
                    except DuplicateKeyError:
                        pass   # already stored by an earlier attempt
            except PyMongoError as e:
                self._failed(kind, item, doc, e)
                return done
            done += 1
            self.written += 1
            if self.consecutive_failures:
                log.info("alarm writes recovered after %d failed attempt(s)", self.consecutive_failures)
            self.consecutive_failures = 0
        return done

    def _failed(self, kind: str, item: Any, doc: dict[str, Any], e: Exception) -> None:
        with self._lock:
            if kind == "alarm":
                if item not in self._alarms:   # no newer snapshot queued meanwhile: retry this one first
                    self._alarms[item] = doc
                    self._queue.appendleft(("alarm", item))
            else:
                self._queue.appendleft(("event", doc))
        self.failures += 1
        self.consecutive_failures += 1
        delay = min(BACKOFF_MAX_S, BACKOFF_MIN_S * 2 ** (self.consecutive_failures - 1))
        self.next_attempt = self._monotonic() + delay
        self.last_error = type(e).__name__
        if self.consecutive_failures == 1 or self.consecutive_failures % 10 == 0:
            log.warning("alarm write failed (%s): %d write(s) queued, retry in %.1f s", self.last_error, self.pending(), delay)

    async def run(self, before_flush: Callable[[], None] | None = None) -> None:
        """Background writer (lifespan task). `before_flush` runs first in each round (e.g. seeding the
        journal sequence once MongoDB is reachable)."""
        self.background = True
        try:
            while True:
                if before_flush is not None:
                    await asyncio.to_thread(before_flush)
                if not self.in_backoff() and self.pending():
                    await asyncio.to_thread(self.flush)
                wait = IDLE_INTERVAL_S
                if self.in_backoff():
                    wait = max(IDLE_INTERVAL_S, min(BACKOFF_MAX_S, self.next_attempt - self._monotonic()))
                await asyncio.sleep(wait)
        finally:
            self.background = False

    def stats(self) -> dict[str, Any]:
        return {"pending": self.pending(), "written": self.written, "failures": self.failures, "dropped": self.dropped,
                "retrying": self.consecutive_failures > 0, "lastError": self.last_error}
