"""Phase 1A: offline simulator, history queries and the WebSocket live stream."""
from __future__ import annotations

import time
from datetime import timedelta

import pytest
from starlette.websockets import WebSocketDisconnect

from conftest import bearer, make_token
from plc_helpers import P, by_id, ingest, live, new_device, new_project, scada_user, setup_scaled_ai, tid
from scada_engine.simulator import simulated_raw


@pytest.fixture
def pump(plc_client, raw_db):
    c, uid = plc_client, scada_user(raw_db)
    pid = new_project(c, uid)
    did = new_device(c, uid, pid)
    setup_scaled_ai(c, uid, pid, did)
    return c, uid, pid, did


def wait_for(pred, timeout=5.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.02)
    return False


# ─── Simulator ───────────────────────────────────────────────────────────────

def test_simulator_patterns_stay_good():
    ai = {"area": "ai", "address": 30, "scaling": {"rawMin": 4000, "rawMax": 20000, "euMin": 0, "euMax": 10}}
    raws = [simulated_raw(ai, t) for t in range(120)]
    assert min(raws) >= 4000 + 0.1 * 16000 - 1e-6 and max(raws) <= 4000 + 0.9 * 16000 + 1e-6
    di = [simulated_raw({"area": "di", "address": 2}, t) for t in range(20)]
    assert True in di and False in di


def test_simulator_start_stop_and_simulation_flag(pump, raw_db):
    c, uid, pid, did = pump
    sim = c.app_state.simulator
    r = c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid))
    assert r.status_code == 200 and r.json() == {"projectId": pid, "running": True, "started": True, "simulation": True}
    assert c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid)).json()["started"] is False   # idempotent
    key = (uid, pid)
    assert wait_for(lambda: sim.tick_count(key) >= 3)
    snap = live(c, uid, pid)
    assert snap["simulator"]["running"] is True
    assert all(t["simulation"] is True and t["quality"] == "GOOD" for t in snap["tags"])
    assert by_id(snap)[tid(did, "ai", 30)]["engineeringUnit"] == "bar"
    assert raw_db.scada_history.count_documents({"simulation": True}) > 0
    r = c.post(f"{P}/{pid}/simulator/stop", headers=bearer(uid))
    assert r.json() == {"projectId": pid, "running": False, "stopped": True, "simulation": True}
    ticks = sim.tick_count(key)
    time.sleep(0.2)
    assert sim.tick_count(key) == ticks and live(c, uid, pid)["simulator"]["running"] is False
    assert c.post(f"{P}/{pid}/simulator/stop", headers=bearer(uid)).json()["stopped"] is False


def test_simulator_is_owner_scoped_and_skips_disabled_devices(pump, raw_db):
    c, uid, pid, did = pump
    other = scada_user(raw_db)
    assert c.post(f"{P}/{pid}/simulator/start", headers=bearer(other)).status_code == 404
    assert c.post(f"{P}/{pid}/simulator/start").status_code == 401
    raw_db.scada_plc_devices.update_one({}, {"$set": {"enabled": False}})
    c.app_state.live.invalidate((uid, pid))
    assert c.app_state.simulator.step((uid, pid)) == 0


def test_simulator_limit(pump, raw_db, monkeypatch):
    c, uid, pid, _ = pump
    monkeypatch.setattr(c.app_state.live.settings, "SCADA_SIMULATOR_MAX_PROJECTS", 1)
    pid2 = new_project(c, uid, "Second")
    assert c.post(f"{P}/{pid}/simulator/start", headers=bearer(uid)).status_code == 200
    r = c.post(f"{P}/{pid2}/simulator/start", headers=bearer(uid))
    assert r.status_code == 409 and r.json()["detail"]["code"] == "SIMULATOR_LIMIT"
    c.post(f"{P}/{pid}/simulator/stop", headers=bearer(uid))


# ─── History ─────────────────────────────────────────────────────────────────

def test_history_query(pump, clock):
    c, uid, pid, did = pump
    t0 = clock.now - timedelta(seconds=5)
    for i, raw in enumerate((12000, 16000, 20000)):
        ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": raw}], t0 + timedelta(seconds=i))
    t = tid(did, "ai", 30)
    r = c.get(f"{P}/{pid}/history", params={"tagId": t, "from": (t0 - timedelta(seconds=1)).isoformat(),
                                           "to": (t0 + timedelta(seconds=10)).isoformat()}, headers=bearer(uid))
    assert r.status_code == 200, r.text
    body = r.json()
    assert [p["value"] for p in body["points"]] == [5.0, 7.5, 10.0] and body["truncated"] is False
    assert all(p["ts"].endswith("Z") and p["quality"] == "GOOD" for p in body["points"])
    assert body["from"].endswith("Z") and body["to"].endswith("Z")
    r = c.get(f"{P}/{pid}/history", params={"tagId": t, "from": (t0 - timedelta(seconds=1)).isoformat(),
                                           "to": (t0 + timedelta(seconds=10)).isoformat(), "limit": 2}, headers=bearer(uid))
    assert r.json()["count"] == 2 and r.json()["truncated"] is True
    # default window = the last hour before now
    assert c.get(f"{P}/{pid}/history", params={"tagId": t}, headers=bearer(uid)).json()["count"] == 3


@pytest.mark.parametrize("params,code", [
    ({"tagId": "bad"}, "INVALID_TAG_ID"),
    ({"from": "2026-12-19T08:00:00", "to": "2026-12-19T09:00:00Z"}, "INVALID_TIME"),
    ({"from": "2026-12-19T09:00:00Z", "to": "2026-12-19T08:00:00Z"}, "INVALID_TIME"),
    ({"from": "2026-10-01T00:00:00Z", "to": "2026-12-19T00:00:00Z"}, "RANGE_TOO_LARGE"),
])
def test_history_validation(pump, params, code):
    c, uid, pid, did = pump
    r = c.get(f"{P}/{pid}/history", params={"tagId": tid(did, "ai", 30), **params}, headers=bearer(uid))
    assert r.status_code == 422 and r.json()["detail"]["code"] == code
    assert c.get(f"{P}/{pid}/history", params={"tagId": tid(did, "ai", 30), "limit": 5001}, headers=bearer(uid)).status_code == 422


def test_history_is_owner_isolated(pump, raw_db, clock):
    c, uid, pid, did = pump
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}], clock.now)
    other = scada_user(raw_db)
    r = c.get(f"{P}/{pid}/history", params={"tagId": tid(did, "ai", 30)}, headers=bearer(other))
    assert r.status_code == 404
    other_pid = new_project(c, other)   # their own project, a's tag id: no data leaks
    r = c.get(f"{P}/{other_pid}/history", params={"tagId": tid(did, "ai", 30)}, headers=bearer(other))
    assert r.status_code == 200 and r.json()["points"] == []


# ─── WebSocket stream ────────────────────────────────────────────────────────

def ws_url(pid):
    return f"{P}/{pid}/stream"


def expect_close(ws, code):
    msg = ws.receive_json()
    assert msg["type"] == "error"
    with pytest.raises(WebSocketDisconnect) as e:
        ws.receive_json()
    assert e.value.code == code
    return msg


def test_ws_rejects_missing_bad_or_foreign_auth(pump, raw_db):
    c, uid, pid, _ = pump
    with c.websocket_connect(ws_url(pid)) as ws:                       # no token: auth timeout
        assert expect_close(ws, 4401)["code"] == "NO_TOKEN"
    with c.websocket_connect(ws_url(pid), headers={"Authorization": "Bearer nope"}) as ws:
        assert expect_close(ws, 4401)["code"] == "INVALID_TOKEN"
    refresh = make_token(uid, type_="refresh", aud="spaceiot:refresh")
    with c.websocket_connect(ws_url(pid)) as ws:
        ws.send_json({"type": "auth", "token": refresh})
        assert expect_close(ws, 4401)["code"] == "INVALID_TOKEN_TYPE"
    other = scada_user(raw_db)
    with c.websocket_connect(ws_url(pid), headers=bearer(other)) as ws:   # another owner's project
        assert expect_close(ws, 4404)["code"] == "PROJECT_NOT_FOUND"
    no_page = scada_user(raw_db, permissions=["dashboard", "reports"])
    with c.websocket_connect(ws_url(pid), headers=bearer(no_page)) as ws:
        assert expect_close(ws, 4403)["code"] == "PAGE_FORBIDDEN"
    with c.websocket_connect(ws_url(pid), headers={**bearer(uid), "Origin": "https://evil.example"}) as ws:
        assert expect_close(ws, 4403)["code"] == "ORIGIN_FORBIDDEN"
    assert c.app_state.live.subscribers() == 0


def test_ws_snapshot_updates_heartbeat_and_disconnect(pump, clock):
    c, uid, pid, did = pump
    key = (uid, pid)
    ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 12000}], clock.now)
    with c.websocket_connect(ws_url(pid), headers={"Origin": "http://localhost:4000"}) as ws:
        ws.send_json({"type": "auth", "token": make_token(uid)})          # browser-style first-message auth
        snap = ws.receive_json()
        assert snap["type"] == "snapshot" and snap["projectId"] == pid
        assert by_id(snap)[tid(did, "ai", 30)]["value"] == 5.0
        assert c.app_state.live.subscribers(key) == 1
        # a pushed update arrives, containing only the changed tag
        ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": 16000}], clock.now)
        msg = ws.receive_json()
        while msg["type"] in ("heartbeat", "alarm_snapshot", "alarm_update"):   # Phase 2A alarm messages are interleaved
            msg = ws.receive_json()
        assert msg["type"] == "update" and [t["tagId"] for t in msg["tags"]] == [tid(did, "ai", 30)]
        assert msg["tags"][0]["value"] == 7.5
        # quality transitions are pushed too (GOOD -> STALE)
        clock.advance(91)
        msg = ws.receive_json()
        while msg["type"] in ("heartbeat", "alarm_snapshot", "alarm_update"):   # Phase 2A alarm messages are interleaved
            msg = ws.receive_json()
        assert msg["type"] == "update" and msg["tags"][0]["quality"] == "STALE"
        # idle: heartbeat (0.3 s in the test settings)
        assert ws.receive_json()["type"] == "heartbeat"
    assert wait_for(lambda: c.app_state.live.subscribers(key) == 0), "subscriber not cleaned up after disconnect"


def test_ws_coalesces_bursts(pump, clock):
    c, uid, pid, did = pump
    with c.websocket_connect(ws_url(pid), headers=bearer(uid)) as ws:
        ws.receive_json()
        for raw in (8000, 9000, 10000, 11000, 12000):
            ingest(c, pid, did, [{"area": "ai", "address": 30, "raw": raw}], clock.now)
        values = []
        while True:
            msg = ws.receive_json()
            if msg["type"] == "update":
                values += [t["value"] for t in msg["tags"] if t["tagId"] == tid(did, "ai", 30)]
            if values and values[-1] == 5.0:
                break
        assert values[-1] == 5.0 and len(values) < 5   # five writes, fewer messages


def test_ws_closes_when_token_expires(pump, clock):
    c, uid, pid, _ = pump
    with c.websocket_connect(ws_url(pid), headers=bearer(uid, exp_in=900)) as ws:
        assert ws.receive_json()["type"] == "snapshot"
        clock.advance(901)
        msg = ws.receive_json()
        while msg["type"] != "error":
            msg = ws.receive_json()
        assert msg["code"] == "TOKEN_EXPIRED"
        with pytest.raises(WebSocketDisconnect) as e:
            ws.receive_json()
        assert e.value.code == 4401
