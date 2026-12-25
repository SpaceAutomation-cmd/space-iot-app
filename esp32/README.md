# ESP32 Device Code

Arduino sketches for SpaceIoT ESP32 devices.

## Files

| File | Description |
|------|-------------|
| `scada_device.ino` | SCADA relay/input device with a Wi-Fi setup portal and auto-registration |
| `device.ino` | Standard device with hardcoded WiFi |
| `dynamic_wifi_device.ino` | Device with web-configurable WiFi (setup access point) |
| `esp32_wifi_device.ino` | Device with a local web UI |
| `manifold_controller.ino` | Valve manifold controller |
| `spaceiot_secure_transport.h` | Shared TLS / setup-AP password policy. Keep it next to the sketch |

## Requirements

- ESP32 board (ESP32-WROOM-32 or similar)
- Arduino IDE with ESP32 board support
- Libraries: PubSubClient, ArduinoJson, DHT sensor library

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

## Upload

1. Select board: Tools > Board > ESP32 Dev Module
2. Select port: Tools > Port > (your COM port)
3. Click Upload
4. Open Serial Monitor (115200 baud) to verify

## Host tests

The transport policy and the sketches' authentication code have host tests (g++, no board needed):

```bash
sh esp32/host_tests/run_tests.sh
```
