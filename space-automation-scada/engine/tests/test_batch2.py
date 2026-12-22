"""Phase 2A hardening, Batch 2: Modbus data types (P1-9), 4-20 mA UNCERTAIN clamping (P1-1), the
non-blocking alarm outbox and stored acknowledgements (P1-3, P1-6), out-of-order readings (P2-1), the
on-delay reset (P2-2), journal sequence seeding (P2-7), TTL retention and production indexes (P1-5),
and project membership (P1-7)."""
from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId
from fastapi.testclient import TestClient
from pydantic import ValidationError
from pymongo.errors import PyMongoError

from conftest import TEST_INGEST, TEST_INTERNAL, TEST_SECRET, FakeClock, add_user, bearer
from plc_helpers import P, PUMP_HOUSE, by_id, ingest, live, new_device, new_project, scada_user, setup_scaled_ai, share, tid
from scada_engine.alarms import ACTIVE_ACK, ACTIVE_UNACK, CLEARED, CLEARED_UNACK, AlarmEngine, AlarmError, MemoryAlarmRepository
from scada_engine.config import Settings
from scada_engine.contracts import GatewayTagMapping, ModbusEncoding, PlcReadingsBatch
from scada_engine.db import OwnedDatabase
from scada_engine.main import create_app
from scada_engine.plc import BAD, GOOD, UNCERTAIN, evaluate

GATEWAY = {"Authorization": f"Bearer {TEST_INGEST}"}
OWNER, PROJECT, DEVICE = "64b7f0c2a1b2c3d4e5f60001", "64b7f0c2a1b2c3d4e5f60002", "64b7f0c2a1b2c3d4e5f60003"
KEY = (OWNER, PROJECT)
AI = f"modbus:{DEVICE}:ai:30"
USER = {"id": "64b7f0c2a1b2c3d4e5f60009", "name": "Op", "email": None, "role": "operator"}


@pytest.fixture
def pump(plc_client, raw_db):
    c = plc_client
    uid = scada_user(raw_db, role="engineer", email="eng@example.invalid", name="Eng One")
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    setup_scaled_ai(c, uid, pid, did)
    return c, uid, pid, did


def code(r):
    return r.json()["detail"]["code"]


def put_tag(c, uid, pid, tag, **body):
    return c.put(f"{P}/{pid}/plc-tags/{tag}", headers=bearer(uid), json=body)


def push(c, pid, clock, readings, ts=None):
    body = {"format": "spaceiot-plc-readings-v1", "capturedAt": (ts or clock.now).isoformat(), "readings": readings}
    return c.post(f"{P}/{pid}/ingest", headers=GATEWAY, json=body)


# ─── P1-9: Modbus data types ─────────────────────────────────────────────────

def test_encoding_contract_validation():
    assert ModbusEncoding().model_dump() == {"dataType": "uint16", "wordOrder": "ABCD", "bitIndex": None}
    assert ModbusEncoding(dataType="float32", wordOrder="CDAB").registers == 2
    assert ModbusEncoding(dataType="bit", bitIndex=15).registers == 1
    for bad in ({"dataType": "bit"}, {"dataType": "bit", "bitIndex": 16}, {"dataType": "uint16", "bitIndex": 3},
                {"dataType": "int16", "wordOrder": "CDAB"}, {"dataType": "float64"}, {"dataType": "uint32", "wordOrder": "ACBD"}):
        with pytest.raises(ValidationError):
            ModbusEncoding.model_validate(bad)
    ok = {"tagId": AI, "alias": "PH01_AI30", "deviceId": DEVICE, "area": "ai", "address": 30, "dataType": "number",
          "encoding": {"dataType": "int32", "wordOrder": "DCBA", "bitIndex": None}}
    GatewayTagMapping.model_validate(ok)
    with pytest.raises(ValidationError):   # DI carries no register encoding
        GatewayTagMapping.model_validate({**ok, "tagId": f"modbus:{DEVICE}:di:0", "area": "di", "dataType": "bool"})
    with pytest.raises(ValidationError):   # a 32-bit value cannot start at the last register
        GatewayTagMapping.model_validate({**ok, "tagId": f"modbus:{DEVICE}:ai:65535", "address": 65535})


def test_evaluate_data_types_and_ranges():
    def tag(dt, **enc):
        return {"area": "ai", "encoding": {"dataType": dt, **enc}, "scaling": None, "diagnostics": {"kind": "none"}}
    t16 = {**tag("int16"), "scaling": {"rawMin": -1000, "rawMax": 1000, "euMin": -100, "euMax": 100}}
    assert evaluate(t16, -125).value == -12.5 and evaluate(t16, -125).quality == GOOD           # signed temperature
    assert evaluate(t16, 40000).reason == "invalid_raw" and evaluate(t16, -32769).reason == "invalid_raw"
    assert evaluate(t16, 1.5).reason == "invalid_raw"                                            # not an integer
    assert evaluate(tag("uint32"), 4_294_967_295).value == 4_294_967_295
    assert evaluate(tag("uint32"), -1).reason == "invalid_raw"
    assert evaluate(tag("int32"), -2_147_483_648).quality == GOOD and evaluate(tag("int32"), 2 ** 31).reason == "invalid_raw"
    assert evaluate(tag("float32"), 37.5).value == 37.5 and evaluate(tag("float32"), 1e30).quality == GOOD
    assert evaluate(tag("float32"), 1e39).reason == "invalid_raw"
    bit = tag("bit", bitIndex=3)
    assert evaluate(bit, 1).value is True and evaluate(bit, 0).value is False and evaluate(bit, 2).reason == "invalid_raw"
    assert evaluate(bit, 0.5).reason == "invalid_raw"
    assert evaluate(tag("uint16"), 70000).quality == GOOD                                         # Phase 1A rule kept
    assert evaluate({"area": "ai"}, 12).value == 12                                               # pre-Batch 2 tag = uint16


def test_tag_api_encoding_create_edit_and_gateway_map(pump):
    c, uid, pid, did = pump
    ai30, ai31 = tid(did, "ai", 30), tid(did, "ai", 31)
    r = put_tag(c, uid, pid, ai30, dataType="float32", wordOrder="CDAB")
    assert r.status_code == 200, r.text
    assert r.json()["encoding"] == {"dataType": "float32", "wordOrder": "CDAB", "bitIndex": None} and r.json()["registers"] == 2
    assert r.json()["dataType"] == "number"                                # value kind unchanged for Phase 1A clients
    # ai:31 is the last configured register: a 32-bit value there would need ai:32
    r = put_tag(c, uid, pid, ai31, dataType="uint32")
    assert r.status_code == 422 and code(r) == "ADDRESS_NOT_ON_DEVICE"
    r = put_tag(c, uid, pid, ai31, dataType="bit")
    assert r.status_code == 422 and code(r) == "INVALID_TAG"               # bitIndex missing
    r = put_tag(c, uid, pid, ai31, dataType="bit", bitIndex=4)
    assert r.status_code == 200 and r.json()["dataType"] == "bool" and r.json()["encoding"]["bitIndex"] == 4
    r = put_tag(c, uid, pid, ai31, dataType="int16")                       # bitIndex dropped with the type change
    assert r.status_code == 200 and r.json()["encoding"] == {"dataType": "int16", "wordOrder": "ABCD", "bitIndex": None}
    r = put_tag(c, uid, pid, ai31, wordOrder="DCBA")
    assert r.status_code == 422 and code(r) == "INVALID_TAG"               # word order needs a 32-bit type
    r = put_tag(c, uid, pid, ai30, dataType="bit", bitIndex=0)             # 4-20 mA diagnostics are set on ai:30
    assert r.status_code == 422 and "4-20 mA" in r.json()["detail"]["message"]
    r = put_tag(c, uid, pid, tid(did, "di", 0), dataType="int16")
    assert r.status_code == 422 and code(r) == "INVALID_TAG"
    # the gateway tag map carries the encoding (contracts/tags/plc-tag-map-v1.schema.json)
    tags = c.get(f"{P}/{pid}/tags", headers=GATEWAY).json()
    for t in tags:
        GatewayTagMapping.model_validate(t)
    enc = {t["tagId"]: t["encoding"] for t in tags}
    assert enc[ai30]["dataType"] == "float32" and enc[ai31]["dataType"] == "int16" and enc[tid(did, "di", 0)] is None


def test_typed_values_through_project_ingest(pump, clock):
    c, uid, pid, did = pump
    ai30, ai31 = tid(did, "ai", 30), tid(did, "ai", 31)
    assert put_tag(c, uid, pid, ai30, dataType="float32", scaling={"rawMin": 0, "rawMax": 1, "euMin": 0, "euMax": 1},
                   diagnostics={"kind": "none"}).status_code == 200
    assert put_tag(c, uid, pid, ai31, dataType="int16").status_code == 200
    r = push(c, pid, clock, [{"tagId": ai30, "raw": 1.5e20}, {"tagId": ai31, "raw": -125}])
    assert r.status_code == 202 and r.json()["accepted"] == 2, r.text
    tags = by_id(live(c, uid, pid))
    assert tags[ai30]["value"] == 1.5e20 and tags[ai30]["quality"] == GOOD
    assert tags[ai31]["value"] == -125 and tags[ai31]["quality"] == GOOD
    # a float32 NaN is reported by the gateway as the point error invalid_raw
    r = push(c, pid, clock, [{"tagId": ai30, "error": "invalid_raw"}])
    assert r.status_code == 202 and by_id(live(c, uid, pid))[ai30]["qualityReason"] == "invalid_raw"
    # beyond float32 is not a float32: 422, the batch is refused
    assert push(c, pid, clock, [{"tagId": ai30, "raw": 1e39}]).status_code == 422
    with pytest.raises(ValidationError):
        PlcReadingsBatch.model_validate({"capturedAt": clock.now.isoformat(), "readings": [{"tagId": ai30, "raw": 4e38}]})


# ─── P1-1: 4-20 mA UNCERTAIN ─────────────────────────────────────────────────

def test_four_to_twenty_bands_and_clamping():
    ai = {"area": "ai", "scaling": {"rawMin": 4000, "rawMax": 20000, "euMin": 0, "euMax": 10}, "diagnostics": {"kind": "4-20mA"}}
    cases = [(3500, BAD, "wire_break", None), (3600, UNCERTAIN, "under_range", 0), (3900, UNCERTAIN, "under_range", 0),
             (4000, GOOD, None, 0), (12000, GOOD, None, 5), (20000, GOOD, None, 10), (20500, UNCERTAIN, "over_range", 10),
             (21000, UNCERTAIN, "over_range", 10), (21100, BAD, "out_of_range", None)]
    for raw, quality, reason, value in cases:
        ev = evaluate(ai, raw)
        assert (ev.quality, ev.reason, ev.value) == (quality, reason, value), raw
    assert evaluate(ai, 3900).unclamped == pytest.approx(-0.0625) and evaluate(ai, 20500).unclamped == pytest.approx(10.3125)
    assert evaluate(ai, 12000).unclamped is None and evaluate(ai, 3500).unclamped == pytest.approx(-0.3125)


def test_uncertain_reaches_live_view_and_aliases_accepted(pump):
    c, uid, pid, did = pump
    ai30 = tid(did, "ai", 30)
    r = put_tag(c, uid, pid, ai30, diagnostics={"kind": "4-20mA", "wireBreakLowMa": 3.8, "overRangeHighMa": 20.5})
    assert r.status_code == 200 and r.json()["diagnostics"]["wireBreakBelowMa"] == 3.8
    now = datetime.now(timezone.utc)
    assert ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 3900}], now).status_code == 202     # 3.9 mA
    t = by_id(live(c, uid, pid))[ai30]
    assert (t["quality"], t["qualityReason"], t["value"]) == ("UNCERTAIN", "under_range", 0)
    assert t["unclampedValue"] == pytest.approx(-0.0625)
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 3700}], now + timedelta(seconds=1))         # 3.7 mA < 3.8
    t = by_id(live(c, uid, pid))[ai30]
    assert (t["quality"], t["qualityReason"], t["value"]) == ("BAD", "wire_break", None)


def test_uncertain_is_evaluated_by_value_rules_but_not_wire_break():
    from scada_engine.alarms import condition
    hi = {"type": "HI", "threshold": 9.0, "deadband": 0}
    assert condition(hi, {"quality": UNCERTAIN, "value": 10, "qualityReason": "over_range"}, False) is True
    assert condition({"type": "WIRE_BREAK"}, {"quality": UNCERTAIN, "value": 10, "qualityReason": "over_range"}, True) is False


# ─── P2-1: out-of-order readings ─────────────────────────────────────────────

def test_older_reading_never_overwrites_newer(pump, clock):
    c, uid, pid, did = pump
    ai30 = tid(did, "ai", 30)
    assert ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}], clock.now).json()["accepted"] == 1
    late = ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 4000}], clock.now - timedelta(seconds=10))
    assert late.status_code == 202 and late.json()["accepted"] == 0 and late.json()["outOfOrder"] == 1
    assert by_id(live(c, uid, pid))[ai30]["value"] == 5.0
    r = push(c, pid, clock, [{"tagId": ai30, "raw": 4000}], ts=clock.now - timedelta(seconds=5))
    assert r.json()["outOfOrder"] == 1 and by_id(live(c, uid, pid))[ai30]["value"] == 5.0
    same = ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 20000}], clock.now)                 # same time: applied
    assert same.json()["accepted"] == 1 and by_id(live(c, uid, pid))[ai30]["value"] == 10.0
    assert c.app_state.live.stats()["outOfOrder"] == 2


# ─── P2-2 / P2-7 and the outbox (engine level) ───────────────────────────────

def _rule(repo, **kw):
    doc = {"_id": ObjectId(), "owner": ObjectId(OWNER), "projectId": ObjectId(PROJECT), "type": "HI", "tagId": AI,
           "deviceId": DEVICE, "threshold": 5.0, "deadband": 0, "delaySeconds": 0, "severity": "HIGH", "enabled": True,
           "message": "HI", "ruleKey": None, "createdAt": datetime(2026, 1, 1, tzinfo=timezone.utc), **kw}
    repo.insert_rule(doc)
    return doc


def _entry(value, quality="GOOD", reason=None):
    return {"tagId": AI, "alias": "PT", "deviceId": DEVICE, "value": value, "quality": quality, "qualityReason": reason,
            "engineeringUnit": "bar", "simulation": False}


def test_on_delay_restarts_after_bad_or_stale():
    clock = FakeClock(datetime(2026, 12, 20, 8, 0, tzinfo=timezone.utc))
    repo = MemoryAlarmRepository()
    _rule(repo, delaySeconds=10)
    engine = AlarmEngine(repo, clock=clock)
    for bad in (_entry(None, BAD, "comm_error"), _entry(None, "STALE", "stale")):
        engine.evaluate(KEY, [_entry(6.0)])                    # condition true: on-delay starts
        clock.advance(6)
        engine.evaluate(KEY, [bad])                            # unknown: the timer restarts
        clock.advance(6)
        engine.evaluate(KEY, [_entry(6.0)])                    # 12 s after the first, but only 0 s of continuous fault
        assert engine.active(KEY) == []
        clock.advance(6)
        engine.evaluate(KEY, [_entry(6.0)])
        assert engine.active(KEY) == []                        # 6 s continuous < 10 s
        clock.advance(5)
        engine.evaluate(KEY, [_entry(6.0)])
        assert [a["state"] for a in engine.active(KEY)] == [ACTIVE_UNACK]
        engine.evaluate(KEY, [_entry(1.0)])
        engine.acknowledge_all(KEY, USER)
        assert engine.active(KEY) == []


def test_journal_sequence_seeded_from_storage():
    repo = MemoryAlarmRepository()
    rule = _rule(repo)
    repo.events.append({"_id": ObjectId(), "owner": ObjectId(OWNER), "projectId": ObjectId(PROJECT), "seq": 41, "ts": datetime(2026, 1, 1)})
    engine = AlarmEngine(repo, clock=FakeClock())
    assert engine.seed_sequence() and engine.journal_seq() == 41
    engine.evaluate(KEY, [_entry(6.0)])
    raised = [e for e in repo.events if e.get("event") == "RAISED"]
    assert raised[0]["seq"] == 42 and raised[0]["ruleId"] == rule["_id"]


def test_late_seeding_renumbers_queued_events():
    repo = MemoryAlarmRepository()
    _rule(repo)
    repo.events.append({"_id": ObjectId(), "owner": ObjectId(OWNER), "projectId": ObjectId(PROJECT), "seq": 100, "ts": datetime(2026, 1, 1)})
    repo.fail_writes = True
    engine = AlarmEngine(repo, clock=FakeClock())
    repo_max = repo.max_event_seq
    repo.max_event_seq = lambda: (_ for _ in ()).throw(PyMongoError("down"))
    assert not engine.seed_sequence()
    engine.evaluate(KEY, [_entry(6.0)])                        # MongoDB down: queued with a provisional seq
    repo.fail_writes, repo.max_event_seq = False, repo_max
    engine._seed_retry_at = 0.0
    assert engine.seed_sequence() and engine.journal_seq() == 101
    engine.outbox.flush(force=True)
    assert [e["seq"] for e in repo.events if e.get("event") == "RAISED"] == [101]


def test_outbox_queues_retries_and_bounds():
    repo = MemoryAlarmRepository()
    _rule(repo)
    engine = AlarmEngine(repo, clock=FakeClock())
    repo.fail_writes = True
    engine.evaluate(KEY, [_entry(6.0)])
    assert engine.active(KEY)[0]["state"] == ACTIVE_UNACK                  # live state is never lost
    assert engine.outbox.pending() == 2 and engine.write_failures == 1 and engine.outbox.in_backoff()
    engine.evaluate(KEY, [_entry(1.0)])                                    # cleared: newest snapshot coalesced
    assert engine.outbox.pending() == 3 and engine.write_failures == 1     # backing off: no new attempt
    repo.fail_writes = False
    assert engine.outbox.flush() == 0                                      # still in backoff
    assert engine.outbox.flush(force=True) == 3
    stored = next(iter(repo.alarms.values()))
    assert stored["state"] == CLEARED_UNACK and [e["event"] for e in repo.events] == ["RAISED", "CLEARED"]
    from scada_engine.alarm_outbox import AlarmOutbox
    small = AlarmOutbox(repo, max_pending=3)
    for i in range(5):
        small.put_event({"_id": ObjectId(), "seq": i})
    assert small.pending() == 3 and small.dropped == 2


def test_stale_snapshot_never_overwrites_a_newer_revision():
    repo = MemoryAlarmRepository()
    a = {"_id": ObjectId(), "owner": ObjectId(OWNER), "projectId": ObjectId(PROJECT), "state": ACTIVE_ACK, "rev": 3}
    repo.save_alarm(a)
    repo.save_alarm({**a, "state": ACTIVE_UNACK, "rev": 2})
    assert repo.alarms[a["_id"]]["state"] == ACTIVE_ACK


def test_lock_is_never_held_during_mongodb_io():
    """While an acknowledgement (or an outbox write) waits on MongoDB, the stream's calls answer at once."""
    repo = MemoryAlarmRepository()
    _rule(repo)
    engine = AlarmEngine(repo, clock=FakeClock())
    engine.evaluate(KEY, [_entry(6.0)])
    alarm_id = engine.active(KEY)[0]["id"]
    entered, release = threading.Event(), threading.Event()
    real_save = repo.save_alarm

    def slow_save(doc):
        entered.set()
        release.wait(5)
        real_save(doc)
    repo.save_alarm = slow_save
    worker = threading.Thread(target=engine.acknowledge, args=(KEY, alarm_id, USER))
    worker.start()
    assert entered.wait(5)
    answered = threading.Event()

    def stream_calls():
        engine.seq(), engine.changes_since(KEY, 0), engine.active(KEY), engine.evaluate(KEY, [_entry(6.5)])
        answered.set()
    t = threading.Thread(target=stream_calls)
    t.start()
    assert answered.wait(2), "the alarm lock was held during MongoDB I/O"
    with pytest.raises(AlarmError) as e:                                   # a second operator: refused, not doubled
        engine.acknowledge(KEY, alarm_id, USER)
    assert e.value.code == "ACK_IN_PROGRESS"
    release.set()
    worker.join(5)
    t.join(5)
    assert engine.active(KEY)[0]["state"] == ACTIVE_ACK


def test_failed_ack_write_changes_nothing():
    repo = MemoryAlarmRepository()
    _rule(repo)
    engine = AlarmEngine(repo, clock=FakeClock())
    engine.evaluate(KEY, [_entry(6.0)])
    alarm_id = engine.active(KEY)[0]["id"]
    feed_before = engine.seq()
    repo.fail_writes = True
    with pytest.raises(AlarmError) as e:
        engine.acknowledge(KEY, alarm_id, USER)
    assert (e.value.status, e.value.code) == (503, "ALARM_PERSISTENCE_FAILED")
    assert engine.active(KEY)[0]["state"] == ACTIVE_UNACK and engine.seq() == feed_before   # no false ACK on the stream
    assert engine.ack_failures == 1
    repo.fail_writes = False
    assert engine.acknowledge(KEY, alarm_id, USER)["state"] == ACTIVE_ACK


def test_ack_while_the_alarm_clears_meanwhile():
    """The condition clears while the acknowledgement is being stored: the same occurrence ends CLEARED
    (archived), and the stored document is the newest state."""
    repo = MemoryAlarmRepository()
    _rule(repo)
    engine = AlarmEngine(repo, clock=FakeClock())
    engine.evaluate(KEY, [_entry(6.0)])
    alarm_id = engine.active(KEY)[0]["id"]
    real_save = repo.save_alarm
    calls = {"n": 0}

    def save_and_clear(doc):
        real_save(doc)
        calls["n"] += 1
        if calls["n"] == 1:      # the acknowledgement is being stored (RAISED was flushed before): clear now
            engine.evaluate(KEY, [_entry(1.0)])
    repo.save_alarm = save_and_clear
    out = engine.acknowledge(KEY, alarm_id, USER)
    assert out["state"] == CLEARED and engine.active(KEY) == []
    engine.outbox.flush(force=True)
    assert repo.alarms[ObjectId(alarm_id)]["state"] == CLEARED


# ─── P1-3 / P1-6 through the API and /health ─────────────────────────────────

def test_api_ack_503_when_not_stored_and_health_counters(pump, clock):
    c, uid, pid, did = pump
    r = c.post(f"{P}/{pid}/alarm-rules", headers=bearer(uid),
               json={"type": "HI", "tagId": tid(did, "ai", 30), "threshold": 6.0, "message": "Pressure HI"})
    assert r.status_code == 201
    engine = c.app_state.alarms
    real_save, real_insert = engine.repo.save_alarm, engine.repo.insert_event

    def down(*a, **k):
        raise PyMongoError("simulated outage")
    engine.repo.save_alarm = engine.repo.insert_event = down
    try:
        assert ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 14000}], clock.now).status_code == 202
        engine.outbox.flush(force=True)                     # the writer tries, fails, keeps the writes queued
        alarm = c.get(f"{P}/{pid}/alarms", headers=bearer(uid)).json()["alarms"][0]
        assert alarm["state"] == "ACTIVE_UNACK"             # raised in memory despite the outage
        h = c.get("/health").json()
        assert h["alarmOutboxPending"] == 2 and h["alarmWriteFailures"] >= 1
        full = c.get("/api/v1/scada/health").json()
        assert full["alarmOutboxPending"] == 2
        r = c.post(f"{P}/{pid}/alarms/{alarm['id']}/ack", headers=bearer(uid), json={})
        assert r.status_code == 503 and code(r) == "ALARM_PERSISTENCE_FAILED"
        r = c.post(f"{P}/{pid}/alarms/ack-all", headers=bearer(uid), json={})
        assert r.status_code == 503 and code(r) == "ALARM_PERSISTENCE_FAILED" and "0 of 1" in r.json()["detail"]["message"]
        assert c.get(f"{P}/{pid}/alarms", headers=bearer(uid)).json()["alarms"][0]["state"] == "ACTIVE_UNACK"
    finally:
        engine.repo.save_alarm, engine.repo.insert_event = real_save, real_insert
    engine.outbox.flush(force=True)
    assert c.get("/health").json()["alarmOutboxPending"] == 0
    r = c.post(f"{P}/{pid}/alarms/{alarm['id']}/ack", headers=bearer(uid), json={})
    assert r.status_code == 200 and r.json()["state"] == "ACTIVE_ACK"
    events = c.get(f"{P}/{pid}/alarm-events", headers=bearer(uid)).json()["events"]
    assert [e["event"] for e in events] == ["ACKNOWLEDGED", "RAISED"]


def test_app_seeds_journal_sequence_at_startup(plc_settings, raw_db, clock):
    raw_db.scada_alarm_events.insert_one({"_id": ObjectId(), "owner": ObjectId(OWNER), "projectId": ObjectId(PROJECT), "seq": 977,
                                          "ts": datetime(2026, 1, 1, tzinfo=timezone.utc)})
    app = create_app(plc_settings, OwnedDatabase(raw_db))
    with TestClient(app):
        assert app.state.alarms.seq_seeded and app.state.alarms.journal_seq() == 977


# ─── P1-5: retention and production indexes ──────────────────────────────────

def test_ttl_indexes_and_retention_changes(raw_db):
    db = OwnedDatabase(raw_db)
    db.ensure_indexes()
    hist = raw_db.scada_history.index_information()["ttl_ts"]
    assert hist["expireAfterSeconds"] == 90 * 86400 and hist["key"] == [("ts", 1)]
    assert raw_db.scada_alarm_events.index_information()["ttl_ts"]["expireAfterSeconds"] == 365 * 86400
    arch = raw_db.scada_alarms.index_information()["ttl_cleared_archived"]
    assert arch["key"] == [("clearedAt", 1)] and arch["partialFilterExpression"] == {"state": "CLEARED"}
    assert "members_user" in raw_db.scada_projects.index_information()
    db.ensure_indexes({"history": 30, "alarmEvents": 0, "archivedAlarms": 365})
    assert raw_db.scada_history.index_information()["ttl_ts"]["expireAfterSeconds"] == 30 * 86400
    assert "ttl_ts" not in raw_db.scada_alarm_events.index_information()          # 0 = keep forever
    assert "owner_project_ts" in raw_db.scada_alarm_events.index_information()    # other indexes untouched


def test_settings_retention_defaults_and_env():
    s = Settings(SCADA_ENV="test")
    assert s.retention_days == {"history": 90, "alarmEvents": 365, "archivedAlarms": 365}
    assert not s.ensure_indexes_at_startup
    with pytest.raises(ValidationError):
        Settings(SCADA_ENV="test", SCADA_HISTORY_RETENTION_DAYS=-1)


def _production(**over) -> Settings:
    return Settings(SCADA_ENV="production", SPACEIOT_JWT_SECRET=TEST_SECRET, SPACEIOT_INTERNAL_SERVICE_TOKEN=TEST_INTERNAL,
                    SPACEIOT_API_BASE_URL="http://core.internal:5000", MONGODB_URI="mongodb://127.0.0.1:27017/scada-test", **over)


def test_production_always_creates_indexes_at_startup(raw_db):
    s = _production(SCADA_HISTORY_RETENTION_DAYS=14)
    assert s.SCADA_ENSURE_INDEXES is False and s.ensure_indexes_at_startup
    with TestClient(create_app(s, OwnedDatabase(raw_db))):
        pass
    assert raw_db.scada_history.index_information()["ttl_ts"]["expireAfterSeconds"] == 14 * 86400
    assert "owner_name_unique" in raw_db.scada_projects.index_information()


def test_production_refuses_to_start_without_indexes(raw_db):
    class Broken(OwnedDatabase):
        def ensure_indexes(self, retention_days=None):
            raise PyMongoError("not authorized to create indexes")
    with pytest.raises(RuntimeError, match="index creation failed"):
        with TestClient(create_app(_production(), Broken(raw_db))):
            pass


# ─── P1-7: project membership ────────────────────────────────────────────────

def members_url(pid, uid=None):
    return f"{P}/{pid}/members" + (f"/{uid}" if uid else "")


def test_member_management_rules(pump, raw_db):
    c, uid, pid, did = pump
    alice = scada_user(raw_db, role="ows", email="alice@example.invalid", name="Alice")
    r = c.post(members_url(pid), headers=bearer(uid), json={"email": "Alice@Example.invalid", "role": "operator"})
    assert r.status_code == 201, r.text
    m = r.json()["member"]
    assert (m["userId"], m["role"], m["email"], m["name"], m["canAccessScada"]) == (alice, "operator", "alice@example.invalid", "Alice", True)
    r = c.post(members_url(pid), headers=bearer(uid), json={"userId": alice, "role": "viewer"})   # change role: 200
    assert r.status_code == 200 and r.json()["member"]["role"] == "viewer"
    listed = c.get(members_url(pid), headers=bearer(uid)).json()
    assert [(x["userId"], x["role"]) for x in listed["members"]] == [(alice, "viewer")] and listed["ownerId"] == uid
    bad = [({"email": "nobody@example.invalid", "role": "viewer"}, 404, "USER_NOT_FOUND"),
           ({"userId": uid, "role": "viewer"}, 409, "MEMBER_IS_OWNER"),
           ({"userId": alice, "email": "alice@example.invalid", "role": "viewer"}, 422, None),
           ({"userId": alice, "role": "owner"}, 422, None)]
    for body, status, err in bad:
        r = c.post(members_url(pid), headers=bearer(uid), json=body)
        assert r.status_code == status and (err is None or code(r) == err), (body, r.text)
    inactive = add_user(raw_db, role="ews", email="gone@example.invalid", isActive=False)
    assert c.post(members_url(pid), headers=bearer(uid), json={"userId": inactive, "role": "viewer"}).status_code == 404
    # only the owner / admin / super_admin manage members
    eng = scada_user(raw_db, role="engineer")
    share(c, uid, pid, eng, "engineer")
    for path_call in (lambda h: c.get(members_url(pid), headers=h),
                      lambda h: c.post(members_url(pid), headers=h, json={"userId": alice, "role": "engineer"}),
                      lambda h: c.delete(members_url(pid, alice), headers=h)):
        r = path_call(bearer(eng))
        assert r.status_code == 403 and code(r) == "ROLE_FORBIDDEN"
        assert path_call(bearer(scada_user(raw_db, role="admin"))).status_code == 404   # admin outside the project
    admin = scada_user(raw_db, role="admin")
    share(c, uid, pid, admin, "viewer")
    assert c.get(members_url(pid), headers=bearer(admin)).status_code == 200            # admin member = owner rights
    assert c.delete(members_url(pid, alice), headers=bearer(admin)).json() == {"projectId": pid, "removed": True, "userId": alice}
    assert c.delete(members_url(pid, alice), headers=bearer(uid)).status_code == 404
    assert c.get(f"{P}/{pid}", headers=bearer(alice)).status_code == 404               # removed: invisible again


def test_shared_project_visibility_and_role_matrix(pump, raw_db, clock):
    c, uid, pid, did = pump
    ai30 = tid(did, "ai", 30)
    rule = c.post(f"{P}/{pid}/alarm-rules", headers=bearer(uid),
                  json={"type": "HI", "tagId": ai30, "threshold": 6.0, "message": "Pressure HI"}).json()
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 14000}], clock.now)
    alarm_id = c.get(f"{P}/{pid}/alarms", headers=bearer(uid)).json()["alarms"][0]["id"]
    viewer, operator, engineer, stranger = (scada_user(raw_db, role=r) for r in ("engineer", "ows", "ews", "engineer"))
    share(c, uid, pid, viewer, "viewer")
    share(c, uid, pid, operator, "operator")
    share(c, uid, pid, engineer, "engineer")
    # visibility: listed with the member's role; a stranger sees nothing
    projects = c.get(P, headers=bearer(viewer)).json()
    assert [(p["id"], p["role"], p["shared"]) for p in projects] == [(pid, "viewer", True)]
    own = c.get(P, headers=bearer(uid)).json()[0]
    assert (own["role"], own["shared"], own["memberCount"]) == ("owner", False, 3)
    assert c.get(P, headers=bearer(stranger)).json() == []
    reads = [f"{P}/{pid}", f"{P}/{pid}/live", f"{P}/{pid}/alarms", f"{P}/{pid}/alarm-events", f"{P}/{pid}/alarm-rules",
             f"{P}/{pid}/plc-devices", f"{P}/{pid}/plc-tags", f"{P}/{pid}/history?tagId={ai30}"]
    for who in (viewer, operator, engineer):
        for url in reads:
            assert c.get(url, headers=bearer(who)).status_code == 200, (who, url)
    for url in reads:
        r = c.get(url, headers=bearer(stranger))
        assert r.status_code == 404 and code(r) == "PROJECT_NOT_FOUND", url
    assert c.get(f"{P}/{pid}/live", headers=bearer(viewer)).json()["tags"]               # the owner's data, not empty

    def writes(who):
        h = bearer(who)
        return {
            "ack": c.post(f"{P}/{pid}/alarms/{alarm_id}/ack", headers=h, json={}),
            "rule": c.patch(f"{P}/{pid}/alarm-rules/{rule['id']}", headers=h, json={"severity": "CRITICAL"}),
            "tag": put_tag(c, who, pid, ai30, description="x"),
            "device": c.post(f"{P}/{pid}/plc-devices", headers=h, json={**PUMP_HOUSE, "name": f"P{who[-4:]}", "tagPrefix": f"P{who[-4:]}"}),
            "gateway": c.post(f"{P}/{pid}/gateways", headers=h, json={"name": "gw"}),
            "simulator": c.post(f"{P}/{pid}/simulator/stop", headers=h),
        }
    for name, r in writes(viewer).items():
        assert r.status_code == 403 and code(r) == "ROLE_FORBIDDEN", (name, r.text)
    w = writes(operator)
    assert w["ack"].status_code == 200 and w["ack"].json()["ackedBy"]["id"] == operator      # ows member acknowledges
    for name in ("rule", "tag", "device", "gateway", "simulator"):
        assert w[name].status_code == 403, name
    w = writes(engineer)
    assert w["ack"].status_code == 409                                    # already acknowledged by the operator
    for name, status in (("rule", 200), ("tag", 200), ("device", 201), ("gateway", 201), ("simulator", 200)):
        assert w[name].status_code == status, (name, w[name].text)
    # the gateway token an engineer member creates belongs to the project (and its owner)
    gw = w["gateway"].json()
    stored = raw_db.scada_gateways.find_one({"_id": ObjectId(gw["gateway"]["gatewayId"])})
    assert stored["owner"] == ObjectId(uid) and stored["createdBy"] == engineer
    # stranger: 404 on every write
    for name, r in writes(stranger).items():
        assert r.status_code == 404, name
    # tag bindings to Core devices stay owner-only
    assert c.get(f"{P}/{pid}/tag-bindings", headers=bearer(engineer)).status_code == 404


def test_member_can_open_the_stream(pump, raw_db, clock):
    c, uid, pid, did = pump
    viewer = scada_user(raw_db, role="ews")
    share(c, uid, pid, viewer, "viewer")
    from conftest import make_token
    with c.websocket_connect(f"{P}/{pid}/stream") as ws:
        ws.send_json({"type": "auth", "token": make_token(viewer)})
        snap = ws.receive_json()
        assert snap["type"] == "snapshot" and snap["projectId"] == pid and snap["tags"]
        assert ws.receive_json()["type"] == "alarm_snapshot"
    stranger = scada_user(raw_db, role="admin")
    with c.websocket_connect(f"{P}/{pid}/stream") as ws:
        ws.send_json({"type": "auth", "token": make_token(stranger)})
        msg = ws.receive_json()
        assert msg["type"] == "error" and msg["code"] == "PROJECT_NOT_FOUND"
