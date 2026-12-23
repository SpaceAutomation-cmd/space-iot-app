"""Phase 2B: historical trends, pump run-hours and shift / daily reports (read-only).

Every route needs the `scada` page and project access (owner or member, any project role: viewer,
operator, engineer, owner); a project the caller cannot open answers 404. Members read the project
owner's data (Batch 2 scope).

    GET /projects/{id}/trends          downsampled multi-tag trend buckets (trends.py)
    GET /projects/{id}/run-hours       cumulative + optional period run-hours / starts (run_hours.py)
    GET /projects/{id}/reports/shift   shift / daily / custom report, JSON or CSV (reports.py)
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any, Literal

from bson import ObjectId
from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import Response
from pymongo.errors import PyMongoError

from .alarms import ACTIVE_UNACK, SEVERITIES, AlarmEngine, event_out
from .api import API_PREFIX, scada_user
from .api_plc import _aware, _project, _runtime, err
from .auth import CurrentUser, get_db
from .db import OwnedDatabase
from .live_runtime import iso
from .plc import GOOD, value_kind
from .reports import ReportProblem, count_events, report_csv, report_window, resolve_timezone
from .run_hours import RunHoursTracker, history_gap_limit, is_run_tag, period_from_history, period_samples
from .trends import (MAX_TREND_RANGE, MAX_TREND_TAGS, TARGET_BUCKETS, Accumulator, auto_bucket_seconds, bucket_count,
                     bucketize, history_samples, tag_meta)

reports = APIRouter(prefix=API_PREFIX, tags=["reports"])
MAX_BUCKETS_PER_TAG = 2000          # an explicit bucketSeconds may not ask for more than this per tag
MAX_REPORT_ANALOG_TAGS = 200
MAX_REPORT_EVENTS = 100_000
RECENT_EVENTS = 20
DEFAULT_RUN_HOURS_PERIOD = timedelta(hours=24)


def _tracker(request: Request) -> RunHoursTracker:
    return request.app.state.run_hours


def _alarm_engine(request: Request) -> AlarmEngine:
    return request.app.state.alarms


def _window(request: Request, from_: datetime | None, to: datetime | None, default: timedelta,
            limit: timedelta) -> tuple[datetime, datetime]:
    end = _aware(to, "to") or _runtime(request).clock()
    start = _aware(from_, "from") or end - default
    if start >= end:
        raise err(422, "INVALID_TIME", "from must be before to")
    if end - start > limit:
        raise err(422, "RANGE_TOO_LARGE", f"The time range is limited to {limit.days} days")
    return start, end


# ─── Trends ──────────────────────────────────────────────────────────────────

def _tag_ids(raw: str) -> list[str]:
    ids: list[str] = []
    for part in raw.split(","):
        t = part.strip()
        if t and t not in ids:
            ids.append(t)
    if not 1 <= len(ids) <= MAX_TREND_TAGS:
        raise err(422, "INVALID_TAG_IDS", f"tagIds must list 1 to {MAX_TREND_TAGS} tag ids, comma-separated")
    return ids


@reports.get("/projects/{project_id}/trends")
def project_trends(project_id: str, request: Request, tagIds: str = Query(..., max_length=2000),
                   from_: datetime | None = Query(default=None, alias="from"), to: datetime | None = Query(default=None),
                   bucketSeconds: int | None = Query(default=None, ge=5, le=86400),
                   user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, project, key = _project(db, user, project_id)
    ids = _tag_ids(tagIds)
    start, end = _window(request, from_, to, timedelta(hours=1), MAX_TREND_RANGE)
    auto = bucketSeconds is None
    bucket = auto_bucket_seconds((end - start).total_seconds()) if auto else bucketSeconds
    if bucket_count(start, end, bucket) > MAX_BUCKETS_PER_TAG:
        raise err(422, "TOO_MANY_BUCKETS", f"bucketSeconds={bucket} gives more than {MAX_BUCKETS_PER_TAG} buckets; use a larger bucket")
    tags = _runtime(request).config(key).tags
    missing = [t for t in ids if t not in tags]
    if missing:
        raise err(404, "TAG_NOT_FOUND", f"Not a tag of this project: {', '.join(missing[:5])}")
    owner, pid = ObjectId(key[0]), project["_id"]
    series = []
    try:
        for tid in ids:
            samples, truncated = history_samples(db, owner, pid, tid, start, end)
            buckets, period = bucketize(samples, bucket)
            st = period.stats()
            series.append({**tag_meta(tags[tid]), "buckets": buckets, "truncated": truncated,
                           "summary": {"min": st["min"], "max": st["max"], "avg": st["avg"], "last": st["last"], "samples": st["count"],
                                       "goodSamples": st["goodCount"], "uncertainSamples": st["uncertainCount"], "badSamples": st["badCount"]}})
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    return {"projectId": key[1], "from": iso(start), "to": iso(end), "bucketSeconds": bucket, "autoBucket": auto,
            "targetBuckets": TARGET_BUCKETS, "series": series}


# ─── Run-hours ───────────────────────────────────────────────────────────────

def _run_tags(request: Request, key: tuple[str, str]) -> list[dict[str, Any]]:
    return sorted((t for t in _runtime(request).config(key).tags.values() if is_run_tag(t)), key=lambda t: t["alias"])


def _pump_rows(request: Request, db: OwnedDatabase, key: tuple[str, str], pid: ObjectId,
               window: tuple[datetime, datetime] | None) -> list[dict[str, Any]]:
    runtime = _runtime(request)
    tags = _run_tags(request, key)
    totals = _tracker(request).totals(db, key)
    live = {t["tagId"]: t for t in runtime.snapshot(key)}
    gap = history_gap_limit(runtime.settings)
    now = runtime.clock()
    rows = []
    for tag in tags:
        tot = totals.get(tag["tagId"], {})
        lv = live.get(tag["tagId"], {})
        state = ("RUNNING" if lv.get("value") else "STOPPED") if lv.get("quality") == GOOD and isinstance(lv.get("value"), bool) else "UNKNOWN"
        row = {"tagId": tag["tagId"], "name": tag["alias"], "description": tag.get("description"), "deviceId": str(tag["deviceId"]),
               "liveState": state, "liveQuality": lv.get("quality"),
               "totalRunHours": tot.get("totalRunHours", 0.0), "totalRunSeconds": tot.get("totalRunSeconds", 0.0),
               "totalStarts": tot.get("totalStarts", 0), "isRunning": tot.get("isRunning", state == "RUNNING"),
               "lastStartAt": tot.get("lastStartAt"), "lastStopAt": tot.get("lastStopAt")}
        if window is not None:
            samples = period_samples(db, ObjectId(key[0]), pid, tag["tagId"], window[0], window[1], gap)
            row.update(period_from_history(samples, window[0], window[1], gap, now=now))
        rows.append(row)
    return rows


@reports.get("/projects/{project_id}/run-hours")
def project_run_hours(project_id: str, request: Request, from_: datetime | None = Query(default=None, alias="from"),
                      to: datetime | None = Query(default=None), user: CurrentUser = Depends(scada_user),
                      db: OwnedDatabase = Depends(get_db)) -> dict[str, Any]:
    _, project, key = _project(db, user, project_id)
    window = None
    if from_ is not None or to is not None:
        window = _window(request, from_, to, DEFAULT_RUN_HOURS_PERIOD, MAX_TREND_RANGE)
    try:
        pumps = _pump_rows(request, db, key, project["_id"], window)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    runtime = _runtime(request)
    return {"projectId": key[1], "generatedAt": iso(runtime.clock()), "from": iso(window[0]) if window else None,
            "to": iso(window[1]) if window else None, "gapLimitSeconds": history_gap_limit(runtime.settings),
            "staleLimitSeconds": runtime.settings.SCADA_TAG_STALE_SECONDS, "pumps": pumps}


# ─── Shift / daily report ────────────────────────────────────────────────────

def _analog_summary(request: Request, db: OwnedDatabase, key: tuple[str, str], pid: ObjectId,
                    start: datetime, end: datetime) -> tuple[list[dict[str, Any]], bool]:
    tags = sorted((t for t in _runtime(request).config(key).tags.values() if value_kind(t) == "number"), key=lambda t: t["alias"])
    out = []
    for tag in tags[:MAX_REPORT_ANALOG_TAGS]:
        samples, _ = history_samples(db, ObjectId(key[0]), pid, tag["tagId"], start, end)
        acc = Accumulator()
        for s in samples:
            acc.add(s.get("value"), s.get("quality"))
        st = acc.stats()
        meta = tag_meta(tag)
        out.append({"tagId": tag["tagId"], "name": meta["name"], "description": meta["description"], "unit": meta["unit"],
                    "min": st["min"], "max": st["max"], "avg": st["avg"], "last": st["last"], "samples": st["count"],
                    "goodSamples": st["goodCount"], "uncertainSamples": st["uncertainCount"], "badSamples": st["badCount"]})
    return out, len(tags) > MAX_REPORT_ANALOG_TAGS


def _alarm_summary(request: Request, db: OwnedDatabase, key: tuple[str, str], start: datetime, end: datetime) -> dict[str, Any]:
    engine = _alarm_engine(request)
    if engine.outbox.pending():   # read your own writes: store queued journal events first
        engine.outbox.flush()
    q = {"owner": ObjectId(key[0]), "projectId": ObjectId(key[1]), "ts": {"$gte": start, "$lt": end}}
    coll = db.scada("scada_alarm_events")
    counts = count_events(coll.find(q, {"_id": 0, "event": 1, "severity": 1}).limit(MAX_REPORT_EVENTS), SEVERITIES)
    recent = [event_out(d) for d in coll.find(q).sort([("ts", -1), ("seq", -1)]).limit(RECENT_EVENTS)]
    active_unack = sum(1 for a in engine.active(key) if a["state"] == ACTIVE_UNACK)
    return {**counts, "activeUnackCount": active_unack, "recentEvents": recent}


@reports.get("/projects/{project_id}/reports/shift")
def shift_report(project_id: str, request: Request,
                 mode: Literal["shift_a", "shift_b", "shift_c", "daily", "custom"] = Query(default="daily"),
                 date_: str | None = Query(default=None, alias="date", pattern=r"^\d{4}-\d{2}-\d{2}$"),
                 from_: datetime | None = Query(default=None, alias="from"), to: datetime | None = Query(default=None),
                 tz: str | None = Query(default=None, max_length=64), format: Literal["json", "csv"] = Query(default="json"),
                 user: CurrentUser = Depends(scada_user), db: OwnedDatabase = Depends(get_db)) -> Any:
    _, project, key = _project(db, user, project_id)
    runtime = _runtime(request)
    tz_name = tz or runtime.settings.SCADA_REPORT_TIMEZONE
    try:
        zone = resolve_timezone(tz_name)
        day = date.fromisoformat(date_) if date_ else None
    except ReportProblem as e:
        raise err(422, e.code, e.message)
    except ValueError:
        raise err(422, "INVALID_DATE", "date must be a real calendar date, YYYY-MM-DD")
    now = runtime.clock()
    try:
        start, end, report_day = report_window(mode, zone, day=day, start=from_, end=to, now=now)
    except ReportProblem as e:
        raise err(422, e.code, e.message)
    try:
        analog, analog_truncated = _analog_summary(request, db, key, project["_id"], start, end)
        pumps = _pump_rows(request, db, key, project["_id"], (start, end))
        alarm_summary = _alarm_summary(request, db, key, start, end)
    except PyMongoError:
        raise err(503, "DB_UNAVAILABLE", "MongoDB is not reachable")
    report = {
        "project": {"id": str(project["_id"]), "name": project.get("name"), "description": project.get("description")},
        "mode": mode, "date": report_day.isoformat(), "timezone": tz_name,
        "windowStart": iso(start), "windowEnd": iso(end), "generatedAt": iso(now),
        "analogSummary": analog, "analogTruncated": analog_truncated,
        "pumpRunHours": [{k: p[k] for k in ("tagId", "name", "periodRunHours", "periodStarts", "totalRunHours", "totalStarts", "isRunning", "liveState")}
                         for p in pumps],
        "alarmSummary": alarm_summary,
    }
    if format == "csv":
        filename = f"scada-report-{mode}-{report_day.isoformat()}.csv"
        body = "\ufeff" + report_csv(report, zone)   # BOM: spreadsheets read units such as m³/h correctly
        return Response(content=body.encode("utf-8"), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})
    return report


__all__ = ["reports"]
