// SpaceIoT — the 4G modem interface every driver implements (Quectel, SIMCom, Fibocom, Neoway).
// All strings are caller-owned C strings; nothing is allocated.
#pragma once

#include "SpaceIoTPlatform.h"

enum SpaceIoTError : int8_t {
  SPACEIOT_OK = 0,
  SPACEIOT_ERR_TIMEOUT = -1,       // the modem did not answer in time
  SPACEIOT_ERR_AT = -2,            // the modem answered ERROR / +CME ERROR
  SPACEIOT_ERR_NO_SIM = -3,
  SPACEIOT_ERR_NO_NETWORK = -4,    // not registered / no PDP context
  SPACEIOT_ERR_TLS = -5,
  SPACEIOT_ERR_HTTP = -6,
  SPACEIOT_ERR_MQTT = -7,
  SPACEIOT_ERR_MQTT_AUTH = -8,     // broker refused the credentials
  SPACEIOT_ERR_OVERFLOW = -9,      // a buffer was too small
  SPACEIOT_ERR_INVALID_ARG = -10,
  SPACEIOT_ERR_NOT_CONNECTED = -11,
  SPACEIOT_ERR_UNSUPPORTED = -12,  // the driver / module does not offer this operation
};

/** Short, stable name of an error code for logs. */
const char* spaceiotErrorName(int code);

struct SpaceIoTMqttOptions {
  const char* host;
  uint16_t port;
  const char* clientId;
  const char* username;
  const char* password;
  uint16_t keepAliveS;
  bool useTls;
  uint8_t sslContext;
  /** Last will: the broker publishes it when the session dies without DISCONNECT. */
  const char* willTopic;    // null = no last will
  const char* willMessage;
  uint8_t willQos;
  bool willRetain;
};

struct SpaceIoTHttpResult {
  int status;       // HTTP status (0 when no response)
  size_t bodyLen;   // bytes stored in the caller's buffer (always NUL-terminated)
  bool truncated;   // the body did not fit
};

/** Called for every message on a subscribed topic. `payload` is NUL-terminated. */
typedef void (*SpaceIoTMessageHandler)(void* ctx, const char* topic, const char* payload, size_t len);

class SpaceIoTModem {
 public:
  virtual ~SpaceIoTModem() {}
  /** Checks the modem answers AT, turns echo off and enables extended errors. */
  virtual int begin() = 0;
  /** Pulses PWRKEY (if wired) until STATUS (if wired) or AT answers. Pins < 0 = not wired. */
  virtual int powerOn(int pwrKeyPin, int statusPin) = 0;
  /** SIM ready, registered (home / roaming) and a PDP context active with this APN. */
  virtual int waitForNetwork(const char* apn, const char* user, const char* pass, uint32_t timeoutMs) = 0;
  virtual int getImei(char* out, size_t cap) = 0;   // 15 digits
  virtual int getIccid(char* out, size_t cap) = 0;  // 18–22 digits, no trailing F
  /** Received signal in dBm (e.g. -71); SPACEIOT_ERR_NO_NETWORK when unknown. */
  virtual int getSignalDbm(int16_t* dbm) = 0;
  /** TLS 1.2 with server verification against the CA file on the module (e.g. "UFS:cacert.pem"). */
  virtual int configureTls(uint8_t sslContext, const char* caFile) = 0;
  /** HTTPS POST of a JSON body; one optional extra header (e.g. X-Provisioning-Token). */
  virtual int httpPostJson(const char* host, uint16_t port, const char* path, uint8_t sslContext,
                           const char* headerName, const char* headerValue, const char* body,
                           char* response, size_t responseCap, SpaceIoTHttpResult* result) = 0;
  virtual int mqttConnect(const SpaceIoTMqttOptions& options) = 0;
  virtual int mqttPublish(const char* topic, const char* payload, size_t len, uint8_t qos, bool retain) = 0;
  virtual int mqttSubscribe(const char* topic, uint8_t qos) = 0;
  virtual int mqttDisconnect() = 0;
  virtual bool mqttConnected() const = 0;
  virtual void setMessageHandler(SpaceIoTMessageHandler handler, void* ctx) = 0;
  /** Reads pending modem output and dispatches URCs (incoming messages, disconnects). Call often. */
  virtual void loop() = 0;
  /**
   * Stores a CA certificate (PEM, kept in flash) on the module under `name`, for configureTls().
   * Optional: modules provisioned with the CA in the factory / with the vendor tool skip it.
   */
  virtual int installCaCert(const char* name, SPACEIOT_FLASH_STR pem) { (void)name; (void)pem; return SPACEIOT_ERR_UNSUPPORTED; }
};
