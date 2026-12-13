# GLT500T level sensor calibration

How SCADA › Ground Monitoring turns the GLT500T probe voltage into water head and water level below ground (BGL), how a field engineer calibrates it, and how to test it and undo it.

## The sensor

| | |
|---|---|
| Model | GLT500T submersible level transmitter |
| Range | 0–60 mH2O |
| Output | 0.5–2.5 V DC: factory zero **0.501 V**, full scale **2.5 V** |
| Supply | 3–5 V DC |
| Wires | **Yellow** = pressure signal → controller analog input · **Green** = power ground → GND |
| Defaults | installation depth 50 m, cable length 50 m |
| Electrical band | 0.20–3.10 V at the ADC. Outside it the reading is a fault, never a level. |

These constants are fixed in one place per runtime, and a test keeps the three places identical:

- `backend/src/services/glt500tCalibration.ts` (canonical: API validation and reports);
- `frontend/public/ground-monitoring/glt500t-calibration.js` (dashboard);
- `firmware/groundwater_glt500t/glt500t_calibration.h` (ESP32, NVS).

`backend/src/__tests__/groundCalibration.test.ts` runs the dashboard module on the same inputs as the backend module and compares the results. It also compares the firmware constants with the backend spec.

## Formulas

Exactly one profile is active. Factory and field coefficients are never mixed.

**Factory profile**

```
H = ((V − 0.501) / (2.5 − 0.501)) × 60          gain = 60 / 1.999 = 30.0150 m/V, offset = 0
```

**Field two-point profile**

```
H = ((V − V0) / (V1 − V0)) × H1
offsetV   = V0 − 0.501                          (shown in the report)
gainMPerV = H1 / (V1 − V0)
```

- V0 is the actual zero voltage, measured with the sensor in open air.
- V1 is the actual span voltage, measured with the sensor at the known reference head H1 (m of water).
- The server recomputes the offset and the gain on every save. Values sent by a client are ignored.

**Water level below ground**

```
BGL = installationDepthM − H                    shown as "20.00 m BGL"
```

Example: a 30 m head with the sensor at 50 m gives `20.00 m BGL`.

If H is greater than the installation depth, BGL is negative: the water is above ground level (artesian or flooded), or the depth is wrong. The value is shown as it is (for example `-2.00 m BGL`), with a warning badge. It is never clamped.

## Status card

The **Sensor status — GLT500T** card on the Live Data tab shows these readings:

- live sensor voltage;
- raw ADC voltage (when the controller reports one);
- calibrated water head;
- water level;
- installation depth;
- sensor range;
- calibration status;
- sensor health;
- last calibration date.

The card's indicator has four colours:

| Indicator | Meaning | Water level shown |
|---|---|---|
| **GREEN** · Calibration valid | Valid reading. Calibration saved and verified (status VALID). | `XX.XX m BGL` |
| **YELLOW** · Calibration required | Valid reading on a calibration that is not verified: factory defaults never saved, or factory calibration just restored. | `XX.XX m BGL` |
| **RED** · Sensor fault | Any fault below. | `INVALID` |
| **GRAY** · Sensor offline | No live link to the controller (stale heartbeat, last will, broker down) or no voltage yet. | `—` |

### Fault detection

A RED reading is never shown as a water level.

| Fault | Rule |
|---|---|
| ADC below electrical limit | V < 0.20 V |
| ADC above electrical limit | V > 3.10 V |
| Sensor disconnected | The last 5 live samples all sit at the same ADC rail (≤ 0.05 V, or ≥ 3.25 V) with σ ≤ 5 mV. This is a sustained open-circuit or short signature. One low value is only "below limit". |
| Output unstable | σ > 10 mV over the last 60 s (at least 5 samples) |
| Invalid calibration points | The active profile's points fail validation, or the stored status is INVALID |
| Zero & span reversed | Field profile with V0 ≥ V1 |
| Out-of-range pressure | H > 60 m |
| Sensor offline | The controller is offline (liveness window or MQTT last will), or the broker is not connected |
| Hydrostatic contact loss / dry | V is below the calibrated zero by more than 0.02 V (the noise margin), **and** the calibration is VALID. With an unverified calibration this is reported as "Below calibrated zero (calibration not verified)". |

Within the noise margin below zero, the head is shown as 0 m with an "at the calibrated zero" note.

A single voltage threshold never decides "dry" or "disconnected".

## Where calibration is stored

The dashboard runs in a sandbox without `allow-same-origin` (GM-02). It has no storage and no token. Calibration is therefore stored by the API, per user and per site. The site key is the site's MQTT topic root.

| Request | Who | What |
|---|---|---|
| `GET /api/ground-monitoring/calibration/:siteKey` | SCADA page + Ground Monitoring module | The saved calibration, or the factory defaults (`persisted: false`, status REQUIRED) |
| `PUT /api/ground-monitoring/calibration/:siteKey` | + engineer / admin / super_admin | Validates and saves; returns the record and the calibration report |
| `POST /api/ground-monitoring/calibration/:siteKey/restore-factory` | + engineer / admin / super_admin | Restores the factory profile and keeps the history |

The SCADA page around the dashboard (`app/scada/ground-monitoring/page.tsx`) makes these calls with `apiFetch`. It answers the dashboard over a schema-checked `postMessage` channel (`lib/groundCalibrationBridge.ts`), and no token ever enters the dashboard.

Opened in its own tab, the dashboard has no app around it. Calibration then shows the factory defaults and cannot be saved.

Every save and restore is written to the ActivityLog (`GROUND_CALIBRATION_SAVED` / `_RESTORED`, module `ground_monitoring`), with before and after values. The record also keeps its last 20 changes in `history`.

### A save is refused when

- V0 ≥ V1 (reversed), or V1 − V0 < 0.05 V;
- H1 is missing, ≤ 0 m or > 60 m;
- V0 or V1 is outside 0.20–3.10 V;
- the installation depth is ≤ 0 m or > 1000 m;
- the cable is shorter than the installation depth, or longer than 1500 m;
- a factory constant (model, range, factory zero or full scale) differs from the spec;
- the measured zero differs from 0.501 V by more than 0.05 V and the operator has not confirmed it. The answer is `409 ZERO_DEVIATION_UNCONFIRMED`.

Warnings are shown but do not block a save:

- the gain differs from the factory gain by more than 50 %;
- the predicted full-scale voltage is above 3.10 V;
- H1 is greater than the installation depth.

## Operator procedure (calibration wizard)

Go to SCADA › Ground Monitoring › **Calibration** › **GLT500T two-point calibration**, with the site selected in the header. You can open the wizard's steps in any order. Nothing is saved until Step 9.

1. **Verify sensor connection.** Yellow goes to the analog input and green to GND. The live voltage must be steady inside 0.20–3.10 V. Tick the wiring check.
2. **Verify supply voltage.** Measure the supply at the sensor terminals (for example `5.00 V DC`) and enter it. 3–5 V DC passes; a ±0.1 V meter tolerance is allowed.
3. **Open-air zero condition.** Lift the sensor out of the water. Keep it dry, still and in open air, with the vented cable unobstructed. Tick the check.
4. **Actual zero voltage (V0).** Press **Capture stable zero**. This takes the mean of the last 60 s, and needs at least 5 samples with σ ≤ 10 mV. You can also type the value from a meter.
   - If V0 differs from 0.501 V by more than 0.05 V, an orange warning shows the offset (for example `+0.319 V`).
   - The zero is accepted only after you tick that the sensor really was in open air.
5. **Known reference head (H1).** Lower the sensor to a known head below the water surface, measured independently (for example with a dip meter), or use a calibrated water column or pressure calibrator. Enter H1 in metres of water (> 0, ≤ 60). Step 6 is blocked until H1 is valid.
6. **Span voltage (V1).** With the sensor held at H1, press **Capture stable span**, or type V1.
7. **Coefficients.** Check the installation depth and cable length, and add notes (dip-meter reading, technician). The step shows:
   - the offset;
   - the gain;
   - the live head;
   - the predicted water level with the new coefficients.
8. **Validate.** Runs every check above against the live reading. Fix the errors; review the warnings.
9. **Confirm and save.** Tick the operator confirmation and press **Save field calibration**.
   - The server validates again and saves.
   - The field profile becomes active, and the status becomes VALID (GREEN).
   - The dashboard has no "send to device" step: firmware v2.0.1 accepts only `WIRE` and `CORRECTION` (Calibration › Firmware calibration). The two-point calibration is applied in the dashboard and stored by the app.
10. **Report.** Copy or print the calibration report. It is also in the API response and the audit log.

### Switching profile

The **Factory / Field** switch in the settings panel changes the active profile only. Switching to Field needs a valid saved field calibration, and asks you to confirm any zero deviation. Switching to Factory keeps the field points but does not use them. Pressing **Factory** while an unverified factory profile is active (status REQUIRED) marks it verified, after a confirmation.

## Restoring the factory calibration

1. Calibration › **GLT500T two-point calibration** › **GLT500T SENSOR CALIBRATION** › **Restore Factory Calibration**, then confirm the dialog. This needs the engineer, admin or super_admin role.
2. The API sets the active profile to `factory`:
   - V0, V1 and H1 are cleared from the active record;
   - the installation depth and cable length are kept;
   - the offset becomes 0 and the gain 30.0150 m/V;
   - the status becomes **REQUIRED**, so the card turns YELLOW.
3. The previous field calibration is kept in the record's history, and the restore is audited (`GROUND_CALIBRATION_RESTORED`).
4. On a controller running the ESP32 module, call `glt500t::restoreFactory(cal)` (the firmware itself; there is no MQTT command for it in firmware v2.0.1).
5. Verify the factory curve against a dip-meter reading. Then press **Factory** in the profile switch and confirm *Mark the FACTORY calibration as verified*. The status becomes VALID (GREEN).

Over the API:

```
POST /api/ground-monitoring/calibration/<url-encoded topic root>/restore-factory
```

## Testing procedure

### Automated

```bash
cd backend  && npx -p node@22 -- node --test --require ts-node/register "src/**/*.test.ts"   # groundCalibration.test.ts
cd frontend && npm test                                                                       # tests/groundCalibration.test.mjs
```

### Bench test with the 0.82 V zero-offset scenario

Use a sensor, or a voltage source on the analog input, that reads **0.82 V** in open air.

1. Steps 1–3. The status card shows YELLOW with factory defaults: 0.82 V gives H = 9.57 m on the factory curve.
2. Step 4: capture the zero.
   - Expected: V0 = `0.820` and the warning *"Measured zero 0.820 V does not match factory zero 0.501 V (+0.319 V offset)"*.
   - Step 8 lists *"Confirm that the sensor was in open air before saving."*
3. Step 5: enter H1 = `20`. Step 6: apply 20 m of head (or 1.500 V) and capture V1 = `1.500`.
4. Step 7, expected values:
   - offset `+0.319 V`;
   - gain `29.4118 m/V`;
   - at 1.160 V, head `10.00 m` and predicted water level `40.00 m BGL` (50 m depth).
5. Step 9 without ticking the zero confirmation: the save is refused locally. A direct API call without `zeroDeviationAcknowledged` answers `409 ZERO_DEVIATION_UNCONFIRMED`.
6. Tick the confirmation and the operator check, then save. Expected:
   - status VALID and a GREEN card;
   - the report below;
   - an ActivityLog entry with `zeroDeviationAcknowledged: true`.
7. Fault checks:
   - 0.700 V (below the 0.82 V zero by more than 0.02 V) → RED, *Hydrostatic contact loss / dry warning*, `INVALID`;
   - 0.15 V → *ADC below electrical limit*;
   - 0 V held for 5 samples → *Sensor disconnected*;
   - an alternating 1.1/1.3 V signal → *Output unstable*.
8. Swap V0 and V1 (1.5 / 0.82) and try to save. Expected: *Zero and span are reversed*, nothing stored.
9. Restore factory. Expected:
   - factory profile, status REQUIRED, YELLOW card;
   - the history still holds the 0.82 V calibration.

## Example calibration report

```
GLT500T SENSOR CALIBRATION REPORT
Site: capuf/glt500t/bw3
Date: 2026-12-13T10:00:00.000Z
Calibrated by: Field Engineer
Action: save
Sensor: GLT500T 0–60 mH2O, factory 0.501–2.500 V

Parameter             Before            After
Active profile        factory           field
Actual zero V0        —                 0.820 V
Actual span V1        —                 1.500 V
Reference head H1     —                 20.00 m
Installation depth    50.00 m           50.00 m
Cable length          50.00 m           55.00 m
Calibration offset    +0.000 V          +0.319 V
Calibration gain      30.0150 m/V       29.4118 m/V
Calibration status    REQUIRED          VALID

Deviation note: Measured zero 0.820 V does not match factory zero 0.501 V (+0.319 V offset). Verify the sensor is in open air at atmospheric pressure before accepting it as zero.
```

## Relation to the controller's own BGL

The Live Data KPIs, the well schematic and the trend show `water_level_bgl_m` as the controller computes it, with its own wire length and correction (set with `WIRE` / `CORRECTION`). The GLT500T card is a separate, independent calculation from the same probe voltage, using the calibration above.

When a controller runs `glt500t_calibration.h` with the same saved calibration, the two values agree.
