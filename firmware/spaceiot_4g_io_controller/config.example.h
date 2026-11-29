// SpaceIoT 4G I/O controller — per-device configuration TEMPLATE.
//
// 1. Copy this file to config.h in the same folder (config.h is git-ignored).
// 2. Fill in the values for ONE controller. Never commit config.h.
// 3. All placeholders below must be replaced; the sketch refuses to build otherwise.
#pragma once

// ── Identity (from SpaceIoT: 4G Controllers → Registry → controller → "MQTT identity") ──
// The system-generated MQTT identity, "c4g-" + 16 hex chars. NOT the human Controller ID.
#define CTRL_ID            "c4g-REPLACE0000000000"
// One-time password shown once by "Issue credentials" / "Rotate credentials" in SpaceIoT.
#define CTRL_MQTT_PASSWORD "REPLACE_WITH_ONE_TIME_PASSWORD"

// ── Broker endpoint (must be reachable from the cellular internet, NOT localhost/LAN) ──
// local mode : the SpaceIoT backend host with the MQTT TLS listener (MQTT_TLS_PORT), e.g. 8883
// cloud mode : your HiveMQ Cloud cluster host, port 8883 (create the controller credential there)
#define MQTT_HOST          "REPLACE.example.com"
#define MQTT_PORT          8883
#define MQTT_USE_TLS       1          // 1 = TLS (required for any internet broker); 0 = bench LAN only
#define MQTT_TLS_CA_FILE   "UFS:cacert.pem"   // CA certificate uploaded to the EC200U file system
#define MQTT_SSL_CONTEXT   2
#define MQTT_KEEPALIVE_S   60         // broker drops the session after 1.5 × this with no packets

// ── Cellular ──
#define CELL_APN           "www"      // prototype value (Vi India) — CHECK for your SIM operator
#define CELL_APN_USER      ""
#define CELL_APN_PASS      ""

// ── Hardware (prototype ESP32 DevKit pin map; change only to match your PCB) ──
#define MODEM_RX_PIN       16         // ESP32 RX  <- EC200U TX
#define MODEM_TX_PIN       17         // ESP32 TX  -> EC200U RX
#define MODEM_BAUD         115200
// DI 32,33,36,39 (36/39 need external pull-downs) · DO 18,19,21,22 · AI 34,35 · AO 25,26 (DAC)
static const float AI_TERMINAL_SCALE[2] = {1.0f, 1.0f};   // ADC pin volts → terminal volts

// ── Output safety ──
// Seconds without an MQTT session before all DOs go LOW and AOs go 0 V. 0 = hold last state
// (prototype behaviour). Choose per installation: switching a pump OFF can also be unsafe.
#define FAILSAFE_AFTER_S   0
