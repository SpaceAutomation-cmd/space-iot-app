"""Phase 2B: downsampled multi-tag trends, pump run-hours and start counters, and the shift / daily
report with its CSV export. Access follows Batch 2 project membership (any project role reads,
non-members get 404)."""
from __future__ import annotations

import csv
import io
from datetime import date, datetime, timedelta, timezone

import pytest
from bson import ObjectId
from fastapi.testclient import TestClient
from pymongo.errors import PyMongoError

from conftest import TEST_INGEST, bearer
from plc_helpers import P, new_device, new_project, scada_user, setup_scaled_ai, share, tid
from scada_engine.db import OwnedDatabase
from scada_engine.live_runtime import iso
from scada_engine.main import create_app
from scada_engine.reports import fmt_local, report_window, resolve_timezone, safe_cell
from scada_engine.run_hours import RunHoursTracker, is_run_tag, period_from_history
from scada_engine.trends import auto_bucket_seconds

GATEWAY = {"Authorization": f"Bearer {TEST_INGEST}"}
UTC = timezone.utc
IST = timezone(timedelta(hours=5, minutes=30))


@pytest.fixture
def plant(plc_client, raw_db, clock):
    """Engineer-owned project: DI 0 = PH.P01.Run (tracked), DI 1 = PH.P01.Fault, AI 30 = pressure (bar)."""
    c = plc_client
    clock.now = clock.now - timedelta(hours=2)   # room to move forward without "future" timestamps
    uid = scada_user(raw_db, role="engineer", email="eng@example.invalid", name="Eng One")
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    setup_scaled_ai(c, uid, pid, did)
    for address, alias in ((0, "PH.P01.Run"), (1, "PH.P01.Fault")):
        r = c.put(f"{P}/{pid}/plc-tags/{tid(did, 'di', address)}", headers=bearer(uid), json={"alias": alias})
        assert r.status_code == 200, r.text
    return c, uid, pid, did


def code(r):
    return r.json()["detail"]["code"]


def push(c, pid, ts, readings):
    body = {"format": "spaceiot-plc-readings-v1", "capturedAt": ts.isoformat(), "readings": readings}
    r = c.post(f"{P}/{pid}/ingest", headers=GATEWAY, json=body)
    assert r.status_code in (200, 202), r.text
    return r.json()


def history(raw_db, uid, pid, tag, rows):
    raw_db["scada_history"].insert_many([{"owner": ObjectId(uid), "projectId": ObjectId(pid), "tagId": tag, "ts": ts,
                                          "value": v, "quality": q, "qualityReason": None, "simulation": False} for ts, v, q in rows])


def z(dt: datetime) -> str:
    """The engine's timestamp format (milliseconds, Z)."""
    return iso(dt)


# ─── 1. Trends ───────────────────────────────────────────────────────────────

def test_trends_bucket_several_tags(plant, raw_db):
    c, uid, pid, did = plant
    ai, run = tid(did, "ai", 30), tid(did, "di", 0)
    t0 = datetime(2026, 12, 20, 8, 0, tzinfo=UTC)
    history(raw_db, uid, pid, ai, [(t0 + timedelta(seconds=5), 2.0, "GOOD"), (t0 + timedelta(seconds=20), 4.0, "GOOD"),
                                   (t0 + timedelta(seconds=40), 0.0, "UNCERTAIN"), (t0 + timedelta(seconds=70), None, "BAD"),
                                   (t0 + timedelta(seconds=80), 6.0, "GOOD")])
    history(raw_db, uid, pid, run, [(t0 + timedelta(seconds=1), False, "GOOD"), (t0 + timedelta(seconds=30), True, "GOOD")])
    r = c.get(f"{P}/{pid}/trends", headers=bearer(uid),
              params={"tagIds": f"{ai},{run}", "from": z(t0), "to": z(t0 + timedelta(minutes=5)), "bucketSeconds": 60})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["bucketSeconds"] == 60 and body["autoBucket"] is False
    pressure, pump = body["series"]
    assert (pressure["tagId"], pressure["name"], pressure["unit"], pressure["euMin"], pressure["euMax"]) == (ai, "DISCHARGE_PRESSURE", "bar", 0, 10)
    assert pressure["buckets"] == [
        {"ts": "2026-12-20T08:00:00.000Z", "min": 0.0, "max": 4.0, "avg": 2.0, "last": 0.0, "count": 3, "goodCount": 2, "uncertainCount": 1, "badCount": 0},
        {"ts": "2026-12-20T08:01:00.000Z", "min": 6.0, "max": 6.0, "avg": 6.0, "last": 6.0, "count": 2, "goodCount": 1, "uncertainCount": 0, "badCount": 1},
    ]
    assert pressure["summary"] == {"min": 0.0, "max": 6.0, "avg": 3.0, "last": 6.0, "samples": 5, "goodSamples": 3, "uncertainSamples": 1, "badSamples": 1}
    assert (pump["name"], pump["dataType"], pump["euMin"]) == ("PH.P01.Run", "bool", None)
    assert pump["buckets"] == [{"ts": "2026-12-20T08:00:00.000Z", "min": 0.0, "max": 1.0, "avg": 0.5, "last": True, "count": 2,
                                "goodCount": 2, "uncertainCount": 0, "badCount": 0}]
    empty = c.get(f"{P}/{pid}/trends", headers=bearer(uid), params={"tagIds": ai, "from": z(t0 + timedelta(hours=1)), "to": z(t0 + timedelta(hours=2))})
    assert empty.json()["series"][0]["buckets"] == [] and empty.json()["series"][0]["summary"]["samples"] == 0


def test_trends_auto_bucketing(plant, clock):
    assert [auto_bucket_seconds(s) for s in (60, 900, 3600, 6 * 3600, 86400, 7 * 86400, 31 * 86400)] == [5, 5, 15, 120, 300, 3600, 10800]
    for span in (900, 3600, 86400, 7 * 86400, 31 * 86400):
        assert span / auto_bucket_seconds(span) <= 300
    c, uid, pid, did = plant
    r = c.get(f"{P}/{pid}/trends", headers=bearer(uid), params={"tagIds": tid(did, "ai", 30)})   # default: last hour
    assert r.status_code == 200 and r.json()["bucketSeconds"] == 15 and r.json()["autoBucket"] is True
    assert r.json()["to"] == z(clock.now)
    r = c.get(f"{P}/{pid}/trends", headers=bearer(uid),
              params={"tagIds": tid(did, "ai", 30), "from": z(clock.now - timedelta(days=7)), "to": z(clock.now)})
    assert r.json()["bucketSeconds"] == 3600


def test_trends_rejects_bad_requests(plant, clock):
    c, uid, pid, did = plant
    ai = tid(did, "ai", 30)
    now = clock.now
    url = f"{P}/{pid}/trends"
    cases = [({"tagIds": ai, "from": z(now), "to": z(now - timedelta(minutes=1))}, "INVALID_TIME"),
             ({"tagIds": ai, "from": z(now - timedelta(days=32)), "to": z(now)}, "RANGE_TOO_LARGE"),
             ({"tagIds": ai, "from": "2026-12-20T08:00:00", "to": z(now)}, "INVALID_TIME"),
             ({"tagIds": ",".join(tid(did, "di", i % 4) if i < 4 else f"modbus:{did}:ai:{i}" for i in range(11))}, "INVALID_TAG_IDS"),
             ({"tagIds": " , "}, "INVALID_TAG_IDS"),
             ({"tagIds": ai, "from": z(now - timedelta(days=31)), "to": z(now), "bucketSeconds": 5}, "TOO_MANY_BUCKETS")]
    for params, want in cases:
        r = c.get(url, headers=bearer(uid), params=params)
        assert r.status_code == 422 and code(r) == want, (params, r.text)
    assert c.get(url, headers=bearer(uid), params={"tagIds": ai, "bucketSeconds": 4}).status_code == 422
    assert c.get(url, headers=bearer(uid), params={"tagIds": ai, "bucketSeconds": 86401}).status_code == 422
    r = c.get(url, headers=bearer(uid), params={"tagIds": f"{ai},modbus:{did}:ai:99"})
    assert r.status_code == 404 and code(r) == "TAG_NOT_FOUND"


def test_member_roles_read_and_non_members_get_404(plant, raw_db):
    c, uid, pid, did = plant
    params = {"tagIds": tid(did, "ai", 30)}
    for role in ("viewer", "operator", "engineer"):
        member = scada_user(raw_db, role="operator", email=f"{role}@example.invalid")
        share(c, uid, pid, member, role)
        assert c.get(f"{P}/{pid}/trends", headers=bearer(member), params=params).status_code == 200
        assert c.get(f"{P}/{pid}/run-hours", headers=bearer(member)).status_code == 200
        assert c.get(f"{P}/{pid}/reports/shift", headers=bearer(member), params={"date": "2026-12-20"}).status_code == 200
    outsider = scada_user(raw_db, role="admin", email="outsider@example.invalid")
    for path, p in (("trends", params), ("run-hours", {}), ("reports/shift", {})):
        r = c.get(f"{P}/{pid}/{path}", headers=bearer(outsider), params=p)
        assert r.status_code == 404 and code(r) == "PROJECT_NOT_FOUND", path
    no_page = scada_user(raw_db, role="operator", permissions=["dashboard"], email="nopage@example.invalid")
    share(c, uid, pid, no_page, "viewer")
    assert c.get(f"{P}/{pid}/run-hours", headers=bearer(no_page)).status_code == 403   # still needs Core's scada page


# ─── 2. Run-hours ────────────────────────────────────────────────────────────

def test_run_tag_detection_and_tag_option(plant):
    c, uid, pid, did = plant
    assert is_run_tag({"area": "di", "alias": "PH01.P01.Run"}) and is_run_tag({"area": "di", "alias": "M1_Running"})
    assert is_run_tag({"area": "do", "alias": "P2.RunFeedback"}) and is_run_tag({"area": "di", "alias": "x", "trackRunHours": True})
    assert not is_run_tag({"area": "di", "alias": "PH01.P01.Fault"}) and not is_run_tag({"area": "di", "alias": "PH01.P01.Run", "trackRunHours": False})
    assert not is_run_tag({"area": "ai", "alias": "Speed.Run"}), "a number tag is never a run tag"
    assert is_run_tag({"area": "ai", "alias": "Status.Run", "encoding": {"dataType": "bit", "bitIndex": 0}})
    tags = {t["alias"]: t for t in c.get(f"{P}/{pid}/plc-tags", headers=bearer(uid)).json()}
    assert tags["PH.P01.Run"]["runHoursTracked"] is True and tags["PH.P01.Fault"]["runHoursTracked"] is False
    r = c.put(f"{P}/{pid}/plc-tags/{tid(did, 'di', 1)}", headers=bearer(uid), json={"trackRunHours": True})
    assert r.status_code == 200 and r.json()["trackRunHours"] is True and r.json()["runHoursTracked"] is True
    r = c.put(f"{P}/{pid}/plc-tags/{tid(did, 'ai', 30)}", headers=bearer(uid), json={"trackRunHours": True})
    assert r.status_code == 422 and code(r) == "INVALID_TAG"
    pumps = c.get(f"{P}/{pid}/run-hours", headers=bearer(uid)).json()["pumps"]
    assert [p["name"] for p in pumps] == ["PH.P01.Fault", "PH.P01.Run"]


def test_live_starts_runtime_and_stale_gap_clamp(plant, clock):
    c, uid, pid, did = plant
    run = tid(did, "di", 0)
    t = clock.now
    seq = [(0, False), (5, True), (15, True), (25, True), (30, False),   # start 1, 25 s running
           (40, True),                                                     # start 2
           (40 + 200, True),                                               # 200 s outage (> 90 s stale): adds nothing
           (40 + 210, True)]                                               # +10 s
    for offset, value in seq:
        clock.now = t + timedelta(seconds=offset)
        push(c, pid, clock.now, [{"tagId": run, "raw": value}])
    clock.now = t + timedelta(seconds=260)
    push(c, pid, clock.now, [{"tagId": run, "error": "read_error"}])      # BAD closes the interval (+10 s)
    clock.now = t + timedelta(seconds=300)
    push(c, pid, clock.now, [{"tagId": run, "raw": True}])               # back GOOD: not a new start, gap not counted
    pump = c.get(f"{P}/{pid}/run-hours", headers=bearer(uid)).json()["pumps"]
    p01 = next(p for p in pump if p["tagId"] == run)
    assert (p01["totalRunSeconds"], p01["totalStarts"], p01["isRunning"], p01["liveState"]) == (45.0, 2, True, "RUNNING")
    assert p01["lastStartAt"] == z(t + timedelta(seconds=40)) and p01["lastStopAt"] == z(t + timedelta(seconds=30))
    assert p01["totalRunHours"] == round(45 / 3600, 4)


def test_run_hours_persist_and_reload_across_restart(plc_settings, raw_db, clock):
    db = OwnedDatabase(raw_db)
    owner, pid, tag_id = str(ObjectId()), str(ObjectId()), "modbus:64b7f0c2a1b2c3d4e5f60003:di:0"
    tag = {"tagId": tag_id, "alias": "PH01.P01.Run", "area": "di", "deviceId": ObjectId()}

    class Cfg:
        tags = {tag_id: tag}

    def entry(offset, value, quality="GOOD"):
        return {"tagId": tag_id, "sourceTime": clock.now + timedelta(seconds=offset), "value": value, "quality": quality}

    first = RunHoursTracker(plc_settings, lambda: db, lambda key: Cfg, clock=clock)
    first.observe((owner, pid), [entry(0, False)])
    first.observe((owner, pid), [entry(10, True)])
    first.observe((owner, pid), [entry(70, True)])
    assert first.pending() == 1 and first.flush() == 1 and first.pending() == 0
    doc = raw_db["scada_run_hours"].find_one({"tagId": tag_id})
    assert (doc["totalRunSeconds"], doc["totalStarts"], doc["isRunning"]) == (60, 1, True)

    second = RunHoursTracker(plc_settings, lambda: db, lambda key: Cfg, clock=clock)   # engine restarted
    assert second.load() == 1
    second.observe((owner, pid), [entry(600, True)])     # still running: not a new start; the restart gap is not counted
    second.observe((owner, pid), [entry(630, False)])
    second.observe((owner, pid), [entry(640, True)])     # a real start
    totals = second.totals(db, (owner, pid))[tag_id]
    assert (totals["totalRunSeconds"], totals["totalStarts"]) == (90.0, 2), "stored 60 s + 30 s not yet written"
    second.flush()
    doc = raw_db["scada_run_hours"].find_one({"tagId": tag_id})
    assert (doc["totalRunSeconds"], doc["totalStarts"]) == (90, 2)
    assert raw_db["scada_run_hours"].count_documents({}) == 1


def test_failed_run_hours_write_is_retried(plc_settings, raw_db, clock):
    db = OwnedDatabase(raw_db)
    tag_id = "modbus:64b7f0c2a1b2c3d4e5f60003:di:0"

    class Cfg:
        tags = {tag_id: {"tagId": tag_id, "alias": "P1.Run", "area": "di"}}

    class Down:
        def scada(self, name):
            raise PyMongoError("down")

    target = {"db": Down()}
    tracker = RunHoursTracker(plc_settings, lambda: target["db"], lambda key: Cfg, clock=clock)
    key = (str(ObjectId()), str(ObjectId()))
    for offset, value in ((0, False), (1, True), (31, True)):
        tracker.observe(key, [{"tagId": tag_id, "sourceTime": clock.now + timedelta(seconds=offset), "value": value, "quality": "GOOD"}])
    assert tracker.flush() == 0 and tracker.write_failures == 1 and tracker.pending() == 1
    target["db"] = db
    assert tracker.flush() == 1
    assert raw_db["scada_run_hours"].find_one({"tagId": tag_id})["totalRunSeconds"] == 30


def test_app_loads_run_hours_at_startup_and_flushes_on_shutdown(plc_settings, raw_db, clock):
    owner, pid = ObjectId(), ObjectId()
    raw_db["scada_run_hours"].insert_one({"owner": owner, "projectId": pid, "tagId": "modbus:x:di:0", "alias": "P1.Run",
                                          "isRunning": True, "totalRunSeconds": 7200, "totalStarts": 3})
    app = create_app(plc_settings, OwnedDatabase(raw_db))
    app.state.live.clock = clock
    with TestClient(app):
        assert app.state.run_hours.loaded
        assert app.state.run_hours.totals(OwnedDatabase(raw_db), (str(owner), str(pid)))["modbus:x:di:0"]["totalRunHours"] == 2.0


def test_period_run_hours_from_history():
    start = datetime(2026, 12, 20, 0, 30, tzinfo=UTC)
    end = start + timedelta(hours=1)
    s = lambda sec, v, q="GOOD": {"ts": start + timedelta(seconds=sec), "value": v, "quality": q}   # noqa: E731
    samples = [s(-100, True),            # running when the window opens
               s(200, True), s(600, False),            # 600 s inside the window, then stopped
               s(1200, True),                          # start 1
               s(1500, True),                          # heartbeat
               s(1700, None, "BAD"),                   # 500 s running, then unknown
               s(1800, True),                          # GOOD again, was running: not a start
               s(2000, False),                         # +200 s
               s(2100, True),                          # start 2
               s(3100, True)]                          # 1000 s gap > limit (400 s): an outage, adds nothing
    got = period_from_history(samples, start, end, gap_limit=400)
    # 600 + 500 + 200 = 1300 s; 3100 -> end (500 s) is also beyond the 400 s limit: no fresh data, nothing counted
    assert got == {"periodRunSeconds": 1300.0, "periodRunHours": round(1300 / 3600, 4), "periodStarts": 2}
    assert period_from_history(samples, start, end, gap_limit=600)["periodRunSeconds"] == 1300.0 + 500   # 3100 -> end now counts
    # the open interval at the end stops at "now" for a window still in progress
    assert period_from_history([s(0, True)], start, end, gap_limit=400, now=start + timedelta(seconds=300))["periodRunSeconds"] == 300


def test_run_hours_period_query(plant, raw_db, plc_settings):
    c, uid, pid, did = plant
    run = tid(did, "di", 0)
    t0 = datetime(2026, 12, 20, 6, 0, tzinfo=UTC)
    rows = [(t0 + timedelta(seconds=s), v, "GOOD") for s, v in ((0, False), (60, True), (120, True), (180, True), (240, False))]
    history(raw_db, uid, pid, run, rows)
    r = c.get(f"{P}/{pid}/run-hours", headers=bearer(uid), params={"from": z(t0), "to": z(t0 + timedelta(hours=1))})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["gapLimitSeconds"] == plc_settings.SCADA_HISTORY_HEARTBEAT_SECONDS + plc_settings.SCADA_TAG_STALE_SECONDS
    p01 = next(p for p in body["pumps"] if p["tagId"] == run)
    assert (p01["periodRunSeconds"], p01["periodStarts"]) == (180.0, 1)
    assert "periodRunHours" not in c.get(f"{P}/{pid}/run-hours", headers=bearer(uid)).json()["pumps"][0]
    r = c.get(f"{P}/{pid}/run-hours", headers=bearer(uid), params={"from": z(t0), "to": z(t0 + timedelta(days=40))})
    assert r.status_code == 422 and code(r) == "RANGE_TOO_LARGE"


# ─── 3. Shift / daily reports ────────────────────────────────────────────────

def test_ist_shift_windows():
    tz = resolve_timezone("Asia/Kolkata")
    now = datetime(2026, 12, 20, 12, 0, tzinfo=UTC)
    d = date(2026, 12, 20)
    w = lambda mode: tuple(x.isoformat() for x in report_window(mode, tz, day=d, now=now)[:2])   # noqa: E731
    assert w("shift_a") == ("2026-12-20T00:30:00+00:00", "2026-12-20T08:30:00+00:00")
    assert w("shift_b") == ("2026-12-20T08:30:00+00:00", "2026-12-20T16:30:00+00:00")
    assert w("shift_c") == ("2026-12-20T16:30:00+00:00", "2026-12-21T00:30:00+00:00")   # 22:00 -> 06:00 next day
    assert w("daily") == ("2026-12-19T18:30:00+00:00", "2026-12-20T18:30:00+00:00")
    late = datetime(2026, 12, 20, 19, 0, tzinfo=UTC)                                    # 00:30 IST on the 21st
    assert report_window("daily", tz, now=late)[2] == date(2026, 12, 21), "default date: today in the report time zone"
    s, e, day = report_window("custom", tz, start=datetime(2026, 12, 1, tzinfo=UTC), end=datetime(2026, 12, 3, tzinfo=UTC), now=now)
    assert (s.isoformat(), e.isoformat(), day) == ("2026-12-01T00:00:00+00:00", "2026-12-03T00:00:00+00:00", date(2026, 12, 1))
    assert fmt_local(datetime(2026, 12, 20, 0, 30, 5, tzinfo=UTC), tz) == "20/12/2026 06:00:05"
    assert resolve_timezone("UTC").utcoffset(now) == timedelta(0)


def _report_fixture(plant, raw_db):
    c, uid, pid, did = plant
    ai, run = tid(did, "ai", 30), tid(did, "di", 0)
    a0 = datetime(2026, 12, 20, 0, 30, tzinfo=UTC)          # Shift A start (06:00 IST)
    history(raw_db, uid, pid, ai, [(a0 + timedelta(minutes=10), 3.0, "GOOD"), (a0 + timedelta(minutes=20), 5.0, "GOOD"),
                                   (a0 + timedelta(minutes=30), 0.0, "UNCERTAIN"), (a0 + timedelta(minutes=40), None, "BAD"),
                                   (a0 - timedelta(minutes=5), 9.0, "GOOD")])          # before the shift: ignored
    history(raw_db, uid, pid, run, [(a0 + timedelta(seconds=s), v, "GOOD") for s, v in ((0, False), (60, True), (120, True), (150, False))])
    rule, alarm = ObjectId(), ObjectId()
    base = {"owner": ObjectId(uid), "projectId": ObjectId(pid), "alarmId": alarm, "ruleId": rule, "state": "ACTIVE_UNACK",
            "type": "HI", "tagId": ai, "alias": "DISCHARGE_PRESSURE", "deviceId": did, "value": 5.0, "user": None, "reason": None,
            "simulation": False}
    events = [("RAISED", "HIGH", 1, "=SUM(A1)", None), ("ACKNOWLEDGED", "HIGH", 2, "=SUM(A1)", "@cmd|' /C calc'!A0"),
              ("CLEARED", "HIGH", 3, "=SUM(A1)", None), ("RAISED", "CRITICAL", 4, "Pressure HIHI", None),
              ("RAISED", "LOW", 999, "Outside the shift", None)]
    raw_db["scada_alarm_events"].insert_many([{**base, "_id": ObjectId(), "event": ev, "severity": sev, "seq": n,
                                               "ts": a0 + timedelta(minutes=n), "message": msg, "note": note}
                                              for ev, sev, n, msg, note in events])
    return c, uid, pid, did, ai, run


def test_shift_report_json_sections(plant, raw_db):
    c, uid, pid, did, ai, run = _report_fixture(plant, raw_db)
    r = c.get(f"{P}/{pid}/reports/shift", headers=bearer(uid), params={"mode": "shift_a", "date": "2026-12-20"})
    assert r.status_code == 200, r.text
    rep = r.json()
    assert (rep["mode"], rep["timezone"], rep["date"]) == ("shift_a", "Asia/Kolkata", "2026-12-20")
    assert (rep["windowStart"], rep["windowEnd"]) == ("2026-12-20T00:30:00.000Z", "2026-12-20T08:30:00.000Z")
    assert rep["project"]["id"] == pid and rep["generatedAt"]
    pressure = next(a for a in rep["analogSummary"] if a["tagId"] == ai)
    assert pressure == {"tagId": ai, "name": "DISCHARGE_PRESSURE", "description": None, "unit": "bar", "min": 0.0, "max": 5.0,
                        "avg": round(8 / 3, 6), "last": 0.0, "samples": 4, "goodSamples": 2, "uncertainSamples": 1, "badSamples": 1}
    assert all(a["tagId"] != run for a in rep["analogSummary"]), "boolean tags are not analog"
    p01 = next(p for p in rep["pumpRunHours"] if p["tagId"] == run)
    assert (p01["name"], p01["periodRunHours"], p01["periodStarts"]) == ("PH.P01.Run", round(90 / 3600, 4), 1)
    assert {"totalRunHours", "totalStarts", "isRunning"} <= set(p01)
    s = rep["alarmSummary"]
    assert (s["totalEvents"], s["raisedCount"], s["ackCount"], s["clearedCount"]) == (4, 2, 1, 1)
    assert s["bySeverity"] == {"CRITICAL": 1, "HIGH": 1, "MEDIUM": 0, "LOW": 0}
    assert [e["event"] for e in s["recentEvents"]] == ["RAISED", "CLEARED", "ACKNOWLEDGED", "RAISED"]   # newest first
    assert s["activeUnackCount"] == 0
    daily = c.get(f"{P}/{pid}/reports/shift", headers=bearer(uid), params={"date": "2026-12-20"}).json()
    assert daily["mode"] == "daily" and daily["alarmSummary"]["totalEvents"] == 5
    custom = c.get(f"{P}/{pid}/reports/shift", headers=bearer(uid), params={
        "mode": "custom", "from": "2026-12-20T00:30:00Z", "to": "2026-12-20T00:33:30Z"}).json()
    assert custom["alarmSummary"]["totalEvents"] == 3 and custom["date"] == "2026-12-20"


def test_shift_report_csv_export(plant, raw_db):
    c, uid, pid, did, ai, run = _report_fixture(plant, raw_db)
    r = c.get(f"{P}/{pid}/reports/shift", headers=bearer(uid), params={"mode": "shift_a", "date": "2026-12-20", "format": "csv"})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "text/csv; charset=utf-8"
    assert r.headers["content-disposition"] == 'attachment; filename="scada-report-shift_a-2026-12-20.csv"'
    text = r.content.decode("utf-8-sig")
    rows = list(csv.reader(io.StringIO(text)))
    firsts = [row[0] for row in rows if row]
    for section in ("Report Header", "Analog Summary", "Pump Run-Hours", "Alarm Summary"):
        assert section in firsts, section
    header = {row[0]: row[1] for row in rows if len(row) == 2}
    assert header["Window start"] == "20/12/2026 06:00:00" and header["Window end"] == "20/12/2026 14:00:00"
    assert header["Product"] == "SpaceIoT · Space Automation SCADA"
    event_rows = [row for row in rows if len(row) == 9 and row[1] in ("RAISED", "ACKNOWLEDGED", "CLEARED")]
    assert event_rows[-1][0] == "20/12/2026 06:01:00"
    assert "'=SUM(A1)" in {row[5] for row in event_rows} and "=SUM(A1)" not in text.replace("'=SUM(A1)", "")
    assert any(row[8] == "'@cmd|' /C calc'!A0" for row in event_rows)
    pump_row = next(row for row in rows if row and row[0] == run)
    assert pump_row[1:4] == ["PH.P01.Run", str(round(90 / 3600, 3)), "1"]
    assert all(cell == "" or not cell.startswith(("=", "+", "@")) for row in rows for cell in row)


def test_safe_cell_neutralises_formulas():
    for text in ("=SUM(A1)", "+1+1", "-2+3", "@SUM(1)", "\tcmd", "\rcmd"):
        assert safe_cell(text) == "'" + text
    assert safe_cell(-2.5) == -2.5 and safe_cell("Pump P-01") == "Pump P-01" and safe_cell(None) == "" and safe_cell(True) == "TRUE"


def test_shift_report_rejects_bad_parameters(plant):
    c, uid, pid, _ = plant
    url = f"{P}/{pid}/reports/shift"
    cases = [({"date": "2026-02-30"}, "INVALID_DATE"), ({"tz": "Mars/Olympus"}, "UNKNOWN_TIMEZONE"),
             ({"mode": "custom"}, "INVALID_TIME"),
             ({"mode": "custom", "from": "2026-12-01T00:00:00Z", "to": "2027-01-05T00:00:00Z"}, "RANGE_TOO_LARGE"),
             ({"mode": "custom", "from": "2026-12-02T00:00:00Z", "to": "2026-12-01T00:00:00Z"}, "INVALID_TIME")]
    for params, want in cases:
        r = c.get(url, headers=bearer(uid), params=params)
        assert r.status_code == 422 and code(r) == want, (params, r.text)
    for params in ({"mode": "night"}, {"date": "20-12-2026"}, {"format": "xlsx"}):
        assert c.get(url, headers=bearer(uid), params=params).status_code == 422, params
