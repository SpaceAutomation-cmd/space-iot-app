"""FastAPI application factory.

Run locally (binds 127.0.0.1 by default; never expose it, or MongoDB, to the internet directly):
    python -m scada_engine
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from pymongo import MongoClient

from . import __version__
from .api import api, health
from .api_plc import plc
from .config import Settings, load_settings
from .db import OwnedDatabase, database_name
from .health import HealthMonitor
from .live_runtime import LiveRuntime
from .simulator import SimulatorManager

log = logging.getLogger("scada_engine")


def create_app(settings: Settings | None = None, db: OwnedDatabase | None = None) -> FastAPI:
    settings = settings or load_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        client = None
        if app.state.db is None:
            # Lazy connect: the service starts (and reports MongoDB "unavailable") even if MongoDB is down.
            client = MongoClient(settings.MONGODB_URI, serverSelectionTimeoutMS=settings.SCADA_HEALTH_TIMEOUT_MS,
                                 tz_aware=True, appname="space-automation-scada-engine")
            app.state.db = OwnedDatabase(client[database_name(settings.MONGODB_URI, settings.MONGODB_DATABASE)])
        if settings.SCADA_ENSURE_INDEXES:
            app.state.db.ensure_indexes()
        if not settings.auth_enabled:
            log.warning("SPACEIOT_JWT_SECRET is not set: every authenticated /api/v1/scada call will answer 503")
        yield
        await app.state.simulator.stop_all()
        if client is not None:
            client.close()

    is_prod = settings.SCADA_ENV == "production"
    app = FastAPI(title="Space Automation SCADA Engine", version=__version__, lifespan=lifespan,
                  docs_url=None if is_prod else "/docs", redoc_url=None, openapi_url=None if is_prod else "/openapi.json")
    app.state.settings = settings
    app.state.db = db
    app.state.health = HealthMonitor(settings, lambda: app.state.db)
    app.state.live = LiveRuntime(settings, lambda: app.state.db)
    app.state.simulator = SimulatorManager(app.state.live)

    if settings.cors_origins:
        app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins, allow_credentials=False,
                           allow_methods=["GET", "POST", "PUT", "DELETE"], allow_headers=["Authorization", "Content-Type"])

    @app.middleware("http")
    async def security_headers(request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    app.include_router(health)
    app.include_router(api)
    app.include_router(plc)
    return app
