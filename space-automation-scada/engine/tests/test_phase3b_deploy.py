"""Phase 3B: production fail-fast settings and the deployment artifacts (Dockerfiles, Railway, Vercel,
nginx, Compose, env examples). Nothing here builds an image: the artifacts are parsed and checked."""
from __future__ import annotations

import ast
import json
import os
import re
from pathlib import Path

import pytest
import yaml
from pydantic import ValidationError

from scada_engine import __main__ as engine_main
from scada_engine.config import Settings, config_error_lines

ENGINE = Path(__file__).resolve().parents[1]
SCADA = ENGINE.parent
WEB = SCADA / "web"
DEPLOY = SCADA / "deploy"

JWT = "tEst-Only-jwt-3b-9f8e7d6c5b4a3210-QwErTyUiOp"
INTERNAL = "tEst-Only-int-3b-0a1b2c3d4e5f6789-AsDfGhJkLz"
PROD = dict(SCADA_ENV="production", SPACEIOT_JWT_SECRET=JWT, SPACEIOT_INTERNAL_SERVICE_TOKEN=INTERNAL,
            SPACEIOT_API_BASE_URL="https://core.example.invalid",
            MONGODB_URI="mongodb://scada:s3cret-pw@db.example.invalid:27017/iot-space",
            SCADA_CORS_ORIGINS="https://hmi.example.invalid")

ENV_PREFIXES = ("SCADA_", "SPACEIOT_", "MONGODB_")


@pytest.fixture
def clean_env(monkeypatch):
    for key in list(os.environ):
        if key.startswith(ENV_PREFIXES):
            monkeypatch.delenv(key, raising=False)
    return monkeypatch


def _errors(**overrides) -> list[str]:
    with pytest.raises(ValidationError) as exc:
        Settings(**{**PROD, **overrides})
    return config_error_lines(exc.value)


# ── production fail-fast ──

@pytest.mark.parametrize("secret", ["", "short", "x" * 15, "AbCdEfGh12345678"])
def test_production_rejects_missing_or_weak_jwt_secret(secret):
    lines = _errors(SPACEIOT_JWT_SECRET=secret)
    assert any("SPACEIOT_JWT_SECRET" in line for line in lines)


def test_production_requires_explicit_mongodb_uri(clean_env):
    prod = {k: v for k, v in PROD.items() if k != "MONGODB_URI"}
    with pytest.raises(ValidationError) as exc:
        Settings(**prod)
    assert any("MONGODB_URI" in line for line in config_error_lines(exc.value))
    with pytest.raises(ValidationError):
        Settings(**{**PROD, "MONGODB_URI": "   "})


def test_production_mongodb_uri_from_environment_counts_as_explicit(clean_env):
    for k, v in PROD.items():
        clean_env.setenv(k, v)
    assert Settings().MONGODB_URI == PROD["MONGODB_URI"]


@pytest.mark.parametrize("origins", ["*", "https://hmi.example.invalid,*", " * "])
def test_production_rejects_wildcard_cors(origins):
    assert any("CORS" in line for line in _errors(SCADA_CORS_ORIGINS=origins))


def test_valid_production_settings_accepted():
    s = Settings(**PROD)
    assert s.SCADA_ENV == "production"
    assert s.cors_origins == ["https://hmi.example.invalid"]


def test_development_defaults_unchanged(clean_env):
    s = Settings()
    assert s.SCADA_ENV == "development"
    assert s.MONGODB_URI.startswith("mongodb://127.0.0.1")
    assert s.SCADA_SERVICE_HOST == "127.0.0.1" and s.SCADA_SERVICE_PORT == 8001
    # weak or missing secrets and a wildcard are still allowed outside production
    Settings(SCADA_ENV="development", SPACEIOT_JWT_SECRET="short", SCADA_CORS_ORIGINS="*")
    Settings(SCADA_ENV="test")


def test_error_lines_never_contain_secret_values():
    lines = _errors(SPACEIOT_JWT_SECRET="short", SCADA_CORS_ORIGINS="*")
    text = "\n".join(lines)
    assert lines and "input_value" not in text
    for secret in (INTERNAL, PROD["MONGODB_URI"], "s3cret-pw"):
        assert secret not in text


def test_main_exits_2_on_invalid_production_config_without_leaking(clean_env, capsys):
    for k, v in {**PROD, "SPACEIOT_JWT_SECRET": "short", "SCADA_CORS_ORIGINS": "*"}.items():
        clean_env.setenv(k, v)
    clean_env.setattr(engine_main.uvicorn, "run", lambda *a, **k: pytest.fail("must not start"))
    assert engine_main.main() == 2
    out = capsys.readouterr()
    assert "invalid configuration, not starting" in out.err
    assert "SPACEIOT_JWT_SECRET" in out.err
    for secret in (INTERNAL, "s3cret-pw", "short"):
        assert secret not in out.err + out.out


# ── engine artifacts ──

def test_engine_dockerfile():
    text = (ENGINE / "Dockerfile").read_text(encoding="utf-8")
    assert re.search(r"^FROM python:3\.11-slim\b", text, re.M)
    assert re.search(r"^USER scada\b", text, re.M)
    assert "useradd" in text and "EXPOSE ${PORT:-8001}" in text
    assert re.search(r"^HEALTHCHECK .*", text, re.M) and "/health" in text
    assert "SCADA_ENV=production" in text and "SCADA_SERVICE_HOST=0.0.0.0" in text
    assert 'SCADA_SERVICE_PORT=\\"${PORT:-8001}\\"' in text and "python -m scada_engine" in text


def test_engine_dockerignore_keeps_secrets_and_tests_out():
    lines = (ENGINE / ".dockerignore").read_text(encoding="utf-8").split()
    for entry in (".env", ".env.*", ".venv/", "tests/"):
        assert entry in lines


def test_engine_source_is_python_3_11_compatible():
    for path in (ENGINE / "scada_engine").rglob("*.py"):
        ast.parse(path.read_text(encoding="utf-8"), filename=str(path), feature_version=(3, 11))


def test_railway_json():
    cfg = json.loads((ENGINE / "railway.json").read_text(encoding="utf-8"))
    assert cfg["build"]["builder"] == "DOCKERFILE"
    assert cfg["deploy"]["healthcheckPath"] == "/health"
    assert cfg["deploy"]["restartPolicyType"] == "ON_FAILURE"
    assert cfg["deploy"]["restartPolicyMaxRetries"] > 0
    assert cfg["deploy"]["numReplicas"] == 1


# ── web artifacts ──

def test_vercel_json():
    cfg = json.loads((WEB / "vercel.json").read_text(encoding="utf-8"))
    assert {"source": "/(.*)", "destination": "/index.html"} in cfg["rewrites"]
    headers = {h["key"]: h["value"] for block in cfg["headers"] if block["source"] == "/(.*)" for h in block["headers"]}
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["X-Frame-Options"] == "DENY"
    assert headers["Referrer-Policy"] == "strict-origin-when-cross-origin"
    assert "camera=()" in headers["Permissions-Policy"]
    csp = headers["Content-Security-Policy"]
    assert "connect-src 'self' https: wss:" in csp and "frame-ancestors 'none'" in csp
    assert "unsafe-inline" not in csp and "unsafe-eval" not in csp


def test_web_dockerfile_and_nginx():
    docker = (WEB / "Dockerfile").read_text(encoding="utf-8")
    assert re.search(r"^FROM node:22-alpine AS build", docker, re.M)
    assert re.search(r"^FROM nginx:alpine", docker, re.M)
    assert re.search(r"^USER nginx\b", docker, re.M) and "HEALTHCHECK" in docker
    assert "ARG VITE_SCADA_ENGINE_URL" in docker and "ARG VITE_SPACEIOT_CORE_URL" in docker
    conf = (WEB / "nginx.conf").read_text(encoding="utf-8")
    assert conf.count("{") == conf.count("}")
    assert "listen 8080;" in conf and "pid /tmp/nginx.pid;" in conf
    assert "try_files $uri $uri/ /index.html;" in conf
    assert "gzip on;" in conf and "expires max;" in conf and "expires -1;" in conf
    for header in ("X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Permissions-Policy",
                   "Content-Security-Policy"):
        assert f"add_header {header}" in conf
    assert "Upgrade $http_upgrade" in conf  # WebSocket stream through the proxy


def test_web_env_example_names():
    text = (WEB / ".env.production.example").read_text(encoding="utf-8")
    names = set(re.findall(r"^([A-Z_]+)=", text, re.M))
    assert names == {"VITE_SCADA_ENGINE_URL", "VITE_SPACEIOT_CORE_URL"}
    config_ts = (WEB / "src" / "lib" / "config.ts").read_text(encoding="utf-8")
    for name in names:
        assert name in config_ts


# ── deploy/ ──

def test_compose_file():
    compose = yaml.safe_load((DEPLOY / "docker-compose.prod.yml").read_text(encoding="utf-8"))
    svc = compose["services"]
    engine, web, mongo = svc["scada-engine"], svc["scada-web"], svc["mongodb"]
    assert engine["build"]["context"] == "../engine" and engine["restart"] == "unless-stopped"
    assert engine["env_file"] == ".env.prod" and "healthcheck" in engine
    assert web["build"]["context"] == "../web" and web["restart"] == "unless-stopped"
    assert "scada-engine" in web["depends_on"]
    assert mongo["profiles"] == ["local-db"]
    assert "scada-mongo-data" in compose["volumes"]
    assert any(v.startswith("scada-mongo-data:") for v in mongo["volumes"])
    assert "profiles" not in engine and "profiles" not in web


def test_env_prod_example_matches_engine_settings():
    text = (DEPLOY / ".env.prod.example").read_text(encoding="utf-8")
    names = set(re.findall(r"^([A-Z_]+)=", text, re.M))
    compose_only = {"SCADA_HMI_ORIGIN", "SPACEIOT_CORE_PUBLIC_URL", "SCADA_WEB_PUBLISH", "SCADA_ENGINE_PUBLISH"}
    assert names - compose_only <= set(Settings.model_fields)
    assert {"MONGODB_URI", "SPACEIOT_JWT_SECRET", "SPACEIOT_INTERNAL_SERVICE_TOKEN", "SCADA_CORS_ORIGINS"} <= names
    assert re.search(r"^SCADA_ENV=production$", text, re.M)


def test_runbook_covers_both_options_and_checklist():
    text = (DEPLOY / "DEPLOYMENT_RUNBOOK.md").read_text(encoding="utf-8")
    for needle in ("Option A", "Option B", "Railway", "Vercel", "docker-compose.prod.yml", "sgw_", "TLS",
                   "Read-only Modbus", "TTL", "Backup and restore", "VIDC"):
        assert needle in text, needle


# ── no secrets in any deployment artifact ──

ARTIFACTS = [ENGINE / "Dockerfile", ENGINE / ".dockerignore", ENGINE / "railway.json", ENGINE / ".env.example",
             WEB / "Dockerfile", WEB / "nginx.conf", WEB / "vercel.json", WEB / ".dockerignore",
             WEB / ".env.production.example", DEPLOY / "docker-compose.prod.yml", DEPLOY / ".env.prod.example",
             DEPLOY / "DEPLOYMENT_RUNBOOK.md"]
SECRET_KEYS = re.compile(r"^[ \t]*(SPACEIOT_JWT_SECRET|SPACEIOT_INTERNAL_SERVICE_TOKEN|SCADA_INGEST_SERVICE_TOKEN|"
                         r"SCADA_GATEWAY_TOKEN|JWT_SECRET)[ \t]*[=:][ \t]*(\S*)", re.M)


@pytest.mark.parametrize("path", ARTIFACTS, ids=lambda p: f"{p.parent.name}/{p.name}")
def test_artifact_has_no_hardcoded_secrets(path):
    text = path.read_text(encoding="utf-8")
    for _key, value in SECRET_KEYS.findall(text):
        assert value == "" or value.startswith("<"), f"{path.name}: {_key} has a value"
    # credentials embedded in a MongoDB URI, JWTs, real gateway tokens, private keys
    assert not re.search(r"mongodb(\+srv)?://[^\s/:@]+:[^\s/@<]+@", text)
    assert not re.search(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.", text)
    assert not re.search(r"sgw_[A-Za-z0-9_-]{16,}", text)
    assert "PRIVATE KEY" not in text
