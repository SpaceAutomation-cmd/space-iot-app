"""Gateway logging: console (stdout) plus an optional rotating log file (Python stdlib only).

  SCADA_GATEWAY_LOG_FILE      optional path; when set the parent directory is created and every log
                              line goes to stdout AND to this file, rotated by size
  SCADA_GATEWAY_LOG_MAX_MB    size of one file before it rotates (default 10, 1..100)
  SCADA_GATEWAY_LOG_BACKUPS   rotated files kept: gateway.log.1 .. .N (default 5, 1..30)

Every handler carries a filter that blanks the gateway token, should it ever reach a message.
"""
from __future__ import annotations

import logging
import os
import sys
from dataclasses import dataclass
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import IO, Mapping

LOG_FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"
LOG_MAX_MB_RANGE = (1, 100)
LOG_BACKUPS_RANGE = (1, 30)
_OWNED = "_spaceiot_gateway_handler"   # marks handlers this module installed (replaced, never stacked)


@dataclass(frozen=True)
class LogSettings:
    file: str = ""
    max_mb: int = 10
    backups: int = 5

    @property
    def max_bytes(self) -> int:
        return self.max_mb * 1024 * 1024


def _bounded_int(env: Mapping[str, str], name: str, default: int, bounds: tuple[int, int]) -> int:
    raw = (env.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ValueError(f"{name} must be a whole number ({bounds[0]}..{bounds[1]})") from None
    if not bounds[0] <= value <= bounds[1]:
        raise ValueError(f"{name} must be {bounds[0]}..{bounds[1]} (got {value})")
    return value


def log_settings_from_env(env: Mapping[str, str] | None = None) -> LogSettings:
    """Reads and validates the three log variables; ValueError names the variable that is wrong."""
    e = os.environ if env is None else env
    return LogSettings(
        file=(e.get("SCADA_GATEWAY_LOG_FILE") or "").strip(),
        max_mb=_bounded_int(e, "SCADA_GATEWAY_LOG_MAX_MB", 10, LOG_MAX_MB_RANGE),
        backups=_bounded_int(e, "SCADA_GATEWAY_LOG_BACKUPS", 5, LOG_BACKUPS_RANGE),
    )


class SecretFilter(logging.Filter):
    """Replaces any occurrence of the given secrets in a record's final message with ***."""

    def __init__(self, secrets: list[str]):
        super().__init__()
        self._secrets = [s for s in secrets if s and len(s) >= 8]

    def filter(self, record: logging.LogRecord) -> bool:
        if self._secrets:
            msg = record.getMessage()
            if any(s in msg for s in self._secrets):
                for s in self._secrets:
                    msg = msg.replace(s, "***")
                record.msg, record.args = msg, None
        return True


def configure_logging(level: str | int, settings: LogSettings, *, secrets: list[str] | None = None,
                      stream: IO[str] | None = None) -> RotatingFileHandler | None:
    """Installs the console handler and, when settings.file is set, the rotating file handler.

    Idempotent: handlers from an earlier call are closed and replaced. Returns the file handler.
    """
    root = logging.getLogger()
    for h in list(root.handlers):
        if getattr(h, _OWNED, False):
            root.removeHandler(h)
            h.close()
    root.setLevel(level if isinstance(level, int) else str(level).upper())
    formatter = logging.Formatter(LOG_FORMAT)
    redact = SecretFilter(secrets or [])

    console = logging.StreamHandler(stream or sys.stdout)
    handlers: list[logging.Handler] = [console]
    file_handler: RotatingFileHandler | None = None
    if settings.file:
        path = Path(settings.file).expanduser()
        path.parent.mkdir(parents=True, exist_ok=True)
        file_handler = RotatingFileHandler(path, maxBytes=settings.max_bytes, backupCount=settings.backups,
                                           encoding="utf-8", delay=False)
        handlers.append(file_handler)
    for h in handlers:
        h.setFormatter(formatter)
        h.addFilter(redact)
        setattr(h, _OWNED, True)
        root.addHandler(h)
    for noisy in ("httpx", "httpcore", "pymodbus"):
        logging.getLogger(noisy).setLevel(logging.CRITICAL if noisy == "pymodbus" else logging.WARNING)
    return file_handler
