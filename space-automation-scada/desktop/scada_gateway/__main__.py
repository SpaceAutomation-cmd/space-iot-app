"""python -m scada_gateway: run the SpaceIoT local Modbus TCP PLC gateway (read-only).

Configuration comes from the environment / .env (see .env.example). The token is accepted only via
SCADA_GATEWAY_TOKEN, never as an argument.

    python -m scada_gateway --check-config [--env-file gateway.env] [--no-engine-check]
        pre-flight check of the configuration (exit 0 = OK); never prints the token.
Logs go to stdout and, with SCADA_GATEWAY_LOG_FILE, to a rotating file (logsetup.py).
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
import sys

from .config import GatewaySettings, load_dotenv_file
from .gateway import Gateway
from .logsetup import configure_logging, log_settings_from_env

log = logging.getLogger("scada_gateway")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python -m scada_gateway", description="SpaceIoT local Modbus TCP PLC gateway (read-only)")
    p.add_argument("--engine-url", help="SCADA Engine origin (SCADA_ENGINE_URL)")
    p.add_argument("--project-id", help="SCADA project id (SCADA_PROJECT_ID)")
    p.add_argument("--interval-ms", type=int, help="poll interval (SCADA_POLL_INTERVAL_MS, default 1000)")
    p.add_argument("--config", help="local JSON profile used as fallback (SCADA_GATEWAY_CONFIG)")
    p.add_argument("--offline", action="store_true", help="use --config only; never fetch the profile from the engine")
    p.add_argument("--save-config", help="write the profile fetched from the engine to this JSON file")
    p.add_argument("--plc-map", help="override PLC addresses, e.g. 192.168.10.10:502=127.0.0.1:5020 (SCADA_PLC_ADDRESS_MAP)")
    p.add_argument("--once", action="store_true", help="poll and push one cycle, then exit")
    p.add_argument("--env-file", default=".env", help="optional env file (default .env)")
    p.add_argument("--log-level", default="INFO")
    p.add_argument("--check-config", action="store_true",
                   help="check the configuration (and, unless --no-engine-check, the engine) and exit: 0 = OK")
    p.add_argument("--no-engine-check", action="store_true", help="with --check-config: do not contact the engine")
    p.add_argument("--check-timeout", type=float, default=5.0, help="with --check-config: engine timeout in seconds (default 5)")
    return p.parse_args(argv)


# CLI flags that stand for an environment variable (the token never does).
_FLAG_ENV = {"engine_url": "SCADA_ENGINE_URL", "project_id": "SCADA_PROJECT_ID", "interval_ms": "SCADA_POLL_INTERVAL_MS",
             "config": "SCADA_GATEWAY_CONFIG", "plc_map": "SCADA_PLC_ADDRESS_MAP"}


def check_config(args: argparse.Namespace) -> int:
    from .preflight import report, run_checks
    load_dotenv_file(args.env_file)
    env = dict(os.environ)
    for attr, name in _FLAG_ENV.items():
        value = getattr(args, attr)
        if value:
            env[name] = str(value)

    def overrides(s: GatewaySettings) -> None:
        if args.offline:
            s.offline = True

    timeout = min(max(args.check_timeout, 0.5), 60.0)
    checks = run_checks(env, engine_check=not args.no_engine_check, timeout_s=timeout, overrides=overrides)
    text, code = report(checks, token=env.get("SCADA_GATEWAY_TOKEN", "").strip())
    print(text)
    return code


def settings_from(args: argparse.Namespace) -> GatewaySettings:
    load_dotenv_file(args.env_file)
    s = GatewaySettings.from_env()
    if args.engine_url:
        s.engine_url = args.engine_url.rstrip("/")
    if args.project_id:
        s.project_id = args.project_id
    if args.interval_ms:
        s.poll_interval_ms = args.interval_ms
    if args.config:
        s.config_path = args.config
    if args.offline:
        s.offline = True
    if args.save_config:
        s.save_config_path = args.save_config
    if args.plc_map:
        s.plc_address_map = args.plc_map
    s.validate()
    return s


async def amain(s: GatewaySettings, once: bool) -> int:
    gw = Gateway(s)
    try:
        await gw.load_profile()
    except Exception as e:   # engine down at start-up: keep retrying inside run()
        log.warning("initial profile load failed: %s", e)
    try:
        stats = await gw.run(max_cycles=1 if once else None)
    except Exception as e:   # pragma: no cover - run() contains its errors; last line of defence
        log.critical("gateway stopped by an unexpected error %s: %s", type(e).__name__, str(e)[:200])
        return 1
    finally:
        await gw.aclose()
    log.info("stopped: %d cycle(s), %d batch(es) pushed, %d push failure(s)", stats.cycles, stats.batches_pushed, stats.push_failures)
    return 0 if stats.push_failures == 0 or not once else 1


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.check_config:
        return check_config(args)
    try:
        s = settings_from(args)
        log_settings = log_settings_from_env()
    except ValueError as e:
        print(f"configuration error: {e}", file=sys.stderr)
        return 2
    try:
        log_file = configure_logging(args.log_level, log_settings, secrets=[s.token])
    except OSError as e:
        print(f"configuration error: cannot open SCADA_GATEWAY_LOG_FILE ({type(e).__name__}: {e.strerror or e})", file=sys.stderr)
        return 2
    if log_file is not None:
        log.info("logging to %s (rotates at %d MB, keeps %d files)", log_file.baseFilename, log_settings.max_mb, log_settings.backups)
    log.info("SpaceIoT SCADA gateway %s -> %s project %s (read-only Modbus TCP, every %d ms)",
             s.gateway_id, s.engine_url, s.project_id or "(local config)", s.poll_interval_ms)
    if not s.uses_gateway_token:
        log.warning("SCADA_GATEWAY_TOKEN is not a project-bound gateway token (sgw_...): only a development engine "
                    "accepts the shared SCADA_INGEST_SERVICE_TOKEN; production engines refuse it")
    try:
        return asyncio.run(amain(s, args.once))
    except KeyboardInterrupt:
        log.info("Ctrl+C: gateway stopped cleanly")
        return 0


if __name__ == "__main__":
    sys.exit(main())
