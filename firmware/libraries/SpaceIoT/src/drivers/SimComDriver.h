// SpaceIoT — SIMCom LTE driver: SIM7600G-H, SIM7600E-H (SIM7500/7600 command set) and A7670E,
// A7672S (A76xx command set).
//
// Embedded stacks only (no PPP):
//   network  AT+CGDCONT, then AT+NETOPEN (SIM7600) or AT+CGACT=1,1 with an AT+NETOPEN fallback
//            (A76xx); the address is checked with AT+CGPADDR=1. Registration: CEREG (LTE) or CREG.
//   TLS      AT+CSSLCFG (TLS 1.2, authmode 1 = verify the server, cacert); AT+CCERTDOWN stores a CA.
//   HTTPS    AT+HTTPINIT / HTTPPARA (URL, CONTENT, USERDATA header, SSLCFG) / HTTPDATA /
//            HTTPACTION=1 / HTTPREAD / HTTPTERM.
//   MQTT     AT+CMQTTSTART / CMQTTACCQ (TLS flag) / CMQTTSSLCFG / CMQTTWILLTOPIC + CMQTTWILLMSG /
//            CMQTTCONNECT; publish CMQTTTOPIC + CMQTTPAYLOAD + CMQTTPUB; subscribe CMQTTSUBTOPIC +
//            CMQTTSUB; incoming +CMQTTRXSTART / RXTOPIC / RXPAYLOAD / RXEND; +CMQTTCONNLOST.
#pragma once

#include "../AtTransport.h"
#include "../SpaceIoTModem.h"

enum SimComModel : uint8_t { SIMCOM_SIM7600G_H, SIMCOM_SIM7600E_H, SIMCOM_A7670E, SIMCOM_A7672S };

class SimComDriver : public SpaceIoTModem {
 public:
  SimComDriver(AtTransport& at, SimComModel model);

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
  int installCaCert(const char* name, SPACEIOT_FLASH_STR pem) override;

  SimComModel model() const { return model_; }
  /** AT+CGMM named the configured model (begin()). */
  bool modelVerified() const { return verified_; }
  /** A7670E / A7672S: PDP through AT+CGACT (AT+NETOPEN only as a fallback). */
  bool isA76xx() const { return model_ == SIMCOM_A7670E || model_ == SIMCOM_A7672S; }

 private:
  enum RxState : uint8_t { RX_IDLE, RX_TOPIC, RX_PAYLOAD };
  static void onUrc(void* ctx, const char* line);
  void handleUrc(const char* line);
  bool netOpen();
  int openNetwork();
  int sendPrompted(size_t len, const char* data);
  int result(SPACEIOT_FLASH_STR prefix, uint32_t timeoutMs, int32_t* code);
  void releaseClient();

  AtTransport& at_;
  SimComModel model_;
  bool mqttUp_;
  bool verified_;
  uint8_t rx_;
  bool rxTopicOk_;
  uint16_t rxTopicTotal_;
  uint16_t rxPayloadTotal_;
  uint16_t rxExpect_;
  char topic_[SPACEIOT_TOPIC_MAX];
  SpaceIoTMessageHandler handler_;
  void* handlerCtx_;
};
