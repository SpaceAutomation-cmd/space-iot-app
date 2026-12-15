// FibocomDriver (L610) and NeowayDriver (NL668) host tests (included by test_main.cpp after
// test_simcom.inc, whose helpers num(), kCtrl, kState, kCmd, kAck, kPw and kTestCa they reuse).

static const std::string kCmdJson = "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"ch\":\"DO1\",\"v\":1}";

static void cellBegin(MockModem& m, const char* cgmm) {
  m.add("AT", "");
  m.add("AT", "\r\nOK\r\n");
  m.add("ATE0", "\r\nOK\r\n");
  m.add("AT+CMEE=1", "\r\nOK\r\n");
  m.add("AT+CGMM", std::string("\r\n") + cgmm + "\r\n\r\nOK\r\n");
}

static void cellRegister(MockModem& m) {
  m.add("AT+CPIN?", "\r\n+CPIN: READY\r\n\r\nOK\r\n");
  m.add("AT+CEREG?", "\r\n+CEREG: 0,2\r\n\r\nOK\r\n");
  m.add("AT+CREG?", "\r\n+CREG: 0,2\r\n\r\nOK\r\n");
  m.add("AT+CEREG?", "\r\n+CEREG: 0,1\r\n\r\nOK\r\n");
  m.add("AT+COPS?", "\r\n+COPS: 0,0,\"Operator\",7\r\n\r\nOK\r\n");
}

// ── Fibocom L610 ─────────────────────────────────────────────────────────────

static void fibNetwork(MockModem& m) {
  cellRegister(m);
  m.add("AT+CGDCONT=1,\"IP\",\"iot.example\"", "\r\nOK\r\n");
  m.add("AT+MIPCALL?", "\r\n+MIPCALL: 0\r\n\r\nOK\r\n");
  m.add("AT+MIPCALL=1", "\r\nOK\r\n\r\n+MIPCALL: 10.20.30.40\r\n");
}

static void fibTls(MockModem& m) {
  m.add("AT+GTSSLVER=3", "\r\nOK\r\n");
  m.add("AT+GTSSLMODE=1", "\r\nOK\r\n");
}

static void fibHttp(MockModem& m, const std::string& reply, int status, const char* header) {
  m.add("AT+HTTPSET=\"URL\",\"https://api.example.com:443/api/controllers/bootstrap\"", "\r\nOK\r\n");
  m.add("AT+HTTPSET=\"CONTYPE\",\"application/json\"", "\r\nOK\r\n");
  m.add(std::string("AT+HTTPSET=\"UHEADER\",\"") + header + "\"", "\r\nOK\r\n");
  m.addRaw("AT+HTTPDATA=*", "\r\n>", kRawFirst, "\r\nOK\r\n");
  m.add("AT+HTTPACT=1", "\r\nOK\r\n\r\n+HTTPRES: 0," + num((size_t)status) + "," + num(reply.size()) + "\r\n");
  m.add("AT+HTTPREAD=0," + num(reply.size()), "\r\n+HTTPREAD: " + num(reply.size()) + "\r\n" + reply + "\r\nOK\r\n");
}

static void fibMqttConnect(MockModem& m, const char* host, const char* connLine) {
  m.add("AT+MQTTDISC=1", "\r\nERROR\r\n");
  m.add(std::string("AT+MQTTCFG=1,\"") + host + "\",8883,\"" + kCtrl + "\",60,1,1", "\r\nOK\r\n");
  m.add(std::string("AT+MQTTUSER=1,\"") + kCtrl + "\",\"" + kPw + "\"", "\r\nOK\r\n");
  m.add("AT+MQTTWILL=1,0,0,\"" + kState + "\",\"offline\"", "\r\nOK\r\n");
  m.add("AT+MQTTCONN=1", std::string("\r\nOK\r\n\r\n") + connLine + "\r\n");
}

static void fibSubscribe(MockModem& m) { m.add("AT+MQTTSUB=1,\"" + kCmd + "\",0", "\r\nOK\r\n\r\n+MQTTSUB: 1,0\r\n"); }

static void fibPublish(MockModem& m, const std::string& topic) {
  m.addRaw("AT+MQTTPUB=1,\"" + topic + "\",0,0,*", "\r\n>", kRawLast, "\r\nOK\r\n\r\n+MQTTPUB: 1,0\r\n");
}

static std::string fibIncoming(const std::string& topic, const std::string& payload, bool nextLine) {
  return "\r\n+MQTTRECV: 1,\"" + topic + "\"," + num(payload.size()) + (nextLine ? "\r\n" : ",") + payload + "\r\n";
}

TEST(fibocom_l610_full_session) {
  MockModem m;
  AtTransport at(m);
  FibocomDriver d(at);
  cellBegin(m, "L610");
  CHECK(d.begin() == SPACEIOT_OK);
  CHECK(d.modelVerified());
  fibNetwork(m);
  CHECK(d.waitForNetwork("iot.example", nullptr, nullptr, 60000) == SPACEIOT_OK);

  m.add("AT+CGSN", "\r\n+CGSN: 869951040123456\r\n\r\nOK\r\n");
  m.add("AT+CCID", "\r\n+CCID: 89860123456789012345\r\n\r\nOK\r\n");
  m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
  char imei[16], iccid[23];
  int16_t dbm = 0;
  CHECK(d.getImei(imei, sizeof(imei)) == SPACEIOT_OK);
  CHECK_EQ_STR(imei, "869951040123456");
  CHECK(d.getIccid(iccid, sizeof(iccid)) == SPACEIOT_OK);
  CHECK_EQ_STR(iccid, "89860123456789012345");
  CHECK(d.getSignalDbm(&dbm) == SPACEIOT_OK && dbm == -71);

  // HTTPS bootstrap: TLS 1.2 + server verification, token as a user header.
  fibTls(m);
  CHECK(d.configureTls(1, "cacert.pem") == SPACEIOT_OK);
  const std::string reply = "{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"secret\"}";
  fibHttp(m, reply, 200, "X-Provisioning-Token: spt_abc");
  char body[256];
  strcpy(body, "{\"imei\":\"869951040123456\"}");
  SpaceIoTHttpResult res;
  CHECK(d.httpPostJson("api.example.com", 443, "/api/controllers/bootstrap", 1, "X-Provisioning-Token", "spt_abc", body, body, sizeof(body), &res) == SPACEIOT_OK);
  CHECK(res.status == 200 && !res.truncated && res.bodyLen == reply.size());
  CHECK_EQ_STR(body, reply);
  CHECK(!m.raws.empty() && m.raws.back() == "{\"imei\":\"869951040123456\"}");

  // TLS MQTT with the last will, subscribe, publish (raw JSON after the prompt), receive, drop.
  fibTls(m);
  CHECK(d.configureTls(2, "cacert.pem") == SPACEIOT_OK);
  fibMqttConnect(m, "mqtt.example.com", "+MQTTCONN: 1,0");
  CHECK(d.mqttConnect(mqttOptions()) == SPACEIOT_OK);
  CHECK(d.mqttConnected());
  fibSubscribe(m);
  CHECK(d.mqttSubscribe(kCmd.c_str(), 0) == SPACEIOT_OK);
  fibPublish(m, kState);
  CHECK(d.mqttPublish(kState.c_str(), "{\"di\":[1,0]}x", 13, 0, false) == SPACEIOT_OK);
  CHECK(m.raws.back() == "{\"di\":[1,0]}x");

  g_topic.clear();
  g_payload.clear();
  d.setMessageHandler(collectMessage, nullptr);
  m.push(fibIncoming(kCmd, kCmdJson, false));  // payload on the same line
  d.loop();
  CHECK_EQ_STR(g_topic, kCmd);
  CHECK_EQ_STR(g_payload, kCmdJson);
  g_payload.clear();
  m.push(fibIncoming(kCmd, "{\"a\":1}", true));  // payload on the next line
  d.loop();
  CHECK_EQ_STR(g_payload, "{\"a\":1}");
  m.push("\r\n+MQTTDISCONNECTED: 1\r\n");
  d.loop();
  CHECK(!d.mqttConnected());
  CHECK(d.mqttPublish("t", "x", 1, 0, false) == SPACEIOT_ERR_NOT_CONNECTED);
  noScriptErrors(m);
}

TEST(fibocom_refusals_and_message_mid_command) {
  MockModem m;
  AtTransport at(m);
  FibocomDriver d(at);
  // A data call that is already up (MIPCALL? carries the address); PAP credentials.
  cellRegister(m);
  m.add("AT+CGDCONT=1,\"IP\",\"iot.example\"", "\r\nOK\r\n");
  m.add("AT+CGAUTH=1,1,\"user\",\"secret\"", "\r\nOK\r\n");
  m.add("AT+MIPCALL?", "\r\n+MIPCALL: 1,10.9.8.7\r\n\r\nOK\r\n");
  CHECK(d.waitForNetwork("iot.example", "user", "secret", 60000) == SPACEIOT_OK);
  // The data call fails: no address.
  cellRegister(m);
  m.add("AT+CGDCONT=1,\"IP\",\"iot.example\"", "\r\nOK\r\n");
  m.add("AT+MIPCALL?", "\r\n+MIPCALL: 0\r\n\r\nOK\r\n");
  m.add("AT+MIPCALL=1", "\r\nERROR\r\n");
  CHECK(d.waitForNetwork("iot.example", nullptr, nullptr, 60000) == SPACEIOT_ERR_NO_NETWORK);
  noScriptErrors(m);

  // CONNACK 5 → MQTT_AUTH (re-bootstrap after 3), -2 (TLS handshake) → TLS; a 51-char host fits.
  const char* host = "47f727b158824824b55272645a26cad3.s1.eu.hivemq.cloud";
  SpaceIoTMqttOptions o = mqttOptions();
  o.host = host;
  fibMqttConnect(m, host, "+MQTTCONN: 1,5");
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_MQTT_AUTH);
  fibMqttConnect(m, host, "+MQTTCONN: 1,-2");
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_TLS);
  CHECK(!d.mqttConnected());
  noScriptErrors(m);
  o.password = "pw\",\"x";
  size_t before = m.cmds.size();
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.cmds.size() == before);

  // A module error in +HTTPRES (here 3: TLS) → ERR_HTTP; header injection refused before any command.
  m.add("AT+HTTPSET=\"URL\",\"https://api.example.com:443/x\"", "\r\nOK\r\n");
  m.add("AT+HTTPSET=\"CONTYPE\",\"application/json\"", "\r\nOK\r\n");
  m.addRaw("AT+HTTPDATA=2", "\r\n>", 2, "\r\nOK\r\n");
  m.add("AT+HTTPACT=1", "\r\nOK\r\n\r\n+HTTPRES: 3,0,0\r\n");
  char buf[64] = "{}";
  SpaceIoTHttpResult r;
  CHECK(d.httpPostJson("api.example.com", 443, "/x", 1, nullptr, nullptr, buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_HTTP);
  CHECK(r.status == 0);
  before = m.cmds.size();
  CHECK(d.httpPostJson("api.example.com", 443, "/x", 1, "X-Provisioning-Token", "a\r\nEvil: 1", buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.cmds.size() == before);
  noScriptErrors(m);

  // A message whose payload line reads "OK" arrives while AT+CSQ waits: it reaches the handler
  // and does not end the command early.
  g_topic.clear();
  g_payload.clear();
  d.setMessageHandler(collectMessage, nullptr);
  m.add("AT+CSQ", fibIncoming(kCmd, "OK", true) + "\r\n+CSQ: 17,99\r\n\r\nOK\r\n");
  int16_t dbm = 0;
  CHECK(d.getSignalDbm(&dbm) == SPACEIOT_OK && dbm == -79);
  CHECK_EQ_STR(g_payload, "OK");
  // Length mismatch / over-long: dropped.
  g_payload.clear();
  m.push("\r\n+MQTTRECV: 1,\"" + kCmd + "\",9,12345\r\n");
  m.push(fibIncoming(kCmd, std::string(SPACEIOT_AT_LINE_MAX + 10, 'x'), true));
  d.loop();
  CHECK(g_payload.empty());

  // CA upload into the trust store.
  const size_t n = strlen(kTestCa);
  m.addRaw("AT+GTSSLFILE=\"TRUSTFILE\"," + num(n), "\r\n>", n, "\r\nOK\r\n");
  CHECK(d.installCaCert("cacert.pem", reinterpret_cast<SPACEIOT_FLASH_STR>(kTestCa)) == SPACEIOT_OK);
  CHECK(m.raws.back() == kTestCa);
  noScriptErrors(m);
}

TEST(fibocom_client_zero_touch_command_and_ack) {
  MockModem m;
  AtTransport at(m);
  FibocomDriver d(at);
  RamStorage storage;
  SpaceIoTClient client(d, storage);
  SpaceIoTSettings s = avrSettings();
  s.bootstrapCaFile = "cacert.pem";
  s.mqttCaFile = "cacert.pem";
  CHECK(client.begin(s) == SPACEIOT_OK);
  client.setCommandHandler(applyCommand, nullptr);
  cellBegin(m, "Fibocom L610");
  fibNetwork(m);
  m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
  m.add("AT+CGSN", "\r\n869951040123456\r\n\r\nOK\r\n");
  m.add("AT+CCID", "\r\n+CCID: 89860123456789012345\r\n\r\nOK\r\n");
  fibTls(m);
  fibHttp(m, "{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"pw_0123456789abcdefABCDEF-xyz\",\"mqttHost\":\"mqtt.example.com\",\"mqttPort\":8883}",
          200, "X-Provisioning-Token: spt_abc");
  fibTls(m);
  fibMqttConnect(m, "mqtt.example.com", "+MQTTCONN: 1,0");
  fibSubscribe(m);
  CHECK(client.connect() == SPACEIOT_OK);
  CHECK(client.state() == SPACEIOT_STATE_CONNECTED);
  CHECK_EQ_STR(client.ctrlId(), kCtrl);
  CHECK(m.raws[0].find("\"iccid\":\"89860123456789012345\"") != std::string::npos);
  noScriptErrors(m);

  g_applied = 0;
  fibPublish(m, kAck);
  m.push(fibIncoming(kCmd, "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"ch\":\"DO3\",\"v\":1}", false));
  client.loop();
  CHECK(g_applied == 1 && g_kind == 'D' && g_index == 2 && g_value == 1.0f);
  CHECK_EQ_STR(m.raws.back(), "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"st\":\"ok\"}");
  noScriptErrors(m);
}

// ── Neoway NL668 ─────────────────────────────────────────────────────────────

static void neoNetwork(MockModem& m, bool auth) {
  cellRegister(m);
  m.add("AT+XIIC?", "\r\n+XIIC:    0, 0.0.0.0\r\n\r\nOK\r\n");
  m.add("AT+CGDCONT=1,\"IP\",\"iot.example\"", "\r\nOK\r\n");
  if (auth) m.add("AT+XGAUTH=1,1,\"user\",\"secret\"", "\r\nOK\r\n");
  m.add("AT+XIIC=1", "\r\nOK\r\n");
  m.add("AT+XIIC?", "\r\n+XIIC:    0, 0.0.0.0\r\n\r\nOK\r\n");  // still dialling
  m.add("AT+XIIC?", "\r\n+XIIC:    1, 10.20.30.40\r\n\r\nOK\r\n");
}

static void neoTls(MockModem& m, int ctx) {
  const std::string c = num((size_t)ctx);
  m.add("AT+TLSCFG=" + c + ",\"sslversion\",3", "\r\nOK\r\n");
  m.add("AT+TLSCFG=" + c + ",\"authmode\",1", "\r\nOK\r\n");
  m.add("AT+TLSCFG=" + c + ",\"cacert\",\"cacert.pem\"", "\r\nOK\r\n");
}

/** A raw HTTP/1.1 response with the headers a hardened Express API sends (much longer than the body buffer on AVR). */
static std::string neoResponse(int status, const std::string& body) {
  return "HTTP/1.1 " + num((size_t)status) + (status == 200 ? " OK" : " Unauthorized") +
         "\r\nContent-Security-Policy: default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self'"
         "\r\nStrict-Transport-Security: max-age=31536000; includeSubDomains\r\nX-Content-Type-Options: nosniff"
         "\r\nContent-Type: application/json; charset=utf-8\r\nCONTENT-LENGTH: " + num(body.size()) +
         "\r\nETag: W/\"5c-abcdef\"\r\nConnection: close\r\n\r\n" + body;
}

/** The response in two +HTTPRECV chunks, split inside the headers. */
static std::string neoRecv(const std::string& resp) {
  const size_t half = resp.size() / 2;
  return "\r\n+HTTPRECV: " + num(half) + "\r\n" + resp.substr(0, half) + "\r\n+HTTPRECV: " + num(resp.size() - half) + "\r\n" + resp.substr(half) +
         "\r\n";
}

static void neoHttp(MockModem& m, const std::string& resp) {
  m.add("AT+HTTPCLOSE", "\r\nERROR\r\n");
  m.add("AT+HTTPPARA=url,\"api.example.com/api/controllers/bootstrap\"", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=port,443", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=tls,1", "\r\nOK\r\n");
  m.add("AT+HTTPSETUP", "\r\nOK\r\n");
  m.addRaw("AT+HTTPACTION=99,*", "\r\n>", kRawLast, "\r\nOK\r\n" + neoRecv(resp) + "\r\n+HTTPCLOSED: HTTP Link Closed\r\n");
  m.add("AT+HTTPCLOSE", "\r\nOK\r\n");
}

static void neoMqttConnect(MockModem& m, const char* host, const std::string& afterConn, const char* state) {
  m.add("AT+MQTTDISCONN", "\r\nERROR\r\n");
  m.add("AT+MQTTTLS=1,2", "\r\nOK\r\n");
  m.add(std::string("AT+MQTTCONNPARAM=\"") + kCtrl + "\",\"" + kCtrl + "\",\"" + kPw + "\"", "\r\nOK\r\n");
  m.add("AT+MQTTWILLPARAM=1,0,0,\"" + kState + "\",\"offline\"", "\r\nOK\r\n");
  m.add(std::string("AT+MQTTCONN=\"") + host + ":8883\",1,60", "\r\nOK\r\n" + afterConn);
  m.add("AT+MQTTSTATE?", std::string("\r\n+MQTTSTATE: ") + state + "\r\n\r\nOK\r\n");
}

static void neoSubscribe(MockModem& m) {
  // The acknowledgement shares the +MQTTSUB: prefix and looks like an empty message: not delivered.
  m.add("AT+MQTTSUB=\"" + kCmd + "\",0", "\r\n+MQTTSUB: \"" + kCmd + "\",0\r\n\r\nOK\r\n");
}

static void neoPublish(MockModem& m, const std::string& topic) {
  m.addRaw("AT+MQTTPUB=\"" + topic + "\",0,0,*", "\r\n>", kRawLast, "\r\nOK\r\n");
}

static std::string neoIncoming(const std::string& topic, const std::string& payload, bool nextLine) {
  return "\r\n+MQTTSUB: 1,\"" + topic + "\"," + num(payload.size()) + (nextLine ? "\r\n" : ",") + payload + "\r\n";
}

TEST(neoway_nl668_full_session) {
  MockModem m;
  AtTransport at(m);
  NeowayDriver d(at);
  cellBegin(m, "NL668-EAU");
  CHECK(d.begin() == SPACEIOT_OK);
  CHECK(d.modelVerified());
  neoNetwork(m, true);
  CHECK(d.waitForNetwork("iot.example", "user", "secret", 60000) == SPACEIOT_OK);

  m.add("AT+CGSN", "\r\n869951040123456\r\n\r\nOK\r\n");
  m.add("AT+CCID", "\r\n+CCID: 89860123456789012345\r\n\r\nOK\r\n");
  m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
  char imei[16], iccid[23];
  int16_t dbm = 0;
  CHECK(d.getImei(imei, sizeof(imei)) == SPACEIOT_OK);
  CHECK_EQ_STR(imei, "869951040123456");
  CHECK(d.getIccid(iccid, sizeof(iccid)) == SPACEIOT_OK);
  CHECK_EQ_STR(iccid, "89860123456789012345");
  CHECK(d.getSignalDbm(&dbm) == SPACEIOT_OK && dbm == -71);

  // HTTPS bootstrap as a custom packet: the exact request, then a streamed response whose headers
  // are larger than the body buffer.
  neoTls(m, 1);
  CHECK(d.configureTls(1, "cacert.pem") == SPACEIOT_OK);
  const std::string reply = "{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"secret\"}";
  neoHttp(m, neoResponse(200, reply));
  char body[96];
  strcpy(body, "{\"imei\":\"869951040123456\"}");
  SpaceIoTHttpResult res;
  CHECK(d.httpPostJson("api.example.com", 443, "/api/controllers/bootstrap", 1, "X-Provisioning-Token", "spt_abc", body, body, sizeof(body), &res) == SPACEIOT_OK);
  CHECK(res.status == 200 && !res.truncated && res.bodyLen == reply.size());
  CHECK_EQ_STR(body, reply);
  CHECK(!m.raws.empty() && m.raws.back() ==
                               "POST /api/controllers/bootstrap HTTP/1.1\r\nHost: api.example.com\r\nContent-Type: application/json\r\n"
                               "Content-Length: 26\r\nX-Provisioning-Token: spt_abc\r\nConnection: close\r\n\r\n{\"imei\":\"869951040123456\"}");

  // TLS MQTT with the last will, subscribe, publish, receive, drop.
  neoTls(m, 2);
  CHECK(d.configureTls(2, "cacert.pem") == SPACEIOT_OK);
  neoMqttConnect(m, "mqtt.example.com", "", "1");
  CHECK(d.mqttConnect(mqttOptions()) == SPACEIOT_OK);
  CHECK(d.mqttConnected());
  g_topic.clear();
  g_payload.clear();
  d.setMessageHandler(collectMessage, nullptr);
  neoSubscribe(m);
  CHECK(d.mqttSubscribe(kCmd.c_str(), 0) == SPACEIOT_OK);
  CHECK(g_topic.empty());  // the acknowledgement is not a message
  neoPublish(m, kState);
  CHECK(d.mqttPublish(kState.c_str(), "{\"di\":[1,0]}x", 13, 0, false) == SPACEIOT_OK);
  CHECK(m.raws.back() == "{\"di\":[1,0]}x");

  m.push(neoIncoming(kCmd, kCmdJson, false));
  d.loop();
  CHECK_EQ_STR(g_topic, kCmd);
  CHECK_EQ_STR(g_payload, kCmdJson);
  g_payload.clear();
  m.push(neoIncoming(kCmd, "OK", true));
  d.loop();
  CHECK_EQ_STR(g_payload, "OK");
  m.push("\r\n+MQTTDISCONNED: Link Closed\r\n");
  d.loop();
  CHECK(!d.mqttConnected());
  CHECK(d.mqttPublish("t", "x", 1, 0, false) == SPACEIOT_ERR_NOT_CONNECTED);
  noScriptErrors(m);
}

TEST(neoway_refusals_http_status_and_ca_upload) {
  MockModem m;
  AtTransport at(m);
  NeowayDriver d(at);
  // Already online: XIIC? carries the address, nothing is dialled.
  cellRegister(m);
  m.add("AT+XIIC?", "\r\n+XIIC:    1, 10.9.8.7\r\n\r\nOK\r\n");
  CHECK(d.waitForNetwork("iot.example", nullptr, nullptr, 60000) == SPACEIOT_OK);
  noScriptErrors(m);

  // CONNACK 4 after OK → MQTT_AUTH; a state that never comes up → MQTT; refused TLS profile → TLS.
  const char* host = "47f727b158824824b55272645a26cad3.s1.eu.hivemq.cloud";
  SpaceIoTMqttOptions o = mqttOptions();
  o.host = host;
  neoMqttConnect(m, host, "\r\n+MQTTCONN: 4\r\n", "0");
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_MQTT_AUTH);
  m.add("AT+MQTTDISCONN", "\r\nOK\r\n");
  m.add("AT+MQTTTLS=1,2", "\r\nERROR\r\n");
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_TLS);
  CHECK(!d.mqttConnected());
  noScriptErrors(m);
  o.password = "pw\",\"x";
  size_t before = m.cmds.size();
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.cmds.size() == before);

  // HTTP 401 with a JSON body: the exchange completed (OK) and the status reaches the client.
  const std::string err = "{\"code\":\"PROVISIONING_TOKEN_INVALID\"}";
  neoHttp(m, neoResponse(401, err));
  char buf[64];
  strcpy(buf, "{}");
  SpaceIoTHttpResult r;
  CHECK(d.httpPostJson("api.example.com", 443, "/api/controllers/bootstrap", 1, nullptr, nullptr, buf, buf, sizeof(buf), &r) == SPACEIOT_OK);
  CHECK(r.status == 401);
  CHECK_EQ_STR(buf, err);
  // A body larger than the buffer: cut, flagged, still NUL-terminated.
  neoHttp(m, neoResponse(200, std::string(100, 'a')));
  char small[16];
  strcpy(small, "{}");
  CHECK(d.httpPostJson("api.example.com", 443, "/api/controllers/bootstrap", 1, nullptr, nullptr, small, small, sizeof(small), &r) == SPACEIOT_OK);
  CHECK(r.truncated && r.bodyLen == 15 && strlen(small) == 15);
  // The TLS profile is refused → TLS, never a plain-text request.
  m.add("AT+HTTPCLOSE", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=url,\"api.example.com/x\"", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=port,443", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=tls,1", "\r\nERROR\r\n");
  CHECK(d.httpPostJson("api.example.com", 443, "/x", 1, nullptr, nullptr, buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_TLS);
  before = m.cmds.size();
  CHECK(d.httpPostJson("api.example.com", 443, "/x", 1, "X-Provisioning-Token", "a\r\nEvil: 1", buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.cmds.size() == before);
  noScriptErrors(m);

  const size_t n = strlen(kTestCa);
  m.addRaw("AT+TLSCERT=\"cacert.pem\"," + num(n), "\r\n>", n, "\r\nOK\r\n");
  CHECK(d.installCaCert("cacert.pem", reinterpret_cast<SPACEIOT_FLASH_STR>(kTestCa)) == SPACEIOT_OK);
  CHECK(m.raws.back() == kTestCa);
  noScriptErrors(m);
}

TEST(neoway_client_zero_touch_command_and_ack) {
  MockModem m;
  AtTransport at(m);
  NeowayDriver d(at);
  RamStorage storage;
  SpaceIoTClient client(d, storage);
  SpaceIoTSettings s = avrSettings();
  s.bootstrapCaFile = "cacert.pem";
  s.mqttCaFile = "cacert.pem";
  CHECK(client.begin(s) == SPACEIOT_OK);
  client.setCommandHandler(applyCommand, nullptr);
  cellBegin(m, "NL668");
  neoNetwork(m, false);
  m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
  m.add("AT+CGSN", "\r\n869951040123456\r\n\r\nOK\r\n");
  m.add("AT+CCID", "\r\n+CCID: 89860123456789012345\r\n\r\nOK\r\n");
  neoTls(m, 1);
  neoHttp(m, neoResponse(200, "{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"pw_0123456789abcdefABCDEF-xyz\",\"mqttHost\":\"mqtt.example.com\",\"mqttPort\":8883}"));
  neoTls(m, 2);
  neoMqttConnect(m, "mqtt.example.com", "", "1");
  neoSubscribe(m);
  CHECK(client.connect() == SPACEIOT_OK);
  CHECK(client.state() == SPACEIOT_STATE_CONNECTED);
  CHECK_EQ_STR(client.ctrlId(), kCtrl);
  CHECK(m.raws[0].find("X-Provisioning-Token: spt_abc\r\n") != std::string::npos);
  CHECK(m.raws[0].find("macAddress") == std::string::npos);
  noScriptErrors(m);

  g_applied = 0;
  neoPublish(m, kAck);
  m.push(neoIncoming(kCmd, "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"ch\":\"DO3\",\"v\":1}", true));
  client.loop();
  CHECK(g_applied == 1 && g_kind == 'D' && g_index == 2 && g_value == 1.0f);
  CHECK_EQ_STR(m.raws.back(), "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"st\":\"ok\"}");
  noScriptErrors(m);
}
