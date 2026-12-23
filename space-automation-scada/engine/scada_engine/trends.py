"""Phase 2B: downsampled multi-tag trends from scada_history.

History is written by the live runtime only when a value moves past its deadband, its quality or
reason changes, or a heartbeat is due (live_runtime.py). A trend groups those stored samples into time
buckets aligned to the Unix epoch (a 60 s bucket always starts on a whole minute, so two requests for
overlapping windows agree), per tag:

    {ts, min, max, avg, last, count, goodCount, uncertainCount, badCount}

min / max / avg / last use the samples that carry a value (GOOD and UNCERTAIN; BAD samples store no
value). avg is the mean of the stored samples, not a time-weighted mean. Boolean tags count as 0 / 1,
so their avg is the fraction of samples that were ON. Buckets without samples are left out.

Bucketing runs in Python over a projected, sorted cursor, so it behaves the same on MongoDB and on the
in-memory test store. Each request reads at most MAX_TREND_SAMPLES samples (`truncated` reports it).
"""
from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

from .live_runtime import iso
from .plc import BAD, GOOD, UNCERTAIN, value_kind

MAX_TREND_TAGS = 10
TARGET_BUCKETS = 300
MIN_BUCKET_SECONDS, MAX_BUCKET_SECONDS = 5, 86400
MAX_TREND_SAMPLES = 200_000
MAX_TREND_RANGE = timedelta(days=31)
# Bucket sizes a chart reads well: auto-bucketing rounds up to the next one.
NICE_BUCKETS = (5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400)
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def auto_bucket_seconds(span_seconds: float, target: int = TARGET_BUCKETS) -> int:
    """The smallest nice bucket size that gives at most `target` buckets over the span."""
    need = max(MIN_BUCKET_SECONDS, math.ceil(span_seconds / target))
    for b in NICE_BUCKETS:
        if b >= need:
            return b
    return MAX_BUCKET_SECONDS


def bucket_count(start: datetime, end: datetime, bucket: int) -> int:
    """How many epoch-aligned buckets the window touches."""
    first = math.floor((start - EPOCH).total_seconds() / bucket)
    last = math.floor((end - EPOCH).total_seconds() / bucket)
    return last - first + 1


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, (int, float)) and math.isfinite(value):
        return float(value)
    return None


class Accumulator:
    """Running min / max / avg / last and quality counts of a group of history samples."""
    __slots__ = ("count", "good", "uncertain", "bad", "n", "total", "min", "max", "last")

    def __init__(self) -> None:
        self.count = self.good = self.uncertain = self.bad = self.n = 0
        self.total = 0.0
        self.min: float | None = None
        self.max: float | None = None
        self.last: Any = None

    def add(self, value: Any, quality: str | None) -> None:
        self.count += 1
        if quality == GOOD:
            self.good += 1
        elif quality == UNCERTAIN:
            self.uncertain += 1
        elif quality == BAD:
            self.bad += 1
        v = _number(value)
        if v is None or quality == BAD:
            return
        self.n += 1
        self.total += v
        self.min = v if self.min is None else min(self.min, v)
        self.max = v if self.max is None else max(self.max, v)
        self.last = value

    @staticmethod
    def _round(v: float | None) -> float | None:
        return None if v is None else round(v, 6)

    def stats(self) -> dict[str, Any]:
        return {"min": self._round(self.min), "max": self._round(self.max),
                "avg": self._round(self.total / self.n) if self.n else None,
                "last": self.last if isinstance(self.last, bool) else self._round(_number(self.last)),
                "count": self.count, "goodCount": self.good, "uncertainCount": self.uncertain, "badCount": self.bad}


def bucketize(samples: Iterable[dict[str, Any]], bucket: int) -> tuple[list[dict[str, Any]], Accumulator]:
    """Sorted history samples -> (buckets, whole-period accumulator)."""
    buckets: dict[int, Accumulator] = {}
    period = Accumulator()
    for s in samples:
        ts = s["ts"] if s["ts"].tzinfo else s["ts"].replace(tzinfo=timezone.utc)
        idx = math.floor((ts - EPOCH).total_seconds() / bucket)
        acc = buckets.get(idx)
        if acc is None:
            acc = buckets[idx] = Accumulator()
        acc.add(s.get("value"), s.get("quality"))
        period.add(s.get("value"), s.get("quality"))
    out = [{"ts": iso(EPOCH + timedelta(seconds=idx * bucket)), **acc.stats()} for idx, acc in sorted(buckets.items())]
    return out, period


def tag_meta(tag: dict[str, Any]) -> dict[str, Any]:
    scaling = tag.get("scaling") if tag.get("area") == "ai" else None
    return {"tagId": tag["tagId"], "name": tag["alias"], "description": tag.get("description"),
            "unit": tag.get("engineeringUnit"), "dataType": value_kind(tag),
            "euMin": scaling.get("euMin") if scaling else None, "euMax": scaling.get("euMax") if scaling else None}


def history_samples(db: Any, owner: Any, project_id: Any, tag_id: str, start: datetime, end: datetime,
                    limit: int = MAX_TREND_SAMPLES) -> tuple[list[dict[str, Any]], bool]:
    """Stored samples of one tag in [start, end], oldest first, and whether the limit cut them off."""
    cur = (db.scada("scada_history")
           .find({"owner": owner, "projectId": project_id, "tagId": tag_id, "ts": {"$gte": start, "$lte": end}},
                 {"_id": 0, "ts": 1, "value": 1, "quality": 1})
           .sort("ts", 1).limit(limit + 1))
    docs = list(cur)
    return docs[:limit], len(docs) > limit
