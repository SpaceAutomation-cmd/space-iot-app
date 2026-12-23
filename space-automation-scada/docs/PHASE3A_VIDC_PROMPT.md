# Phase 3A — VIDC Lift Irrigation SCADA Alignment (`space-automation-scada/`)

## Strict Rules
1. **ZERO Changes Outside `space-automation-scada/`:** Do NOT create, modify, or delete any file in `backend/`, `frontend/`, `firmware/`, or root docs.
2. **Branding & Hygiene:** Brand strictly as **SpaceIoT / Space Automation SCADA**. Keep `test_repo_hygiene.py` and `test_core_parity.py` 100% passing.
3. **Zero New Dependencies:** Keep `web` `npm audit --omit=dev --audit-level=high` at **0 vulnerabilities**.
4. **Backward Compatibility:** Keep the existing 21-tag `PH-01` Demo Pump House project, simulator, mimic, and all 527 existing tests 100% intact.
5. **Read-Only PLC Access:** Strictly read-only Modbus TCP supervision (FC 01–04 only). No PLC write commands.
6. **Do NOT commit or push yet.**

## Domain Blueprint (VIDC Lift Irrigation Pump House)
Align the SCADA template, alarms, simulator, virtual Modbus PLC, and Web HMI screens with these tender requirements:
- **Process & VT Pumps:** Sump Water Level (0–10 m, 4–20 mA), Delivery Header Pressure (0–10 bar, 4–20 mA), Delivery Flow (0–2500 m³/h, 4–20 mA), 4× 6.6 kV HT VT Pumps (`P-01..P-04`: Run, Fault/Trip, Local/Remote, Motor Current, MBFV Open/Closed/Torque-Trip), and Forced Water Lubrication & Cooling (Duty & Standby Booster Run/Trip, Lube Flow OK, Pressure Filter High DP, OHT Level).
- **6.6 kV HT Switchgear & APFC:** 2× Incoming VCBs (`INC-01`, `INC-02`) + 1× Bus Coupler (`BC-01`) with ON/OFF, Auto-Trip, Spring Charged, Trip Circuit Healthy, and 2-of-3 Bus Coupler interlock supervision; HT Multi-Function Meter (`float32`: Line kV, Current A, Total Active Power MW vs **2.15 MW cap**, Energy MWh, Power Factor vs **0.98 lagging** target, Frequency Hz); APFC Panel (Stages ON, Capacitor Earth Fault).
- **415 V LT Panel:** Auxiliary ACB ON/Trip, LT Voltage (V), LT Current (A).
- **PT100 Temperature Scanner (`int16`, 0.1 °C scale):** For each of `P-01..P-04`: Stator Winding R/Y/B (0–200 °C), Motor DE & NDE Bearings, Pump Thrust Bearing, plus Thrust Bearing Oil Level Low DI.
- **110 V DC System (DCDB + Battery + Chargers):** DC Bus Voltage (nominal 110 V, under-voltage <100 V, over-voltage >125 V), DC Load Current (A), Charger-1/2 AC Fail, Charger Fail, DC Earth Fault (1–7 mA), DC Fail.

## Deliverables

### 1. Engine — VIDC Project Template, Alarms & Simulator (`engine/scada_engine/`)
- Add `vidc_template.py` defining a complete, structured VIDC Lift Irrigation Pump House template (`templateKey: "vidc-pump-house-v1"`):
  - **4 PLC / Device profiles** (all read-only Modbus TCP, distinct unit IDs/addresses on `192.168.10.20:502`..`.23:502` or single host with distinct unit IDs `1..4` for clean local mapping):
    1. `VIDC-PLC-1` (Process, 4 VT Pumps, MBFVs, Forced Water Lube & Cooling)
    2. `VIDC-HT-LT` (6.6 kV HT VCBs, HT MFM `float32`, APFC, 415 V LT Aux)
    3. `VIDC-TEMP` (PT100 Temperature Scanner `int16` with `0.1` scaling + Thrust Oil Level DIs)
    4. `VIDC-DCDB` (110 V DC Bus, Chargers, Earth Fault, Battery/DC alarms)
  - Tag naming convention: clean, consistent prefixes (`VIDC.Sump.*`, `VIDC.Header.*`, `VIDC.Lube.*`, `VIDC.P01.*`..`VIDC.P04.*`, `VIDC.HT.*`, `VIDC.APFC.*`, `VIDC.LT.*`, `VIDC.Temp.P01.*`..`VIDC.Temp.P04.*`, `VIDC.DCDB.*`) with `trackRunHours: true` on `VIDC.P01.Run`..`VIDC.P04.Run`.
  - Pre-seeded **VIDC ISA-18.2 Alarm Rules**:
    - Process: Sump Level HIGH/LOW, Header Pressure HIGH/LOW, 4–20 mA Wire-Break.
    - Mechanical/Thermal: Winding Temp HIGH (`>= 110 °C`) / TRIP (`>= 130 °C`), Bearing/Thrust Temp HIGH (`>= 75 °C`) / TRIP (`>= 90 °C`), Thrust Oil Level Low, Lube No-Flow, Filter High DP, Booster Trip.
    - Electrical: VCB Auto-Trip, Trip Circuit Unhealthy, Total Power `> 2.15 MW` (HIGH), Low PF `< 0.95` (MEDIUM), APFC Capacitor Earth Fault (CRITICAL).
    - 110 V DCDB: DC Under-Voltage `< 100 V` (CRITICAL), DC Over-Voltage `> 125 V` (HIGH), DC Earth Fault (HIGH), Charger AC Fail / Charger Fail (HIGH).
- Add authenticated endpoint `POST /api/v1/scada/projects/vidc-demo` (idempotent or creates a fresh VIDC project owned by the caller, same permissions as existing demo project creation; store `metadata.template = "vidc-pump-house-v1"`).
- Extend `simulator.py` so when a project has `template == "vidc-pump-house-v1"`, the simulator runs a realistic **VIDC Lift Irrigation Pump House simulation**:
  - Follows the tender Pump Start/Stop sequence (Lube Booster ON -> Delay -> VT Pump Motor + APFC ON -> MBFV Open; reverse on stop).
  - Dynamically simulates realistic MW load (staying ~1.6–2.05 MW under normal 2–3 pump duty, occasionally brushing near 2.15 MW), PF (~0.97–0.99 lagging), 110 V DC bus (~110–112 V), and PT100 temperatures rising smoothly when a pump runs and cooling when stopped.
  - Supports existing simulator fault-injection pattern (plus optional VIDC fault toggles if helpful, keeping existing endpoints backward-compatible).
- Update `contracts/api/API_CONTRACTS.md` and `engine/README.md`.

### 2. Desktop — Virtual VIDC Modbus TCP PLC (`desktop/scada_gateway/mock_plc.py`)
- Add `--vidc` mode to `scada_gateway.mock_plc` (e.g. `python -m scada_gateway.mock_plc --host 127.0.0.1 --port 5020 --vidc`) serving the VIDC tag map across Modbus coils, discrete inputs, 4–20 mA input registers, `int16` PT100 registers, and `float32` MFM registers so the entire VIDC template can be tested end-to-end over real Modbus TCP via `scada_gateway`.
- Update `desktop/README.md` with the exact `--vidc` local test command.

### 3. Web HMI — VIDC Electrical, Thermal & DCDB Screens (`web/src/`)
- **Project Setup (`SessionBar.tsx` / `App.tsx`):**
  - Add a **"Create VIDC Pump House"** button alongside **"Create Demo Pump House"** (visible to users allowed to create projects).
- **Electrical & Health View (`web/src/components/VidcElectricalView.tsx`):**
  - Add an **Electrical & Health** tab in `App.tsx` (wrapped in `ErrorBoundary`) shown cleanly when the active project has VIDC electrical/thermal/DCDB tags (or with a clean empty-state hint on basic `PH-01` projects).
  - **6.6 kV HT Single-Line Diagram (SVG) & Power Cap Card:**
    - Clean industrial SVG SLD showing `INC-01 VCB`, `Bus Coupler BC-01`, `INC-02 VCB`, busbar energization state, 2-of-3 interlock status badge, and 4 HT Motor Outgoing feeders (`P-01..P-04`).
    - **Power & APFC Card:** Live Total MW bar against the **2.15 MW Tender Cap**, Power Factor vs **0.98 lag** target, Line kV, Frequency (Hz), MWh, APFC stages, and Capacitor Earth Fault badge.
  - **PT100 Temperature Scanner Matrix:**
    - Compact table/grid for `P-01..P-04` showing Stator Winding R/Y/B, Motor DE, Motor NDE, Pump Thrust Bearing (°C), and Thrust Oil Level status with amber (`HIGH`) and red (`TRIP`) threshold highlighting.
  - **110 V DCDB, 415 V LT & Lubrication Panel:**
    - Live 110 V DC Bus Voltage & Load Current, Charger 1/2 AC Fail, Charger Fail, DC Earth Fault, and DC Under/Over-Voltage annunciator tiles.
    - 415 V LT Aux ACB status + Voltage/Current.
    - Forced Water Lubrication & Cooling status (Duty/Standby Booster, Lube Flow, Filter DP, OHT Level).
- **Trends & Reports Integration (`TrendsView.tsx`, `ReportsView.tsx`):**
  - Auto-detect VIDC tags in `TrendsView.tsx` and offer VIDC quick presets (*"Total MW & Power Factor"*, *"Motor PT100 Temperatures"*, *"Sump Level, Pressure & Flow"*, *"110 V DC Bus"*).
  - Ensure `ReportsView.tsx` cleanly displays `P-01..P-04` run-hours and VIDC shift/daily CSV reports.

## Verification & Tests
1. **Engine (`space-automation-scada/engine/`):**
   - Add `tests/test_phase3a_vidc.py` covering:
     - `POST /api/v1/scada/projects/vidc-demo` creates all 4 devices, all VIDC tags (with `int16`, `float32`, 4–20 mA, `bool`, `trackRunHours`), and VIDC ISA-18.2 alarm rules.
     - VIDC simulator produces valid `GOOD` values across all 4 devices, realistic MW/PF/PT100/DCDB readings, and triggers VIDC alarms (e.g. Power Cap >2.15 MW, PT100 High/Trip, DC Under-Voltage <100 V, Lube No-Flow).
     - Phase 2B `/trends`, `/run-hours`, and `/reports/shift` work cleanly on the VIDC project.
   - Run full `pytest` suite (including `test_repo_hygiene.py` and `test_core_parity.py`).
2. **Desktop (`space-automation-scada/desktop/`):**
   - Add tests verifying `mock_plc --vidc` serves valid coils, DIs, 4–20 mA, `int16` PT100, and `float32` MFM registers over real Modbus TCP and is read-only.
   - Run full `pytest` suite.
3. **Web (`space-automation-scada/web/`):**
   - Add `tests/phase3aVidc.test.tsx` covering `VidcElectricalView` (HT SLD, 2.15 MW cap indicator, PT100 matrix highlights, 110 V DCDB annunciators, Lube strip), VIDC trend presets, and the "Create VIDC Pump House" action.
   - Run `npx tsc --noEmit`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high`.
4. Run `git status --short` and confirm **ZERO files outside `space-automation-scada/`** changed.
5. Report exact files created/modified and all test results. Do NOT commit or push yet.
