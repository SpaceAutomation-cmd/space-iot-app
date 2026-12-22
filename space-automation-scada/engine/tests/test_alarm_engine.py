"""Phase 2A: alarm evaluator and ISA-18.2 state machine (in-memory repository, no HTTP)."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from bson import ObjectId

from conftest import FakeClock
from scada_engine.alarms import (ACTIVE_ACK, ACTIVE_UNACK, CLEARED, CLEARED_UNACK, AlarmEngine, AlarmError, AlarmRuleIn,
                                 MemoryAlarmRepository, alarm_counts, condition, sort_alarms)

OWNER, PROJECT, DEVICE = str(ObjectId()), str(ObjectId()), "a1b2c3d4e5f6a1b2c3d4e5f6"
KEY = (OWNER, PROJECT)
AI = f"modbus:{DEVICE}:ai:0"
DI = f"modbus:{DEVICE}:di:1"
USER = {"id": str(ObjectId()), "name": "Op One", "email": "op@example.invalid", "role": "operator"}


@pytest.fixture
def clock():
    return FakeClock(datetime(2026, 12, 20, 8, 0, tzinfo=timezone.utc))


@pytest.fixture
def repo():
    return MemoryAlarmRepository()


@pytest.fixture
def engine(repo, clock):
    return AlarmEngine(repo, clock=clock)


def rule(repo, type_, tag=AI, **kw):
    doc = {"_id": ObjectId(), "owner": ObjectId(OWNER), "projectId": ObjectId(PROJECT), "type": type_, "tagId": tag,
           "deviceId": DEVICE, "threshold": None, "deadband": 0, "delaySeconds": 0, "severity": "HIGH", "enabled": True,
           "message": f"{type_} alarm", "ruleKey": None, "createdAt": datetime(2026, 1, 1, tzinfo=timezone.utc), **kw}
    repo.insert_rule(doc)
    return str(doc["_id"])


def entry(value=None, tag=AI, quality="GOOD", reason=None, simulation=False):
    return {"tagId": tag, "alias": "PH01.Sump.Level" if tag == AI else "PH01.P01.Fault", "deviceId": DEVICE, "value": value,
            "quality": quality, "qualityReason": reason, "engineeringUnit": "m" if tag == AI else None, "simulation": simulation}


def feed(engine, *entries):
    engine.evaluate(KEY, list(entries))


def only(engine):
    act = engine.active(KEY)
    assert len(act) == 1, act
    return act[0]


def events(repo):
    return [e["event"] for e in sorted(repo.events, key=lambda e: e["seq"])]


def test_hi_raise_deadband_clear_and_ack_archives(engine, repo):
    rule(repo, "HI", threshold=4.3, deadband=0.05)
    feed(engine, entry(4.29))
    assert engine.active(KEY) == []
    feed(engine, entry(4.30))
    a = only(engine)
    assert (a["state"], a["value"], a["alias"], a["engineeringUnit"]) == (ACTIVE_UNACK, 4.30, "PH01.Sump.Level", "m")
    feed(engine, entry(4.26))                     # inside the deadband: still active
    assert only(engine)["state"] == ACTIVE_UNACK
    feed(engine, entry(4.24))                     # below threshold - deadband: clears, still unacknowledged
    a = only(engine)
    assert a["state"] == CLEARED_UNACK and a["clearedAt"]
    acked = engine.acknowledge(KEY, a["id"], USER, "checked on site")
    assert acked["state"] == CLEARED and acked["ackedBy"]["email"] == "op@example.invalid" and acked["ackNote"] == "checked on site"
    assert engine.active(KEY) == []
    assert events(repo) == ["RAISED", "CLEARED", "ACKNOWLEDGED"]
    assert repo.alarms[ObjectId(a["id"])]["state"] == CLEARED   # archived, not deleted


def test_lo_and_lolo_with_deadband(engine, repo):
    lo = rule(repo, "LO", threshold=1.6, deadband=0.1)
    lolo = rule(repo, "LOLO", threshold=1.2, deadband=0.1, severity="CRITICAL")
    feed(engine, entry(1.61))
    assert engine.active(KEY) == []
    feed(engine, entry(1.6))
    assert [a["ruleId"] for a in engine.active(KEY)] == [lo]
    feed(engine, entry(1.1))
    assert {a["ruleId"] for a in engine.active(KEY)} == {lo, lolo}
    assert engine.active(KEY)[0]["severity"] == "CRITICAL"         # severity sorts first
    feed(engine, entry(1.25))                                      # LOLO: 1.25 < 1.2 + 0.1, still in alarm
    assert all(a["state"] == ACTIVE_UNACK for a in engine.active(KEY))
    feed(engine, entry(1.75))                                      # both clear (LO needs > 1.7)
    assert {a["state"] for a in engine.active(KEY)} == {CLEARED_UNACK}


def test_delay_seconds_requires_a_sustained_condition(engine, repo, clock):
    rule(repo, "HIHI", threshold=4.6, delaySeconds=5)
    feed(engine, entry(4.7))
    clock.advance(3)
    feed(engine, entry(4.8))
    assert engine.active(KEY) == []                # pending, 3 s < 5 s
    feed(engine, entry(4.0))                       # dips out: timer resets
    clock.advance(1)
    feed(engine, entry(4.7))
    clock.advance(4.9)
    feed(engine, entry(4.7))
    assert engine.active(KEY) == []
    clock.advance(0.2)
    feed(engine, entry(4.7))
    assert only(engine)["state"] == ACTIVE_UNACK


def test_active_ack_then_clear_goes_straight_to_cleared(engine, repo):
    rule(repo, "DIGITAL_TRUE", tag=DI, severity="CRITICAL")
    feed(engine, entry(True, tag=DI))
    a = only(engine)
    assert engine.acknowledge(KEY, a["id"], USER)["state"] == ACTIVE_ACK
    assert only(engine)["state"] == ACTIVE_ACK
    feed(engine, entry(False, tag=DI))
    assert engine.active(KEY) == []
    assert events(repo) == ["RAISED", "ACKNOWLEDGED", "CLEARED"]
    ack = next(e for e in repo.events if e["event"] == "ACKNOWLEDGED")
    assert ack["user"] == USER and ack["state"] == ACTIVE_ACK


def test_cleared_unack_returns_to_active_unack(engine, repo):
    rule(repo, "DIGITAL_TRUE", tag=DI)
    feed(engine, entry(True, tag=DI))
    first = only(engine)
    feed(engine, entry(False, tag=DI))
    assert only(engine)["state"] == CLEARED_UNACK
    feed(engine, entry(True, tag=DI))
    again = only(engine)
    assert again["id"] == first["id"] and again["state"] == ACTIVE_UNACK and again["raiseCount"] == 2 and again["clearedAt"] is None


def test_digital_false_and_bad_quality_holds_state(engine, repo):
    rule(repo, "DIGITAL_FALSE", tag=DI)
    hi = rule(repo, "HI", threshold=5)
    feed(engine, entry(False, tag=DI), entry(6.0))
    assert len(engine.active(KEY)) == 2
    feed(engine, entry(None, tag=DI, quality="BAD", reason="comm_error"), entry(1.0, quality="BAD", reason="read_error"))
    assert {a["state"] for a in engine.active(KEY)} == {ACTIVE_UNACK}   # unknown data: no clear
    feed(engine, entry(1.0))
    assert {a["ruleId"]: a["state"] for a in engine.active(KEY)}[hi] == CLEARED_UNACK


def test_wire_break_raises_on_diagnostics_and_clears_on_good(engine, repo):
    rule(repo, "WIRE_BREAK")
    feed(engine, entry(-0.6, quality="BAD", reason="wire_break"))
    a = only(engine)
    assert a["state"] == ACTIVE_UNACK and a["qualityReason"] == "wire_break"
    feed(engine, entry(None, quality="BAD", reason="comm_error"))      # comm loss does not clear a wire break
    assert only(engine)["state"] == ACTIVE_UNACK
    feed(engine, entry(3.0))
    assert only(engine)["state"] == CLEARED_UNACK
    feed(engine, entry(9.0, quality="BAD", reason="out_of_range"))
    assert only(engine)["state"] == ACTIVE_UNACK


def test_comm_loss_is_per_device(engine, repo):
    rule(repo, "COMM_LOSS", tag=None, severity="CRITICAL")
    other = entry(1.0)
    other["deviceId"] = "f" * 24
    feed(engine, {**other, "quality": "BAD", "qualityReason": "comm_error"})
    assert engine.active(KEY) == []                                    # another PLC
    feed(engine, entry(None, quality="BAD", reason="comm_error"), entry(None, tag=DI, quality="BAD", reason="comm_error"))
    a = only(engine)
    assert (a["type"], a["deviceId"], a["tagId"], a["value"]) == ("COMM_LOSS", DEVICE, None, None)
    feed(engine, entry(2.0))
    assert only(engine)["state"] == CLEARED_UNACK


def test_disabled_rules_and_unknown_tags_are_ignored(engine, repo):
    rule(repo, "HI", threshold=1, enabled=False)
    rule(repo, "HI", tag=f"modbus:{DEVICE}:ai:5", threshold=1)
    feed(engine, entry(9.0))
    assert engine.active(KEY) == []


def test_acknowledge_errors_and_ack_all(engine, repo):
    rule(repo, "HI", threshold=1)
    rule(repo, "DIGITAL_TRUE", tag=DI)
    with pytest.raises(AlarmError) as e:
        engine.acknowledge(KEY, str(ObjectId()), USER)
    assert e.value.status == 404
    feed(engine, entry(5.0), entry(True, tag=DI))
    first = engine.active(KEY)[0]
    engine.acknowledge(KEY, first["id"], USER)
    with pytest.raises(AlarmError) as e:
        engine.acknowledge(KEY, first["id"], USER)
    assert (e.value.status, e.value.code) == (409, "ALARM_ALREADY_ACKED")
    done = engine.acknowledge_all(KEY, USER, "shift handover")
    assert len(done) == 1 and done[0]["ackNote"] == "shift handover"
    assert {a["state"] for a in engine.active(KEY)} == {ACTIVE_ACK}
    assert engine.acknowledge_all(KEY, USER) == []


def test_state_survives_a_restart_and_db_outage_keeps_memory(repo, clock):
    rule(repo, "HI", threshold=1)
    first = AlarmEngine(repo, clock=clock)
    first.evaluate(KEY, [entry(5.0)])
    second = AlarmEngine(repo, clock=clock)                            # new process: open alarms reload
    assert [a["state"] for a in second.active(KEY)] == [ACTIVE_UNACK]
    repo.fail_writes = True
    second.evaluate(KEY, [entry(0.0)])
    # Batch 2 (P1-3): the state is kept in memory, the two writes wait in the outbox (one failed attempt, then backoff)
    assert second.active(KEY)[0]["state"] == CLEARED_UNACK and second.write_failures == 1 and second.outbox.pending() == 2
    repo.fail_writes = False
    assert second.outbox.flush(force=True) == 2 and second.outbox.pending() == 0
    assert next(iter(repo.alarms.values()))["state"] == CLEARED_UNACK


def test_retire_rule_archives_its_alarm(engine, repo):
    rid = rule(repo, "HI", threshold=1)
    feed(engine, entry(5.0))
    engine.retire_rule(KEY, rid, "rule_disabled")
    assert engine.active(KEY) == []
    cleared = [e for e in repo.events if e["event"] == "CLEARED"]
    assert cleared and cleared[0]["reason"] == "rule_disabled" and cleared[0]["state"] == CLEARED


def test_change_feed_and_counts(engine, repo):
    rule(repo, "HI", threshold=1, severity="CRITICAL")
    rule(repo, "DIGITAL_TRUE", tag=DI, severity="LOW")
    start = engine.seq()
    feed(engine, entry(5.0), entry(True, tag=DI))
    seq, changes = engine.changes_since(KEY, start)
    assert [ev for ev, _ in changes] == ["RAISED", "RAISED"] and seq == start + 2
    assert engine.changes_since(KEY, seq) == (seq, [])
    counts = alarm_counts(engine.active(KEY))
    assert counts["total"] == 2 and counts["unacked"] == 2 and counts["unackedBySeverity"]["CRITICAL"] == 1
    assert engine.changes_since(("x" * 24, "y" * 24), 0) == (0, [])


def test_rule_model_validation():
    ok = AlarmRuleIn(type="HI", tagId=AI, threshold=4.3, message="x")
    assert ok.deadband == 0 and ok.delaySeconds == 0 and ok.severity == "MEDIUM" and ok.enabled
    bad = [dict(type="HI", tagId=AI, message="x"),                                # threshold missing
           dict(type="DIGITAL_TRUE", tagId=DI, threshold=1, message="x"),         # threshold not allowed
           dict(type="DIGITAL_TRUE", tagId=DI, deadband=1, message="x"),
           dict(type="COMM_LOSS", message="x"),
           dict(type="HI", tagId=AI, deviceId=DEVICE, threshold=1, message="x"),
           dict(type="HI", tagId=AI, threshold=float("inf"), message="x"),
           dict(type="HI", tagId=AI, threshold=1, delaySeconds=-1, message="x"),
           dict(type="HI", tagId="nope", threshold=1, message="x"),
           dict(type="HI", tagId=AI, threshold=1, message=""),
           dict(type="BOGUS", tagId=AI, message="x"),
           dict(type="HI", tagId=AI, threshold=1, message="x", extra=1)]
    for b in bad:
        with pytest.raises(ValueError):
            AlarmRuleIn(**b)


def test_condition_and_sorting_helpers():
    assert condition({"type": "HI", "threshold": 1}, entry(True), False) is None     # a bool is not an analog value
    assert condition({"type": "DIGITAL_TRUE"}, entry(1.0, tag=DI), False) is None
    rows = [{"state": ACTIVE_ACK, "severity": "CRITICAL", "raisedAt": "2026-12-20T08:00:03Z"},
            {"state": ACTIVE_UNACK, "severity": "LOW", "raisedAt": "2026-12-20T08:00:01Z"},
            {"state": CLEARED_UNACK, "severity": "LOW", "raisedAt": "2026-12-20T08:00:02Z"}]
    assert [r["raisedAt"][-3:-1] for r in sort_alarms(rows)] == ["02", "01", "03"]
