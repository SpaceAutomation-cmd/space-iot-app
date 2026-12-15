# GLT500T level sensor calibration

How SCADA › Ground Monitoring turns the GLT500T probe voltage into the water level below ground (BGL), how a field engineer calibrates a site, and how to test and undo it.

## The sensor

| | |
|---|---|
| Model | GLT500T submersible level transmitter |
| Range | 0–60 mH2O |
| Output | 0.5–2.5 V DC (span **2.0 V**); factory zero **0.500 V** |
| Supply | 3–5 V DC |
| Wires | **Yellow** = pressure signal → controller analog input (ADS1115) · **Green** = power ground → GND |
| Valid band | 0.35–2.60 V at the ADC. Outside it the reading is a sensor fault, never a level. |

These constants live in one place per runtime, and a test keeps the three places identical:

- `backend/src/services/glt500tCalibration.ts` (canonical: API validation and command limits);
- `frontend/public/ground-monitoring/glt500t-calibration.js` (dashboard);
- `firmware/groundwater_glt500t/glt500t_calibration.h` (ESP32, NVS).

`backend/src/__tests__/groundCalibration.test.ts` runs the dashboard module on the same inputs as the backend module, compares the results, and checks the firmware header's constants and formula against the backend.

## Formula

A site has four calibration values:

| Value | What it is | Default |
|---|---|---|
| `airZeroVoltageV` | Sensor output hanging in open air, captured by **Air Calibration** | 0.500 V (factory) |
| `wireLengthM` | Total wire length from the top of the casing pipe down to the sensor probe | 50 m |
| `casingHeightM` | Casing pipe height above ground level (0 if flush) | 0 m |
| `correctionM` | Signed fine-tuning offset, e.g. after a dip-meter check | 0 m |

```
sensorDepthBelowGroundM = wireLengthM − casingHeightM
waterDepthM             = max(0, ((levelVoltageV − airZeroVoltageV) / 2.0) × 60)
waterLevelBglM          = (wireLengthM − casingHeightM) − waterDepthM + correctionM
```

Example: air zero 0.500 V, wire 52 m, casing 0.60 m, correction +0.15 m, live 1.500 V:
sensor depth 51.40 m, water depth 30.00 m, **BGL = 51.40 − 30.00 + 0.15 = 21.55 m**.

- A reading at the air zero is 0.00 m of water (e.g. air zero 0.81 V, live 0.81 V). Below the air zero the depth is clamped to 0.
- A negative BGL means water above ground level (artesian or flooded) or a wrong wire length. It is shown as it is, with a warning, never clamped.

### Sensor faults

| Condition | Display |
|---|---|
| `level_status` is `under_range` / `over_range` (or any non-OK status), or the level voltage is outside 0.35–2.60 V | Water Level `—` with the badge **Sensor Disconnected / Out of Range**. No level is calculated. |
| `temperature_status` is a fault | Water Temperature `—` with the badge **Sensor Disconnected / Fault** |

## Live tab

- Two primary cards: **Water Level (m BGL)** and **Water Temperature (°C)**, each with its fault badge.
- Which level is shown:
  - with a saved site calibration: calculated in the dashboard from the live level voltage with the formula above;
  - without one: the controller's own `water_level_bgl_m`.
- Well schematic: ground level, casing above ground (green), the wire from the top of the casing down to the sensor (yellow), and the water level as an orange arrow from ground level down to the water surface.
- **Sensor Diagnostics** strip, collapsed by default: Level Voltage · ADS1115, Temperature Voltage · GPIO25, Signal (CSQ), Air Zero V, plus the controller's own BGL, settings, cal count, uptime and firmware.

## Calibration tab — Site Calibration

Select the site in the header first. Calibration needs the engineer, admin or super_admin role. Operators see the values but the buttons are disabled.

### Step 1 — Air Calibration

1. Lift the sensor out of the water and let it hang in open air. Wait for a fresh reading.
2. Check the live voltage: it must be inside the valid band and not reported as `under_range` / `over_range`.
3. Press **Run Air Calibration** and confirm.
   - The app saves the live voltage as the air zero (`POST …/air-calibration`, audited `GROUND_AIR_CALIBRATION`). The status becomes VALID.
   - The dashboard then sends `AIR_CAL=<V>` to the controller and shows its ACK.
4. With a sensor fault the step is refused: *"Connect sensor in open air before running Air Calibration."* The API refuses it too (`409 SENSOR_FAULT`, audited `GROUND_AIR_CALIBRATION_REFUSED`), including when the backend's own latest telemetry for the site shows the fault.

### Step 2 — Site Dimensions & Correction

1. Enter **Total Wire Length** (yellow), **Casing Height Above Ground** (green) and **Correction Factor** (signed, e.g. `+0.15` or `-0.20`).
2. Check the live preview: sensor depth below ground, water depth and Water Level (m BGL) from the current voltage.
3. Press **Save & Send to Controller** and confirm.
   - The app saves the values (`PUT`, audited `GROUND_CALIBRATION_SAVED`). The air zero is not changed by this step.
   - The dashboard then sends `WIRE`, `CASING` and `CORRECTION`, one after the other, and shows each ACK. When the controller's telemetry reports a value back, the command is marked verified.

Limits (API, dashboard and firmware): wire 0.1–1000 m, casing 0–20 m and below the wire length, correction −60…+60 m, air zero 0.35–1.50 V. Values are rounded to the millimetre (1 mV for the air zero).

## API

The dashboard runs in a sandbox without `allow-same-origin` (GM-02). It has no storage and no token. Calibration is therefore stored by the API, per user and per site. The site key is the site's MQTT topic root.

| Request | Who | What |
|---|---|---|
| `GET /api/ground-monitoring/calibration/:siteKey` | SCADA page + Ground Monitoring module | The saved calibration, or the factory defaults (`persisted: false`, status REQUIRED) |
| `PUT /api/ground-monitoring/calibration/:siteKey` | + engineer / admin / super_admin | Step 2: `{ wireLengthM, casingHeightM?, correctionM?, notes? }` (omitted casing / correction = 0) |
| `POST /api/ground-monitoring/calibration/:siteKey/air-calibration` | + engineer / admin / super_admin | Step 1: `{ airZeroVoltageV, levelStatus? }` |
| `POST /api/ground-monitoring/calibration/:siteKey/restore-factory` | + engineer / admin / super_admin | Air zero 0.500 V, correction 0, status REQUIRED; wire and casing kept |
| `POST /api/ground-monitoring/command` | engineer / admin / super_admin | `AIR_CAL`, `WIRE`, `CASING`, `CORRECTION` to `{site}/calibration/cmd` (QoS 1, rate limited, audited) |

The SCADA page around the dashboard (`app/scada/ground-monitoring/page.tsx`) makes these calls with `apiFetch`. It answers the dashboard over a schema-checked `postMessage` channel (`lib/groundCalibrationBridge.ts`); no token ever enters the dashboard. Opened in its own tab, the dashboard has no app around it and calibration cannot be changed.

Every change is written to the ActivityLog (module `ground_monitoring`) with before and after values, and the record keeps its last 20 changes in `history`.

### Records from the earlier two-point calibration

Records saved by the earlier two-point wizard are read in the new model: a saved field zero point becomes the air zero (with its date as the air-calibration date), the installation depth becomes the wire length, and a missing casing height or correction is 0. The next save stores the new fields.

## Reset to Factory

1. Calibration › Step 2 › **Reset to Factory**, then confirm.
2. The API sets the air zero to 0.500 V and the correction to 0 m; the status becomes **REQUIRED**. Wire length and casing height are physical measurements and are kept. The previous values stay in the history (`GROUND_CALIBRATION_RESTORED`).
3. The dashboard sends `AIR_CAL=0.500` and `CORRECTION=0.000` to the controller.
4. Run Air Calibration again before relying on the level.

## Controller (firmware)

`firmware/groundwater_glt500t/` stores `air_zero_v`, `wire_length_m`, `casing_height_m` and `correction_m` in NVS, computes the same BGL, and accepts `AIR_CAL[=V]`, `WIRE=`, `CASING=`, `CORRECTION=` and a combined JSON object on `{site}/calibration/cmd`, acknowledging each on `{site}/calibration/ack`. See its [README](../firmware/groundwater_glt500t/README.md).

## Testing procedure

### Automated

```bash
cd backend  && npx -p node@22 -- node --test --require ts-node/register "src/**/*.test.ts"   # groundCalibration / groundMonitoringMqtt
cd frontend && npm test                                                                       # tests/groundCalibration / groundMonitoring
```

### Bench test

Use a sensor, or a voltage source on the analog input.

1. Apply **0.81 V** (sensor in open air). Run Air Calibration. Expected: air zero `0.810 V`, status VALID, controller ACK for `AIR_CAL`.
2. Enter wire `52`, casing `0.6`, correction `-0.2`. Expected preview at 0.81 V: sensor depth `51.40 m`, water depth `0.00 m`, BGL `51.20 m`.
3. Apply **1.81 V**. Expected: water depth `30.00 m`, BGL `21.20 m`. Save & Send; expect ACKs for `WIRE`, `CASING`, `CORRECTION`.
4. Apply **0.20 V** or **2.80 V**. Expected: Water Level `—` with *Sensor Disconnected / Out of Range*; Run Air Calibration is refused.
5. Reset to Factory. Expected: air zero `0.500 V`, correction `0`, status REQUIRED; wire and casing unchanged; history keeps the earlier values.
