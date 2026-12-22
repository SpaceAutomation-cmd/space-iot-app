"""Phase 2A hardening, Batch 1 (P0-1, P1-8): the gateway never crashes on a short / malformed PLC
reply or a failing poller, keeps running through unexpected cycle errors, and refuses to start on a
short-lived user access token."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import pytest

from scada_gateway.config import GatewaySettings, looks_like_jwt
from scada_gateway.gateway import Gateway
from scada_gateway.modbus_map import Block, ModbusTable, tag_id
from scada_gateway.poller import PlcPoller, PollResult, decode_block
from scada_gateway.profile import GatewayProfile, PlcProfile, TagPoint

DEV_A = "a" * 24
DEV_B = "b" * 24
PID = "c" * 24
GW_TOKEN = "sgw_" + "d" * 24 + "_" + "x" * 43
USER_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJfaWQiOiJ4In0.c2lnbmF0dXJl"


class Resp:
    def __init__(self, registers=None, bits=None, error=False, code=None):
        self.registers, self.bits, self._error, self.exception_code = registers, bits, error, code

    def isError(self):
        return self._error


class FakeClient:
    """Stands in for ReadOnlyModbusClient: answers each table from a dict of canned responses."""

    def __init__(self, replies: dict[ModbusTable, Any]):
        self.replies = replies
        self.connected = True
        self.closed = 0

    async def connect(self):
        return True

    async def read(self, table, start, count, unit_id):
        reply = self.replies[table]
        if isinstance(reply, Exception):
            raise reply
        return reply

    def close(self):
        self.closed += 1


def profile(device=DEV_A, ai=3, di=2) -> PlcProfile:
    pts = [TagPoint(tag_id(device, "ai", a), ModbusTable.INPUT_REGISTER, a) for a in range(ai)]
    pts += [TagPoint(tag_id(device, "di", a), ModbusTable.DISCRETE_INPUT, a) for a in range(di)]
    return PlcProfile(id=device, name=f"PLC-{device[0]}", host="10.0.0.1", points=tuple(pts))


def poller_with(replies, plc=None) -> tuple[PlcPoller, FakeClient]:
    client = FakeClient(replies)
    return PlcPoller(plc or profile(), timeout_s=0.5, client_factory=lambda h, p, t: client), client


def by_tag(result: PollResult) -> dict[str, Any]:
    return {r["tagId"]: r for r in result.readings}


# ─── short / malformed replies ───────────────────────────────────────────────

@pytest.mark.parametrize("bad_reply", [
    Resp(registers=[100]),                 # 1 register for a 3-register request
    Resp(registers=[]),
    Resp(registers=None),
    Resp(registers=[100, 200, 70000]),     # not a 16-bit register value
    Resp(registers=[100, "x", 3]),
    None,
], ids=["short", "empty", "none-registers", "out-of-range", "non-numeric", "no-response"])
async def test_short_or_malformed_reply_marks_block_read_error_without_crashing(bad_reply):
    poller, client = poller_with({ModbusTable.INPUT_REGISTER: bad_reply,
                                  ModbusTable.DISCRETE_INPUT: Resp(bits=[True, False, False, False, False, False, False, False])})
    res = await poller.poll_once()                              # must not raise IndexError
    assert res.ok and poller.online and client.closed == 0     # the connection is fine; only that block is bad
    tags = by_tag(res)
    assert [tags[tag_id(DEV_A, "ai", a)] for a in range(3)] == [{"tagId": tag_id(DEV_A, "ai", a), "error": "read_error"} for a in range(3)]
    assert tags[tag_id(DEV_A, "di", 0)]["raw"] is True and tags[tag_id(DEV_A, "di", 1)]["raw"] is False


async def test_full_reply_still_reads_values():
    poller, _ = poller_with({ModbusTable.INPUT_REGISTER: Resp(registers=[4000, 12000, 20000, 999]),   # extra is ignored
                             ModbusTable.DISCRETE_INPUT: Resp(bits=[False, True])})
    tags = by_tag(await poller.poll_once())
    assert [tags[tag_id(DEV_A, "ai", a)]["raw"] for a in range(3)] == [4000, 12000, 20000]


def test_decode_block_never_raises():
    block = Block(ModbusTable.INPUT_REGISTER, 0, 2)

    class Exploding:
        def isError(self):
            raise RuntimeError("library bug")

    for resp in (Exploding(), object(), Resp(registers=[1]), Resp(error=True, code=2)):
        d = decode_block(resp, block)
        assert d.values is None and d.error in ("read_error", "illegal_address")
    assert decode_block(Resp(error=True, code=2), block).error == "illegal_address"
    assert decode_block(Resp(error=True, code=2), block).malformed is False
    assert decode_block(Resp(registers=[1]), block).malformed is True
    assert decode_block(Resp(registers=[1, 2]), block).values == [1, 2]


# ─── poller exception isolation and cycle errors ─────────────────────────────

class FakeEngine:
    def __init__(self):
        self.batches: list[dict[str, Any]] = []

    async def push(self, project_id, body):
        self.batches.append(body)
        return {"accepted": len(body["readings"])}

    async def fetch_profile(self, project_id):   # pragma: no cover - the tests install the profile
        raise AssertionError("not used")

    async def aclose(self):
        pass


def gateway_with_two_plcs() -> tuple[Gateway, FakeEngine]:
    engine = FakeEngine()
    s = GatewaySettings(engine_url="http://127.0.0.1:1", project_id=PID, token=GW_TOKEN, gateway_id="gw-test",
                        poll_interval_ms=100, reconnect_min_s=0.05, reconnect_max_s=0.4, profile_refresh_s=0)
    gw = Gateway(s, engine=engine)
    gw._install(GatewayProfile(project_id=PID, plcs=(profile(DEV_A), profile(DEV_B))))
    return gw, engine


async def test_unexpected_poller_exception_is_isolated_to_that_plc():
    gw, engine = gateway_with_two_plcs()
    bad, good = gw.pollers

    async def boom():
        raise KeyError("unexpected library state")

    async def fine():
        return PollResult(DEV_B, ok=True, polled_at=datetime.now(timezone.utc),
                          readings=[{"tagId": tag_id(DEV_B, "di", 0), "raw": True}])

    bad.poll_once, good.poll_once = boom, fine
    results = await gw.run_cycle()                              # must not raise
    assert [r.ok for r in results] == [False, True]
    assert gw.stats.poller_errors == 1 and not bad.online and bad.failures == 1 and bad.next_attempt > 0
    [body] = engine.batches
    assert {d["deviceId"]: d["commStatus"] for d in body["devices"]} == {DEV_A: "comm_error", DEV_B: "ok"}
    assert [r["tagId"] for r in body["readings"]] == [tag_id(DEV_B, "di", 0)]


async def test_cancellation_is_not_swallowed():
    gw, _ = gateway_with_two_plcs()

    async def cancelled():
        raise asyncio.CancelledError()

    gw.pollers[0].poll_once = cancelled
    with pytest.raises(asyncio.CancelledError):
        await gw.run_cycle()


async def test_run_survives_unexpected_cycle_errors_with_backoff():
    gw, _ = gateway_with_two_plcs()
    calls = {"n": 0}

    async def flaky():
        calls["n"] += 1
        if calls["n"] <= 3:
            raise RuntimeError("unexpected")
        gw.stats.cycles += 1          # as the real cycle does
        return []

    gw._cycle = flaky
    stats = await asyncio.wait_for(gw.run(max_cycles=5), timeout=10)   # never raises
    assert stats.cycles == 5 and stats.cycle_errors == 3 and calls["n"] == 5
    assert gw._error_streak == 0                                       # reset by the first good cycle
    gw._error_streak = 1
    first = gw.error_backoff_s()
    gw._error_streak = 3
    assert first == 0.1 and gw.error_backoff_s() == 0.4                # 0.1 * 2^(n-1), capped at reconnect_max_s
    gw._error_streak = 10
    assert gw.error_backoff_s() == 0.4


# ─── P1-8: no user access tokens on a gateway ────────────────────────────────

def test_user_jwt_is_refused_at_startup():
    assert looks_like_jwt(USER_JWT) and not looks_like_jwt(GW_TOKEN)
    s = GatewaySettings(project_id=PID, token=USER_JWT)
    with pytest.raises(ValueError, match="user access token"):
        s.validate()
    env = GatewaySettings.from_env({"SCADA_GATEWAY_TOKEN": USER_JWT, "SCADA_PROJECT_ID": PID})
    with pytest.raises(ValueError, match="15 minutes"):
        env.validate()


def test_gateway_token_is_accepted():
    s = GatewaySettings(project_id=PID, token=GW_TOKEN)
    s.validate()
    assert s.uses_gateway_token
    dev = GatewaySettings(project_id=PID, token="shared-development-credential-0123456789")
    dev.validate()                                   # the dev-only shared credential is not a JWT: allowed here
    assert not dev.uses_gateway_token


def test_jwt_refusal_via_cli(monkeypatch, capsys):
    from scada_gateway.__main__ import main
    monkeypatch.setenv("SCADA_GATEWAY_TOKEN", USER_JWT)
    monkeypatch.setenv("SCADA_PROJECT_ID", PID)
    assert main(["--env-file", "does-not-exist.env", "--once"]) == 2
    err = capsys.readouterr().err
    assert "user access token" in err and USER_JWT not in err
