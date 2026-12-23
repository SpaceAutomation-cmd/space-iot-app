"""FastAPI application factory.

Run locally (binds 127.0.0.1 by default; never expose it, or MongoDB, to the internet directly):
    python -m scada_engine
"""
from __future__ import annotations

import asyncio
import logging
import math
from contextlib import asynccontextmanager, suppress
from typing import Any

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pymongo import MongoClient

from . import __version__
from .api import api, health
from .alarms import AlarmEngine, MongoAlarmRepository
from .api_alarms import alarms
from .api_gateways import gateways
from .api_members import members
from .api_plc import plc
from .api_reports import reports
from .api_vidc import vidc
from .config import Settings, load_settings
from .db import OwnedDatabase, database_name
from .gateways import GatewayCredentials, MongoGatewayStore
from .health import HealthMonitor
from .live_runtime import LiveRuntime
from .run_hours import RunHoursTracker
from .simulator import SimulatorManager
from .sweeper import StaleSweeper

log = logging.getLogger("scada_engine")
_JS_SAFE_INT = 2 ** 53


def json_safe(value: Any) -> Any:
    """Make a value strict-JSON serialisable: NaN / Infinity / oversized integers become strings."""
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > _JS_SAFE_INT:
        return str(value)[:40]
    if isinstance(value, dict):
        return {k: json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    return value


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
        if settings.ensure_indexes_at_startup:
            # Production always (Batch 2, P1-5): without its indexes (unique keys, TTL retention) the engine
            # must not run, so a failure stops the start-up here.
            try:
                await asyncio.to_thread(app.state.db.ensure_indexes, settings.retention_days)
            except Exception as e:
                log.critical("MongoDB indexes could not be created (%s): the engine will not start", type(e).__name__)
                if client is not None:
                    client.close()
                raise RuntimeError("MongoDB index creation failed at start-up") from e
        alarm_engine = app.state.alarms
        await asyncio.to_thread(alarm_engine.seed_sequence)   # P2-7 (retried by the writer if MongoDB is down)
        writer = asyncio.get_running_loop().create_task(alarm_engine.outbox.run(before_flush=alarm_engine.seed_sequence),
                                                        name="scada-alarm-outbox")
        if not settings.auth_enabled:
            log.warning("SPACEIOT_JWT_SECRET is not set: every authenticated /api/v1/scada call will answer 503")
        if settings.ingest_auth_enabled:
            log.warning("SCADA_INGEST_SERVICE_TOKEN (shared, development only) is accepted for EVERY project: "
                        "use project-bound gateway tokens outside development")
        run_hours = app.state.run_hours
        try:   # restore isRunning so a pump still running after a restart is not counted as a new start
            await asyncio.to_thread(run_hours.load)
        except Exception as e:   # retried by the background task
            log.warning("run-hours state not loaded at start-up (%s); retrying in the background", type(e).__name__)
        run_hours_task = asyncio.get_running_loop().create_task(run_hours.run(settings.SCADA_RUN_HOURS_FLUSH_SECONDS),
                                                                name="scada-run-hours")
        sweep = None
        if settings.SCADA_ALARM_SWEEP_SECONDS > 0:
            sweep = asyncio.get_running_loop().create_task(app.state.sweeper.run(settings.SCADA_ALARM_SWEEP_SECONDS),
                                                           name="scada-alarm-sweep")
        yield
        if sweep is not None:
            sweep.cancel()
            with suppress(asyncio.CancelledError):
                await sweep
        await app.state.simulator.stop_all()
        run_hours_task.cancel()
        with suppress(asyncio.CancelledError):
            await run_hours_task
        if run_hours.pending():   # last attempt to store run-hours increments
            with suppress(Exception):
                await asyncio.to_thread(run_hours.flush)
        writer.cancel()
        with suppress(asyncio.CancelledError):
            await writer
        if alarm_engine.outbox.pending():   # last attempt to store queued alarm writes
            await asyncio.to_thread(alarm_engine.outbox.flush, force=True)
            if alarm_engine.outbox.pending():
                log.error("%d alarm write(s) could not be stored before shutdown", alarm_engine.outbox.pending())
        if client is not None:
            client.close()

    is_prod = settings.SCADA_ENV == "production"
    app = FastAPI(title="Space Automation SCADA Engine", version=__version__, lifespan=lifespan,
                  docs_url=None if is_prod else "/docs", redoc_url=None, openapi_url=None if is_prod else "/openapi.json")
    app.state.settings = settings
    app.state.db = db
    app.state.health = HealthMonitor(settings, lambda: app.state.db, extras=lambda: {
        "alarmWriteFailures": app.state.alarms.write_failures, "alarmOutboxPending": app.state.alarms.outbox.pending()})
    app.state.live = LiveRuntime(settings, lambda: app.state.db)
    app.state.simulator = SimulatorManager(app.state.live)
    app.state.alarms = AlarmEngine(MongoAlarmRepository(lambda: app.state.db), clock=lambda: app.state.live.clock())
    app.state.live.listeners.append(app.state.alarms.evaluate)
    app.state.run_hours = RunHoursTracker(settings, lambda: app.state.db, app.state.live.config, clock=lambda: app.state.live.clock())
    app.state.live.listeners.append(app.state.run_hours.observe)
    app.state.sweeper = StaleSweeper(app.state.live, app.state.alarms)
    app.state.gateways = GatewayCredentials(MongoGatewayStore(lambda: app.state.db), clock=lambda: app.state.live.clock())

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        # Same shape as FastAPI's default, but a rejected NaN / Infinity / huge number is echoed as a
        # string: the default handler would fail to serialise it and answer 500 instead of 422.
        return JSONResponse(status_code=422, content={"detail": json_safe(jsonable_encoder(exc.errors()))})

    if settings.cors_origins:
        app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins, allow_credentials=False,
                           allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"], allow_headers=["Authorization", "Content-Type"])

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
    app.include_router(alarms)
    app.include_router(gateways)
    app.include_router(members)
    app.include_router(reports)
    app.include_router(vidc)
    return app
