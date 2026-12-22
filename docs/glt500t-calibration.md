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

A site has five calibration values:

| Value | What it is | Default |
|---|---|---|
| `airZeroVoltageV` | Sensor output hanging in open air, captured by **Air Calibration** | 0.500 V (factory) |
| `wireLengthM` | Total wire length from the top of the casing pipe down to the sensor probe | 50 m |
| `casingHeightM` | Casing pipe height above ground level (0 if flush) | 0 m |
| `correctionM` | Signed fine-tuning offset, e.g. from **Match to Dip Meter** | 0 m |
| `waterDensityKgM3` | Density of the well water (900–1300 kg/m³) | 1000 kg/m³ |

```
headM (water above the probe) = ((levelVoltageV − airZeroVoltageV) / 2.0) × 60 × (1000 / waterDensityKgM3)
dtwM   (depth to water)       = wireLengthM − headM
bglRawM                       = dtwM − casingHeightM
waterLevelBglM                = bglRawM + correctionM
```

Example: air zero 0.500 V, wire 52 m, casing 0.60 m, correction +0.15 m, density 1000, live 1.500 V:
head 30.00 m, DTW 22.00 m, raw BGL 21.40 m, **BGL = 21.40 + 0.15 = 21.55 m**.

- A reading at the air zero is 0.00 m of water (e.g. air zero 0.81 V, live 0.81 V). The head is **not clamped**: below the air zero it goes negative and the field status explains it.
- Denser (saline) water gives more pressure per metre, so the same voltage means less water: at 1025 kg/m³ the head is 1000/1025 of the fresh-water value.
- A negative BGL means water above ground level (artesian or flooded) or a wrong wire length. It is shown as it is, with a warning, never clamped.

### Field status

Every reading gets one field status, shown as a banner on the Live tab and sent by the controller as `field_status`. The first that applies wins:

| Status | When | Banner | Level shown |
|---|---|---|---|
| `adc_error` | the controller's ADS1115 failed 5 reads in a row | red | no |
| `out_of_range` | level voltage outside 0.35–2.60 V, or `level_status` not OK | red | no |
| `below_air_zero` | head < −0.15 m: the air zero is wrong, run Air Calibration again | red | no |
| `check_cable_length` | DTW < −0.05 m: more water above the probe than the wire allows; check the wire length | red | yes |
| `not_submerged` | head < 0.02 m: the probe is not under water | amber | yes |
| `air_cal_required` | valid, but Air Calibration was never run | amber | yes |
| `ok` | **Reading is valid** | green | yes |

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
- A field status banner under the level (table above).
- **Sensor Diagnostics**, collapsed by default: a table of DTW, Head, Pressure signal (ADS1115), Saved Air Zero signal, Signal difference (Vp − Vair) in mV, Reading noise (± mV, from the controller's 64-sample ring), Temperature signal and Signal CSQ, plus the controller's own BGL, settings, cal count, uptime and firmware.

## Calibration tab — Site Calibration

Select the site in the header first. Calibration needs the **Ground Monitoring Calibration** permission (`scada.ground_calibration`), on a site you own or that an administrator shared with you (Admin Panel › Site Access). Administrators always have it. An administrator grants or revokes it for any user, whatever their role, in Admin Panel › Users › Permissions or through a custom role. By default engineers and operators have it and every other role (for example OWS or EWS) does not. Accounts saved before the permission existed follow those defaults until an administrator saves them; after that, the saved choice applies. Without it the values are shown but the buttons are disabled: "Calibration access is not enabled for your account. Ask an administrator to grant Ground Monitoring Calibration permission." The permission never widens which sites you can see, and never lets anyone edit, disable or delete a site: that stays with its owner and administrators.

### Step 1 — Air Calibration

1. Lift the sensor out of the water and let it hang in open air. Wait for a fresh reading.
2. Check the live voltage: it must be inside the valid band and not reported as `under_range` / `over_range`.
3. Press **Run Air Calibration** and confirm. A 30-second overlay opens (*Calibrating... 30 s*, a progress bar, *Keep the probe still in open air and do not touch the cable*).
   - The dashboard sends `AIR_CAL=START`. The controller waits 2 s, then averages 28 s of readings (1-second averages). It accepts the result when it has ≥ 150 samples, the average is 0.70–0.88 V and the 1-second averages differ by ≤ 3 mV. It then stores the zero, counts the calibration and answers `applied` with the average.
   - The app saves that average (`POST …/air-calibration`, `source: "controller"`, audited `GROUND_AIR_CALIBRATION`). The status becomes VALID and the overlay shows **✓ Calibration complete**.
   - A rejection shows **✗ Calibration failed** with the reason: `out_of_air_window` (not an open-air value), `not_steady` (probe moving), `insufficient_samples` or `sensor_fault`. Nothing is stored.
   - Older controllers answer `AIR_CAL=START` with `unknown_key` / `invalid_number`. The dashboard then averages 30 s of telemetry itself, applies the same checks (≥ 5 readings, 0.70–0.88 V, ≤ 3 mV), saves it (`source: "dashboard"`) and sends `AIR_CAL=<V>` (4 dp).
4. With a sensor fault the step is refused: *"Connect sensor in open air before running Air Calibration."* The API refuses it too (`409 SENSOR_FAULT`, audited `GROUND_AIR_CALIBRATION_REFUSED`), including when the backend's own latest telemetry for the site shows the fault.

### Step 2 — Site Dimensions & Correction

1. Enter **Total Wire Length** (yellow), **Casing Height Above Ground** (green) and **Correction Factor** (signed, e.g. `+0.15` or `-0.20`).
2. Check the live preview: sensor depth below ground, water depth and Water Level (m BGL) from the current voltage.
3. Press **Save & Send to Controller** and confirm.
   - The app saves the values (`PUT`, audited `GROUND_CALIBRATION_SAVED`). The air zero is not changed by this step.
   - The dashboard then sends `WIRE`, `CASING` and `CORRECTION`, one after the other, and shows each ACK. When the controller's telemetry reports a value back, the command is marked verified.

Limits (API, dashboard and firmware): wire 0.1–1000 m, casing 0–20 m and below the wire length, correction −60…+60 m, air zero 0.35–1.50 V, density 900–1300 kg/m³. Values are rounded to the millimetre (0.1 mV for the air zero, 0.1 kg/m³ for the density).

### Advanced (Dip Meter Match & Water Density)

A collapsed section under Step 2.

- **Match to Dip Meter**: measure the water level with a dip meter (m below ground) and enter it. Press **Match**. The new correction is `dip − raw BGL`, so the displayed BGL equals the dip meter.
  - It is refused when the difference is over ±2.00 m (*"Difference too large. Please verify Wire Length and Casing Height."*), on a sensor fault, or when the probe is not under water.
  - The API computes the correction itself from its own live reading when it has one less than a minute old. The change is audited as `GROUND_CALIBRATION_DIP_MATCH` (refusals as `…_REFUSED`) and recorded in the history as `dip-meter-match`.
  - The dashboard then sends `CORRECTION=` and updates the Step 2 field.
- **Water Density**: enter the density and press **Save Density**. It is saved (`PUT`, with the site dimensions) and sent as `DENSITY=<kg/m³>`. Leave it at 1000 for fresh water.

## API

The dashboard runs in a sandbox without `allow-same-origin` (GM-02). It has no storage and no token. Calibration is therefore stored by the API, one record per site, kept under the site's owner. The owner, every user the site is shared with and the administrators read and update that same record; each change is attributed to the person who made it. The site key is the site's MQTT topic root. A site the caller cannot access answers `404 SITE_NOT_FOUND`.

| Request | Who | What |
|---|---|---|
| `GET /api/ground-monitoring/calibration/:siteKey` | SCADA page + Ground Monitoring module, on a site you can access | The saved calibration, or the factory defaults (`persisted: false`, status REQUIRED) |
| `PUT /api/ground-monitoring/calibration/:siteKey` | + Ground Monitoring Calibration permission | Step 2: `{ wireLengthM, casingHeightM?, correctionM?, waterDensityKgM3?, notes?, dipMeterBglM? }` (omitted casing / correction = 0; omitted density = the stored one). With `dipMeterBglM`: Match to Dip Meter |
| `POST /api/ground-monitoring/calibration/:siteKey/air-calibration` | + Ground Monitoring Calibration permission | Step 1: `{ airZeroVoltageV?, levelStatus?, source?, samples?, spreadMv? }`. `source` is `instant` (default; the voltage sent, or the backend's live voltage when omitted), `controller` (the controller's 30 s average) or `dashboard` (the dashboard's 30 s average). The 30 s sources must lie in 0.70–0.88 V; `dashboard` also needs ≥ 5 samples and a spread ≤ 3 mV. Refusals: `400 OUT_OF_AIR_WINDOW` / `INSUFFICIENT_SAMPLES` / `NOT_STEADY`, audited |
| `POST /api/ground-monitoring/calibration/:siteKey/restore-factory` | + Ground Monitoring Calibration permission | Air zero 0.500 V, correction 0, status REQUIRED; wire and casing kept |
| `POST /api/ground-monitoring/command` | Ground Monitoring Calibration permission, on a site you can access | `AIR_CAL` (a voltage, 4 dp, or `START`), `WIRE`, `CASING`, `CORRECTION`, `DENSITY` to `{site}/calibration/cmd` (QoS 1, rate limited, audited) |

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

`firmware/groundwater_glt500t/` stores `air_zero_v`, `wire_length_m`, `casing_height_m`, `correction_m` and the water density in NVS, computes the same BGL and field status, and accepts `AIR_CAL[=V]`, `AIR_CAL=START` (4G sketch: the 30-second routine), `WIRE=`, `CASING=`, `CORRECTION=`, `DENSITY=` and a combined JSON object on `{site}/calibration/cmd`, acknowledging each on `{site}/calibration/ack`. Telemetry also carries `head_m`, `dtw_m`, `noise_mv`, `water_density_kg_m3` and `field_status`. See its [README](../firmware/groundwater_glt500t/README.md). That README also covers:

- the brownout-safe NVS storage (CRC and a backup slot; defaults written only on a blank first boot);
- the upload settings that keep NVS ("Erase All Flash Before Sketch Upload: Disabled", Partition Scheme "Default 4MB with spiffs").

The saved record is the source of truth. The backend pushes it back to a registered controller when the controller:

- comes online;
- reboots;
- reports other values.

Each restore is audited as `GROUND_CALIBRATION_AUTO_RESTORED`. The record follows the site through every owner change.

## Testing procedure

### Automated

```bash
cd backend  && npx -p node@22 -- node --test --require ts-node/register "src/**/*.test.ts"   # groundCalibration / groundMonitoringMqtt
cd frontend && npm test                                                                       # tests/groundCalibration / groundMonitoring
```

### Bench test

Use a sensor, or a voltage source on the analog input.

1. Apply a steady **0.81 V** (sensor in open air). Run Air Calibration and wait 30 s. Expected: *✓ Calibration complete*, air zero `0.8100 V`, status VALID, controller ACK for `AIR_CAL`. Banner: *not_submerged* (amber).
2. Enter wire `52`, casing `0.6`, correction `-0.2`. Expected preview at 0.81 V: head `0.00 m`, DTW `52.00 m`, BGL `51.20 m`.
3. Apply **1.81 V**. Expected: head `30.00 m`, DTW `22.00 m`, BGL `21.20 m`, banner *Reading is valid*. Save & Send; expect ACKs for `WIRE`, `CASING`, `CORRECTION`.
4. Advanced › Match to Dip Meter `21.50`. Expected: correction `+0.100`, BGL `21.50 m`, ACK for `CORRECTION`. A dip of `25` is refused (difference over ±2 m).
5. Advanced › Water Density `1025`, Save Density. Expected at 1.81 V: head `29.27 m`, ACK for `DENSITY`. Set it back to `1000`.
6. Apply **0.70 V** (below the air zero by > 0.15 m of head). Expected banner *below_air_zero*, no level.
7. Apply **0.20 V** or **2.80 V**. Expected: Water Level `—` with *out_of_range*; Run Air Calibration is refused.
8. Run Air Calibration while varying the voltage by more than 3 mV. Expected: *✗ Calibration failed*, `not_steady`; the air zero is unchanged.
9. Reset to Factory. Expected: air zero `0.500 V`, correction `0`, status REQUIRED; wire and casing unchanged; history keeps the earlier values.
