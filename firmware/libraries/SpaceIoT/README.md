# SpaceIoT — 4G controller library

A small C++ library that connects an MCU and a 4G module to the SpaceIoT backend. It talks controller protocol v2: the same topics, JSON and zero-touch bootstrap as `firmware/spaceiot_4g_io_controller/`.

- **No heap.** No `String`, no STL, no `new` or `malloc`. All buffers are fixed members or stack arrays.
- **AVR-friendly.** AT commands and protocol text are `F()` / `PROGMEM` strings, and buffer sizes shrink automatically on `__AVR__`.
- **Any `Stream&`.** The modem port can be a `HardwareSerial`, a `SoftwareSerial`, a USB CDC port or a test mock.
- **Driver picked at compile time.** The `SPACEIOT_MODEM_*` macro in the generated `config.h` selects the driver, so unused drivers are never linked.

## Install

Copy (or symlink) `firmware/libraries/SpaceIoT` into your Arduino `libraries/` folder. For `arduino-cli`, you can instead pass `--library firmware/libraries/SpaceIoT`.

## Configure

1. In the web app, go to **SCADA › Provisioning › Board Pinout Library** and pick or create a board profile with an MCU and a 4G module.
2. Open **Sketch Configuration** and download `config.h`.
3. Save `config.h` next to the example sketch the card names:
   - `examples/ESP32_4G_SCADA/` for the ESP32 family (ESP32 + EC200U-CN keeps using the legacy `firmware/spaceiot_4g_io_controller/` sketch);
   - `examples/ATmega328P_4G_SCADA/` for every other MCU.
4. Include `config.h` **before** the library:

```cpp
#include <SpaceIoTDefs.h>
#include "config.h"          // SPACEIOT_MCU_*, SPACEIOT_MODEM_*, pins, credentials or the zero-touch token
#include <SpaceIoT.h>        // SpaceIoTClient + SpaceIoTSelectedModem (driver from SPACEIOT_MODEM_*)
#include <SpaceIoTBoard.h>   // optional: DI/DO/AI/AO handling from the config.h pin map
```

`config.h` files are git-ignored (`examples/*/config.h`), because they can hold credentials. Each example ships a `config.example.h` with placeholders. If `config.h` is missing, the sketch builds from the example file and prints a `#warning`.

### Identity and zero-touch provisioning

| MCU has a Wi-Fi MAC | Device identity at bootstrap |
|---|---|
| ESP32, ESP32-S3, ESP32-C3, ESP8266 | MAC + IMEI (+ ICCID) |
| ATmega328P, ATmega2560, STM32F103C8, STM32F407, RP2040, RA4M1 | IMEI + ICCID (no `macAddress` is sent) |

The backend accepts a bootstrap without a MAC only when:
- the board profile's MCU has no Wi-Fi MAC; and
- the SIM ICCID matches the registered one.

A controller that already has a MAC on record must still send that same MAC.

Credentials are stored as follows:
- ESP32: NVS (`Preferences`, namespace `spaceiot`, the same keys as the legacy sketch).
- Other boards: EEPROM / emulated flash, with a magic number and CRC-8.

## Driver matrix

All 10 catalogued 4G modules have a full driver: network attach, IMEI / ICCID / signal, TLS 1.2 with server verification, HTTPS zero-touch bootstrap with the `X-Provisioning-Token` header, TLS MQTT with the last will, publish, subscribe, and incoming DO/AO commands with ACKs. Only embedded stacks are used (no PPP).

| 4G module | Vendor | Driver class | Network attach | ICCID | Validation |
|---|---|---|---|---|---|
| EC200U-CN, EC200A, EC25, EG25-G | Quectel | `QuectelDriver` | `AT+QICSGP` + `AT+QIACT` | `AT+QCCID` | host tests (mock AT) |
| SIM7600G-H, SIM7600E-H | SIMCom | `SimComDriver` | `AT+CGDCONT` + `AT+NETOPEN` | `AT+CICCID` | host tests (mock AT) |
| A7670E, A7672S | SIMCom | `SimComDriver` | `AT+CGDCONT` + `AT+CGACT=1,1` (fallback `AT+NETOPEN`) | `AT+CICCID` | host tests (mock AT) |
| L610 | Fibocom | `FibocomDriver` | `AT+CGDCONT` + `AT+MIPCALL=1` | `AT+CCID` | host tests; **AT syntax not yet checked on a module** |
| NL668 | Neoway | `NeowayDriver` | `AT+CGDCONT` + `AT+XIIC=1` / `AT+XIIC?` | `AT+CCID` | host tests; **AT syntax not yet checked on a module** |

Every driver also uses `AT`, `ATE0`, `AT+CMEE=1`, `AT+CPIN?`, `AT+CEREG?` / `AT+CREG?`, `AT+CSQ`, `AT+COPS?` (diagnostic) and `AT+CGSN`. `begin()` reads `AT+CGMM`; `modelVerified()` tells whether it named the configured module. No driver has been run against real hardware in this release. Before field use, run one bootstrap + MQTT session per module and firmware revision.

**Fibocom L610 and Neoway NL668:** the vendor AT manuals could not be retrieved and checked while these drivers were written. The command names follow the L610 / Neoway N-series command sets as summarised below. Parameter order and URC formats are the most likely places to differ on your firmware. The drivers keep each such detail in one place: a single command builder or one URC parser.

### AT command notes

**Quectel** (`QuectelDriver`)
- TLS: `AT+QSSLCFG` (sslversion 3, seclevel 1, cacert).
- HTTPS: `AT+QHTTPCFG`, `AT+QHTTPURL`, `AT+QHTTPPOST`, `AT+QHTTPREAD`.
- MQTT: `AT+QMTCFG` (will, ssl), `AT+QMTOPEN`, `AT+QMTCONN`, `AT+QMTSUB`, `AT+QMTPUBEX`.
- Incoming: `+QMTRECV`. Session down: `+QMTSTAT`.

**SIMCom** (`SimComDriver`, SIM7500/7600 and A76xx command sets)
- PDP: `AT+CGAUTH=1,3,"pass","user"` when the APN needs credentials. The address is checked with `AT+CGPADDR=1` (0.0.0.0 is refused).
- TLS: `AT+CSSLCFG` sets `sslversion` 3, `authmode` 1 and `cacert`. It also sets `ignorelocaltime` and `enableSNI`, which are optional. `installCaCert()` uses `AT+CCERTDOWN`.
- HTTPS: `AT+HTTPINIT`, then `AT+HTTPPARA` with `URL`, `CONTENT`, `USERDATA` (the header) and `SSLCFG`.
  - `AT+HTTPDATA` → `DOWNLOAD`, then `AT+HTTPACTION=1` → `+HTTPACTION: 1,<status>,<len>`.
  - `AT+HTTPREAD=0,<len>` answers `+HTTPREAD: <n>` (A76xx) or `+HTTPREAD: DATA,<n>` (SIM7600).
  - `AT+HTTPTERM` always ends the exchange. A 6xx / 7xx status is a module error and returns `ERR_HTTP` with the code.
- MQTT, connect: `AT+CMQTTSTART` (23 means already started), `AT+CMQTTACCQ=0,"<id>",<tls>`, `AT+CMQTTSSLCFG`, then `AT+CMQTTWILLTOPIC` + `AT+CMQTTWILLMSG` (prompted).
  - `AT+CMQTTCONNECT=0,"tcp://host:port",<keepalive>,1,"user","pass"`.
  - Connect codes: 30 / 31 → `ERR_MQTT_AUTH`; 32–34 → `ERR_TLS`.
- MQTT, publish: `AT+CMQTTTOPIC` + `AT+CMQTTPAYLOAD` + `AT+CMQTTPUB`.
- MQTT, subscribe: `AT+CMQTTSUBTOPIC` + `AT+CMQTTSUB`.
- Incoming: `+CMQTTRXSTART` / `RXTOPIC` / `RXPAYLOAD` / `RXEND`. The topic and payload lines are claimed even in the middle of another command. Session down: `+CMQTTCONNLOST`, `+CMQTTNONET`.

**Fibocom L610** (`FibocomDriver`)
- PDP: `AT+CGAUTH=1,1,"user","pass"` when needed. `AT+MIPCALL?` / `AT+MIPCALL=1` → `+MIPCALL: <ip>`.
- TLS: `AT+GTSSLVER=3` (TLS 1.2) and `AT+GTSSLMODE=1` (verify the server). There is one trust store, and `installCaCert()` writes it with `AT+GTSSLFILE="TRUSTFILE",<len>`.
- HTTPS: `AT+HTTPSET` with `"URL"`, `"CONTYPE"` and `"UHEADER"`, then `AT+HTTPDATA=<len>` (prompt).
  - `AT+HTTPACT=1` → `+HTTPRES: <err>,<status>,<len>`.
  - `AT+HTTPREAD=0,<len>` → `+HTTPREAD: <n>` + the body.
- MQTT, connect: `AT+MQTTCFG=1,"host",port,"id",keepalive,1,<tls>`, `AT+MQTTUSER=1,"user","pass"`, `AT+MQTTWILL=1,qos,retain,"topic","msg"`.
  - `AT+MQTTCONN=1` → `+MQTTCONN: 1,<rc>`. CONNACK 4 / 5 → `ERR_MQTT_AUTH`; -2 / -3 → `ERR_TLS`.
- MQTT, publish: `AT+MQTTPUB=1,"topic",qos,retain,<len>` (prompt, raw JSON).
- MQTT, subscribe and disconnect: `AT+MQTTSUB=1,"topic",qos`; `AT+MQTTDISC=1`.
- Incoming: `+MQTTRECV: 1,"topic",<len>[,<payload>]`, with the payload inline or on the next line. Session down: `+MQTTDISCONNECTED`, `+MIPCALL: 0`.

**Neoway NL668** (`NeowayDriver`)
- PDP: `AT+XGAUTH=1,1,"user","pass"` when needed. `AT+XIIC=1`, then `AT+XIIC?` until `+XIIC: 1,<ip>`.
- TLS: `AT+TLSCFG=<ctx>` with `"sslversion"` 3, `"authmode"` 1 and `"cacert"`. `installCaCert()` uses `AT+TLSCERT="name",<len>` (prompt).
- HTTPS: `AT+HTTPPARA` with `url`, `port` and `tls`, then `AT+HTTPSETUP`.
  - `AT+HTTPACTION=99,<len>` sends a custom packet: the driver writes the whole HTTP/1.1 request, header included.
  - The raw response arrives as `+HTTPRECV: <n>` chunks. It is parsed as a stream with Content-Length, so long security headers never take up the body buffer.
  - `AT+HTTPCLOSE` ends the exchange.
- MQTT, connect: `AT+MQTTTLS=1,<ctx>`, `AT+MQTTCONNPARAM="id","user","pass"`, `AT+MQTTWILLPARAM=1,qos,retain,"topic","msg"`, `AT+MQTTCONN="host:port",1,keepalive`.
  - Then `AT+MQTTSTATE?` = 1 means connected. A `+MQTTCONN: 4/5` URC → `ERR_MQTT_AUTH`.
- MQTT, publish: `AT+MQTTPUB="topic",qos,retain,<len>` (prompt).
- MQTT, subscribe and disconnect: `AT+MQTTSUB="topic",qos` (its acknowledgement is not taken for a message); `AT+MQTTDISCONN`.
- Incoming: `+MQTTSUB: <id>,"topic",<len>[,<payload>]`. Session down: `+MQTTDISCONN…`, `+PPPSTATUS:CLOSED`.

All drivers refuse quotes, backslashes and CR/LF in every AT argument and header, so no command can be injected. HTTPS is never sent unverified: a refused TLS profile returns `ERR_TLS`. Incoming messages must match their announced length, or they are dropped.

| MCU | Family | Library status | Storage | Modem port in the example |
|---|---|---|---|---|
| ESP32, ESP32-S3, ESP32-C3 | esp32 | supported | NVS | `HardwareSerial(1)` |
| ESP8266 | esp8266 | experimental (one UART, one ADC) | EEPROM (flash) | SoftwareSerial |
| ATmega328P | avr | supported | EEPROM | SoftwareSerial at 9600 baud |
| ATmega2560 | avr | supported | EEPROM | Serial1 / Serial2 / Serial3, chosen from the RX pin |
| STM32F103C8, STM32F407 | stm32 | supported | flash (EEPROM emulation) | `HardwareSerial(rx, tx)` |
| RP2040 | rp2040 | supported | flash (EEPROM emulation) | Serial1 |
| RA4M1 (UNO R4) | renesas | supported | EEPROM (data flash) | Serial1 |

The pin rules (reserved, input-only and ADC/DAC/PWM pins, UARTs) are checked live in the web app and again by the backend.

## Memory

The buffer sizes below come from the source. CI compiles both examples (`firmware/ci/compile_sketches.sh`), and its log shows the current RAM and flash figures.

**ATmega328P (UNO, AVR core 1.8.6, example `config.h`):** 27 546 B flash (85 %) and 1 820 B of globals (88 %). That leaves 228 B for the stack, which is less than the 256 B bootstrap buffer alone. The example compiles, but do not deploy it on an ATmega328P until its RAM use is reduced; it has not been run on a board.

AVR buffer sizes:

| Buffer | Size |
|---|---|
| AT line | 160 B |
| Captured response | 48 B |
| Command | 176 B (`AT+CMQTTCONNECT` with a 51-char HiveMQ host and a 29-char password) |
| Incoming topic (SIMCom / Fibocom / Neoway) | 48 B |
| ACK queue | 2 slots |
| Bootstrap HTTP buffer | 256 B, on the stack, only during bootstrap |

Measured `sizeof` on a 32-bit host with AVR buffer sizes (AVR pointers are 2 bytes, so the AVR figures are a little smaller):

| Object | Host `sizeof` |
|---|---|
| `AtTransport` | 412 B |
| `QuectelDriver` | 24 B |
| `SimComDriver` | 76 B |
| `FibocomDriver` | 72 B |
| `NeowayDriver` | 76 B |
| `SpaceIoTClient` | 432 B (the host build has 4 ACK slots, AVR has 2) |

Estimated static RAM for the library on an ATmega328P, by driver family:

| Driver family | Estimated static RAM |
|---|---|
| Quectel | about 720–770 B |
| SIMCom, Fibocom, Neoway | about 770–820 B |

These estimates sit around the 800 B target. On top of them come:
- the sketch's own globals;
- the Arduino core: `Serial` and `SoftwareSerial` RX buffers of 64 B each;
- the `config.h` string constants;
- the 256 B bootstrap stack peak.

The compiled total above does not fit safely in 2 KB. After changing `config.h` or the sketch, measure again with `arduino-cli compile --fqbn arduino:avr:uno`.

## Tests

The host-side unit tests use a scripted mock modem (`extras/host_tests/MockModem.h`):
- `AtTransport`: OK/ERROR/CME, captures, prompts, raw reads, URCs, overflow.
- `QuectelDriver`: a full session for all 4 Quectel models, model mismatch, LTE-only registration, MQTT auth refusal, injection refusal, `QMTRECV` parsing.
- `SimComDriver`: a full session for all 4 SIMCom models, covering:
  - CGACT vs NETOPEN, and both `+HTTPREAD` formats;
  - LWT, subscribe and publish;
  - an incoming command, including one in the middle of another command;
  - the NETOPEN fallback, a 0.0.0.0 address, auth / TLS refusals and 7xx HTTP errors;
  - CA upload, and zero-touch with a DO command → ACK.
- `FibocomDriver` (L610) and `NeowayDriver` (NL668), each with:
  - a full session: PDP, HTTPS bootstrap, TLS MQTT + LWT, publish / subscribe, incoming commands inline and on the next line, session drop;
  - refusals, CA upload, and zero-touch with a DO command → ACK.
  - Neoway also tests the exact custom HTTP request and a streamed response with long headers, a 401 and a cut body.
- `SpaceIoTClient`: zero-touch bootstrap without a MAC, ACKs, duplicate commands, validation, pending approval.
- A board smoke test that builds the generated ATmega328P `config.example.h` with `SpaceIoTBoard.h`.

```sh
cd extras/host_tests
sh run_tests.sh        # needs g++ (C++11); -Werror, default and AVR buffer sizes (27 tests, 541 checks each)
```

CI compiles both examples. To compile them yourself:

```sh
arduino-cli compile --fqbn arduino:avr:uno   --library firmware/libraries/SpaceIoT firmware/libraries/SpaceIoT/examples/ATmega328P_4G_SCADA
arduino-cli compile --fqbn esp32:esp32:esp32 --library firmware/libraries/SpaceIoT firmware/libraries/SpaceIoT/examples/ESP32_4G_SCADA
```
