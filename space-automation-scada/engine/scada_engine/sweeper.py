"""Periodic stale / gateway-lost sweep (Phase 2A hardening, P0-5).

Alarm rules are normally evaluated when a batch arrives. If the gateway PC, its network or its
process dies, no batch ever arrives, so no rule would fire. Every SCADA_ALARM_SWEEP_SECONDS (default
5 s) this sweep looks at every project that has an enabled COMM_LOSS rule and, for each watched,
enabled PLC device that delivered nothing for more than SCADA_TAG_STALE_SECONDS, raises the COMM_LOSS
alarm (ACTIVE_UNACK; journal reason gateway_silent, or no_data if the device never delivered since the
engine started watching it). The stream sends the alarm_update on its next tick, and the device's tags
are already shown STALE because staleness is decided when values are read.

When fresh data from the device comes back, AlarmEngine.evaluate() clears the alarm the ISA-18.2 way
(ACTIVE_UNACK -> CLEARED_UNACK, ACTIVE_ACK -> CLEARED). The sweep only ever raises.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta

from .alarms import AlarmEngine
from .live_runtime import Key, LiveRuntime

log = logging.getLogger("scada_engine.sweeper")


class StaleSweeper:
    def __init__(self, runtime: LiveRuntime, alarms: AlarmEngine):
        self.runtime = runtime
        self.alarms = alarms
        self._watch_since: dict[tuple[Key, str], datetime] = {}
        self.sweeps = 0
        self.raised = 0
        self.failures = 0

    def silent_devices(self, key: Key, now: datetime) -> dict[str, str]:
        """Watched, enabled devices of this project that delivered nothing for too long -> reason."""
        watched = self.alarms.comm_loss_devices(key)
        if not watched:
            return {}
        devices = self.runtime.config(key).devices
        stale_after = timedelta(seconds=self.runtime.settings.SCADA_TAG_STALE_SECONDS)
        out: dict[str, str] = {}
        for dev in watched:
            d = devices.get(dev)
            if d is None or not d.get("enabled", True):   # deleted or disabled PLCs are not polled
                self._watch_since.pop((key, dev), None)
                continue
            seen = self.runtime.device_fresh_at(key, dev)
            since = seen or self._watch_since.setdefault((key, dev), now)
            if now - since > stale_after:
                out[dev] = "gateway_silent" if seen else "no_data"
        return out

    def sweep_once(self) -> int:
        """One pass over every project with COMM_LOSS rules. Returns the number of alarms raised."""
        now = self.runtime.clock()
        raised = 0
        try:
            keys = self.alarms.repo.comm_loss_keys()
        except Exception as e:   # MongoDB down: try again next period
            self.failures += 1
            log.warning("alarm sweep: rule lookup failed (%s)", type(e).__name__)
            return 0
        for key in keys:
            try:
                raised += self.alarms.raise_silent(key, self.silent_devices(key, now), now)
            except Exception as e:   # one project must never stop the sweep of the others
                self.failures += 1
                log.warning("alarm sweep failed for one project (%s)", type(e).__name__)
        self.sweeps += 1
        self.raised += raised
        return raised

    async def run(self, interval_s: float) -> None:
        while True:
            await asyncio.sleep(interval_s)
            try:
                await asyncio.to_thread(self.sweep_once)
            except asyncio.CancelledError:
                raise
            except Exception as e:   # pragma: no cover - sweep_once already contains its errors
                log.warning("alarm sweep crashed (%s)", type(e).__name__)

    def stats(self) -> dict[str, int]:
        return {"sweeps": self.sweeps, "raised": self.raised, "failures": self.failures}
