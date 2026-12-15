/*
  SpaceIoT example — ESP32 / ESP32-S3 / ESP32-C3 + Quectel 4G module (EC200U-CN, EC200A, EC25,
  EG25-G): DI / DO / AI / AO over 4G with TLS MQTT, last will and zero-touch bootstrap.

  For an ESP32 + EC200U-CN board the production sketch firmware/spaceiot_4g_io_controller is the
  reference; this example is the SpaceIoT-library version for every other ESP32 + module pair.

  1. Create / pick the board profile (MCU + 4G module + pins) in SpaceIoT, register the controller
     and download config.h. Save it next to this sketch as config.h (never commit it).
  2. Select the matching board (esp32:esp32:esp32 / esp32s3 / esp32c3) and upload.

  The ESP32 reports its Wi-Fi MAC at bootstrap (identity MAC + IMEI [+ ICCID]); credentials are
  stored in NVS (Preferences "spaceiot", same keys as the production sketch).
*/
#include <SpaceIoTDefs.h>
#if __has_include("config.h")
#include "config.h"
#else
#warning "config.h not found: building with config.example.h (placeholders; the controller will not connect)"
#include "config.example.h"
#endif
#include <SpaceIoT.h>
#include <SpaceIoTBoard.h>
#if __has_include(<esp_mac.h>)
#include <esp_mac.h>
#else
#include <esp_system.h>
#endif

#if !defined(SPACEIOT_FAMILY_ESP32)
#error "This example is for the ESP32 family; use ATmega328P_4G_SCADA for other boards."
#endif

#define FW_VERSION "spaceiot-lib-" SPACEIOT_LIBRARY_VERSION
#define TELEMETRY_EVERY_MS 10000UL
#define RETRY_EVERY_MS 60000UL

HardwareSerial modemPort(1);
AtTransport at(modemPort);
SpaceIoTSelectedModem modem(at);
SpaceIoTDefaultStorage storage;  // NVS
SpaceIoTClient client(modem, storage);
SpaceIoTBoard board;

static char macText[18];
static SpaceIoTSettings settings;
static uint32_t lastTelemetry = 0, nextAttempt = 0;

static void readMac() {
  uint8_t m[6] = {0};
  esp_read_mac(m, ESP_MAC_WIFI_STA);
  snprintf(macText, sizeof(macText), "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
}

void setup() {
  board.begin();  // outputs OFF before anything else
  Serial.begin(115200);
  Serial.println("SpaceIoT " FW_VERSION " — " BOARD_PROFILE_CODE " " BOARD_HW_REV);
  readMac();

  settings.boardProfileCode = BOARD_PROFILE_CODE;
  settings.hardwareRevision = BOARD_HW_REV;
  settings.pinoutHash = BOARD_PINOUT_HASH;
  settings.firmwareVersion = FW_VERSION;
#if PROVISIONING_MODE == PROVISIONING_ZERO_TOUCH
  settings.provisioningToken = PROVISIONING_TOKEN;
  settings.bootstrapHost = BOOTSTRAP_HOST;
  settings.bootstrapPort = BOOTSTRAP_PORT;
  settings.bootstrapPath = BOOTSTRAP_PATH;
  settings.bootstrapCaFile = BOOTSTRAP_TLS_CA_FILE;
#else
  settings.ctrlId = CTRL_ID;
  settings.mqttPassword = CTRL_MQTT_PASSWORD;
#endif
  settings.mqttHost = MQTT_HOST;
  settings.mqttPort = MQTT_PORT;
  settings.mqttTls = MQTT_USE_TLS != 0;
  settings.mqttCaFile = MQTT_TLS_CA_FILE;
  settings.keepAliveS = MQTT_KEEPALIVE_S;
  settings.apn = CELL_APN;
  settings.apnUser = CELL_APN_USER;
  settings.apnPass = CELL_APN_PASS;
  settings.macAddress = macText;
  settings.aoFullScaleV = AO_FULL_SCALE_V;

  modemPort.begin(MODEM_BAUD, SERIAL_8N1, MODEM_RX_PIN, MODEM_TX_PIN);
  modem.powerOn(MODEM_PWRKEY_PIN, MODEM_STATUS_PIN);
  if (client.begin(settings) != SPACEIOT_OK) Serial.println("config.h: invalid credentials / settings");
  client.setCommandHandler(&SpaceIoTBoard::apply, &board);
}

void loop() {
  const uint32_t now = millis();
  client.loop();
  board.failsafe(client.connected());

  if (!client.connected() && (int32_t)(now - nextAttempt) >= 0) {
    const int r = client.connect();
    if (r == SPACEIOT_OK) {
      Serial.printf("connected as %s\n", client.ctrlId());
      lastTelemetry = now - TELEMETRY_EVERY_MS;
    } else {
      Serial.printf("connect failed: %s", spaceiotErrorName(r));
      if (client.lastHttpStatus()) Serial.printf(" HTTP %d %s", client.lastHttpStatus(), client.lastServerCode());
      Serial.println();
      nextAttempt = millis() + RETRY_EVERY_MS;
    }
  }

  if (client.connected() && now - lastTelemetry >= TELEMETRY_EVERY_MS) {
    lastTelemetry = now;
    client.publishState(board.sample(), now / 1000UL);
  }
}
