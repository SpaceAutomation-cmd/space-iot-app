# Phase 2B — Historical Trends, Pump Run-Hours & Shift Reports (`space-automation-scada/`)

## Strict Rules
1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create, modify, or delete any file in `backend/`, `frontend/`, `firmware/`, or root docs.
2. **Branding & Hygiene:** Brand strictly as **SpaceIoT / Space Automation SCADA**. Keep `test_repo_hygiene.py` and `test_core_parity.py` 100% passing.
3. **Zero New Heavy/Vulnerable Deps:** Keep `web` `npm audit --omit=dev --audit-level=high` at **0 vulnerabilities** (prefer lightweight custom SVG trend chart in React over heavy chart libraries).
4. **Access Control:** Reuse Phase 2A Batch 2 project membership (`scope.py` / `projectPermissions`) — `viewer`, `operator`, `engineer`, and `owner` can read trends, run-hours, and export reports; non-members get `404`.
5. **Do NOT commit or push yet.**

## Deliverables

### 1. Engine — Downsampled Multi-Tag Trends (`engine/scada_engine/`)
- Add `GET /api/v1/scada/projects/{id}/trends`:
  - Query params:
    - `tagIds`: comma-separated list of 1..10 tag IDs (required).
    - `from` / `to`: ISO-8601 UTC timestamps (default: last 1 hour; reject invalid ranges or ranges > 31 days with `422`).
    - `bucketSeconds`: optional integer (`5..86400`); if omitted, auto-compute so each tag returns at most ~300 buckets.
  - Query `scada_history` (works with both MongoDB and in-memory test store) and aggregate into time buckets per tag:
    - Each bucket: `{ ts, min, max, avg, last, count, goodCount, uncertainCount, badCount }`.
    - Return tag metadata (`tagId`, `name`, `unit`, `euMin`, `euMax`) alongside `buckets` and overall period summary (`min`, `max`, `avg`, `samples`).
  - Document in `contracts/api/API_CONTRACTS.md`.

### 2. Engine — Pump Run-Hours & Start Counters (`engine/scada_engine/`)
- Add a lightweight runtime tracker (`run_hours.py`) + MongoDB persistence (`scada_run_hours` collection, indexed on `(projectId, tagId)` unique):
  - Automatically tracks digital run-feedback tags (tags whose `tagKind == "DI"` or `dataType == "bool"` with run-feedback naming like `*.Run`, `*.Running`, `*.RunFeedback`, or explicit `trackRunHours: true` on tag config — covers demo `PH01.P01.Run`..`PH01.P03.Run`).
  - On each `GOOD` sample:
    - Counts rising-edge starts (`False -> True`).
    - Accumulates running seconds while `True` (clamping huge gaps > `SCADA_TAG_STALE_SECONDS` so a server/gateway outage never inflates run-hours).
    - Tracks `isRunning`, `totalRunSeconds`, `totalStarts`, `lastStartAt`, `lastStopAt`, `updatedAt`.
  - Persist updates without blocking the async event loop (reuse non-blocking write pattern / background flush or `asyncio.to_thread`), and reload stored totals on engine startup.
- Add `GET /api/v1/scada/projects/{id}/run-hours`:
  - Optional `from` / `to` query params:
    - Always returns cumulative totals (`totalRunHours`, `totalStarts`, `isRunning`, `lastStartAt`, `lastStopAt`) from `scada_run_hours`.
    - When `from` / `to` are provided, also computes `periodRunHours` and `periodStarts` from `scada_history` transitions within that window (clamping stale gaps).

### 3. Engine — Shift & Daily Reports + Safe CSV Export (`engine/scada_engine/`)
- Add `GET /api/v1/scada/projects/{id}/reports/shift`:
  - Query params:
    - `mode`: `"shift_a" | "shift_b" | "shift_c" | "daily" | "custom"` (default `"daily"`).
      - In `tz` (default `"Asia/Kolkata"`): `shift_a` = 06:00–14:00, `shift_b` = 14:00–22:00, `shift_c` = 22:00–06:00 next day, `daily` = 00:00–24:00.
    - `date`: `YYYY-MM-DD` (required for `shift_*` / `daily`, defaults to today in `tz`).
    - `from` / `to`: required when `mode == "custom"` (max 31 days).
    - `format`: `"json"` (default) or `"csv"`.
  - JSON report payload includes:
    - `project` metadata, `mode`, `timezone`, `windowStart`, `windowEnd`, `generatedAt`.
    - `analogSummary`: per analog tag `{ tagId, name, unit, min, max, avg, last, samples, goodSamples, uncertainSamples, badSamples }`.
    - `pumpRunHours`: per tracked pump/motor `{ tagId, name, periodRunHours, periodStarts, totalRunHours, totalStarts, isRunning }`.
    - `alarmSummary`: `{ totalEvents, raisedCount, ackCount, clearedCount, activeUnackCount, bySeverity: { CRITICAL, HIGH, MEDIUM, LOW }, recentEvents: [...] }`.
  - CSV export (`format=csv`):
    - Returns `text/csv; charset=utf-8` with `Content-Disposition: attachment; filename="scada-report-<mode>-<date>.csv"`.
    - Clean multi-section CSV (Report Header, Analog Summary, Pump Run-Hours, Alarm Summary) with human-readable timestamps (`DD/MM/YYYY HH:mm:ss` in report timezone).
    - Neutralize CSV formula injection on all text cells (prefix leading `=`, `+`, `-`, `@`, `\t`, `\r` with `'`).
- Update `docs/DATABASE_AND_INDEXES.md`, `contracts/api/API_CONTRACTS.md`, and `engine/README.md`.

### 4. Web HMI — Trends View & Run-Hours / Reports View (`web/src/`)
- **API & Types (`web/src/lib/api.ts`, `types.ts`):**
  - Add typed client functions for `/trends`, `/run-hours`, and `/reports/shift` (JSON + CSV blob download).
- **Trends Tab (`web/src/components/TrendsView.tsx`):**
  - Multi-tag picker (checkbox chips up to 6 tags) + quick presets for Pump House ("Sump Level & Flow", "Pressure & Currents").
  - Range buttons (`15m`, `1h`, `6h`, `24h`, `7d`) + manual Refresh / Auto-refresh toggle.
  - Responsive custom SVG multi-series line chart with distinct color per tag, interactive hover crosshair + tooltip (timestamp, avg/min/max, unit, quality counts), and clean empty/loading states.
  - Wire the Equipment Popup's **Trends** tab in `PumpHouseMimic.tsx` to load live `/trends` data for that equipment's tags.
- **Run-Hours & Reports Tab (`web/src/components/ReportsView.tsx`):**
  - **Pump Duty & Run-Hours Panel:** Cards/table showing each pump's live status (`RUNNING` / `STOPPED`), period hours, cumulative hours, start counts, and a visual duty-share bar across pumps.
  - **Shift & Daily Report Panel:** Date picker, Shift/Daily/Custom selector, **Generate Report** preview (Analog KPIs table, Pump Run-Hours table, Alarm Summary badges + recent events), and **Export CSV** button.
- **Navigation (`web/src/App.tsx`):**
  - Add **Trends** and **Reports** tabs cleanly alongside **Mimic**, **Live Tags**, and **Alarms & Events** (wrapped in `ErrorBoundary`).

## Verification & Tests
1. **Engine (`space-automation-scada/engine/`):**
   - Add `tests/test_phase2b.py` covering:
     - `/trends` multi-tag bucketing, auto-bucketing, invalid/oversized range `422`, project member access & non-member `404`.
     - `run_hours` rising-edge start count, runtime accumulation, stale-gap clamping, persistence reload across restart, and historical period calculation.
     - `/reports/shift` IST Shift A/B/C/Daily/Custom windows, JSON sections, CSV download headers, `DD/MM/YYYY HH:mm:ss` formatting, and CSV formula-injection neutralization (`=SUM(A1)` prefixed).
   - Run full `pytest` suite (including `test_repo_hygiene.py` and `test_core_parity.py`).
2. **Desktop (`space-automation-scada/desktop/`):**
   - Re-run full `pytest` to confirm zero regressions.
3. **Web (`space-automation-scada/web/`):**
   - Add `tests/phase2b.test.tsx` covering `TrendsView` (multi-tag render, range switch, empty state), `ReportsView` (pump run-hours table, shift report preview, CSV export trigger), and tab navigation.
   - Run `npx tsc --noEmit`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high`.
4. Run `git status --short` and confirm **ZERO files outside `space-automation-scada/`** changed.
5. Report exact files created/modified and test results. Do NOT commit or push yet.
