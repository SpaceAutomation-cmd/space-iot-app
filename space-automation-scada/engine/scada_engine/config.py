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
"""
from __future__ import annotations

from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field, field_validator, model_validator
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
    # Create the engine's indexes at startup (creates scada_* collections only; never drops).
    SCADA_ENSURE_INDEXES: bool = False
    SCADA_SERVICE_HOST: str = "127.0.0.1"
    SCADA_SERVICE_PORT: int = Field(default=8001, ge=1, le=65535)
    # Timeout of each dependency check in the health endpoints.
    SCADA_HEALTH_TIMEOUT_MS: int = Field(default=2000, ge=100, le=10000)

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
            for name in ("SPACEIOT_JWT_SECRET", "SPACEIOT_INTERNAL_SERVICE_TOKEN"):
                reason = weak_secret_reason(getattr(self, name))
                if reason:
                    raise ValueError(f"{name} {reason} in production")
            if self.SPACEIOT_JWT_SECRET == self.SPACEIOT_INTERNAL_SERVICE_TOKEN:
                raise ValueError("SPACEIOT_INTERNAL_SERVICE_TOKEN must differ from SPACEIOT_JWT_SECRET")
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
    def internal_auth_enabled(self) -> bool:
        return len(self.SPACEIOT_INTERNAL_SERVICE_TOKEN) >= MIN_SECRET_LENGTH


def load_settings() -> Settings:
    return Settings()
