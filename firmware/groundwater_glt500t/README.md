# GLT500T calibration module for the groundwater ESP32

`glt500t_calibration.h` is a header-only module for the groundwater controller. It keeps the GLT500T level-sensor calibration in ESP32 NVS and applies the same rules as the SCADA dashboard and the SpaceIoT API, so the controller and SCADA report the same level.

The repository has no groundwater controller sketch. This module is self-contained and ready to `#include` into that sketch. It does not read the ADC and does not touch any pin, relay or other sensor channel. The sketch passes in the probe voltage it already measures, so existing pin mappings, wiring and relay logic stay as they are.

The full procedure is in [docs/glt500t-calibration.md](../../docs/glt500t-calibration.md).

## Sensor

| | |
|---|---|
| Model | GLT500T submersible level transmitter |
| Range | 0–60 mH2O |
| Output | 0.5–2.5 V DC (factory zero 0.501 V, full scale 2.5 V) |
| Supply | 3–5 V DC |
| Wires | Yellow = pressure signal → analog input · Green = power ground → GND |

## What is stored

| NVS key (namespace `glt500t`) | Meaning |
|---|---|
| `profile` | 0 = factory, 1 = field |
| `v0` | actual zero voltage V0 (open air) |
| `v1` | actual span voltage V1 at the reference head |
| `h1` | known reference head H1, m of water |
| `depth` | sensor installation depth, m |
| `range` | sensor range; must equal 60 or the record is refused |
| `verified` | the calibration was saved and confirmed by an operator (status VALID) |

The factory constants (0.501 V, 2.5 V, 60 m, the electrical band and the fault thresholds) are `constexpr` in flash and are never written. `load()` and `save()` refuse a record that fails `validate()`. A corrupted or partial NVS record therefore falls back to the factory profile and never produces a wrong level.

## API

```cpp
#include "glt500t_calibration.h"

glt500t::Calibration cal;          // factory defaults until load() succeeds
glt500t::RollingWindow window;     // last 60 s of samples: stability and disconnection checks

void setup() {
  glt500t::load(cal);
}

void loop() {
  float v = readProbeVolts();                       // your existing ADC code, unchanged
  window.add(v, millis());
  glt500t::Reading r = glt500t::evaluate(v, cal, window, /*online=*/true, millis());
  if (r.valid) {
    // r.headM, r.bglM (negative = water above ground: r.aboveGround, not clamped)
  } else {
    // r.faults: FAULT_ADC_BELOW_LIMIT, FAULT_SENSOR_DISCONNECTED, FAULT_OUTPUT_UNSTABLE, …
  }
}

// Optional, for a firmware that adds this command (v2.0.1 does not):  GLT500T_CAL={"model":"GLT500T","profile":"field","v0":0.82,"v1":1.5,"h1":20,"depth":50,"range":60}
void onCalibrationCommand(const char* payload) {
  if (glt500t::handleCommand(payload, cal)) { /* stored in NVS; acknowledge */ }
}
```

| Function | Purpose |
|---|---|
| `validate(cal)` | Error bit flags (`ERR_*`), using the API's error codes. |
| `coefficients(cal)` | Coefficients of the active profile only. Factory and field values are never mixed. |
| `headFromVoltage(v, k)`, `bglFromHead(depth, h)` | The two-point formula and the BGL. |
| `evaluate(v, cal, window, online, nowMs)` | Head, BGL, fault flags (`FAULT_*`) and warning flags (`WARN_*`). |
| `load(cal)`, `save(cal)`, `restoreFactory(cal)` | NVS storage. |
| `toJson(cal, buf, len)`, `fromJson(json, cal)` | JSON with the same keys as the dashboard's `toDeviceConfig()`. |
| `handleCommand(payload, cal)` | Handles the `GLT500T_CAL=` command and stores the result. |

## Sending calibration from the dashboard

The dashboard does not send `GLT500T_CAL=`. Ground Monitoring commands go through `POST /api/ground-monitoring/command`, which accepts only `WIRE` and `CORRECTION`, the commands of firmware v2.0.1 (see [docs/ground-monitoring-broker-migration.md](../../docs/ground-monitoring-broker-migration.md)). A firmware that adopts `handleCommand()` needs the command added to that whitelist first, with the same validation, role check and audit.

## Keeping the three copies identical

The same rules live in:

- `backend/src/services/glt500tCalibration.ts` (canonical);
- `frontend/public/ground-monitoring/glt500t-calibration.js` (dashboard);
- this header.

`backend/src/__tests__/groundCalibration.test.ts` checks that every `GLT500T_*` constant here equals the backend spec. It also checks that this header calls no pin, ADC or relay functions. Change a rule in all three copies.

This header has not been compiled in CI: no Arduino toolchain runs in this repository. Build it once with the controller sketch (ESP32 Arduino core 2.x or 3.x) before deploying.
