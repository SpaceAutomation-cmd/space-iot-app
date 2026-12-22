"""End to end over real sockets: virtual PLC (Modbus TCP) -> scada_gateway -> scada_engine (HTTP ingest)
-> live snapshot + WebSocket broadcast. simulation is false, 4-20 mA scaling and wire break are applied
by the engine's own pipeline, and nothing is ever written to the PLC."""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest
import websockets

from conftest import GATEWAY_TOKEN, free_port
from scada_gateway.config import GatewaySettings
from scada_gateway.gateway import Gateway
from scada_gateway.plant import AI_RANGES
from scada_gateway.profile import load_config

P = "/api/v1/scada/projects"
PH01 = {"name": "PH-01 PLC-1", "tagPrefix": "PH01", "host": "192.168.10.10", "port": 502, "unitId": 1,
        "di": {"start": 0, "count": 10}, "do": {"start": 0, "count": 5}, "ai": {"start": 0, "count": 6}}


def bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


async def setup_project(engine, mock_port: int, role: str = "ews", **device_over):
    """User + project + PH-01 PLC (engine address 192.168.10.10:502, remapped to the mock) + 4-20 mA AI scaling."""
    uid = engine.add_user(role)
    token = engine.user_token(uid)
    async with httpx.AsyncClient(base_url=engine.url, headers=bearer(token), timeout=10) as c:
        pid = (await c.post(P, json={"name": "PH-01 Main Pumping Station"})).json()["id"]
        r = await c.post(f"{P}/{pid}/plc-devices", json={**PH01, **device_over})
        assert r.status_code == 201, r.text
        did = r.json()["id"]
        assert (await c.post(f"{P}/{pid}/plc-devices/{did}/sync-tags")).status_code == 200
        for addr, (name, lo, hi) in AI_RANGES.items():
            r = await c.put(f"{P}/{pid}/plc-tags/modbus:{did}:ai:{addr}", json={
                "alias": f"PH01.{name}", "scaling": {"rawMin": 4000, "rawMax": 20000, "euMin": lo, "euMax": hi},
                "diagnostics": {"kind": "4-20mA"}})
            assert r.status_code == 200, r.text
    return uid, token, pid, did


def settings(engine, pid, mock_port, token=GATEWAY_TOKEN, **kw) -> GatewaySettings:
    s = GatewaySettings(engine_url=engine.url, project_id=pid, token=token, gateway_id="gw-e2e",
                        poll_interval_ms=100, modbus_timeout_s=1, reconnect_min_s=0.05, reconnect_max_s=0.2,
                        plc_address_map=f"192.168.10.10:502=127.0.0.1:{mock_port}", **kw)
    s.validate()
    return s


async def live(engine, token, pid) -> dict:
    async with httpx.AsyncClient(base_url=engine.url, headers=bearer(token), timeout=10) as c:
        r = await c.get(f"{P}/{pid}/live")
        assert r.status_code == 200, r.text
        return {t["tagId"]: t for t in r.json()["tags"]}


async def test_gateway_pushes_real_values_scaling_and_wire_break(engine, mock_plc):
    mock_plc.plant.wire_break = {"flow"}
    mock_plc.refresh_image()
    uid, token, pid, did = await setup_project(engine, mock_plc.port)
    gw = Gateway(settings(engine, pid, mock_plc.port))
    try:
        profile = await gw.load_profile()
        assert profile.tag_count == 21 and (profile.plcs[0].host, profile.plcs[0].port) == ("127.0.0.1", mock_plc.port)
        results = await gw.run_cycle()
        assert results[0].ok and len(results[0].readings) == 21
        assert gw.stats.push_failures == 0 and gw.stats.last_result["accepted"] == 21
        assert gw.stats.last_result["simulation"] is False and gw.stats.last_result["unmapped"] == []
    finally:
        await gw.aclose()

    tags = await live(engine, token, pid)
    assert len(tags) == 21 and {t["simulation"] for t in tags.values()} == {False}
    for addr, (name, lo, hi) in AI_RANGES.items():
        t, raw = tags[f"modbus:{did}:ai:{addr}"], mock_plc.input_registers[addr]   # the image the PLC served
        if name == "flow":
            assert (t["quality"], t["qualityReason"], t["raw"]) == ("BAD", "wire_break", 1500)
        else:
            assert t["quality"] == "GOOD" and t["raw"] == raw and 4000 <= raw <= 20000
            assert t["value"] == pytest.approx(lo + (raw - 4000) / 16000 * (hi - lo), abs=1e-6)
    assert [tags[f"modbus:{did}:di:{n}"]["value"] for n in range(10)] == mock_plc.discrete_inputs[:10]
    assert [tags[f"modbus:{did}:do:{n}"]["value"] for n in range(5)] == mock_plc.coils[:5]
    assert mock_plc.write_attempts == 0 and set(mock_plc.function_codes) <= {1, 2, 3, 4}


async def test_websocket_broadcasts_gateway_updates(engine, mock_plc):
    uid, token, pid, did = await setup_project(engine, mock_plc.port)
    gw = Gateway(settings(engine, pid, mock_plc.port))
    ws_url = engine.url.replace("http://", "ws://") + f"{P}/{pid}/stream"
    level = f"modbus:{did}:ai:0"
    try:
        async with websockets.connect(ws_url, open_timeout=5) as ws:
            await ws.send(json.dumps({"type": "auth", "token": token}))     # first-message auth, no token in URL
            snap = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert snap["type"] == "snapshot"
            await gw.run_cycle()
            seen: dict = {}
            async with asyncio.timeout(5):
                while level not in seen:
                    msg = json.loads(await ws.recv())
                    if msg["type"] == "update":
                        seen.update({t["tagId"]: t for t in msg["tags"]})
            assert seen[level]["simulation"] is False and seen[level]["quality"] == "GOOD"
            # the PLC drops off the network: the next push marks every tag BAD (comm_error) over the stream
            await mock_plc.stop()
            await gw.run_cycle()
            async with asyncio.timeout(5):
                while seen[level]["quality"] != "BAD":
                    msg = json.loads(await ws.recv())
                    if msg["type"] == "update":
                        seen.update({t["tagId"]: t for t in msg["tags"]})
            assert seen[level]["qualityReason"] == "comm_error"
            assert gw.stats.last_result["commErrorDevices"] == [did]
    finally:
        await gw.aclose()


async def test_project_bound_gateway_token_and_holding_register_profile(engine, mock_plc):
    uid, token, pid, did = await setup_project(engine, mock_plc.port, role="engineer", aiRegister="holding")
    with pytest.raises(ValueError, match="user access token"):
        settings(engine, pid, mock_plc.port, token=token)               # a 15-minute user JWT is refused at start-up
    async with httpx.AsyncClient(base_url=engine.url, headers=bearer(token), timeout=10) as c:
        r = await c.post(f"{P}/{pid}/gateways", json={"name": "PH-01 control room PC"})
        assert r.status_code == 201, r.text
        created = r.json()
    gw_token, gw_id = created["token"], created["gateway"]["gatewayId"]
    gw = Gateway(settings(engine, pid, mock_plc.port, token=gw_token))
    try:
        await gw.run_cycle()
        assert gw.stats.push_failures == 0 and gw.stats.last_result["accepted"] == 21
        # revoked in the engine: the next push is refused (401), counted, and polling carries on
        async with httpx.AsyncClient(base_url=engine.url, headers=bearer(token), timeout=10) as c:
            assert (await c.post(f"{P}/{pid}/gateways/{gw_id}/revoke")).status_code == 200
        await gw.run_cycle()
        assert gw.stats.push_failures == 1 and "GATEWAY_REVOKED" in (gw.stats.last_push_error or "")
    finally:
        await gw.aclose()
    assert mock_plc.function_codes[3] >= 1 and mock_plc.function_codes[4] == 0
    assert (await live(engine, token, pid))[f"modbus:{did}:ai:1"]["quality"] == "GOOD"


async def test_gateway_survives_engine_errors_and_falls_back_to_local_config(engine, mock_plc, tmp_path, caplog):
    uid, token, pid, did = await setup_project(engine, mock_plc.port)
    cfg = tmp_path / "gateway.json"
    # 1) fetch the profile once and save it locally
    gw = Gateway(settings(engine, pid, mock_plc.port, save_config_path=str(cfg)))
    await gw.load_profile()
    await gw.aclose()
    assert cfg.is_file() and GATEWAY_TOKEN not in cfg.read_text()

    # 2) engine unreachable: profile comes from the local file, pushes fail, polling carries on
    dead = f"http://127.0.0.1:{free_port()}"
    s = settings(engine, pid, mock_plc.port, config_path=str(cfg))
    s.engine_url, s.engine_timeout_s = dead, 0.5
    gw = Gateway(s)
    try:
        stats = await gw.run(max_cycles=3)
        assert stats.cycles == 3 and stats.push_failures == 3 and stats.batches_pushed == 0
        assert gw.profile is not None and gw.profile.tag_count == 21
    finally:
        await gw.aclose()
    assert GATEWAY_TOKEN not in caplog.text

    # 3) a rejected credential is counted, never raised
    gw = Gateway(settings(engine, pid, mock_plc.port, token="wrong-credential"))
    gw._install(load_config(cfg))
    try:
        await gw.run_cycle()
        assert gw.stats.push_failures == 1 and "401" in (gw.stats.last_push_error or "")
    finally:
        await gw.aclose()
    assert "wrong-credential" not in caplog.text
