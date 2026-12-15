// SpaceIoT — Neoway NL668 (LTE Cat 4) driver, embedded stacks only (no PPP).
//
//   network  AT+CGDCONT=1,"IP","<apn>" [+ AT+XGAUTH=1,1,"<user>","<pass>"], AT+XIIC=1, then
//            AT+XIIC? until "+XIIC: 1,<ip>" (an IPv4 address is required). Registration: CEREG / CREG.
//   TLS      AT+TLSCFG=<ctx>,"sslversion",3 / "authmode",1 / "cacert","<file>";
//            AT+TLSCERT="<file>",<len> (prompt) stores a CA.
//   HTTPS    AT+HTTPPARA=url,"<host><path>" / port,<port> / tls,<ctx>, AT+HTTPSETUP, then
//            AT+HTTPACTION=99,<len> (custom packet after the prompt: the driver writes the whole
//            HTTP/1.1 request, so the X-Provisioning-Token header needs no module support);
//            the raw response arrives as "+HTTPRECV: <n>" + n bytes (status line, headers, body),
//            parsed as a stream with Content-Length; AT+HTTPCLOSE.
//   MQTT     AT+MQTTTLS=1,<ctx> | 0, AT+MQTTCONNPARAM="<id>","<user>","<pass>",
//            AT+MQTTWILLPARAM=1,<qos>,<retain>,"<topic>","<msg>", AT+MQTTCONN="<host>:<port>",1,<keepalive>
//            then AT+MQTTSTATE? = 1; AT+MQTTPUB="<topic>",<qos>,<retain>,<len> (prompt);
//            AT+MQTTSUB="<topic>",<qos>; AT+MQTTDISCONN. Incoming: +MQTTSUB: <id>,"<topic>",<len>[,<payload>]
//            (payload inline or on the next line); +MQTTDISCONN…: the session is down.
//
// The command set follows the Neoway NL668 / N-series AT manuals (XIIC, MQTT and HTTP chapters).
// It is exercised by the host tests, not yet on a module: check the firmware revision of your
// NL668 against README.md ("Driver matrix") before field use.
#pragma once

#include "../AtTransport.h"
#include "../SpaceIoTModem.h"
#include "ModemCommon.h"

class NeowayDriver : public SpaceIoTModem {
 public:
  explicit NeowayDriver(AtTransport& at);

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

  /** AT+CGMM named an NL668 (begin()). */
  bool modelVerified() const { return verified_; }

 private:
  static void onUrc(void* ctx, const char* line);
  void handleUrc(const char* line);
  bool ipUp();
  int exchange(const char* host, uint16_t port, const char* path, const char* headerName, const char* headerValue, const char* body,
               char* response, size_t responseCap, SpaceIoTHttpResult* res);

  AtTransport& at_;
  bool mqttUp_;
  bool verified_;
  bool httpClosed_;
  bool subscribing_;
  int16_t connRc_;  // CONNACK code from "+MQTTCONN: …" (-1 = none)
  spaceiot_modem::MessageRx rx_;
  SpaceIoTMessageHandler handler_;
  void* handlerCtx_;
};
