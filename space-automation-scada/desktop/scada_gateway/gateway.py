"""Gateway loop: every enabled PLC is polled on its own task, the latest results are pushed each cycle.

Independent polling (Batch 2, P1-9): `run()` gives every PLC its own poll loop (one asyncio task per
PLC, paced by the poll interval). The push cycle waits for the PLCs' next results for at most one
poll interval, then pushes whatever is ready: a dead or slow PLC (connect / read timeouts) never
delays the polling or the ingest of the healthy ones, it just reports later (or comm_error).
`run_cycle()` is the one-shot form (poll all, push once) used by --once and the tests.

Nothing here can crash the poll loop: PLC errors become comm_error / point errors, engine errors
are counted and logged (rate-limited), and the next cycle simply tries again. An unexpected error
inside one PLC's poller is isolated to that PLC (reported comm_error, its connection reset and backed
off); an unexpected error in a whole cycle is logged and retried with exponential backoff. Live values are not
buffered while the engine is down: stale readings have no supervisory value, and the engine marks
tags STALE on its own.
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import GatewaySettings
from .engine_client import EngineAuthError, EngineClient, EngineError
from .poller import PlcPoller, PollResult
from .profile import GatewayProfile, ProfileError, apply_address_map, load_config, parse_address_map, save_config

log = logging.getLogger("scada_gateway")
READINGS_FORMAT = "spaceiot-plc-readings-v1"
MAX_BATCH_READINGS = 4096
# Grace beyond one poll interval before a PLC counts as late for a push cycle. The poll loops and the push
# cycle share the same period, so without it a healthy PLC's next result lands right on the deadline and
# timer jitter (about 15.6 ms on Windows) drops it from the batch.
READY_GRACE_FRACTION = 0.25
READY_GRACE_MIN_S = 0.05


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def build_batches(results: list[PollResult], gateway_id: str, sequence: int) -> list[dict[str, Any]]:
    """Poll results -> one or more `spaceiot-plc-readings-v1` bodies (chunked at 4096 readings)."""
    if not results:
        return []
    devices = [{"deviceId": r.plc_id, "commStatus": "ok" if r.ok else "comm_error"} for r in results]
    readings = [{**rd, "ts": iso(r.polled_at)} for r in results if r.ok for rd in r.readings]
    if not readings and all(d["commStatus"] == "ok" for d in devices):
        return []
    captured = iso(min(r.polled_at for r in results))
    chunks = [readings[i:i + MAX_BATCH_READINGS] for i in range(0, len(readings), MAX_BATCH_READINGS)] or [[]]
    return [{"format": READINGS_FORMAT, "capturedAt": captured, "gatewayId": gateway_id, "sequence": sequence + i,
             "simulation": False, "devices": devices if i == 0 else [], "readings": chunk}
            for i, chunk in enumerate(chunks)]


@dataclass
class GatewayStats:
    cycles: int = 0
    batches_pushed: int = 0
    readings_pushed: int = 0
    push_failures: int = 0
    last_push_error: str | None = None
    last_result: dict[str, Any] | None = None
    poller_errors: int = 0      # unexpected exceptions inside one PLC's poller (isolated, reported comm_error)
    cycle_errors: int = 0       # unexpected exceptions in a whole cycle (retried with backoff)
    polls: int = 0              # PLC polls completed by the independent poll loops
    late_plcs: int = 0          # cycles pushed without a PLC whose poll was still running


class Gateway:
    def __init__(self, settings: GatewaySettings, engine: EngineClient | None = None):
        self.s = settings
        self.engine = engine or EngineClient(settings.engine_url, settings.token, timeout_s=settings.engine_timeout_s)
        self.address_map = parse_address_map(settings.plc_address_map)
        self.profile: GatewayProfile | None = None
        self.pollers: list[PlcPoller] = []
        self.stats = GatewayStats()
        self.sequence = 0
        self._last_refresh = 0.0
        self._last_logged_error: str | None = None
        self._error_streak = 0
        self._tasks: dict[PlcPoller, asyncio.Task] = {}     # independent poll loops (run())
        self._ready: dict[str, PollResult] = {}             # newest result per PLC, not pushed yet
        self._ready_event: asyncio.Event | None = None

    # ── profile ──────────────────────────────────────────────────────────────
    async def _fetch_profile(self) -> GatewayProfile:
        if self.s.offline:
            return load_config(self.s.config_path)
        if not self.s.project_id:
            raise ProfileError("SCADA_PROJECT_ID is not set")
        try:
            profile = await self.engine.fetch_profile(self.s.project_id)
        except EngineError as e:
            if self.s.config_path and Path(self.s.config_path).is_file():
                log.warning("engine profile unavailable (%s); using local config %s", e, self.s.config_path)
                local = load_config(self.s.config_path)
                if local.project_id != self.s.project_id:
                    raise ProfileError("local config projectId differs from SCADA_PROJECT_ID") from None
                return local
            raise
        if self.s.save_config_path:
            save_config(profile, self.s.save_config_path)
        return profile

    def _install(self, profile: GatewayProfile) -> None:
        profile = apply_address_map(profile, self.address_map)
        if self.profile is not None and self.profile.signature() == profile.signature():
            return
        for p in self.pollers:
            p.close()
        self.profile = profile
        self.pollers = [PlcPoller(plc, timeout_s=self.s.modbus_timeout_s, reconnect_min_s=self.s.reconnect_min_s,
                                  reconnect_max_s=self.s.reconnect_max_s, max_gap=self.s.max_gap)
                        for plc in profile.plcs if plc.enabled and plc.points]
        log.info("profile: project %s, %d PLC(s) polled, %d tag(s)", profile.project_id, len(self.pollers), profile.tag_count)
        for p in self.pollers:
            log.info("  %s -> %s:%s unit %s, %d point(s) in %d read request(s)",
                     p.plc.name, p.plc.host, p.plc.port, p.plc.unit_id, len(p.plc.points), len(p.blocks))

    async def load_profile(self) -> GatewayProfile:
        self._install(await self._fetch_profile())
        self._last_refresh = time.monotonic()
        assert self.profile is not None
        return self.profile

    async def _maybe_refresh(self) -> None:
        if self.s.offline or self.s.profile_refresh_s <= 0 or time.monotonic() - self._last_refresh < self.s.profile_refresh_s:
            return
        self._last_refresh = time.monotonic()
        try:
            self._install(await self._fetch_profile())
        except (EngineError, ProfileError) as e:
            log.warning("profile refresh failed (%s); keeping the current profile", e)

    # ── polling one PLC ──────────────────────────────────────────────────────
    async def _poll_safely(self, poller: PlcPoller) -> PollResult:
        """One poll; an unexpected exception is isolated to this PLC (comm_error, connection reset and
        backed off). CancelledError / KeyboardInterrupt / SystemExit are never swallowed."""
        try:
            return await poller.poll_once()
        except Exception as e:
            self.stats.poller_errors += 1
            log.error("PLC %s: unexpected poll error %s: %s (reported as comm_error; polling continues)",
                      poller.plc.name, type(e).__name__, str(e)[:200])
            return poller.fail(f"poller error ({type(e).__name__})")

    async def _poll_loop(self, poller: PlcPoller) -> None:
        interval = self.s.poll_interval_ms / 1000
        while True:
            started = time.monotonic()
            result = await self._poll_safely(poller)
            if poller in self.pollers:   # not replaced by a profile change meanwhile
                self._ready[poller.plc.id] = result
                self.stats.polls += 1
                if self._ready_event is not None:
                    self._ready_event.set()
            await asyncio.sleep(max(0.0, interval - (time.monotonic() - started)))

    def _sync_tasks(self) -> None:
        """One poll task per current poller: start new ones, stop those of replaced pollers, restart a dead one."""
        current = set(self.pollers)
        for poller, task in list(self._tasks.items()):
            if poller not in current:
                task.cancel()
                del self._tasks[poller]
                self._ready.pop(poller.plc.id, None)
        for poller in self.pollers:
            task = self._tasks.get(poller)
            if task is not None and task.done():
                if not task.cancelled() and task.exception() is not None:
                    log.error("PLC %s: poll loop stopped (%s); restarting", poller.plc.name, type(task.exception()).__name__)
                task = None
            if task is None:
                self._tasks[poller] = asyncio.create_task(self._poll_loop(poller), name=f"poll-{poller.plc.id}")

    async def _stop_tasks(self) -> None:
        tasks = list(self._tasks.values())
        self._tasks.clear()
        for t in tasks:
            t.cancel()
        for t in tasks:
            try:
                await t
            except (asyncio.CancelledError, Exception):
                pass

    async def _wait_ready(self, timeout: float) -> None:
        """Until every current PLC has a new result, or `timeout`: a slow PLC never holds the others back."""
        if self._ready_event is None:
            self._ready_event = asyncio.Event()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        if not self.pollers:
            await asyncio.sleep(timeout)
            return
        while not all(p.plc.id in self._ready for p in self.pollers):
            remaining = deadline - loop.time()
            if remaining <= 0:
                return
            self._ready_event.clear()
            if all(p.plc.id in self._ready for p in self.pollers):
                return
            try:
                await asyncio.wait_for(self._ready_event.wait(), timeout=remaining)
            except asyncio.TimeoutError:
                return

    def ready_timeout_s(self) -> float:
        """How long a push cycle waits for every PLC: one poll interval plus a short grace."""
        interval = self.s.poll_interval_ms / 1000
        return interval + max(READY_GRACE_MIN_S, interval * READY_GRACE_FRACTION)

    async def _cycle(self) -> list[PollResult]:
        """One push cycle of run(): profile, poll tasks, wait (one interval plus grace at most), push what is ready."""
        if self.profile is None:
            await self.load_profile()
        await self._maybe_refresh()
        self._sync_tasks()
        await self._wait_ready(self.ready_timeout_s())
        results = [self._ready.pop(p.plc.id) for p in self.pollers if p.plc.id in self._ready]
        if len(results) < len(self.pollers):
            self.stats.late_plcs += 1
        self.stats.cycles += 1
        await self._push(results)
        return results

    # ── one cycle (one-shot) ─────────────────────────────────────────────────
    async def run_cycle(self) -> list[PollResult]:
        """Poll every PLC once (concurrently), push, return the results."""
        if self.profile is None:
            await self.load_profile()
        await self._maybe_refresh()
        results = list(await asyncio.gather(*(self._poll_safely(p) for p in self.pollers)))
        self.stats.cycles += 1
        await self._push(results)
        return results

    async def _push(self, results: list[PollResult]) -> None:
        batches = build_batches(results, self.s.gateway_id, self.sequence)
        self.sequence += max(1, len(batches))
        assert self.profile is not None
        for body in batches:
            try:
                self.stats.last_result = await self.engine.push(self.profile.project_id, body)
                self.stats.batches_pushed += 1
                self.stats.readings_pushed += len(body["readings"])
                if self._last_logged_error:
                    log.info("engine push recovered")
                    self._last_logged_error = None
            except EngineError as e:
                self.stats.push_failures += 1
                self.stats.last_push_error = str(e)
                if str(e) != self._last_logged_error:   # log each distinct failure once
                    level = logging.ERROR if isinstance(e, EngineAuthError) else logging.WARNING
                    log.log(level, "push failed: %s (polling continues)", e)
                    self._last_logged_error = str(e)

    def error_backoff_s(self) -> float:
        """Wait after the n-th unexpected cycle error in a row: poll interval * 2^(n-1), capped."""
        if self._error_streak <= 0:
            return 0.0
        interval = self.s.poll_interval_ms / 1000
        return min(max(self.s.reconnect_max_s, interval), interval * 2 ** (self._error_streak - 1))

    async def run(self, stop: asyncio.Event | None = None, max_cycles: int | None = None) -> GatewayStats:
        """Poll every PLC on its own task and push until `stop` (or `max_cycles` push cycles)."""
        stop = stop or asyncio.Event()
        interval = self.s.poll_interval_ms / 1000
        try:
            while not stop.is_set() and (max_cycles is None or self.stats.cycles < max_cycles):
                started = time.monotonic()
                try:
                    await self._cycle()   # paced by the PLCs' poll loops (waits one interval plus grace at most)
                    self._error_streak = 0
                    continue
                except (EngineError, ProfileError) as e:   # profile not loadable yet: retry next cycle
                    self.stats.cycles += 1
                    if str(e) != self._last_logged_error:
                        log.warning("cannot load the PLC profile: %s (retrying)", e)
                        self._last_logged_error = str(e)
                except Exception as e:   # anything else: never let it end the gateway
                    self.stats.cycles += 1
                    self.stats.cycle_errors += 1
                    self._error_streak += 1
                    log.error("unexpected gateway cycle error %s: %s (retrying in %.1f s)",
                              type(e).__name__, str(e)[:200], self.error_backoff_s())
                remaining = max(interval, self.error_backoff_s()) - (time.monotonic() - started)
                if remaining > 0 and (max_cycles is None or self.stats.cycles < max_cycles):
                    try:
                        await asyncio.wait_for(stop.wait(), timeout=remaining)
                    except asyncio.TimeoutError:
                        pass
        finally:
            await self._stop_tasks()
        return self.stats

    async def aclose(self) -> None:
        await self._stop_tasks()
        for p in self.pollers:
            p.close()
        await self.engine.aclose()
