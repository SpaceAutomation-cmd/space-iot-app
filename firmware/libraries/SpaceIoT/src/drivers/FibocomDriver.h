// SpaceIoT — Fibocom L610 (LTE Cat 1) driver, embedded stacks only (no PPP).
//
//   network  AT+CGDCONT=1,"IP","<apn>" [+ AT+CGAUTH=1,1,"<user>","<pass>"], then AT+MIPCALL? /
//            AT+MIPCALL=1 → "+MIPCALL: <ip>" (an IPv4 address is required). Registration: CEREG / CREG.
//   TLS      AT+GTSSLVER=3 (TLS 1.2), AT+GTSSLMODE=1 (verify the server); the CA is stored with
//            AT+GTSSLFILE="TRUSTFILE",<len> (one trust store on the module, used by HTTPS and MQTT).
//   HTTPS    AT+HTTPSET="URL" / "CONTYPE" / "UHEADER", AT+HTTPDATA=<len> (prompt), AT+HTTPACT=1 →
//            "+HTTPRES: <err>,<status>,<len>", AT+HTTPREAD=0,<len> → "+HTTPREAD: <n>" + raw body.
//   MQTT     AT+MQTTCFG=1,"<host>",<port>,"<id>",<keepalive>,1,<tls> / AT+MQTTUSER / AT+MQTTWILL /
//            AT+MQTTCONN=1 → "+MQTTCONN: 1,<rc>"; AT+MQTTPUB=1,"<topic>",<qos>,<retain>,<len> (prompt);
//            AT+MQTTSUB=1,"<topic>",<qos>; AT+MQTTDISC=1. Incoming: +MQTTRECV: 1,"<topic>",<len>[,<payload>]
//            (payload inline or on the next line); +MQTTDISCONNECTED: the session is down.
//
// The command set follows the Fibocom L610 AT manual (MQTT / HTTP / SSL chapters). It is exercised
// by the host tests, not yet on a module: check the firmware revision of your L610 against
// README.md ("Driver matrix") before field use.
#pragma once

#include "../AtTransport.h"
#include "../SpaceIoTModem.h"
#include "ModemCommon.h"

class FibocomDriver : public SpaceIoTModem {
 public:
  explicit FibocomDriver(AtTransport& at);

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

  /** AT+CGMM named an L610 (begin()). */
  bool modelVerified() const { return verified_; }

 private:
  static void onUrc(void* ctx, const char* line);
  void handleUrc(const char* line);
  int openNetwork();

  AtTransport& at_;
  bool mqttUp_;
  bool verified_;
  spaceiot_modem::MessageRx rx_;
  SpaceIoTMessageHandler handler_;
  void* handlerCtx_;
};
