"""Secure logging (Task 7): tokens, passwords and MongoDB URIs never reach a log line.

RedactingFilter rewrites every record (message, args and exception text) before any handler sees
it: Bearer tokens, JWTs, credentials in URIs (mongodb://user:pass@ -> mongodb://***@), the
X-Internal-Token header value, project-bound gateway tokens (sgw_...), and the exact values of the
configured secrets.
Uvicorn's access log is disabled in __main__ (query strings could carry data); errors still log.
"""
from __future__ import annotations

import logging
import re
from typing import Iterable

REDACTED = "***"
_PATTERNS = [
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]+"), r"\1" + REDACTED),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*"), REDACTED),
    (re.compile(r"\bsgw_[0-9a-f]{24}_[A-Za-z0-9_-]{20,}"), REDACTED),   # project-bound gateway tokens
    (re.compile(r"(?i)\b((?:mongodb(?:\+srv)?|mqtts?|redis|amqps?|https?)://)[^/\s@]+@"), r"\1" + REDACTED + "@"),
    (re.compile(r"(?i)(x-(?:internal|spaceiot-service)-token['\"]?\s*[:=]\s*['\"]?)[^\s'\",}]+"), r"\1" + REDACTED),
    (re.compile(r"(?i)\b(password|passwd|secret|token)(['\"]?\s*[:=]\s*['\"]?)[^\s'\",}&]+"), r"\1\2" + REDACTED),
]


def redact(text: str, secrets: Iterable[str] = ()) -> str:
    for s in secrets:
        if s and len(s) >= 8:
            text = text.replace(s, REDACTED)
    for pat, repl in _PATTERNS:
        text = pat.sub(repl, text)
    return text


class RedactingFilter(logging.Filter):
    def __init__(self, secrets: Iterable[str] = ()):
        super().__init__()
        self._secrets = tuple(s for s in secrets if s)

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:
            msg = str(record.msg)
        if record.exc_info and not record.exc_text:
            record.exc_text = logging.Formatter().formatException(record.exc_info)
        record.msg, record.args = redact(msg, self._secrets), None
        if record.exc_text:
            record.exc_text = redact(record.exc_text, self._secrets)
        return True


LOGGER_NAMES = ("", "scada_engine", "uvicorn", "uvicorn.error", "uvicorn.access", "pymongo", "httpx")


def install(secrets: Iterable[str] = ()) -> RedactingFilter:
    """Attach the filter to the root and library loggers and to every existing handler."""
    f = RedactingFilter(secrets)
    for name in LOGGER_NAMES:
        lg = logging.getLogger(name)
        lg.addFilter(f)
        for h in lg.handlers:
            h.addFilter(f)
    return f
