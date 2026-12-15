/*
  SpaceIoT example — ATmega328P (Arduino Uno / Nano) + Quectel 4G module: DI / DO / AI monitoring
  and relay control from SpaceIoT SCADA over 4G (TLS MQTT, zero-touch bootstrap).

  1. In SpaceIoT › Provisioning › Board Pinout Library, use the reference profile
     SPACEIOT_4G_IO_AVR v1.0 (ATmega328P + EC200U-CN) or your own revision, register the
     controller (IMEI + SIM ICCID — the ATmega has no Wi-Fi MAC) and download config.h.
  2. Save it as config.h next to this sketch (never commit it: it holds a token / password).
  3. Board: Arduino Uno (arduino:avr:uno). Upload.

  Wiring (reference profile): modem TX → D7, modem RX ← D8 through a 5 V → 1.8/3.3 V level
  shifter, PWRKEY transistor on A2, STATUS on A3, DI1–4 on D2–D5 (to GND, internal pull-up),
  relays on D6 / D11 / D12 / D13, AI on A0 / A1, AO (PWM) on D9 / D10.
  The modem runs on SoftwareSerial at 9600 baud: on first start the sketch switches a modem that
  is still at its 115200 default with AT+IPR=9600;&W.

  The same sketch also builds for the other boards without a Wi-Fi MAC (ATmega2560, STM32,
  RP2040, RA4M1) and for the ESP8266: the modem port follows the board (see "Modem port").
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
#if defined(SPACEIOT_MCU_ESP8266)
#include <ESP8266WiFi.h>  // the ESP8266 has a Wi-Fi MAC: bootstrap must report it (identity MAC + IMEI)
static char macText[18];
#endif

#define FW_VERSION "spaceiot-lib-" SPACEIOT_LIBRARY_VERSION
#define TELEMETRY_EVERY_MS 10000UL
#define RETRY_EVERY_MS 60000UL

// ── Modem port ───────────────────────────────────────────────────────────────
#if defined(SPACEIOT_MCU_ATMEGA328P) || defined(SPACEIOT_MCU_ESP8266)
#include <SoftwareSerial.h>
SoftwareSerial modemPort(MODEM_RX_PIN, MODEM_TX_PIN);
#elif defined(SPACEIOT_MCU_ATMEGA2560)
#if MODEM_RX_PIN == 19
#define modemPort Serial1
#elif MODEM_RX_PIN == 17
#define modemPort Serial2
#else
#define modemPort Serial3
#endif
#elif defined(SPACEIOT_MCU_STM32F103C8) || defined(SPACEIOT_MCU_STM32F407)
HardwareSerial modemPort(MODEM_RX_PIN, MODEM_TX_PIN);
#elif defined(SPACEIOT_MCU_RP2040) || defined(SPACEIOT_MCU_RA4M1)
#define modemPort Serial1
#else
#error "This example is for boards without a Wi-Fi MAC (and the ESP8266); use ESP32_4G_SCADA for the ESP32 family."
#endif

AtTransport at(modemPort);
SpaceIoTSelectedModem modem(at);
SpaceIoTDefaultStorage storage;
SpaceIoTClient client(modem, storage);
SpaceIoTBoard board;

static SpaceIoTSettings settings = {
    BOARD_PROFILE_CODE, BOARD_HW_REV, BOARD_PINOUT_HASH, FW_VERSION,
#if PROVISIONING_MODE == PROVISIONING_ZERO_TOUCH
    PROVISIONING_TOKEN, BOOTSTRAP_HOST, BOOTSTRAP_PORT, BOOTSTRAP_PATH, BOOTSTRAP_TLS_CA_FILE, nullptr, nullptr,
#else
    nullptr, nullptr, 0, nullptr, nullptr, CTRL_ID, CTRL_MQTT_PASSWORD,
#endif
    MQTT_HOST, MQTT_PORT, MQTT_USE_TLS != 0, MQTT_TLS_CA_FILE, MQTT_KEEPALIVE_S,
    CELL_APN, CELL_APN_USER, CELL_APN_PASS,
    nullptr,  // no Wi-Fi MAC: the server identifies this board by IMEI + ICCID (ESP8266: set in setup())
    AO_FULL_SCALE_V,
};

static uint32_t lastTelemetry = 0, nextAttempt = 0, uptimeS = 0, uptimeMark = 0;

static void startModemPort() {
#if defined(SPACEIOT_MCU_RP2040)
  Serial1.setRX(MODEM_RX_PIN);
  Serial1.setTX(MODEM_TX_PIN);
#endif
  modemPort.begin(MODEM_BAUD);
#if defined(SPACEIOT_MCU_ATMEGA328P) || defined(SPACEIOT_MCU_ESP8266)
  // SoftwareSerial cannot receive 115200 reliably: move a factory-default modem to MODEM_BAUD once.
  if (modem.begin() != SPACEIOT_OK && MODEM_BAUD != 115200) {
    modemPort.begin(115200);
    modemPort.print(F("AT+IPR=" ));
    modemPort.print((unsigned long)MODEM_BAUD);
    modemPort.print(F(";&W\r"));
    delay(300);
    modemPort.begin(MODEM_BAUD);
  }
#endif
}

void setup() {
  board.begin();  // outputs OFF before anything else
  Serial.begin(115200);
  Serial.println(F("SpaceIoT " FW_VERSION " — " BOARD_PROFILE_CODE " " BOARD_HW_REV));
#if defined(SPACEIOT_MCU_ESP8266)
  uint8_t m[6] = {0};
  WiFi.macAddress(m);
  snprintf(macText, sizeof(macText), "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
  settings.macAddress = macText;
#endif
  startModemPort();
  modem.powerOn(MODEM_PWRKEY_PIN, MODEM_STATUS_PIN);
  if (client.begin(settings) != SPACEIOT_OK) Serial.println(F("config.h: invalid credentials / settings"));
  client.setCommandHandler(&SpaceIoTBoard::apply, &board);
}

void loop() {
  const uint32_t now = millis();
  uptimeS += (now - uptimeMark) / 1000UL;
  uptimeMark = now - (now - uptimeMark) % 1000UL;

  client.loop();
  board.failsafe(client.connected());

  if (!client.connected() && (int32_t)(now - nextAttempt) >= 0) {
    const int r = client.connect();  // network, bootstrap when needed, MQTT
    if (r == SPACEIOT_OK) {
      Serial.print(F("connected as "));
      Serial.println(client.ctrlId());
      lastTelemetry = now - TELEMETRY_EVERY_MS;
    } else {
      Serial.print(F("connect failed: "));
      Serial.print(spaceiotErrorName(r));
      if (client.lastHttpStatus()) {
        Serial.print(F(" HTTP "));
        Serial.print(client.lastHttpStatus());
        Serial.print(' ');
        Serial.print(client.lastServerCode());  // e.g. CONTROLLER_PENDING_APPROVAL
      }
      Serial.println();
      nextAttempt = millis() + RETRY_EVERY_MS;
    }
  }

  if (client.connected() && now - lastTelemetry >= TELEMETRY_EVERY_MS) {
    lastTelemetry = now;
    client.publishState(board.sample(), uptimeS);
  }
}
