// SpaceIoT 4G I/O controller — ESP32 + EC200U-CN — config.h TEMPLATE.
//
// Prefer the generated file: SpaceIoT → 4G Controllers → Register (or Issue credentials) shows a
// "Sketch Configuration (config.h)" card with Copy / Download, filled in for the board revision.
// Otherwise copy this file to config.h (git-ignored) and replace every REPLACE value.
// The sketch refuses to build while REPLACE placeholders remain.
#pragma once

// ── Board profile (SCADA › Provisioning › Board pinout library) ──
// Checked by the server at bootstrap: firmware built for another PCB revision is refused
// (409 HARDWARE_PROFILE_MISMATCH), so v1 / v2 pin maps can never be crossed.
#define BOARD_PROFILE_CODE    "SPACEIOT_4G_IO"
#define BOARD_HW_REV          "v1.0"
#define BOARD_PINOUT_HASH     "5d4564064bd056788ff18dbda326465205b467c0f47e901d108afb6504c70106"

// ── Pins (from the board profile — do not edit; create a new hardware revision instead) ──
#define PIN_DI1               32   // internal pull-down
#define PIN_DI2               33   // internal pull-down
#define PIN_DI3               36   // no internal pull (external pull-down)
#define PIN_DI4               39   // no internal pull (external pull-down)
#define PIN_DO1               18
#define PIN_DO2               19
#define PIN_DO3               21
#define PIN_DO4               22
#define PIN_AI1               34
#define PIN_AI2               35
#define PIN_AO1               25   // DAC
#define PIN_AO2               26   // DAC
#define DI_PINS_INIT          {PIN_DI1, PIN_DI2, PIN_DI3, PIN_DI4}
#define DI_PULL_INIT          {DI_PULL_DOWN, DI_PULL_DOWN, DI_PULL_NONE, DI_PULL_NONE}
#define DI_ACTIVE_LOW_INIT    {0, 0, 0, 0}
#define DO_PINS_INIT          {PIN_DO1, PIN_DO2, PIN_DO3, PIN_DO4}
#define DO_ACTIVE_LOW_INIT    {0, 0, 0, 0}
#define AI_PINS_INIT          {PIN_AI1, PIN_AI2}
#define AO_PINS_INIT          {PIN_AO1, PIN_AO2}
#define MODEM_RX_PIN          16   // ESP32 RX <- EC200U TX
#define MODEM_TX_PIN          17   // ESP32 TX -> EC200U RX
#define MODEM_PWRKEY_PIN      -1   // not wired
#define MODEM_STATUS_PIN      -1   // not wired
#define MODEM_BAUD            115200

// ── Provisioning: choose ONE mode ──
// ZERO-TOUCH (fleet): one file per batch. The controller reads its IMEI (AT+GSN), ESP32 MAC and
// SIM ICCID (AT+QCCID), calls the bootstrap API while its record is ARMED, and stores its own
// CTRL_ID + MQTT password in NVS. Create the token in SCADA › Provisioning › Batch tokens.
#define PROVISIONING_MODE     PROVISIONING_ZERO_TOUCH
#define PROVISIONING_TOKEN    "REPLACE_WITH_BATCH_PROVISIONING_TOKEN"   // spt_… from Batch tokens (shown once)
#define BOOTSTRAP_HOST        "api.spaceautotech.com"   // the SpaceIoT API host (HTTPS)
#define BOOTSTRAP_PORT        443
#define BOOTSTRAP_PATH        "/api/controllers/bootstrap"
#define BOOTSTRAP_TLS_CA_FILE "UFS:cacert.pem"        // CA certificate on the EC200U file system
//
// SINGLE-DEVICE MANUAL: comment the five lines above, uncomment these and paste the values from
// "Issue credentials" (shown once).
// #define PROVISIONING_MODE     PROVISIONING_MANUAL
// #define CTRL_ID               "REPLACE_WITH_CTRL_ID"              // c4g-<16 hex>
// #define CTRL_MQTT_PASSWORD    "REPLACE_WITH_CTRL_MQTT_PASSWORD"

// ── Broker (in zero-touch mode the bootstrap response overrides host / port / APN) ──
// local mode : the SpaceIoT backend host with the MQTT TLS listener (MQTT_TLS_PORT), e.g. 8883
#define MQTT_HOST             "REPLACE_WITH_MQTT_BROKER_HOST"     // e.g. <cluster>.s1.eu.hivemq.cloud
#define MQTT_PORT             8883
#define MQTT_USE_TLS          1          // 1 = TLS (required for any internet broker); 0 = bench LAN only
#define MQTT_TLS_CA_FILE      "UFS:cacert.pem"
#define MQTT_SSL_CONTEXT      2
#define MQTT_KEEPALIVE_S      60         // broker drops the session after 1.5 × this with no packets

// ── Cellular ──
#define CELL_APN              "www"      // prototype value (Vi India) — CHECK for your SIM operator
#define CELL_APN_USER         ""
#define CELL_APN_PASS         ""

// ── Analog input scaling and output safety ──
static const float AI_TERMINAL_SCALE[2] = {1.0f, 1.0f};   // ADC pin volts -> terminal volts
// Seconds without an MQTT session before all DOs go LOW and AOs go 0 V (fail-safe). Default 300.
// 0 = HOLD the last outputs on disconnect: use it ONLY as an explicit, documented exception for a
// site where switching outputs off is itself unsafe (record the reason in the site's commissioning
// sheet). Choose the timeout per installation.
#define FAILSAFE_AFTER_S      300
