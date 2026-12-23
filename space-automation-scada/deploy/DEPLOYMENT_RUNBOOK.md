# Space Automation SCADA: Deployment Runbook (Phase 3B)

How to put the SpaceIoT SCADA Engine, the web HMI and the site gateway PC into production, and how to
commission a site. Two topologies are supported:

| | Engine | Web HMI | Site gateway PC |
|---|---|---|---|
| **Option A: cloud** | Railway (`engine/Dockerfile`, `engine/railway.json`) | Vercel (`web/vercel.json`) | Windows PC at the plant (`desktop/deploy/windows/`) |
| **Option B: on-premise** | Docker Compose on a plant server (`deploy/docker-compose.prod.yml`) | Same Compose stack (`web/Dockerfile`, nginx) | Windows PC at the plant (`desktop/deploy/windows/`) |

In both options the gateway only **reads** the PLCs (Modbus TCP FC 01–04) and pushes values to the engine
over HTTP(S). No component writes to a PLC.

```
 PLCs ──Modbus TCP 502 (read only)──> Site gateway PC ──HTTPS /api/v1/scada/.../ingest──> SCADA Engine ──> MongoDB
                                                                                           ^
 Operator browser ──HTTPS──> Web HMI (static) ──REST + WSS /api/v1/scada/...────────────────┘
                     └──HTTPS /api/auth/login──> SpaceIoT Core (sign-in, optional)
```

---

## Before you start (both options)

1. **SpaceIoT Core** is deployed and reachable. Note its `JWT_SECRET`: the engine verifies Core's
   access tokens with the same secret (`SPACEIOT_JWT_SECRET`).
2. **MongoDB**: the engine uses the shared SpaceIoT database (same `MONGODB_URI` as Core). It only
   creates and writes `scada_*` collections and their indexes.
3. **Secrets**: generate fresh values; never reuse examples, never commit them.
   ```powershell
   # 48 random URL-safe characters (run twice: internal token, and only if Core has none yet, a JWT secret)
   python -c "import secrets; print(secrets.token_urlsafe(36))"
   ```
4. **Production start-up rules** (`SCADA_ENV=production`, the Docker image default). The engine refuses
   to start (exit 2, a list of the problems on stderr, no secret values printed) unless:
   - `MONGODB_URI` is set explicitly;
   - `SPACEIOT_JWT_SECRET` and `SPACEIOT_INTERNAL_SERVICE_TOKEN` are strong (32+ random characters, not
     placeholders) and different from each other;
   - `SPACEIOT_API_BASE_URL` is set;
   - `SCADA_CORS_ORIGINS` has no `*`;
   - `SCADA_INGEST_SERVICE_TOKEN` (the shared development credential) is empty.

---

## Option A: Railway engine + Vercel web + Windows site PC

### A1. Engine on Railway
1. New Railway service from this repository. **Root directory: `space-automation-scada/engine`**.
   Railway picks up `railway.json`: Dockerfile build, health check `GET /health`, restart on failure
   (10 retries), one replica (the live tag cache is in-process; do not scale out).
2. Variables (Railway → Variables), names as in `engine/.env.example`:
   ```
   SCADA_ENV=production
   MONGODB_URI=<shared SpaceIoT MongoDB URI>
   SPACEIOT_API_BASE_URL=https://<core-api-domain>
   SPACEIOT_JWT_SECRET=<same as Core JWT_SECRET>
   SPACEIOT_INTERNAL_SERVICE_TOKEN=<new 32+ char secret>
   SCADA_CORS_ORIGINS=https://<hmi-domain>
   ```
   `PORT` is injected by Railway; the image binds `0.0.0.0:$PORT`.
3. Add a custom domain (e.g. `scada-engine.<your-domain>`); Railway terminates TLS.
4. Check: `curl https://scada-engine.<your-domain>/health` returns `200` and `"status":"ok"`.
   `503` means a dependency (MongoDB) is down: see the JSON body.

### A2. Web HMI on Vercel
1. New Vercel project from this repository. **Root directory: `space-automation-scada/web`**.
   `vercel.json` sets the build (`npm run build` → `dist`), the SPA rewrite, caching and the security
   headers (CSP `connect-src 'self' https: wss:`, `X-Frame-Options: DENY`, ...).
2. Environment variables (Production and Preview), from `web/.env.production.example`:
   ```
   VITE_SCADA_ENGINE_URL=https://scada-engine.<your-domain>
   VITE_SPACEIOT_CORE_URL=https://<core-api-domain>     # empty = paste-token mode
   ```
   These are compiled into the public bundle: origins only. Redeploy after changing them.
3. Add the HMI domain to the engine's `SCADA_CORS_ORIGINS` (A1 step 2) and to Core's allowed origins.
4. Check: open the HMI, sign in, open a project, see live values (stream status "live").

### A3. Site gateway PC
Follow `desktop/deploy/windows/README.md`. In short:
1. Install Python 3.11+, copy `space-automation-scada/desktop`, create `.venv`, `pip install .`.
2. An engineer creates a **project-bound** gateway token (`sgw_...`) for this PC:
   `POST /api/v1/scada/projects/{projectId}/gateways`. It is shown once.
3. `copy gateway.env.template gateway.env`, fill `SCADA_ENGINE_URL=https://scada-engine.<your-domain>`,
   `SCADA_PROJECT_ID`, `SCADA_GATEWAY_TOKEN`.
4. `.\run-gateway.ps1 -CheckConfig` → `RESULT: OK`.
5. As Administrator: `.\install-gateway-service.ps1` (Scheduled Task, starts at boot, restarts on
   failure) or `.\install-gateway-service.ps1 -Mode NSSM -NssmPath C:\Tools\nssm.exe`.
6. `.\gateway-status.ps1`: task running, engine reachable, log lines show successful polls.

---

## Option B: on-premise Docker Compose + Windows site PC

### B1. Plant server
Linux (or Windows with Docker Desktop / WSL2) with Docker Engine 24+ and Compose v2.20+.
```bash
cd space-automation-scada/deploy
cp .env.prod.example .env.prod
chmod 600 .env.prod
# edit .env.prod: SCADA_HMI_ORIGIN, MONGODB_URI, SPACEIOT_API_BASE_URL, the two secrets, SCADA_CORS_ORIGINS
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build
# MongoDB on this server too (MONGODB_URI=mongodb://mongodb:27017/iot-space):
docker compose --env-file .env.prod -f docker-compose.prod.yml --profile local-db up -d --build
```
- `scada-web` (nginx, port 8080) serves the HMI and proxies `/api/v1/scada/` (REST and the WebSocket
  stream), `/health` and `/ready` to `scada-engine`. Browsers and gateway PCs only need
  `http(s)://<server>:8080`; the engine port stays bound to `127.0.0.1` unless `SCADA_ENGINE_PUBLISH`
  says otherwise.
- `SCADA_HMI_ORIGIN` is built into the HMI as the engine URL. **It must also be listed in
  `SCADA_CORS_ORIGINS`**: the engine checks the WebSocket `Origin` header even behind the proxy, and
  refuses the stream (`ORIGIN_FORBIDDEN`) otherwise. Changing `SCADA_HMI_ORIGIN` needs `--build`.
- Both services restart `unless-stopped`; health checks: engine `/health`, web `/healthz`.
- TLS: put a reverse proxy with a certificate (Caddy, IIS ARR, the plant firewall) in front of port 8080
  and use `https://...` for `SCADA_HMI_ORIGIN`. Add HSTS there.

Check:
```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml ps        # both "healthy"
curl -s http://127.0.0.1:8080/healthz                                    # ok
curl -s http://127.0.0.1:8080/health                                     # engine health JSON
docker compose --env-file .env.prod -f docker-compose.prod.yml logs --tail 50 scada-engine
```
Update: `git pull`, then the same `up -d --build`. Rollback: check out the previous commit and rebuild.

### B2. Site gateway PC
As A3, with `SCADA_ENGINE_URL=http(s)://<server>:8080` (through the HMI proxy). If the engine port is
published on the LAN instead (`SCADA_ENGINE_PUBLISH=0.0.0.0:8001`), `http://<server>:8001` works too.
Plain `http` to a non-local host is reported as a warning by `--check-config`: use TLS where the
network between the gateway and the server is not fully trusted.

---

## Security checklist

- [ ] **Project-bound gateway tokens only.** One `sgw_` token per gateway PC, created per project;
      `SCADA_INGEST_SERVICE_TOKEN` empty (production refuses it). Revoke a lost or retired PC's token:
      `POST /api/v1/scada/projects/{id}/gateways/{gatewayId}/revoke`. The gateway refuses user JWTs.
- [ ] `gateway.env` readable only by Administrators and SYSTEM (the installer sets this ACL); never
      e-mail or commit it. `--check-config` and the logs never print the token.
- [ ] **TLS** on every hop that leaves the plant: Railway / Vercel (automatic), or the on-prem
      reverse proxy. `SCADA_CORS_ORIGINS` lists exact HMI origins, never `*`.
- [ ] Secrets are 32+ random characters, unique per environment, stored only in Railway/Vercel
      variables or `.env.prod` (mode 600). Only `*.example` / `*.template` files are in git.
- [ ] MongoDB is not exposed to the internet (Atlas IP allow-list, or the Compose network only).
- [ ] **Read-only Modbus verified** (see below) before connecting to a live plant.
- [ ] Gateway PC firewall: outbound TCP 502 to the PLC subnet only, outbound 443/8080 to the engine;
      no inbound rules needed.

### Read-only Modbus verification
The gateway can only issue FC 01 (coils), 02 (discrete inputs), 03 (holding registers) and
04 (input registers); its poller exposes no write method. Verify on site before go-live:
1. Run the virtual PLC on the gateway PC and point the gateway at it:
   ```powershell
   .venv\Scripts\python -m scada_gateway.mock_plc --vidc --host 127.0.0.1 --port 5020
   # gateway.env: SCADA_PLC_ADDRESS_MAP=<plc ip>:502=127.0.0.1:5020
   ```
   The mock's status line counts requests and **`write attempts refused`**: it must stay `0`
   (any write would also be refused with Modbus exception 01).
2. Or capture traffic: Wireshark filter `mbtcp && tcp.port == 502` on the PLC NIC. Only function codes
   1–4 may appear (`modbus.func_code <= 4`).
3. Where the PLC supports it, give the gateway's IP a read-only Modbus access profile as well.

### MongoDB retention (TTL)
In production the engine creates its indexes at start-up, including TTL indexes from:
`SCADA_HISTORY_RETENTION_DAYS` (default 90), `SCADA_ALARM_EVENTS_RETENTION_DAYS` (365),
`SCADA_ARCHIVED_ALARMS_RETENTION_DAYS` (365; open alarms are never removed). `0` keeps data forever.
Check: `db.scada_history.getIndexes()` shows `expireAfterSeconds`. See
`docs/DATABASE_AND_INDEXES.md`.

### Backup and restore
- **Atlas**: enable continuous backup / scheduled snapshots; test a restore to a scratch cluster.
- **On-prem `local-db`**:
  ```bash
  docker compose --env-file .env.prod -f docker-compose.prod.yml --profile local-db \
    exec -T mongodb mongodump --archive --gzip --db iot-space > scada-$(date +%F).archive.gz
  # restore (stop scada-engine first):
  docker compose --env-file .env.prod -f docker-compose.prod.yml --profile local-db \
    exec -T mongodb mongorestore --archive --gzip --drop < scada-YYYY-MM-DD.archive.gz
  ```
  Schedule the dump daily (cron / Task Scheduler) and copy it off the server.
- Keep a copy of `.env.prod` and each site's `gateway.env` in the plant's password manager / vault
  (they hold secrets). Gateway tokens can always be revoked and recreated instead of restored.

---

## Commissioning checklist: VIDC Lift Irrigation Pump House

1. [ ] Engine `/health` is `200`; HMI loads; engineer can sign in.
2. [ ] Project created from the **VIDC Pump House** template (`vidc-pump-house-v1`); PLCs `VIDC-PLC-1`,
       `VIDC-HT-LT`, `VIDC-TEMP` and `VIDC-DCDB` present with the IPs / unit ids from the site
       IO list.
3. [ ] Gateway PC on the PLC network (static IP), `ping` and `Test-NetConnection <plc> -Port 502` OK.
4. [ ] Gateway token created for this project; `run-gateway.ps1 -CheckConfig` → `RESULT: OK`
       (profile loaded: expected PLC and tag counts).
5. [ ] Read-only verification done (above).
6. [ ] Service installed; reboot the PC once and confirm the gateway comes back by itself
       (`gateway-status.ps1`).
7. [ ] Every tag GOOD in the HMI; spot-check against the panel: sump level, header pressure and flow,
       motor currents, HT/LT meter (V, A, kW, PF), PT100 winding / bearing temperatures (°C × 10 scaling),
       VCB / ACB states, MBFV positions, APFC stages, DCDB bus voltage.
8. [ ] Alarms: trigger one safe alarm per class (e.g. lube flow, thrust oil low, high temperature
       simulated at the transmitter) and acknowledge it in the HMI; confirm it appears in alarm history.
9. [ ] Stale detection: unplug the gateway's PLC cable for longer than `SCADA_TAG_STALE_SECONDS`;
       tags go STALE and the stale alarm raises; reconnect, values recover.
10. [ ] Trends and pump run-hours update; a shift CSV report downloads with the plant's time zone
        (`SCADA_REPORT_TIMEZONE`).
11. [ ] Backup job scheduled and one restore tested (on-prem), or Atlas backup confirmed.
12. [ ] Hand-over: operator accounts, the gateway PC's location and admin account, how to read
        `gateway-status.ps1`, whom to call.

## Troubleshooting

| Symptom | Check |
|---|---|
| Engine exits at start with "invalid configuration" | stderr lists each failing rule (no values shown); fix the variable and restart |
| `/health` 503 | MongoDB or Core unreachable from the engine: see the JSON body |
| HMI loads, no live values, stream "closed" | HMI origin missing from `SCADA_CORS_ORIGINS` (WebSocket `ORIGIN_FORBIDDEN`); on Vercel, `VITE_SCADA_ENGINE_URL` wrong (rebuild after fixing) |
| Gateway `401/403` in logs | Token revoked or for another project: create a new one, update `gateway.env`, restart |
| Gateway `--check-config` FAIL on engine /health | URL, DNS, firewall 443/8080, or proxy on the gateway PC |
| Tags STALE, gateway running | PLC IP / port / unit id, the PC's PLC NIC, `SCADA_PLC_ADDRESS_MAP` |
