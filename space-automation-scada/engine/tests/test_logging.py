"""Task 7: tokens, passwords and MongoDB URIs never reach a log line."""
from __future__ import annotations

import logging

from conftest import TEST_INTERNAL, TEST_SECRET, make_token
from scada_engine.logging_setup import RedactingFilter, redact


def test_redact_patterns():
    tok = make_token("64b7f0c2a1b2c3d4e5f60718")
    cases = [
        f"Authorization: Bearer {tok}",
        f"token={tok}",
        "connect mongodb://admin:s3cretPass@db.internal:27017/iot-space",
        "mongodb+srv://u:p4ss@cluster0.example.net/x",
        f"X-Internal-Token: {TEST_INTERNAL}",
        'password="hunter2hunter2"',
    ]
    for line in cases:
        out = redact(line)
        for leak in (tok, "s3cretPass", "p4ss@", TEST_INTERNAL, "hunter2hunter2"):
            assert leak not in out, (line, out)
    assert redact("mongodb://127.0.0.1:27017/iot-space") == "mongodb://127.0.0.1:27017/iot-space"


def test_filter_redacts_args_exceptions_and_configured_secrets(caplog):
    lg = logging.getLogger("scada_engine.test_redaction")
    lg.addFilter(RedactingFilter([TEST_SECRET, TEST_INTERNAL]))
    with caplog.at_level(logging.INFO, logger="scada_engine.test_redaction"):
        lg.info("secret is %s and uri %s", TEST_SECRET, "mongodb://a:b@h/db")
        try:
            raise RuntimeError(f"failed with {TEST_INTERNAL}")
        except RuntimeError:
            lg.exception("boom")
    text = caplog.text
    assert TEST_SECRET not in text and TEST_INTERNAL not in text and "a:b@" not in text
    assert "***" in text


def test_project_bound_gateway_token_redacted():
    from scada_engine.gateways import new_token
    token = new_token("a" * 24)
    out = redact(f"push from {token} failed")
    assert token not in out and "***" in out


def test_gateway_token_header_redacted():
    from conftest import TEST_INGEST
    for line in (f"X-SpaceIoT-Service-Token: {TEST_INGEST}", f"headers={{'x-spaceiot-service-token': '{TEST_INGEST}'}}"):
        assert TEST_INGEST not in redact(line), line
