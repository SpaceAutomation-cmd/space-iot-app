# ESP32 Device Code

Arduino sketches for SpaceIoT ESP32 devices.

## Files

| File | Description |
|------|-------------|
| `scada_device.ino` | SCADA relay/input device with a Wi-Fi setup portal and auto-registration |
| `device.ino` | Standard device with hardcoded WiFi |
| `dynamic_wifi_device.ino` | Device with web-configurable WiFi (setup access point) |
| `esp32_wifi_device.ino` | Device with a local web UI |
| `manifold_controller.ino` | Valve manifold controller. **Not supported by the current backend**, see below |
| `spaceiot_secure_transport.h` | Shared TLS / setup-AP password policy. Keep it next to the sketch |
| `spaceiot_device_safety.h` | Shared output fail-safe, watchdog and pin checks. Keep it next to `scada_device.ino`, `manifold_controller.ino` and `esp32_wifi_device.ino` |

## Requirements

- ESP32 board (ESP32-WROOM-32 or similar)
- Arduino IDE with ESP32 board support
- Libraries: PubSubClient, ArduinoJson, DHT sensor library; also Async TCP and ESP Async WebServer (ESP32Async) for `esp32_wifi_device.ino`

CI compiles every sketch with fixed versions (ESP32 core 3.3.12). The full list is at the top of `firmware/ci/compile_sketches.sh`; install the same versions in the Arduino IDE before flashing.

## Hardware

```
DHT22 Pin 1 (VCC)  -> ESP32 3.3V
DHT22 Pin 2 (DATA) -> ESP32 GPIO 4 (with 10k pull-up)
DHT22 Pin 4 (GND)  -> ESP32 GND
```

## Configuration

Credentials go in `device_secrets.h` next to the sketch. It is git-ignored, so never commit it:

```cpp
#define SPACEIOT_DEVICE_ID      "<24-hex Device _id>"   // MQTT client ID = username
#define SPACEIOT_DEVICE_API_KEY "<device api key>"      // MQTT password
// Optional:
#define SPACEIOT_MQTT_HOST      "mqtt.example.com"      // DNS name covered by the broker certificate
#define SPACEIOT_BACKEND_URL    "https://api.example.com"
#define SPACEIOT_AP_PASSWORD    "<8-63 chars>"          // setup access point; else random per device
#define SPACEIOT_MANIFOLD_CODE  "<manifold code>"       // manifold_controller.ino only
```

`scada_device.ino` registers itself and needs no `device_secrets.h` when the backend runs its own broker (`MQTT_MODE=local`). With an external broker (`MQTT_MODE=cloud`, for example HiveMQ Cloud) each unit's login must exist in the broker first, so issue the identity before flashing:

1. Run `powershell -ExecutionPolicy Bypass -File esp32\tools\new_scada_unit.ps1 -Unit 1`. It registers one ESP32 and makes a sketch folder with its `device_secrets.h` in `Documents\SpaceIoT-units\unit-1`.
2. In the broker console create a login: username = device id, password = `SPACEIOT_DEVICE_API_KEY`, permission to publish and subscribe on `devices/<device id>/#` only.
3. Flash the sketch from that folder. Repeat for every unit; never flash one folder onto two units.

With `SPACEIOT_DEVICE_ID` set, `scada_device.ino` also needs `SPACEIOT_DEVICE_API_KEY` and `SPACEIOT_MQTT_HOST`, and it never registers itself.

Transport security (`spaceiot_secure_transport.h`):

- MQTT runs over TLS on 8883, and backend calls use HTTPS. Both verify the server certificate against the ISRG roots (Let's Encrypt).
  - For another CA, add a `root_ca.h` that defines `ROOT_CA_PEM`.
  - The broker host must be a DNS name the certificate covers, not an IP address.
- Plain MQTT on 1883 and `http://` URLs need `#define SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY 1`.
  - Use this only on a bench, on an isolated LAN.
  - The build prints a warning. Never ship such a build: the API key would cross the network unencrypted.
- The setup access point has no shared password.
  - It uses `SPACEIOT_AP_PASSWORD` if you set one.
  - Otherwise each unit generates a random 12-character password on first boot and keeps it in NVS. It is printed on the serial console at every boot; put it on the unit label.

## Behaviour on power-up and link loss

None of this has a bench record yet. Test every unit with LEDs before connecting equipment.

**`scada_device.ino`**
- Relays are OFF at power-up. After 300 seconds without the server (`SPACEIOT_FAILSAFE_AFTER_S` in `device_secrets.h`), all relays go OFF and the setpoint goes to 0. They stay off until a new command arrives. Broken links are noticed with a delay, so allow up to about 3 minutes more.
- Saved Wi-Fi details survive any outage, and the unit keeps retrying.
- The setup network opens only when no details are saved, when new details have never worked, or with the reset button. With details saved it closes after 10 minutes and the unit restarts.
- Reset button (GPIO 13 to 3.3 V): hold 3 seconds and release to open the setup network. Hold 10 seconds to erase the Wi-Fi and device details.

**`esp32_wifi_device.ino`**
- All six outputs are OFF at power-up. Only the `activatePins` command turns them on, for 20 seconds.
- The local page asks for a login: user `admin`, password = this unit's own password from the serial console (`SPACEIOT_AP_PASSWORD` if set).

**`manifold_controller.ino`**
- The manifold feature was removed from the website and the backend. The sketch is kept for reference: `GET /api/manifolds/device-config` and the `manifolds/...` topics no longer exist, so a board with it gets no configuration and no commands. The notes below describe the sketch as it was used with the older backend.
- Reads its manifold code and valve pins every minute from `GET /api/manifolds/device-config`, so the backend must have that route.
- A changed pin map is applied only while every valve is OFF, and it is remembered across restarts. Maps with repeated, input-only or reserved pins are refused.
- All valves are OFF as soon as the board starts. A separate task runs the valve timers, so an OFF is on time even while the board is reconnecting. The watchdog restarts the board if that task or the main loop hangs.
- Every ON ends by itself, also while the valve reports FAULT: after its duration, and at the latest 4 hours after the first ON. Repeated ON commands do not extend the 4 hours.
- All valves go OFF 5 minutes after the broker connection is lost (`SPACEIOT_FAILSAFE_AFTER_S`). A dead connection can take about a minute to be noticed. A shorter drop changes nothing.
- An ON is refused when it is old, retained, repeated or was sent before the board (re)connected. The board needs the server time for this, from `serverTime` in the settings answer. **Update the backend before flashing: with an older backend every ON is refused.** OFF always works.
- The status message tells why a valve is OFF: `RESTART`, `COMMAND`, `TIMER`, `MAX_ON`, `LINK_LOSS` or `ALARM`.
- The relay module must be active LOW. Pins can still move for a moment between power-up and the start of the program; only the bench test or a pull-up resistor on the relay input settles that.
- **Before flashing, compare the wiring of each manifold with the pins shown in the web application.** The unit uses the pins from the web application. If they differ, the wrong valve moves.

## Upload

1. Select board: Tools > Board > ESP32 Dev Module
2. Select port: Tools > Port > (your COM port)
3. Click Upload
4. Open Serial Monitor (115200 baud) to verify

## Host tests

The transport policy, the output safety code and the sketches' authentication code have host tests (g++, no board needed):

```bash
sh esp32/host_tests/run_tests.sh
```

## Compile check

CI compiles every sketch in the repository and fails the pull request if one does not build. On Linux you can run the same check (it does not touch an installed Arduino IDE):

```bash
bash firmware/ci/compile_sketches.sh install
bash firmware/ci/compile_sketches.sh compile            # or: compile manifold
```

A new `.ino` must be added to `SKETCHES` in that script. Compiling is not a bench test: it says nothing about wiring or behaviour.
