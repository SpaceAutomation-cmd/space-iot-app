// SpaceIoT — lightweight 4G SCADA client for Arduino (AVR, ESP32 and other Arduino cores).
//
//   #include "config.h"     // generated in SpaceIoT: SPACEIOT_MCU_*, SPACEIOT_MODEM_*, pins, board identity
//   #include <SpaceIoT.h>
//
// Zero heap (no String, no STL, no new/malloc), fixed buffers, flash strings on AVR, any Arduino
// Stream for the modem (HardwareSerial, SoftwareSerial …). The 4G driver is chosen at compile
// time from SPACEIOT_MODEM_*: Quectel EC200U-CN / EC200A / EC25 / EG25-G, SIMCom SIM7600G-H /
// SIM7600E-H / A7670E / A7672S, Fibocom L610, Neoway NL668 (see README.md, "Driver matrix").
//
// Wire protocol (same as firmware/spaceiot_4g_io_controller, protocol v2):
//   publish   controllers/<CTRL_ID>/state  {"di":[N],"do":[N],"ai_v":[N],"ao_v":[N],"uptime_s":N,"fw":"..","proto":2[,"csq":N,"rssi_dbm":N]}
//             (one value per channel of the board: 0–16 DI, 0–16 DO, 0–8 AI, 0–2 AO; an empty type is [])
//   publish   controllers/<CTRL_ID>/ack    {"id":"<commandId>","st":"ok"|"rejected"[,"code":".."]}
//   subscribe controllers/<CTRL_ID>/cmd    {"id":"<uuid>","ch":"DO1".."DO16"|"AO1"|"AO2","v":<number>}
//             (the command handler refuses a channel the board does not have: "bad_channel")
//   last will "offline" on controllers/<CTRL_ID>/state (QoS 0, not retained)
// Zero-touch bootstrap: POST https://<host>/api/controllers/bootstrap with X-Provisioning-Token and
// { imei, iccid, macAddress (only boards with a Wi-Fi MAC), boardProfileCode, hardwareRevision,
//   pinoutHash, firmwareVersion } → CTRL_ID + MQTT password, kept in StorageAdapter.
#pragma once

#include "SpaceIoTConfig.h"
#include "SpaceIoTPlatform.h"
#include "SpaceIoTModem.h"
#include "AtTransport.h"
#include "StorageAdapter.h"

#define SPACEIOT_LIBRARY_VERSION "1.0.0"
#define SPACEIOT_PROTO_VERSION 2

#if defined(__AVR__)
#define SPACEIOT_ACK_QUEUE 2
#define SPACEIOT_HTTP_BUF 256
#else
#define SPACEIOT_ACK_QUEUE 4
#define SPACEIOT_HTTP_BUF 768
#endif
#define SPACEIOT_RECENT_IDS 8

struct SpaceIoTSettings {
  // Board identity (config.h: BOARD_PROFILE_CODE, BOARD_HW_REV, BOARD_PINOUT_HASH)
  const char* boardProfileCode;
  const char* hardwareRevision;
  const char* pinoutHash;
  const char* firmwareVersion;
  // Zero-touch: provisioningToken set (spt_…). Manual: ctrlId + mqttPassword set instead.
  const char* provisioningToken;
  const char* bootstrapHost;
  uint16_t bootstrapPort;
  const char* bootstrapPath;
  const char* bootstrapCaFile;
  const char* ctrlId;
  const char* mqttPassword;
  // Broker (the bootstrap response overrides host / port)
  const char* mqttHost;
  uint16_t mqttPort;
  bool mqttTls;
  const char* mqttCaFile;
  uint16_t keepAliveS;
  // Cellular
  const char* apn;
  const char* apnUser;
  const char* apnPass;
  /** The board's MAC ("AA:BB:…"), or null on MCUs without a Wi-Fi MAC (IMEI + ICCID identity). */
  const char* macAddress;
  /** Highest accepted AO command in volts. */
  float aoFullScaleV;
};

// Channel limits of the wire protocol (backend controllerProtocol IO_LIMITS). AVR boards keep
// smaller arrays (RAM, and the telemetry JSON must fit the 224-byte AVR buffer).
#if defined(__AVR__)
#define SPACEIOT_DI_MAX 8
#define SPACEIOT_DO_MAX 8
#define SPACEIOT_AI_MAX 6
#else
#define SPACEIOT_DI_MAX 16
#define SPACEIOT_DO_MAX 16
#define SPACEIOT_AI_MAX 8
#endif
#define SPACEIOT_AO_MAX 2

/**
 * One telemetry sample. The counts say how many entries of each array are real channels (0 = the
 * board has none of that type). All four counts 0 — an initializer written for the original
 * 4 DI / 4 DO / 2 AI / 2 AO layout — means exactly that layout.
 */
struct SpaceIoTIoState {
  uint8_t di[SPACEIOT_DI_MAX];
  uint8_t dout[SPACEIOT_DO_MAX];
  float aiV[SPACEIOT_AI_MAX];
  float aoV[SPACEIOT_AO_MAX];
  uint8_t diCount, doCount, aiCount, aoCount;
};

/**
 * Applies a validated command: kind 'D' (DO, value 0/1) or 'A' (AO, volts), index 0-based.
 * Return false and set *rejectCode (a short literal) to refuse it. Must not call the modem.
 */
typedef bool (*SpaceIoTCommandHandler)(void* ctx, char kind, uint8_t index, float value, const char** rejectCode);

enum SpaceIoTState : uint8_t {
  SPACEIOT_STATE_IDLE,
  SPACEIOT_STATE_NEEDS_BOOTSTRAP,
  SPACEIOT_STATE_PROVISIONED,
  SPACEIOT_STATE_CONNECTED,
};

class SpaceIoTClient {
 public:
  SpaceIoTClient(SpaceIoTModem& modem, StorageAdapter& storage);

  /** Loads credentials (manual settings or storage). Does not touch the modem. */
  int begin(const SpaceIoTSettings& settings);
  void setCommandHandler(SpaceIoTCommandHandler handler, void* ctx);
  /**
   * Network → zero-touch bootstrap when no credentials are stored → TLS MQTT with last will →
   * subscribe to the command topic. Call again after a failure (the sketch decides the back-off).
   */
  int connect();
  /** Publishes the I/O state on controllers/<CTRL_ID>/state. */
  int publishState(const SpaceIoTIoState& io, uint32_t uptimeS);
  /** Reads the modem (commands, disconnects) and sends queued ACKs. Call every loop(). */
  void loop();

  bool connected() const { return modem_.mqttConnected(); }
  SpaceIoTState state() const;
  const char* ctrlId() const { return creds_.ctrlId; }
  /** HTTP status and server "code" of the last bootstrap (e.g. 404 CONTROLLER_PENDING_APPROVAL). */
  int lastHttpStatus() const { return lastHttp_; }
  const char* lastServerCode() const { return serverCode_; }
  /** Forgets stored credentials (the next connect() bootstraps again). */
  void forgetCredentials();

  // ── Pure helpers (also used by the host tests) ──
  static size_t formatState(char* out, size_t cap, const SpaceIoTIoState& io, uint32_t uptimeS, const char* fw, int16_t rssiDbm);
  static bool jsonString(const char* json, const char* key, char* out, size_t cap);
  static bool jsonNumber(const char* json, const char* key, float* out);
  static bool validCommandId(const char* id);
  static bool validCtrlId(const char* id);
  static size_t formatFixed(char* out, size_t cap, float value, uint8_t decimals);
  /** Handles one command payload: validates, de-duplicates, applies and queues the ACK. */
  void handleCommand(const char* payload, size_t len);
  /** Number of ACKs waiting to be published. */
  uint8_t pendingAcks() const { return ackCount_; }

 private:
  struct Ack {
    char id[37];
    bool ok;
    const char* code;  // static literal or null
  };
  static void onMessage(void* ctx, const char* topic, const char* payload, size_t len);
  int bootstrap();
  void topic(char* out, size_t cap, const char* kind) const;
  void queueAck(const char* id, bool ok, const char* code);
  static uint32_t hashId(const char* id);

  SpaceIoTModem& modem_;
  StorageAdapter& storage_;
  const SpaceIoTSettings* settings_;
  SpaceIoTCredentials creds_;
  bool haveCreds_;
  bool tlsReady_;
  uint8_t authFailures_;
  int16_t lastHttp_;
  char serverCode_[32];
  SpaceIoTCommandHandler handler_;
  void* handlerCtx_;
  Ack acks_[SPACEIOT_ACK_QUEUE];
  uint8_t ackCount_;
  uint32_t recent_[SPACEIOT_RECENT_IDS];
  uint8_t recentNext_;
  int16_t rssiDbm_;
};

// ── Compile-time driver selection (sketch side) ──────────────────────────────
#if !defined(SPACEIOT_LIBRARY_SOURCE)
#if defined(SPACEIOT_DRIVER_QUECTEL)
#include "drivers/QuectelDriver.h"
#if defined(SPACEIOT_MODEM_EC200A)
#define SPACEIOT_QUECTEL_MODEL QUECTEL_EC200A
#elif defined(SPACEIOT_MODEM_EC25)
#define SPACEIOT_QUECTEL_MODEL QUECTEL_EC25
#elif defined(SPACEIOT_MODEM_EG25_G)
#define SPACEIOT_QUECTEL_MODEL QUECTEL_EG25_G
#else
#define SPACEIOT_QUECTEL_MODEL QUECTEL_EC200U_CN
#endif
/** The driver for the module named in config.h. */
class SpaceIoTSelectedModem : public QuectelDriver {
 public:
  explicit SpaceIoTSelectedModem(AtTransport& at) : QuectelDriver(at, SPACEIOT_QUECTEL_MODEL) {}
};
#elif defined(SPACEIOT_DRIVER_SIMCOM)
#include "drivers/SimComDriver.h"
#if defined(SPACEIOT_MODEM_SIM7600E_H)
#define SPACEIOT_SIMCOM_MODEL SIMCOM_SIM7600E_H
#elif defined(SPACEIOT_MODEM_A7670E)
#define SPACEIOT_SIMCOM_MODEL SIMCOM_A7670E
#elif defined(SPACEIOT_MODEM_A7672S)
#define SPACEIOT_SIMCOM_MODEL SIMCOM_A7672S
#else
#define SPACEIOT_SIMCOM_MODEL SIMCOM_SIM7600G_H
#endif
/** The driver for the module named in config.h. */
class SpaceIoTSelectedModem : public SimComDriver {
 public:
  explicit SpaceIoTSelectedModem(AtTransport& at) : SimComDriver(at, SPACEIOT_SIMCOM_MODEL) {}
};
#elif defined(SPACEIOT_DRIVER_FIBOCOM)
#include "drivers/FibocomDriver.h"
typedef FibocomDriver SpaceIoTSelectedModem;
#elif defined(SPACEIOT_DRIVER_NEOWAY)
#include "drivers/NeowayDriver.h"
typedef NeowayDriver SpaceIoTSelectedModem;
#endif
#endif
