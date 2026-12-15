# GLT500T calibration module for the groundwater ESP32

`glt500t_calibration.h` is a header-only module for the groundwater controller. It keeps the GLT500T field calibration in ESP32 NVS and applies the same formula and fault rules as the SCADA dashboard and the SpaceIoT API, so the controller and SCADA report the same water level.

The module is self-contained and ready to `#include` into a controller sketch. It does not read the ADC and does not touch any pin, relay or other sensor channel. The sketch passes in the probe voltage it already measures, so existing pin mappings, wiring and relay logic stay as they are. `glt500t_wifi.ino` in this folder is a reference Wi-Fi sketch that uses it (below).

The field procedure is in [docs/glt500t-calibration.md](../../docs/glt500t-calibration.md).

## Formula

```
sensor_depth_m    = wire_length_m − casing_height_m
water_depth_m     = max(0, ((level_voltage_v − air_zero_v) / 2.0) × 60)
water_level_bgl_m = (wire_length_m − casing_height_m) − water_depth_m + correction_m
```

A level voltage below 0.35 V or above 2.6 V (sensor unplugged, floating ADC input) is reported as `level_status` `under_range` / `over_range`, and no `water_level_bgl_m` is published.

## Reference sketch: `glt500t_wifi.ino` (ESP32 + Wi-Fi)

A complete controller for one well, speaking the protocol the backend reads ([docs/ground-monitoring-broker-migration.md](../../docs/ground-monitoring-broker-migration.md)).

| | |
|---|---|
| Broker | MQTT over TLS only, port 8883, broker root CA checked (`setCACert`, never `setInsecure`) |
| Client | `PubSubClient`, 1024-byte buffer, client id `glt500t-<mac>-<site>`, reconnect backoff 2–60 s |
| Topics | `{prefix}/{siteId}` telemetry every 60 s · `{prefix}/{siteId}/status` `online` / retained LWT `offline` · `…/calibration/cmd` in · `…/calibration/ack` out |
| Level | ADS1115 (`Adafruit_ADS1X15`, I2C 0x48) channel A0, `GAIN_ONE`; level from `glt500t::evaluate()` |
| Temperature | optional: `TEMP_SOURCE_GPIO34` (ESP32 ADC1) or `TEMP_SOURCE_ADS_A1`; off by default. Enabling it requires the two-point volts → °C conversion from the temperature sensor's datasheet. A temperature voltage outside 0.05–3.20 V is reported as `under_range` / `over_range` without a value |
| Commands | `AIR_CAL`, `AIR_CAL=<V>`, `WIRE=<m>`, `CASING=<m>`, `CORRECTION=<±m>` and a combined JSON object, through `glt500t::applyCommand()`; stored in NVS and acknowledged with `cal_count` |
| BGL | `water_level_bgl_m = (wire_length_m − casing_height_m) − water_depth_m + correction_m`, also published: `air_zero_v`, `wire_length_m`, `casing_height_m`, `correction_m`, `level_status` |

A controller upgraded from the WIRE/CORRECTION-only sketch keeps its stored wire length and correction (read once from the old `gwctl` keys).

Every credential is a `REPLACE_WITH_*` placeholder: Wi-Fi SSID and password, broker host, username and password, site id and the broker root certificate. A `static_assert` stops the build until each is set, so a placeholder can never be flashed. Keep the real values out of git.

Libraries: PubSubClient 2.8+, Adafruit ADS1X15 2.x, ESP32 Arduino core 2.x or 3.x.

**Compile status:** not compile-checked. Arduino CLI is not installed on the machine this was written on, and no Arduino toolchain runs in CI. Build it once in the Arduino IDE or with `arduino-cli compile --fqbn esp32:esp32:esp32` (after setting the placeholders) before deploying.

## 4G sketch: `glt500t_ec200u/glt500t_ec200u.ino` (ESP32 + Quectel EC200U-CN)

The same protocol, telemetry and calibration commands as the Wi-Fi sketch, over LTE through the modem's own TLS MQTT stack (`AT+QMT*`). SCADA's Site Calibration actions (`AIR_CAL`, `WIRE`, `CASING`, `CORRECTION`, and Reset to Factory = `AIR_CAL=0.500` + `CORRECTION=0.000`) are each applied, stored in NVS and acknowledged with `"result":"applied"`, so the dashboard shows the controller ACK.

### Wiring

| From | To | Notes |
|---|---|---|
| EC200U-CN TXD | ESP32 GPIO16 (RX2, `MODEM_RX_PIN`) | 3.3 V UART level: use an EC200U board with level shifting (the bare module is 1.8 V) |
| EC200U-CN RXD | ESP32 GPIO17 (TX2, `MODEM_TX_PIN`) | 115200 baud (`MODEM_BAUD`) |
| EC200U-CN PWRKEY | ESP32 GPIO via NPN transistor (`MODEM_PWR_PIN`) | optional; `-1` when the board starts the modem itself |
| EC200U-CN VBAT / GND | 3.8–4.2 V supply rated ≥ 2 A peak / common GND | never from the ESP32 3.3 V pin |
| ADS1115 VDD / GND | ESP32 3.3 V / GND | |
| ADS1115 SDA / SCL | ESP32 GPIO21 / GPIO22 (`I2C_SDA_PIN` / `I2C_SCL_PIN`) | |
| ADS1115 ADDR | GND | address 0x48 |
| ADS1115 A0 | GLT500T **yellow** (level signal, 0.5–2.5 V) | `GAIN_ONE` (±4.096 V) |
| GLT500T **green** | GND | sensor supply 3–5 V DC |
| GLT500T temperature output | ESP32 **GPIO25** (`TEMP_GPIO_PIN`), or ADS1115 A1 with `USE_ADS_FOR_TEMP 1` | 0–3.1 V input; GPIO25 is ADC2, fine here because Wi-Fi is off |

### Upload (Arduino IDE)

1. Boards Manager: install **esp32 by Espressif Systems** (2.x or 3.x). Library Manager: install **Adafruit ADS1X15** (2.x). `Wire` and `Preferences` come with the ESP32 core.
2. Open `glt500t_ec200u/glt500t_ec200u.ino`. The folder already holds `glt500t_calibration.h`; it must stay identical to `../glt500t_calibration.h`, and `backend/src/__tests__/groundCalibration.test.ts` fails if it differs.
3. In the configuration block set `CELL_APN`, `MQTT_HOST`, `MQTT_USER`, `MQTT_PASS` and `MQTT_TOPIC_ROOT` (`capuf/glt500t/<site-id>`, the site registered in SCADA). The sketch does not compile while any `YOUR_*` / `replace-with-*` value is left. Keep the real values out of git.
4. Check `TEMP_V_LOW` / `TEMP_C_LOW` / `TEMP_V_HIGH` / `TEMP_C_HIGH` against your sensor's temperature output. The default, 0.5–2.5 V = 0–100 °C, is a placeholder line, not a datasheet value.
5. Tools › Board: **ESP32 Dev Module**, select the port, Upload. Serial Monitor at 115200 shows the stored calibration and the connection steps (`LOG_AT 1` echoes the AT traffic with the MQTT password masked).

### Behaviour

| | |
|---|---|
| Bring-up | `AT`, `ATE0`, `AT+CMEE=2`, `AT+GSN` (client id `glt500t-<IMEI>`), `AT+CPIN?`, `AT+CEREG?` (home or roaming), `AT+CSQ`, `AT+QICSGP` / `AT+QIACT=1` unless PDP context 1 is already active |
| MQTT | `AT+QMTCFG` version 3.1.1, `pdpcid` 1, `recv/mode` 0,1, `keepalive` 60, clean `session`, `ssl` 1 → context 2; Last Will retained `offline` on `<root>/status`; `AT+QMTOPEN` / `AT+QMTCONN`; subscribe to `<root>/calibration/cmd` at QoS 1; publish retained `online` |
| TLS | `sslversion` 4 (all), `ciphersuite` 0xFFFF, `sni` 1. **`seclevel` 0 by default: encrypted, but the broker certificate is not verified.** For production set `MQTT_TLS_VERIFY_SERVER 1` and paste the broker root CA (HiveMQ Cloud: ISRG Root X1) into `MQTT_ROOT_CA_PEM`; the sketch uploads it to the modem (`AT+QFUPL`, `UFS:glt500t_ca.pem`) and uses `seclevel` 1 |
| Reconnect | `+QMTSTAT`, a failed `+QMTPING`, a PDP deactivation or 3 failed publishes mark the link down; reconnect with a 5 s … 2 min backoff; the modem is restarted (`AT+CFUN=1,1`) after 5 failed attempts. Every AT wait has a timeout |
| Telemetry | every `PUBLISH_INTERVAL_MS` (5 s): `water_level_bgl_m` and `depth_m` (only while the level is in range), `temperature_c` (only while `temperature_status` is `ok`), `level_voltage_v` (mean of the in-range samples since the last publish), `temperature_voltage_v`, `wire_length_m`, `casing_height_m`, `air_zero_v`, `correction_m`, `uptime_s`, `level_status` (`ok`, `under_range`, `over_range`, `adc_error`), `temperature_status`, `cal_count`, `seq`, `signal_csq`, `fw` (`2.1.0-4g`) |
| AIR_CAL | refused (`"result":"rejected"`, reason `sensor <status>: connect sensor in open air`) while the level is `under_range`, `over_range` or `adc_error`; nothing is stored |
| NVS | namespace `glt500t`: `air_zero_v` (default 0.500), `wire_length_m` (**30.000 on first boot**; the SCADA and API factory default is 50 m, and SCADA Step 2 overwrites it), `casing_height_m` (0), `correction_m` (0), `air_cal`, `cal_count` |
| Unknown keys | `KEY=value` with any other key is acknowledged as rejected with reason `unknown_key` |

**Compile status:** not compiled for the ESP32: there is no Arduino toolchain on the machine it was written on, and none in CI. The sketch and the header were host-compiled with GCC (`-Wall -Wextra`, no warnings from them) against stub Arduino / ESP32 headers. A scripted EC200U simulation exercised bring-up, the TLS options in both modes, every calibration command and ACK, the sensor-fault refusals, telemetry and both reconnect paths. Compile it once in the Arduino IDE (or `arduino-cli compile --fqbn esp32:esp32:esp32`) before deploying.

## Sensor

| | |
|---|---|
| Model | GLT500T submersible level transmitter |
| Range | 0–60 mH2O |
| Output | 0.5–2.5 V DC (factory zero 0.500 V, span 2.0 V) |
| Supply | 3–5 V DC |
| Wires | Yellow = pressure signal → analog input · Green = power ground → GND |

## What is stored

| NVS key (namespace `glt500t`) | Meaning | Command |
|---|---|---|
| `air_zero_v` | sensor output in open air (factory 0.500 V until Air Calibration) | `AIR_CAL` / `AIR_CAL=<V>` (0.35–1.5 V) |
| `wire_length_m` | total wire length, top of casing → sensor probe | `WIRE=<m>` (0.1–1000) |
| `casing_height_m` | casing height above ground level | `CASING=<m>` (0–20) |
| `correction_m` | signed correction factor | `CORRECTION=<±m>` (−60 to +60) |
| `air_cal` | 1 once an Air Calibration was captured | |

`load()` and `save()` refuse a record that fails `validate()` (every value in range and the casing below the wire length), so a corrupted NVS record falls back to the factory defaults and never produces a wrong level. The factory constants are `constexpr` in flash and are never written.

## Commands and ACKs

| Payload | Effect | ACK `key` / `value` |
|---|---|---|
| `AIR_CAL` | captures the averaged live level voltage as `air_zero_v`; refused while the sensor is under / over range | `AIR_CAL` / captured V |
| `AIR_CAL=0.812` | stores this air zero (SCADA sends the voltage it saved, so both copies are identical) | `AIR_CAL` / 0.812 |
| `WIRE=52.000` · `CASING=0.600` · `CORRECTION=-0.200` | stores the value | the key / the value |
| `{"air_zero_v":0.81,"wire_length_m":52,"casing_height_m":0.6,"correction_m":-0.2}` | any subset, applied atomically | `CAL` / null |

Rejected commands are acknowledged with `"result":"rejected"` and a `reason`; nothing is stored.

## API

```cpp
#include "glt500t_calibration.h"

glt500t::Calibration cal;          // factory defaults until load() succeeds

void setup() { glt500t::load(cal); }

void loop() {
  float v = readProbeVolts();                       // your existing ADC code, unchanged
  glt500t::Reading r = glt500t::evaluate(v, cal);
  if (r.valid) { /* r.bglM, r.waterDepthM, r.sensorDepthM */ }
  else         { /* glt500t::levelStatusName(r.status): under_range / over_range / no_data */ }
}

void onCalibrationCommand(const char* payload, float liveV) {
  glt500t::CommandResult r = glt500t::applyCommand(payload, cal, liveV, glt500t::levelStatusFromVoltage(liveV));
  if (r.handled) { /* publish the ACK: r.key, r.ok, r.value, r.reason */ }
}
```

## Keeping the three copies identical

The same rules live in:

- `backend/src/services/glt500tCalibration.ts` (canonical);
- `frontend/public/ground-monitoring/glt500t-calibration.js` (dashboard);
- this header (plus a byte-identical copy in `glt500t_ec200u/`, which the Arduino IDE needs in the sketch folder).

`backend/src/__tests__/groundCalibration.test.ts` checks that every `GLT500T_*` constant here equals the backend spec, that this header calls no pin, ADC or relay functions, and that the `glt500t_ec200u/` copy is identical. Change a rule in all three places, then copy the header into `glt500t_ec200u/`.

This header, `glt500t_wifi.ino` and `glt500t_ec200u.ino` have not been compiled in CI: no Arduino toolchain runs in this repository. Build them once (ESP32 Arduino core 2.x or 3.x) before deploying.
