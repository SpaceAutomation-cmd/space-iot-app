"""Profile building (engine + local JSON), address override, settings and secret hygiene."""
from __future__ import annotations

import json
import logging

import pytest

from scada_gateway.config import GatewaySettings, load_dotenv_file
from scada_gateway.engine_client import EngineClient
from scada_gateway.modbus_map import ModbusTable
from scada_gateway.profile import (CONFIG_FORMAT, ProfileError, apply_address_map, from_config, from_engine, load_config,
                                   parse_address_map, save_config)

PID, DID = "64b7f0c2a1b2c3d4e5f60720", "64b7f0c2a1b2c3d4e5f60719"


def engine_rows(ai_register="input"):
    plcs = [{"id": DID, "name": "PH-01 PLC-1", "host": "192.168.10.10", "port": 502, "unitId": 3, "enabled": True,
             "aiRegister": ai_register}]
    tags = [{"tagId": f"modbus:{DID}:{a}:{n}", "deviceId": DID, "area": a, "address": n, "alias": f"X{a}{n}"}
            for a, n in (("di", 0), ("do", 4), ("ai", 5), ("ai", 0))]
    return plcs, tags


def test_from_engine_maps_areas_to_tables():
    p = from_engine(PID, *engine_rows())
    plc = p.plcs[0]
    assert (plc.host, plc.port, plc.unit_id, p.tag_count) == ("192.168.10.10", 502, 3, 4)
    assert {(pt.table, pt.address) for pt in plc.points} == {
        (ModbusTable.DISCRETE_INPUT, 0), (ModbusTable.COIL, 4), (ModbusTable.INPUT_REGISTER, 5), (ModbusTable.INPUT_REGISTER, 0)}
    hr = from_engine(PID, *engine_rows("holding")).plcs[0]
    assert {pt.table for pt in hr.points if pt.tag_id.split(":")[2] == "ai"} == {ModbusTable.HOLDING_REGISTER}
    old = from_engine(PID, [{**engine_rows()[0][0], "aiRegister": None}], engine_rows()[1]).plcs[0]   # pre-1C device
    assert ModbusTable.INPUT_REGISTER in {pt.table for pt in old.points}


def test_local_config_round_trip(tmp_path):
    profile = from_engine(PID, *engine_rows())
    path = tmp_path / "gateway.json"
    save_config(profile, path)
    data = json.loads(path.read_text())
    assert data["format"] == CONFIG_FORMAT and data["projectId"] == PID
    assert {"table": "COIL", "address": 4} in data["plcs"][0]["points"]
    again = load_config(path)
    assert again.signature() == profile.signature()


@pytest.mark.parametrize("mutate", [
    lambda d: d.update(format="other"),
    lambda d: d.update(projectId="nope"),
    lambda d: d["plcs"][0].update(id="PLC1"),
    lambda d: d["plcs"][0]["points"].append({"table": "ANALOG_OUT", "address": 1}),
    lambda d: d["plcs"][0]["points"].append({"table": "COIL", "address": 70000}),
    lambda d: d["plcs"][0].update(port=0),
])
def test_bad_local_config_rejected(mutate):
    data = {"format": CONFIG_FORMAT, "projectId": PID,
            "plcs": [{"id": DID, "host": "10.0.0.5", "points": [{"table": "HOLDING_REGISTER", "address": 7}]}]}
    assert from_config(data).plcs[0].points[0].tag_id == f"modbus:{DID}:ai:7"
    mutate(data)
    with pytest.raises(ProfileError):
        from_config(data)


def test_address_map():
    m = parse_address_map("192.168.10.10:502=127.0.0.1:5020, 10.0.0.5=10.0.0.6:1502")
    assert m == {("192.168.10.10", 502): ("127.0.0.1", 5020), ("10.0.0.5", 502): ("10.0.0.6", 1502)}
    mapped = apply_address_map(from_engine(PID, *engine_rows()), m).plcs[0]
    assert (mapped.host, mapped.port) == ("127.0.0.1", 5020)
    for bad in ("nohostmap", "a:b=c", "=x"):
        with pytest.raises(ProfileError):
            parse_address_map(bad)


def test_settings_validation_and_env():
    s = GatewaySettings.from_env({"SCADA_ENGINE_URL": "http://127.0.0.1:8001/", "SCADA_PROJECT_ID": PID,
                                  "SCADA_GATEWAY_TOKEN": "secret-value-123", "SCADA_POLL_INTERVAL_MS": "500"})
    s.validate()
    assert (s.engine_url, s.poll_interval_ms) == ("http://127.0.0.1:8001", 500)
    for change in ({"token": ""}, {"poll_interval_ms": 50}, {"engine_url": "ftp://x"}, {"gateway_id": "bad id!"},
                   {"offline": True}, {"reconnect_max_s": 0.5}):
        bad = GatewaySettings.from_env({"SCADA_GATEWAY_TOKEN": "t"})
        for k, v in change.items():
            setattr(bad, k, v)
        with pytest.raises(ValueError):
            bad.validate()


def test_dotenv_does_not_override_environment(tmp_path, monkeypatch):
    env = tmp_path / ".env"
    env.write_text("SCADA_PROJECT_ID=from-file\n# comment\nSCADA_GATEWAY_ID='gw-file'\n", encoding="utf-8")
    monkeypatch.setenv("SCADA_PROJECT_ID", "from-env")
    monkeypatch.delenv("SCADA_GATEWAY_ID", raising=False)
    load_dotenv_file(env)
    import os
    assert os.environ["SCADA_PROJECT_ID"] == "from-env" and os.environ["SCADA_GATEWAY_ID"] == "gw-file"
    monkeypatch.delenv("SCADA_GATEWAY_ID")


async def test_token_never_in_repr_or_logs(caplog):
    s = GatewaySettings(token="super-secret-gateway-token")
    assert "super-secret" not in repr(s)
    c = EngineClient("http://127.0.0.1:9", "super-secret-gateway-token", timeout_s=0.2)
    assert "super-secret" not in repr(c)
    caplog.set_level(logging.DEBUG)
    try:
        await c.push(PID, {"readings": []})
    except Exception as e:
        assert "super-secret" not in str(e)
    await c.aclose()
    assert "super-secret" not in caplog.text
