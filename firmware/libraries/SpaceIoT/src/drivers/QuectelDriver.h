// SpaceIoT — Quectel LTE driver: EC200U-CN, EC200A, EC25, EG25-G.
//
// Uses the modules' embedded stacks (no PPP): QICSGP/QIACT for the PDP context, QSSLCFG for
// TLS 1.2 with server verification, QHTTP* for the HTTPS bootstrap and QMT* for MQTT 3.1.1 with
// a last will, a clean session and QoS 0/1 publish (QMTPUBEX). The command sequences are the ones
// the production sketch (firmware/spaceiot_4g_io_controller) runs on the EC200U-CN; EC25 / EG25-G
// additionally accept 3G (CGREG) registration.
#pragma once

#include "../AtTransport.h"
#include "../SpaceIoTModem.h"

enum QuectelModel : uint8_t { QUECTEL_EC200U_CN, QUECTEL_EC200A, QUECTEL_EC25, QUECTEL_EG25_G };

class QuectelDriver : public SpaceIoTModem {
 public:
  QuectelDriver(AtTransport& at, QuectelModel model);

  int begin() override;
  int powerOn(int pwrKeyPin, int statusPin) override;
  int waitForNetwork(const char* apn, const char* user, const char* pass, uint32_t timeoutMs) override;
  int getImei(char* out, size_t cap) override;
  int getIccid(char* out, size_t cap) override;
  int getSignalDbm(int16_t* dbm) override;
  int configureTls(uint8_t sslContext, const char* caFile) override;
  int httpPostJson(const char* host, uint16_t port, const char* path, uint8_t sslContext,
                   const char* headerName, const char* headerValue, const char* body,
                   char* response, size_t responseCap, SpaceIoTHttpResult* result) override;
  int mqttConnect(const SpaceIoTMqttOptions& options) override;
  int mqttPublish(const char* topic, const char* payload, size_t len, uint8_t qos, bool retain) override;
  int mqttSubscribe(const char* topic, uint8_t qos) override;
  int mqttDisconnect() override;
  bool mqttConnected() const override { return mqttUp_; }
  void setMessageHandler(SpaceIoTMessageHandler handler, void* ctx) override;
  void loop() override;

  QuectelModel model() const { return model_; }
  /** AT+CGMM named the configured model (begin()); a mismatch still works but is worth a log line. */
  bool modelVerified() const { return verified_; }
  /** 3G fallback (CGREG) is accepted on EC25 / EG25-G only. */
  bool accepts3g() const { return model_ == QUECTEL_EC25 || model_ == QUECTEL_EG25_G; }

  /** Parses a +QMTRECV URC in place; exposed for the host tests. */
  static bool parseRecv(char* line, const char** topic, const char** payload, size_t* len);

 private:
  static void onUrc(void* ctx, const char* line);
  void handleUrc(const char* line);
  bool registered(SPACEIOT_FLASH_STR query, SPACEIOT_FLASH_STR prefix);
  uint16_t nextMsgId();
  int resultCode(SPACEIOT_FLASH_STR prefix, uint32_t timeoutMs, uint8_t field, int32_t* value);

  AtTransport& at_;
  QuectelModel model_;
  bool mqttUp_;
  bool verified_;
  uint16_t msgId_;
  SpaceIoTMessageHandler handler_;
  void* handlerCtx_;
};
