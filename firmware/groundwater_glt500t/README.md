# GLT500T calibration module for the groundwater ESP32

`glt500t_calibration.h` is a header-only module for the groundwater controller. It keeps the GLT500T field calibration in ESP32 NVS and applies the same formula and fault rules as the SCADA dashboard and the SpaceIoT API, so the controller and SCADA report the same water level.

The module is self-contained and ready to `#include` into a controller sketch. It does not read the ADC and does not touch any pin, relay or other sensor channel. The sketch passes in the probe voltage it already measures, so existing pin mappings, wiring and relay logic stay as they are. `glt500t_wifi/glt500t_wifi.ino` is a reference Wi-Fi sketch that uses it (below); its folder holds an identical copy of the header, because Arduino IDE only builds files inside the sketch folder (`backend/src/__tests__/auditFixBatch1.test.ts` fails if the copy differs).

The field procedure is in [docs/glt500t-calibration.md](../../docs/glt500t-calibration.md).

## Formula

```
head_m (depth_m)  = ((level_voltage_v − air_zero_v) / 2.0) × 60 × (1000 / water_density_kg_m3)
dtw_m             = wire_length_m − head_m
bgl_raw_m         = dtw_m − casing_height_m
water_level_bgl_m = bgl_raw_m + correction_m
```

The head is not clamped: below the air zero it goes negative, and the field status says why. `water_density_kg_m3` is 1000 unless set (900–1300).

A level voltage below 0.35 V or above 2.6 V (sensor unplugged, floating ADC input) is reported as `level_status` `under_range` / `over_range`, and no `water_level_bgl_m` is published.

### Field status

`field_status` (telemetry) names the banner SCADA shows. The first that applies wins:

| `field_status` | When | Level shown |
|---|---|---|
| `adc_error` | the ADS1115 failed 5 reads in a row | no |
| `out_of_range` | level voltage outside 0.35–2.60 V | no |
| `below_air_zero` | head < −0.15 m | no |
| `check_cable_length` | DTW < −0.05 m (more water above the probe than the wire allows) | yes, flagged |
| `not_submerged` | head < 0.02 m (warning) | yes |
| `ok` | "Reading is valid" | yes |

## Reference sketch: `glt500t_wifi.ino` (ESP32 + Wi-Fi)

A complete controller for one well, speaking the protocol the backend reads ([docs/ground-monitoring-broker-migration.md](../../docs/ground-monitoring-broker-migration.md)).

| | |
|---|---|
| Broker | MQTT over TLS only, port 8883, broker root CA checked (`setCACert`, never `setInsecure`) |
| Client | `PubSubClient`, 1024-byte buffer, client id `glt500t-<mac>-<site>`, reconnect backoff 2–60 s |
| TLS version | ESP32 core 3.x: TLS 1.2 only. Core 2.x also has TLS 1.0 and 1.1 compiled in, and `WiFiClientSecure` cannot turn them off, so build with core 3.x |
| Watchdog | the task watchdog restarts the ESP32 when the loop hangs for 150 s (see [Watchdog](#watchdog)) |
| Topics | `{prefix}/{siteId}` telemetry every 60 s · `{prefix}/{siteId}/status` `online` / retained LWT `offline` · `…/calibration/cmd` in · `…/calibration/ack` out |
| Level | ADS1115 (`Adafruit_ADS1X15`, I2C 0x48) channel A0, `GAIN_ONE`; level from `glt500t::evaluate()` |
| Temperature | optional: `TEMP_SOURCE_GPIO34` (ESP32 ADC1) or `TEMP_SOURCE_ADS_A1`; off by default. Enabling it requires the two-point volts → °C conversion from the temperature sensor's datasheet. A temperature voltage outside 0.05–3.20 V is reported as `under_range` / `over_range` without a value |
| Commands | `AIR_CAL`, `AIR_CAL=<V>`, `WIRE=<m>`, `CASING=<m>`, `CORRECTION=<±m>`, `DENSITY=<kg/m³>` and a combined JSON object, through `glt500t::applyCommand()`; stored in NVS and acknowledged with `cal_count`. `AIR_CAL=START` is answered `rejected` (`unsupported: …`): the dashboard then averages 30 s of telemetry itself |
| BGL | the formula above; also published: `air_zero_v` (4 dp), `wire_length_m`, `casing_height_m`, `correction_m`, `water_density_kg_m3`, `depth_m` / `head_m`, `dtw_m`, `level_status`, `field_status` |

A controller upgraded from the WIRE/CORRECTION-only sketch keeps its stored wire length and correction (read once from the old `gwctl` keys).

Every credential is a `REPLACE_WITH_*` placeholder: Wi-Fi SSID and password, broker host, username and password, site id and the broker root certificate. A `static_assert` stops the build until each is set, so a placeholder can never be flashed. Keep the real values out of git.

Put the real values in **`glt500t_wifi/glt500t_secrets.h`** (create it next to the `.ino`; `firmware/**/glt500t_secrets.h` is git-ignored). The sketch includes it when present, and each value there overrides the placeholder:
```cpp
#define WIFI_SSID      "your-ssid"
#define WIFI_PASSWORD  "your-wifi-password"
#define MQTT_HOST      "your-cluster.s1.eu.hivemq.cloud"
#define MQTT_USERNAME  "your-username"
#define MQTT_PASSWORD  "your-password"
#define SITE_ID        "your-site-id"
#define MQTT_ROOT_CA   "-----BEGIN CERTIFICATE-----\n" \
                       "...\n" \
                       "-----END CERTIFICATE-----\n"
```

Libraries: PubSubClient 2.8+, Adafruit ADS1X15 2.x, ESP32 Arduino core 2.x or 3.x.

**Compile status:** compiles with `arduino-cli compile --fqbn esp32:esp32:esp32` (esp32 core 3.1.3, Adafruit ADS1X15 2.6.2) with `MQTT_TLS_VERIFY_SERVER 1`: 363 088 bytes flash (27 %), 24 424 bytes RAM (7 %). It is not compiled in CI. A scripted EC200U host simulation (GCC, stub Arduino / ESP32 headers, `-Wall -Wextra`, no warnings) exercises bring-up, the TLS options in both modes (with verification it checks the uploaded CA bytes and the `cacert` / `seclevel` 1 / `ignorelocaltime` options), every calibration command and ACK, the 30-second Air Calibration (success and each rejection), the I2C failure path, the temperature filter, the sensor-fault refusals, telemetry and both reconnect paths.

## 4G sketch: `glt500t_ec200u/glt500t_ec200u.ino` (ESP32 + Quectel EC200U-CN)

The same protocol, telemetry and calibration commands as the Wi-Fi sketch, over LTE through the modem's own TLS MQTT stack (`AT+QMT*`). SCADA's Site Calibration actions (`AIR_CAL=START`, `WIRE`, `CASING`, `CORRECTION`, `DENSITY`, and Reset to Factory = `AIR_CAL=0.500` + `CORRECTION=0.000`) are each applied, stored in NVS and acknowledged with `"result":"applied"`, so the dashboard shows the controller ACK. This sketch also runs the 30-second Air Calibration itself (below).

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
3. Put the real credentials in **`glt500t_ec200u/glt500t_secrets.h`** (create it next to the `.ino`; `firmware/**/glt500t_secrets.h` is git-ignored). The sketch includes it when present, and each value there overrides the placeholder:
   ```cpp
   #define CELL_APN        "your.apn"
   #define MQTT_HOST       "<cluster-id>.s1.eu.hivemq.cloud"
   #define MQTT_USER       "your-hivemq-user"
   #define MQTT_PASS       "your-hivemq-password"
   #define MQTT_TOPIC_ROOT "capuf/glt500t/<site-id>"   // the site registered in SCADA
   // MQTT_TLS_VERIFY_SERVER defaults to 1 (verify the broker certificate, seclevel 1); no line needed
   ```
   `CELL_APN_USER` / `CELL_APN_PASS` can go there too. The sketch does not compile while any `YOUR_*` / `replace-with-*` value is left. Never put real values in the `.ino` itself.
4. Check `TEMP_V_LOW` / `TEMP_C_LOW` / `TEMP_V_HIGH` / `TEMP_C_HIGH` against your sensor's temperature output. The default line is 0.5–2.5 V = 0–60 °C.
5. Tools › Board: **ESP32 Dev Module**, select the port, Upload. Serial Monitor at 115200 shows the stored calibration, `NVS calibration: <status>` (below) and the connection steps (`LOG_AT 1` echoes the AT traffic with the MQTT password masked).

**Upload settings that keep the calibration** (both sketches). The calibration lives in the NVS partition, and these settings decide whether an upload keeps it:

| Tools menu | Setting | Why |
|---|---|---|
| Erase All Flash Before Sketch Upload | **Disabled** | Enabled wipes NVS: the controller boots blank and runs on factory values until SCADA restores it |
| Partition Scheme | **Default 4MB with spiffs** (keep it unchanged) | A different scheme can move or resize the `nvs` partition, which loses the stored record |
| ESP32 core (Boards Manager) | do not downgrade | The core erases NVS at start-up when it finds a newer NVS format or no free pages (`initArduino`) |

If NVS is lost anyway, the backend pushes the calibration saved in SCADA back to the controller as soon as it reports (auto-restore, below).

### Behaviour

| | |
|---|---|
| Bring-up | `AT`, `ATE0`, `AT+CMEE=2`, `AT+GSN` (client id `glt500t-<IMEI>`), `AT+CPIN?`, `AT+CEREG?` (home or roaming), `AT+CSQ`, `AT+QICSGP` / `AT+QIACT=1` unless PDP context 1 is already active |
| MQTT | `AT+QMTCFG` version 3.1.1, `pdpcid` 1, `recv/mode` 0,1, `keepalive` 60, clean `session`, `ssl` 1 → context 2; Last Will retained `offline` on `<root>/status`; `AT+QMTOPEN` / `AT+QMTCONN`; subscribe to `<root>/calibration/cmd` at QoS 1; publish retained `online` |
| TLS | `sslversion` 3 (TLS 1.2 only), `ciphersuite` 0xFFFF, `sni` 1. The `.ino` defaults to `MQTT_TLS_VERIFY_SERVER 1`: the sketch uploads `MQTT_ROOT_CA` to the modem (`AT+QFUPL`, `UFS:glt500t_ca.pem`) and uses `seclevel` 1. `MQTT_ROOT_CA` defaults to ISRG Root X1 (SHA-256 `96:BC:EC:06:…:08:C6`), the root of HiveMQ Cloud `*.s1.eu.hivemq.cloud:8883`; define your own PEM there for another broker. A `static_assert` refuses `MQTT_TLS_VERIFY_SERVER 1` without a PEM root CA. Development only: `seclevel` 0 (encrypted, broker certificate not verified) needs both `#define MQTT_TLS_VERIFY_SERVER 0` and `#define MQTT_TLS_INSECURE_DEV_ONLY 1` in `glt500t_secrets.h`; `0` alone fails to compile, and the build prints a warning |
| Reconnect | `+QMTSTAT`, a failed `+QMTPING`, a PDP deactivation or 3 failed publishes mark the link down; reconnect with a 5 s … 2 min backoff; the modem is restarted (`AT+CFUN=1,1`) after 5 failed attempts. Every AT wait has a timeout |
| Watchdog | the task watchdog restarts the ESP32 when the loop hangs for 150 s; it is fed inside every AT wait, so a slow network never triggers it (see [Watchdog](#watchdog)) |
| Level signal | ADS1115 A0 every 20 ms into a 64-sample ring; `level_voltage_v` is its trimmed mean (lowest and highest 8 dropped), `noise_mv` its standard deviation. `Wire.setTimeOut(50)`: a hung I2C bus never stalls the loop; 5 failed reads in a row → `level_status` / `field_status` `adc_error` |
| Temperature | 0.5–2.5 V = 0–60 °C; 32-sample block averages (every 50 ms), smoothed with an EMA (α 0.15) |
| Telemetry | every `PUBLISH_INTERVAL_MS` (5 s): `water_level_bgl_m`, `depth_m`, `head_m`, `dtw_m` (only while the level is in range), `temperature_c` (only while `temperature_status` is `ok`), `level_voltage_v`, `noise_mv`, `temperature_voltage_v`, `wire_length_m`, `casing_height_m`, `air_zero_v`, `correction_m`, `water_density_kg_m3`, `uptime_s`, `level_status` (`ok`, `under_range`, `over_range`, `adc_error`), `temperature_status`, `field_status`, `cal_count`, `seq`, `signal_csq`, `fw` (`2.3.1-4g`) |
| `AIR_CAL=START` | the 30-second Air Calibration, non-blocking (telemetry and MQTT keep running): 2 s settle, then 28 s of 1-second averages. Accepted when ≥ 150 samples were collected, the average is 0.70–0.88 V and the spread of the 1-second averages is ≤ 3 mV: saved to NVS, `cal_count` + 1, ACK `applied` with the average (4 dp). Otherwise ACK `rejected` with reason `out_of_air_window`, `not_steady`, `insufficient_samples` or `sensor_fault`, and nothing is stored. A second AIR_CAL while one runs → `busy` |
| AIR_CAL | a live capture (`AIR_CAL=START` or bare `AIR_CAL`) is refused (`"result":"rejected"`; reason `sensor_fault` for `START`, else `sensor <status>: connect sensor in open air`) while the level is `under_range`, `over_range` or `adc_error`; nothing is stored. A stored value (`AIR_CAL=<V>`, the JSON `air_zero_v`: SCADA's restore and Reset to Factory) is applied whatever the probe reads |
| NVS | namespace `glt500t` (see [What is stored](#what-is-stored)); defaults (`wire_length_m` **30.000**, the SCADA and API factory default being 50 m) are written only on a blank first boot, never over a stored record; `cal_count` |
| Unknown keys | `KEY=value` with any other key is acknowledged as rejected with reason `unknown_key` |

**Compile status:** both sketches (2.3.0) compile with `arduino-cli compile --fqbn esp32:esp32:esp32 --warnings all` (arduino-cli 1.6.0, ESP32 core 3.1.3, Adafruit ADS1X15 2.6.2), with no warnings from the calibration header. This ran on a developer machine, not in CI. The NVS storage is also tested on the host (`host_tests/`, below). Earlier, a scripted EC200U simulation exercised bring-up, the TLS options in both modes, every calibration command and ACK, the 30-second Air Calibration (success and each rejection), the I2C failure path, the temperature filter, the sensor-fault refusals, telemetry and both reconnect paths.

## Watchdog

Both sketches (2.3.1) start the ESP32 task watchdog in `setup()` with `WDT_TIMEOUT_S` 150, as the 4G I/O controller does. If the loop stops, for example in the ADS1115 library, which waits forever when the ADC disappears in the middle of a reading, the ESP32 restarts by itself. The calibration in NVS is kept, and the next boot prints `Restarted by the watchdog: the last run hung`. An Air Calibration that was running is lost and has to be started again.

2.3.1 compiles against ESP32 core 3.1.3 and 2.0.17 but has not run on hardware yet. Bench test before it goes to a site:

1. Flash the unit and check that it connects to the broker and that telemetry shows `fw` `2.3.1-4g` or `2.3.1-wifi`.
2. Leave it running for at least 10 minutes with the antenna or router off. It must keep retrying without the watchdog message, then reconnect.
3. On the bench only, add `if (millis() > 60000) while (true) {}` as the first line of `loop()` and flash. The unit must restart about 150 s after it hangs, print the watchdog message and connect again. Remove the line and flash again.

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
| `dens` | water density, kg/m³ (1000 when missing) | `DENSITY=<kg/m³>` (900–1300) |
| `air_cal` | 1 once an Air Calibration was captured | |
| `cal_crc` | CRC-32 of the five values and `air_cal`, written last | |
| `cal_bak` | backup copy of the whole record (36-byte blob: magic, version, values, CRC), written first | |

**Brownout- and upgrade-safe storage** (header 2.3.0; namespace and key names unchanged, so older records load as they are):

- `save()` writes the `cal_bak` backup first, then the five values and `air_cal`, then `cal_crc`. Each NVS write is atomic, so power lost at any point leaves either a complete primary record (CRC matches) or a complete backup.
- `load(cal, &status)` reads each field on its own. A missing or out-of-range field keeps the caller's default; it no longer throws away the whole record. A casing at or above the wire length resets only the casing. The status is reported on the serial port:
  - `ok`: the CRC matches (the backup is refreshed if it differs);
  - `recovered_from_backup`: the primary was damaged mid-save, and the backup is copied back;
  - `migrated`: a record from firmware older than 2.3.0 (no CRC); valid fields are kept, and the CRC and backup are added;
  - `salvaged`: both slots were damaged; every field still valid is kept;
  - `blank`: nothing is stored; only now do the sketches write the defaults;
  - `nvs_error`: NVS could not be opened; nothing is written.
- Downgrading to firmware older than 2.3.0 still reads the same keys. Its saves leave `cal_crc` and `cal_bak` stale, so after upgrading again the newer backup is taken. Re-send the calibration from SCADA after a downgrade and an upgrade, or let the auto-restore do it.

The factory constants are `constexpr` in flash and are never written.

**SCADA is the source of truth.** The backend compares the calibration in telemetry (`air_zero_v`, `wire_length_m`, `casing_height_m`, `correction_m`, `water_density_kg_m3`) with the record saved in SCADA (MongoDB). When a registered controller comes online, reboots (`uptime_s` goes down) or reports different values, the backend sends the saved values back as `AIR_CAL=<V>` / `WIRE` / `CASING` / `CORRECTION` / `DENSITY`. Each restore is audited as `GROUND_CALIBRATION_AUTO_RESTORED`. The values the controller reports are never written into SCADA. See `backend/src/services/groundMonitoringMqttService.ts`.

## Commands and ACKs

| Payload | Effect | ACK `key` / `value` |
|---|---|---|
| `AIR_CAL` | captures the averaged live level voltage as `air_zero_v`; refused while the sensor is under / over range | `AIR_CAL` / captured V |
| `AIR_CAL=START` | the 30-second routine (4G sketch; see above). The header alone answers `rejected`, reason `unsupported: AIR_CAL=START needs the 30 s routine`, and sets `startAirCal` | `AIR_CAL` / average V |
| `AIR_CAL=0.8120` | stores this air zero, rounded to 4 dp (SCADA sends the voltage it saved, so both copies are identical) | `AIR_CAL` / 0.8120 |
| `WIRE=52.000` · `CASING=0.600` · `CORRECTION=-0.200` · `DENSITY=1025.0` | stores the value | the key / the value |
| `{"air_zero_v":0.81,"wire_length_m":52,"casing_height_m":0.6,"correction_m":-0.2,"water_density_kg_m3":1000}` | any subset, applied atomically | `CAL` / null |

Rejected commands are acknowledged with `"result":"rejected"` and a `reason`; nothing is stored.

## API

```cpp
#include "glt500t_calibration.h"

glt500t::Calibration cal;          // factory defaults until load() succeeds

void setup() { glt500t::load(cal); }

void loop() {
  float v = readProbeVolts();                       // your existing ADC code, unchanged
  glt500t::Reading r = glt500t::evaluate(v, cal, adcError);   // adcError: your ADC read failed
  if (r.valid) { /* r.bglM, r.waterDepthM (head), r.dtwM, r.bglRawM, r.sensorDepthM */ }
  else         { /* glt500t::levelStatusName(r.status): under_range / over_range / no_data */ }
  // glt500t::fieldStatusName(r.fieldStatus): ok / not_submerged / below_air_zero / ...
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
- this header (plus byte-identical copies in `glt500t_ec200u/` and `glt500t_wifi/`, which the Arduino IDE needs in each sketch folder).

`backend/src/__tests__/groundCalibration.test.ts` checks that every `GLT500T_*` constant here equals the backend spec, that this header calls no pin, ADC or relay functions, and that the `glt500t_ec200u/` copy is identical. Change a rule in all three places, then copy the header into `glt500t_ec200u/` and `glt500t_wifi/`.

`host_tests/run_tests.sh` (needs `g++`) checks that the three header copies are identical. It then builds the header against an in-memory NVS (`host_tests/stubs/`) and covers:

- normal restarts;
- power lost after every single write of a save;
- a corrupted or deleted primary field, and a corrupted backup;
- migration of full, partial and invalid records from older firmware;
- an NVS open failure.

`backend/src/__tests__/groundCalibrationAutoRestore.test.ts` runs it when `g++` is installed.

No Arduino toolchain runs in CI. Build both sketches (ESP32 Arduino core 2.x or 3.x) before deploying.
