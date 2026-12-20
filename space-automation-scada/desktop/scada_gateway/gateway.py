"""Gateway loop: poll every enabled PLC concurrently, push one batch per cycle, keep going.

Nothing here can crash the poll loop: PLC errors become comm_error / point errors, engine errors
are counted and logged (rate-limited), and the next cycle simply tries again. Live values are not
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

    # ── one cycle ────────────────────────────────────────────────────────────
    async def run_cycle(self) -> list[PollResult]:
        if self.profile is None:
            await self.load_profile()
        await self._maybe_refresh()
        results = list(await asyncio.gather(*(p.poll_once() for p in self.pollers)))
        self.stats.cycles += 1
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
        return results

    async def run(self, stop: asyncio.Event | None = None, max_cycles: int | None = None) -> GatewayStats:
        stop = stop or asyncio.Event()
        interval = self.s.poll_interval_ms / 1000
        while not stop.is_set() and (max_cycles is None or self.stats.cycles < max_cycles):
            started = time.monotonic()
            try:
                await self.run_cycle()
            except (EngineError, ProfileError) as e:   # profile not loadable yet: retry next cycle
                self.stats.cycles += 1
                if str(e) != self._last_logged_error:
                    log.warning("cannot load the PLC profile: %s (retrying)", e)
                    self._last_logged_error = str(e)
            remaining = interval - (time.monotonic() - started)
            if remaining > 0 and (max_cycles is None or self.stats.cycles < max_cycles):
                try:
                    await asyncio.wait_for(stop.wait(), timeout=remaining)
                except asyncio.TimeoutError:
                    pass
        return self.stats

    async def aclose(self) -> None:
        for p in self.pollers:
            p.close()
        await self.engine.aclose()
