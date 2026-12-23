# Space Automation SCADA — Web Pump House HMI (Phase 1B)

Standalone **React + TypeScript + Vite** HMI for SpaceIoT / Space Automation SCADA. It supervises a
Pump House from the SCADA Engine's Phase 1A PLC tag runtime. It is **read-only**: it sends no
commands, and the engine never writes to a PLC.

It is independent of the main SpaceIoT frontend (`frontend/`) and changes nothing outside
`space-automation-scada/`.

## What it does

| Area | Details |
|---|---|
| Session bar | Sign in through SpaceIoT Core (`POST /api/auth/login`, 2FA supported), or paste a SpaceIoT **access** token for local development. It shows engine health (`GET /api/v1/scada/health`), the WebSocket state (`CONNECTED` / `RECONNECTING` / `DISCONNECTED`), a permanent **Read-Only Mode (Phase 1B)** pill, and a **SIMULATION** banner whenever simulated values are on screen. |
| Projects | Lists your projects (`GET /api/v1/scada/projects`). **Create Demo Pump House** builds `PH-01 Main Pumping Station` in one click. **Start / Stop Simulator** calls `POST …/simulator/start` and `…/stop`. |
| Process mimic | Custom SVG: sump / wet well with an animated level, `m` and `%` readouts and LOW / HIGH alarms; pumps P-01 to P-03 (RUNNING, STOPPED, FAULT, STALE); MBFV-01 and MBFV-02 (OPEN, CLOSED, TRAVEL, FAULT, STALE); animated suction and discharge flow; instrument plates with value, unit and GOOD / BAD / STALE quality. |
| Equipment popup | Click any pump, valve, sump or instrument. **Status** shows scaled and raw values, unit, quality, the simulation flag, and local and UTC time. **Trends** loads downsampled `GET …/trends` (15 min to 24 h) and adds live points as they arrive. **Diagnostics** shows the `modbus:<device>:<area>:<address>` tag ids, the scaling `rawMin..rawMax -> euMin..euMax`, the loop mA and the wire-break status. **Control** is locked: *Read-Only Mode (Phase 1B — Remote Control Disabled)*. |
| Live Tags | Every project tag, with search and filters: Tag ID, Alias, Area, Raw, Scaled Value, Unit, Quality, Updated At. |
| Live alarm banner (Phase 2A) | Shown on every view while any alarm is open. It has severity counts (CRITICAL / HIGH / MEDIUM / LOW), the highest-priority unacknowledged alarm (message, value, time), a one-click **Ack** and a jump to **Alarms & Events**. It flashes for `ACTIVE_UNACK`, is steady for `ACTIVE_ACK`, and has an amber outline for `CLEARED_UNACK`. |
| Alarms & Events (Phase 2A) | A tab with a live unacknowledged badge. **Active Alarms:** severity, state, tag / equipment, message, value, raised at, acked by; per-row **Acknowledge** with an optional note, and **Acknowledge All**. While the simulator runs, it also offers buttons to break the sump-level loop or drop PLC comms. **Alarm History:** the RAISED / ACKNOWLEDGED / CLEARED journal with user attribution, plus Refresh and Load more. **Alarm Rules:** condition, threshold, deadband, delay, severity, an enable toggle, add / edit / delete, and **Add Pump House defaults**. |
| Mimic alarm indicators (Phase 2A) | Equipment linked to an open alarm (sump, P-01..P-03, valves, instrument plates) gets a severity-coloured ⚠ marker and a dashed red outline. The marker flashes while unacknowledged. A PLC comm-loss alarm marks every symbol. |
| Trends (Phase 2B) | Tick up to 6 tags as chips, or pick a preset (**Sump Level & Flow**, **Pressure & Currents**). Ranges 15 min / 1 h / 6 h / 24 h / 7 days, **Refresh** and a 30 s **Auto-refresh**. A custom SVG chart (no chart library) draws one colour per tag: the bucket average with a min..max band; mixed units are drawn as % of each tag's range. Hover shows a crosshair and a tooltip with the time, avg / min / max, unit and quality counts. Data: `GET …/trends` (API_CONTRACTS §3G). The equipment popup's **Trends** tab uses the same endpoint (15 min to 24 h) and appends live points. |
| Reports (Phase 2B) | **Pump duty & run-hours:** RUNNING / STOPPED, period hours and starts (last 8 h / 24 h / 7 days), cumulative hours and starts, last start / stop, and a duty-share bar (`GET …/run-hours`). **Shift / daily report:** Shift A / B / C, Daily or Custom, a date picker, **Generate Report** (analog KPIs, pump table, alarm badges and recent events) and **Export CSV** (`GET …/reports/shift?format=csv`, file name from the server). Times show as DD/MM/YYYY HH:mm:ss in Asia/Kolkata. Every project member may read and export. |

Live data comes from `GET /api/v1/scada/projects/{id}/live` (initial load) and
`WS /api/v1/scada/projects/{id}/stream` (snapshot, then changes only). The stream reconnects
automatically with exponential backoff. Open alarms come from `GET …/alarms` and the stream's
`alarm_snapshot` / `alarm_update` messages (API_CONTRACTS §3D).

Roles: the engine enforces them; the HMI only disables what your role cannot do. Since Batch 2 your **project role** decides (shown as a chip next to the project selector; shared projects say `shared · <role>`):
- Acknowledging needs `operator`, `engineer` or `owner`.
- Rule management, the simulator and configuration need `engineer` or `owner`.
- **Members** (owner, or an admin / super_admin member): view, add by email + role, and remove members.
- With an engine older than Batch 2 (no project role), the Core role decides as before.

Quality: `GOOD` (green), `UNCERTAIN` (amber, dashed, e.g. `UNCERTAIN · under_range`: a 4–20 mA loop slightly outside 4–20 mA, value clamped), `BAD` (red) and `STALE` (amber).

### Demo Pump House

The demo is built only through the existing Phase 1A APIs: project → Modbus TCP PLC profile
`PH-01 PLC-1` (prefix `PH01`, DI 0–9, DO 0–4, AI 0–5) → `sync-tags` → aliases, units, scaling and
diagnostics → the default Pump House alarm rules (`POST …/alarm-rules/defaults`, template
`pump-house`). Running it again is safe: it reuses what already exists and fixes only what differs.
Alarm rules are matched by `ruleKey`, so rules an engineer edited are never reset or duplicated.
For a role that may not manage rules, the demo still completes and says so.

Default alarm rules:
- sump level HIHI ≥ 4.6 m (CRITICAL), HI ≥ 4.3 m (HIGH), LO ≤ 1.6 m (HIGH) and LOLO ≤ 1.2 m (CRITICAL);
- P-01 / P-02 / P-03 fault (CRITICAL);
- discharge pressure HI ≥ 6.0 bar (HIGH);
- 4–20 mA wire break on each AI loop (HIGH);
- PLC comm loss (CRITICAL).

| Area | Address | Alias | Scaling |
|---|---|---|---|
| DI | 0–5 | `PH01.P0{1,2,3}.Run`, `PH01.P0{1,2,3}.Fault` | — |
| DI | 6–9 | `PH01.MBFV0{1,2}.Open`, `PH01.MBFV0{1,2}.Closed` | — |
| DO | 0–4 | `PH01.P0{1,2,3}.StartCmd`, `PH01.MBFV0{1,2}.OpenCmd` (supervised only) | — |
| AI | 0 | `PH01.Sump.Level` | 4–20 mA → 0–6 m |
| AI | 1 | `PH01.Discharge.Pressure` | 4–20 mA → 0–10 bar |
| AI | 2 | `PH01.Header.Flow` | 4–20 mA → 0–600 m³/h |
| AI | 3–5 | `PH01.P0{1,2,3}.MotorCurrent` | 4–20 mA → 0–150 A |

Every AI tag has 4–20 mA diagnostics: below 3.6 mA is a wire break, above 21 mA is over range (both BAD).

### VIDC Lift Irrigation Pump House (Phase 3A)

**Create VIDC Pump House** calls `POST /projects/vidc-demo` (contract §3H): one call builds the 4-PLC, 105-tag project and its 104 alarm rules (safe to repeat), selects it and opens **Electrical & Health**:
- **HT single-line diagram (6.6 kV):** INC-01, bus coupler BC-01 and INC-02 VCBs (red closed, green open, amber tripped), bus sections A / B lit when energised, the 2-of-3 interlock badge, trip-circuit / spring status and the four motor feeders P-01..P-04;
- **Power & APFC:** total MW on a bar against the 2.15 MW tender cap (amber near cap from 95 %, red above), PF against 0.98 (alarm below 0.95), kV, A, Hz, MWh, APFC stages and the capacitor earth-fault annunciator;
- **PT100 matrix:** winding R/Y/B, motor DE / NDE and pump thrust bearing per pump; amber at HIGH (winding 110 °C, bearings 75 °C), red at TRIP (130 °C / 90 °C), thrust oil low;
- **110 V DCDB** annunciators (UV < 100 V, OV > 125 V, charger AC fail, charger fail, earth fault, DC fail), **415 V LT** ACB, and the **lube & cooling** strip (boosters, flow, filter DP, OHT).

For other projects the tab explains how to create the VIDC project. Trends offers VIDC presets (**Total MW & Power Factor**, **Motor PT100 Temperatures**, **Sump Level, Pressure & Flow**, **110 V DC Bus**) for a VIDC project; Reports labels run-hour pumps P-01..P-04.

## Security

- **WebSocket auth uses the first message only:** `{"type":"auth","token":"…"}` is sent after the socket opens. The token never appears in the stream URL; the client refuses a URL that has a query string.
- **Token storage:** memory and `sessionStorage` only, so it is cleared when the tab closes. No `localStorage`, no cookies (`credentials: 'omit'`), and the token is never logged.
- The token's payload is read only to show its expiry. The engine verifies the token.
- Close codes 4401, 4403 and 4404 stop reconnecting. The cause is shown, and you sign in again.
- **Never a frozen GOOD (Phase 2A hardening).** Whenever the stream is not `CONNECTED`, every tag is shown as STALE:
  - reason `stream_lost` ("NO LINK") for a reconnect or disconnect, `session_expired` for 4401; the last value stays visible for reference;
  - the live area is greyed and hatched, and a **NO LIVE LINK** banner appears.
- **Session expired (4401):** a blocking **"Session Expired — Please Sign In Again"** dialog covers the mimic and tag views until you sign in again. The HMI keeps no refresh token, so it cannot renew the session silently.
- **Watchdog:** if no message at all (data, alarm or heartbeat) arrives for 2× the engine's `heartbeatSeconds` (30 s by default, and 30 s before the first snapshot), the socket is treated as dead and the client reconnects.
- **Late REST:** a `GET /live` answer that arrives after a stream snapshot is ignored.
- **Simulator on a live project:** the engine's 409 `LIVE_INGEST_ACTIVE` is shown as "Simulator not started: this is a LIVE project".
- **Read-only:** no control request exists in the code. The Control tab buttons are disabled.
- `VITE_*` values are compiled into the bundle, so they hold public origins only.

## Run locally (Windows)

Prerequisites: Node 20.19+ or 22.12+ (or newer), the engine's Python 3.13 `.venv`, MongoDB, and SpaceIoT Core if you want to sign in.

**1. Engine** (terminal 1):

```powershell
cd space-automation-scada\engine
$env:MONGODB_URI = "mongodb://127.0.0.1:27017/iot-space"
$env:SPACEIOT_JWT_SECRET = "<the backend's JWT_SECRET>"
$env:SPACEIOT_API_BASE_URL = "http://127.0.0.1:5000"
$env:SCADA_CORS_ORIGINS = "http://127.0.0.1:5174,http://localhost:5174"
.venv\Scripts\python -m scada_engine          # http://127.0.0.1:8001
```

**2. Web HMI** (terminal 2):

```powershell
cd space-automation-scada\web
copy .env.example .env.local                  # adjust if needed
npm install
npm run dev                                   # http://127.0.0.1:5174
```

**3. Optional: sign in through Core.** Core must allow this origin. Add `http://127.0.0.1:5174` to Core's `CORS_ORIGIN` in `backend/.env`; this is a local env value, not a code change. Otherwise, use **Paste token** with a SpaceIoT access token.

**4. In the HMI:** Create Demo Pump House → Start Simulator. The **SIMULATION** banner appears and the mimic comes alive.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server on 127.0.0.1:5174 |
| `npx tsc --noEmit` / `npm run typecheck` | Type check |
| `npm test` | Vitest (jsdom): WebSocket client, live merge, quality and wire-break rendering, mimic → popup tabs, read-only lock, demo builder, token storage |
| `npm run build` | Type check, then production bundle in `dist/` |
| `npm audit --omit=dev --audit-level=high` | Must report 0 high and 0 critical |

## Layout

`src/lib/config.ts` holds the endpoints and the stream URL. `src/lib/session.ts` handles token storage. `src/lib/api.ts` is the engine REST client and `src/lib/coreAuth.ts` handles Core sign-in. `src/lib/liveStream.ts` is the WebSocket client (first-message auth, backoff, clean-up). `src/lib/liveStore.ts` merges the snapshot and the changes. `src/lib/pumpHouse.ts` holds the demo plan, the equipment model and the state rules, and `src/lib/demoProject.ts` is the 1-click builder. `src/hooks/useLive.ts` connects a project to live data. `src/lib/trends.ts` holds the trend ranges, presets, colours and scaling. `src/components/` holds the session bar, mimic, equipment popup, trend chart, multi-tag trend chart (`MultiTrendChart.tsx`), Trends and Reports tabs, live tag table and quality badge. The tests are in `tests/`.
