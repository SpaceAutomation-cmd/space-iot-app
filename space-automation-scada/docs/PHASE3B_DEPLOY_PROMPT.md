# Phase 3B — SCADA Production Deployment Packaging (`space-automation-scada/`)

## Strict Rules
1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create, modify, or delete any file in `backend/`, `frontend/`, `firmware/`, or root docs.
2. **Branding & Hygiene:** Brand strictly as **SpaceIoT / Space Automation SCADA**. Keep `test_repo_hygiene.py` and `test_core_parity.py` 100% passing.
3. **Zero New Heavy/Vulnerable Deps:** Keep `web` `npm audit --omit=dev --audit-level=high` at **0 vulnerabilities** and avoid adding unnecessary Python or npm dependencies.
4. **Read-Only PLC Safety:** Keep the Modbus TCP gateway strictly read-only (FC 01–04 only). Never add PLC write paths.
5. **No Secrets Committed:** Only commit `.example` / `.template` env files; never hardcode credentials, JWT secrets, or real MongoDB URIs.
6. **Do NOT commit or push yet.**

## Inspect First
Before editing, inspect:
- `space-automation-scada/engine/scada_engine/config.py`, `main.py`, `api.py`, `pyproject.toml` / `requirements.txt`
- `space-automation-scada/desktop/scada_gateway/` CLI entry point, config, logging, `pyproject.toml` / `requirements.txt`
- `space-automation-scada/web/package.json`, `vite.config.ts`, `src/lib/api.ts` (exact `VITE_*` env var names)
- Existing tests across `engine/`, `desktop/`, and `web/`.

Use the actual health endpoint paths, module entrypoints, and `VITE_*` env var names found in the codebase.

## Deliverables

### 1. Site PC Windows Auto-Restart Service & Gateway Operations (`desktop/`)
- **Rotating File Logging (`desktop/scada_gateway/`):**
  - Add optional rotating log file support using Python stdlib `logging.handlers.RotatingFileHandler`:
    - `SCADA_GATEWAY_LOG_FILE` (optional path; when set, creates parent directory if needed and writes structured logs to both stdout and rotating file)
    - `SCADA_GATEWAY_LOG_MAX_MB` (default `10`, min `1`, max `100`)
    - `SCADA_GATEWAY_LOG_BACKUPS` (default `5`, min `1`, max `30`)
- **Pre-Flight Config Check (`--check-config`):**
  - Add `--check-config` flag to the `scada_gateway` CLI entrypoint:
    - Validates required env vars (`SCADA_ENGINE_URL`, project-bound gateway token, project ID, poll intervals, address map syntax, log settings).
    - Optionally verifies Engine health endpoint reachability (with clean timeout and clear pass/fail output; never leaks the gateway token in stdout/logs).
    - Exits `0` on valid config, non-zero with actionable error message on invalid config.
- **Windows Site PC Packaging (`desktop/deploy/windows/`):**
  - `gateway.env.template`: Clean, well-commented production config template for a site Windows PC.
  - `run-gateway.ps1`: Wrapper script that loads `gateway.env` (without echoing secrets), activates `.venv`, and runs `python -m scada_gateway`.
  - `install-gateway-service.ps1`: Idempotent PowerShell installer supporting:
    - Default mode (`-Mode ScheduledTask`): Registers a Windows Scheduled Task (`SpaceAutomationScadaGateway`) running at startup (`AtStartup`) with automatic restart-on-failure (`RestartCount 999`, `RestartInterval 1 min`, no execution time limit) — zero third-party binaries needed.
    - Optional NSSM mode (`-Mode NSSM`): Installs as a native Windows Service if `nssm.exe` is available on PATH or via `-NssmPath`.
    - Validates `gateway.env` using `--check-config` before installing (unless `-SkipCheck` is passed).
  - `uninstall-gateway-service.ps1`: Cleanly stops and removes the Scheduled Task or NSSM service without deleting logs/config unless `-Purge` is specified.
  - `gateway-status.ps1`: Displays service/task status, PID/uptime if running, Engine `/health` check result, and last 30 lines of the rotating log file.
  - `README.md`: Step-by-step Windows 10/11 / Server site PC deployment guide (Python venv setup, static PLC Ethernet NIC, firewall rules, gateway token setup, troubleshooting).

### 2. SCADA Engine Cloud & Container Packaging (`engine/`)
- **Production Startup Guard (`engine/scada_engine/config.py` / `main.py`):**
  - Add `SCADA_ENV` (`development` default | `production`).
  - When `SCADA_ENV=production`:
    - Fail fast on startup if `SPACEIOT_JWT_SECRET` is empty/weak (< 16 chars) or `MONGODB_URI` is missing.
    - Fail fast if `SCADA_CORS_ORIGINS` contains `*` (wildcard).
    - Keep `development` / test behavior 100% backward-compatible so no existing test breaks.
  - Update `engine/.env.example` with `SCADA_ENV`.
- **Container & Railway Config (`engine/`):**
  - `engine/Dockerfile`: Lean Python 3.11-slim image, non-root user (`scada`), installs production dependencies cleanly, exposes `${PORT:-8001}`, includes `HEALTHCHECK` against the actual engine health endpoint, runs `uvicorn` honoring `PORT` env var (Railway sets `PORT` dynamically).
  - `engine/.dockerignore`: Excludes `.venv`, `__pycache__`, `tests/`, `.env`, `.pytest_cache`, etc.
  - `engine/railway.json`: Configures Dockerfile build, healthcheck path, and `restartPolicyType: "ON_FAILURE"` with `restartPolicyMaxRetries`.

### 3. SCADA Web HMI Cloud & On-Prem Packaging (`web/`)
- `web/.env.production.example`: Documents exact `VITE_*` variables used by `web/src/` for pointing to the deployed SCADA Engine HTTPS/WSS URL.
- `web/vercel.json`: SPA rewrite (`/(.*) -> /index.html`) + strict security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, and clean `Content-Security-Policy` allowing `connect-src 'self' https: wss:`).
- `web/Dockerfile` + `web/nginx.conf` + `web/.dockerignore`: Multi-stage Node 22 build → non-root `nginx:alpine` static server with SPA fallback, gzip, cache headers for hashed assets, no-cache for `index.html`, and security headers.

### 4. On-Premise Docker Compose & Production Runbook (`deploy/`)
- `deploy/docker-compose.prod.yml`:
  - `scada-engine` service (built from `../engine`, restart `unless-stopped`, healthcheck, env from `.env.prod`).
  - `scada-web` service (built from `../web`, restart `unless-stopped`, depends on `scada-engine`).
  - Optional `mongodb` service under `profiles: ["local-db"]` with persistent named volume for offline/air-gapped plant servers.
- `deploy/.env.prod.example`: Complete template with clear comments and no real secrets.
- `deploy/DEPLOYMENT_RUNBOOK.md`: Clear, operator-friendly runbook covering:
  - **Option A — Cloud Deployment:** Railway (`engine/`) + Vercel (`web/`) + Site Windows PC (`desktop/deploy/windows/`).
  - **Option B — On-Premise Plant Server:** Docker Compose (`deploy/docker-compose.prod.yml`) + Site Windows PC Gateway.
  - **Security & Commissioning Checklist:** Project-bound gateway tokens, TLS/HTTPS, read-only Modbus TCP verification, MongoDB TTL retention, backup/restore, and VIDC / Pump House commissioning verification.

## Verification & Tests
1. **Engine (`space-automation-scada/engine/`):**
   - Add `tests/test_phase3b_deploy.py` covering:
     - `SCADA_ENV=production` rejects missing/short `SPACEIOT_JWT_SECRET`, missing `MONGODB_URI`, and wildcard `*` CORS.
     - `SCADA_ENV=production` accepts valid production settings; `development` keeps existing defaults.
     - Deployment artifacts (`Dockerfile`, `railway.json`, `docker-compose.prod.yml`) exist and parse cleanly (valid JSON / required directives, no hardcoded secrets).
   - Run full `pytest` suite (including `test_repo_hygiene.py` and `test_core_parity.py`).
2. **Desktop (`space-automation-scada/desktop/`):**
   - Add `tests/test_phase3b_deploy.py` covering:
     - Rotating file logger creation and rotation parameters.
     - `--check-config` passes on valid config, fails cleanly on missing required fields, and never prints the gateway token in output.
     - Windows deployment scripts (`install-gateway-service.ps1`, `uninstall-gateway-service.ps1`, `gateway-status.ps1`, `run-gateway.ps1`, `gateway.env.template`) exist and pass PowerShell parser check if `pwsh`/`powershell` is available.
   - Run full `pytest` suite.
3. **Web (`space-automation-scada/web/`):**
   - Verify `vercel.json` is valid JSON with security headers and SPA rewrites.
   - Run `npx tsc --noEmit`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high`.
4. Run `git status --short` and confirm **ZERO files outside `space-automation-scada/`** changed.
5. Report exact files created/modified and all test results. Do NOT commit or push yet.
