"""Engine settings, read from environment variables only (never from committed files).

Shared MongoDB (Phase 0 Task 4):
  MONGODB_URI                      same MongoDB as SpaceIoT Core
  MONGODB_DATABASE                 optional; default = the URI's database (as Mongoose uses it)
  SCADA_SERVICE_PORT               default 8001
  SPACEIOT_API_BASE_URL            SpaceIoT Core API origin, e.g. http://127.0.0.1:5000 (health check,
                                   later internal calls)
  SPACEIOT_INTERNAL_SERVICE_TOKEN  shared secret for service-to-service calls (Core <-> Engine)
Auth:
  SPACEIOT_JWT_SECRET              the SpaceIoT Core backend's JWT_SECRET (same value). The engine only
                                   VERIFIES SpaceIoT access tokens; it never issues tokens and has no login.
Environment:
  SCADA_ENV                        development (default) | test | production. Production refuses to start
                                   (fail fast, before serving) when MONGODB_URI is not set explicitly, when
                                   SPACEIOT_JWT_SECRET / SPACEIOT_INTERNAL_SERVICE_TOKEN are missing or weak
                                   (< 32 characters, repetitive or placeholders), when SCADA_CORS_ORIGINS
                                   contains *, when SPACEIOT_API_BASE_URL is missing, or when the shared
                                   development SCADA_INGEST_SERVICE_TOKEN is set.
"""
from __future__ import annotations

from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field, ValidationError, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

MIN_SECRET_LENGTH = 32
MIN_DISTINCT_CHARS = 10
PLACEHOLDER_MARKERS = ("changeme", "change-me", "change_me", "example", "placeholder", "your-", "your_", "replace", "<", ">")


def weak_secret_reason(value: str) -> str | None:
    """Why a secret is too weak for production, or None. Never returns the value itself."""
    if len(value) < MIN_SECRET_LENGTH:
        return f"must be set (at least {MIN_SECRET_LENGTH} characters)"
    if len(set(value)) < MIN_DISTINCT_CHARS:
        return f"is too repetitive (needs at least {MIN_DISTINCT_CHARS} distinct characters)"
    if any(m in value.lower() for m in PLACEHOLDER_MARKERS):
        return "looks like a placeholder"
    return None
DEFAULT_MONGODB_URI = "mongodb://127.0.0.1:27017/iot-space"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=None, extra="ignore", case_sensitive=True)

    SCADA_ENV: Literal["development", "test", "production"] = "development"
    MONGODB_URI: str = Field(default=DEFAULT_MONGODB_URI, repr=False)   # may embed credentials
    MONGODB_DATABASE: str | None = None
    SPACEIOT_API_BASE_URL: str = ""
    SPACEIOT_INTERNAL_SERVICE_TOKEN: str = Field(default="", repr=False)
    SPACEIOT_JWT_SECRET: str = Field(default="", repr=False)
    # Browser origins allowed by CORS (comma-separated). Empty = no CORS headers at all.
    SCADA_CORS_ORIGINS: str = ""
    # Create the engine's indexes at startup (creates scada_* collections only; never drops a collection).
    # Always on in production (Batch 2, P1-5): the engine refuses to start if they cannot be created.
    SCADA_ENSURE_INDEXES: bool = False
    SCADA_SERVICE_HOST: str = "127.0.0.1"
    SCADA_SERVICE_PORT: int = Field(default=8001, ge=1, le=65535)
    # Timeout of each dependency check in the health endpoints.
    SCADA_HEALTH_TIMEOUT_MS: int = Field(default=2000, ge=100, le=10000)

    # ── Phase 1A: PLC live tag runtime ──
    # DEVELOPMENT / TEST ONLY: one shared gateway credential for every project of this engine.
    # Production refuses it: gateways use per-project tokens from POST /projects/{id}/gateways
    # (scada_gateways). Separate from SPACEIOT_INTERNAL_SERVICE_TOKEN so it grants ingestion only.
    SCADA_INGEST_SERVICE_TOKEN: str = Field(default="", repr=False)
    SCADA_TAG_STALE_SECONDS: int = Field(default=90, ge=5, le=86400)
    SCADA_HISTORY_HEARTBEAT_SECONDS: int = Field(default=300, ge=5, le=86400)
    SCADA_HISTORY_DEADBAND_PERCENT: float = Field(default=0.5, ge=0, le=100)   # of the tag's EU span
    SCADA_STREAM_INTERVAL_MS: int = Field(default=250, ge=50, le=5000)
    SCADA_STREAM_HEARTBEAT_SECONDS: float = Field(default=15, ge=0.2, le=300)
    SCADA_WS_AUTH_TIMEOUT_SECONDS: float = Field(default=5, ge=0.5, le=60)
    SCADA_SIMULATOR_INTERVAL_MS: int = Field(default=1000, ge=50, le=60000)
    SCADA_SIMULATOR_MAX_PROJECTS: int = Field(default=20, ge=1, le=1000)
    # ── Phase 2A hardening ──
    # Period of the background sweep that raises COMM_LOSS for PLCs that went silent (0 = off).
    SCADA_ALARM_SWEEP_SECONDS: float = Field(default=5, ge=0, le=300)
    # Phase 2B: run-hours write period (s) and the default report time zone (IANA name)
    SCADA_RUN_HOURS_FLUSH_SECONDS: float = Field(default=5, ge=0.5, le=3600)
    SCADA_REPORT_TIMEZONE: str = Field(default="Asia/Kolkata", min_length=1, max_length=64)
    # ── Phase 2A hardening Batch 2 (P1-5): MongoDB retention through TTL indexes (0 = keep forever) ──
    SCADA_HISTORY_RETENTION_DAYS: int = Field(default=90, ge=0, le=36500)          # scada_history, by ts
    SCADA_ALARM_EVENTS_RETENTION_DAYS: int = Field(default=365, ge=0, le=36500)    # scada_alarm_events, by ts
    SCADA_ARCHIVED_ALARMS_RETENTION_DAYS: int = Field(default=365, ge=0, le=36500) # scada_alarms in state CLEARED, by clearedAt

    @field_validator("MONGODB_URI")
    @classmethod
    def _mongo_scheme(cls, v: str) -> str:
        if not v.startswith(("mongodb://", "mongodb+srv://")):
            raise ValueError("MONGODB_URI must start with mongodb:// or mongodb+srv://")
        return v

    @field_validator("MONGODB_DATABASE")
    @classmethod
    def _blank_db_is_none(cls, v: str | None) -> str | None:
        return v.strip() or None if v is not None else None

    @field_validator("SPACEIOT_API_BASE_URL")
    @classmethod
    def _api_url(cls, v: str) -> str:
        v = v.strip().rstrip("/")
        if not v:
            return ""
        parts = urlsplit(v)
        if parts.scheme not in ("http", "https") or not parts.netloc or parts.query or parts.fragment or parts.username:
            raise ValueError("SPACEIOT_API_BASE_URL must be an absolute http(s) origin without credentials, query or fragment")
        return v

    @model_validator(mode="after")
    def _production_rules(self) -> "Settings":
        if self.SCADA_ENV == "production":
            # Phase 3B: never fall back to the local development database in production.
            if "MONGODB_URI" not in self.model_fields_set or not self.MONGODB_URI.strip():
                raise ValueError("MONGODB_URI must be set explicitly in production (the shared SpaceIoT MongoDB)")
            for name in ("SPACEIOT_JWT_SECRET", "SPACEIOT_INTERNAL_SERVICE_TOKEN"):
                reason = weak_secret_reason(getattr(self, name))
                if reason:
                    raise ValueError(f"{name} {reason} in production")
            if self.SPACEIOT_JWT_SECRET == self.SPACEIOT_INTERNAL_SERVICE_TOKEN:
                raise ValueError("SPACEIOT_INTERNAL_SERVICE_TOKEN must differ from SPACEIOT_JWT_SECRET")
            if self.SCADA_INGEST_SERVICE_TOKEN:
                raise ValueError("SCADA_INGEST_SERVICE_TOKEN is a development-only shared credential and is refused in "
                                 "production: create a project-bound gateway token (POST /api/v1/scada/projects/{id}/gateways)")
            if "*" in self.cors_origins:
                raise ValueError("SCADA_CORS_ORIGINS may not contain * in production")
            if not self.SPACEIOT_API_BASE_URL:
                raise ValueError("SPACEIOT_API_BASE_URL must be set in production")
        return self

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.SCADA_CORS_ORIGINS.split(",") if o.strip()]

    @property
    def auth_enabled(self) -> bool:
        return bool(self.SPACEIOT_JWT_SECRET)

    @property
    def ingest_auth_enabled(self) -> bool:
        """The development-only shared gateway credential is usable (never in production)."""
        return self.SCADA_ENV != "production" and len(self.SCADA_INGEST_SERVICE_TOKEN) >= MIN_SECRET_LENGTH

    @property
    def ensure_indexes_at_startup(self) -> bool:
        return self.SCADA_ENV == "production" or self.SCADA_ENSURE_INDEXES

    @property
    def retention_days(self) -> dict[str, int]:
        return {"history": self.SCADA_HISTORY_RETENTION_DAYS, "alarmEvents": self.SCADA_ALARM_EVENTS_RETENTION_DAYS,
                "archivedAlarms": self.SCADA_ARCHIVED_ALARMS_RETENTION_DAYS}

    @property
    def internal_auth_enabled(self) -> bool:
        return len(self.SPACEIOT_INTERNAL_SERVICE_TOKEN) >= MIN_SECRET_LENGTH


def load_settings() -> Settings:
    return Settings()


def config_error_lines(exc: ValidationError) -> list[str]:
    """Settings errors as `FIELD: message` lines WITHOUT the input values.

    pydantic's own text ends each error with input_value=..., which for the production rules is the
    whole settings dict (secrets and the MongoDB URI included): never print or log str(exc).
    """
    lines = []
    for err in exc.errors(include_input=False, include_url=False):
        loc = ".".join(str(p) for p in err.get("loc", ())) or "settings"
        msg = str(err.get("msg", "invalid value")).removeprefix("Value error, ")
        lines.append(f"{loc}: {msg}")
    return lines
