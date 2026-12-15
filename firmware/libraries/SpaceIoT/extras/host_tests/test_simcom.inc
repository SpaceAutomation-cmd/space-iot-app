// SimComDriver host tests (included by test_main.cpp): SIM7600G-H, SIM7600E-H, A7670E, A7672S.

static std::string num(size_t v) {
  char b[24];
  snprintf(b, sizeof(b), "%u", (unsigned)v);
  return b;
}

static const char* kCtrl = "c4g-00112233445566aa";
static const std::string kState = "controllers/c4g-00112233445566aa/state";
static const std::string kCmd = "controllers/c4g-00112233445566aa/cmd";
static const std::string kAck = "controllers/c4g-00112233445566aa/ack";
static const char* kPw = "pw_0123456789abcdefABCDEF-xyz";

struct SimCase {
  SimComModel model;
  const char* cgmm;
  bool a76xx;
};
static const SimCase kSimModels[] = {
    {SIMCOM_SIM7600G_H, "SIMCOM_SIM7600G-H", false},
    {SIMCOM_SIM7600E_H, "SIMCOM_SIM7600E-H", false},
    {SIMCOM_A7670E, "A7670E-LASE", true},
    {SIMCOM_A7672S, "A7672S-LASC", true},
};

static void simBegin(MockModem& m, const char* cgmm) {
  m.add("AT", "");
  m.add("AT", "\r\nOK\r\n");
  m.add("ATE0", "\r\nOK\r\n");
  m.add("AT+CMEE=1", "\r\nOK\r\n");
  m.add("AT+CGMM", std::string("\r\n") + cgmm + "\r\n\r\nOK\r\n");
}

static void simNetwork(MockModem& m, bool a76xx) {
  m.add("AT+CPIN?", "\r\n+CPIN: READY\r\n\r\nOK\r\n");
  m.add("AT+CEREG?", "\r\n+CEREG: 0,2\r\n\r\nOK\r\n");  // searching
  m.add("AT+CREG?", "\r\n+CREG: 0,2\r\n\r\nOK\r\n");
  m.add("AT+CEREG?", "\r\n+CEREG: 0,1\r\n\r\nOK\r\n");
  m.add("AT+COPS?", "\r\n+COPS: 0,0,\"Operator\",7\r\n\r\nOK\r\n");
  m.add("AT+CGDCONT=1,\"IP\",\"iot.example\"", "\r\nOK\r\n");
  if (a76xx) {
    m.add("AT+CGACT=1,1", "\r\nOK\r\n");
  } else {
    m.add("AT+NETOPEN?", "\r\n+NETOPEN: 0\r\n\r\nOK\r\n");
    m.add("AT+NETOPEN", "\r\nOK\r\n\r\n+NETOPEN: 0\r\n");
  }
  m.add("AT+CGPADDR=1", "\r\n+CGPADDR: 1,10.20.30.40\r\n\r\nOK\r\n");
}

static void simTls(MockModem& m, int ctx) {
  const std::string c = num((size_t)ctx);
  m.add("AT+CSSLCFG=\"sslversion\"," + c + ",3", "\r\nOK\r\n");
  m.add("AT+CSSLCFG=\"authmode\"," + c + ",1", "\r\nOK\r\n");
  m.add("AT+CSSLCFG=\"cacert\"," + c + ",\"cacert.pem\"", "\r\nOK\r\n");
  m.add("AT+CSSLCFG=\"ignorelocaltime\"," + c + ",1", "\r\nERROR\r\n");  // older firmware: tolerated
  m.add("AT+CSSLCFG=\"enableSNI\"," + c + ",1", "\r\nOK\r\n");
}

static void simHttp(MockModem& m, bool a76xx, const std::string& reply, int status, const char* header) {
  m.add("AT+HTTPTERM", "\r\nERROR\r\n");
  m.add("AT+HTTPINIT", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=\"URL\",\"https://api.example.com:443/api/controllers/bootstrap\"", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=\"CONTENT\",\"application/json\"", "\r\nOK\r\n");
  m.add(std::string("AT+HTTPPARA=\"USERDATA\",\"") + header + "\"", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=\"SSLCFG\",1", "\r\nOK\r\n");
  m.addRaw("AT+HTTPDATA=*", "\r\nDOWNLOAD\r\n", kRawFirst, "\r\nOK\r\n");
  m.add("AT+HTTPACTION=1", "\r\nOK\r\n\r\n+HTTPACTION: 1," + num((size_t)status) + "," + num(reply.size()) + "\r\n");
  const std::string head = a76xx ? "+HTTPREAD: " + num(reply.size()) : "+HTTPREAD: DATA," + num(reply.size());
  m.add("AT+HTTPREAD=0," + num(reply.size()), "\r\nOK\r\n\r\n" + head + "\r\n" + reply + "\r\n+HTTPREAD: 0\r\n");
  m.add("AT+HTTPTERM", "\r\nOK\r\n");
}

static void simMqttConnect(MockModem& m, const char* host, const char* connResult) {
  m.add("AT+CMQTTDISC=0,60", "\r\nERROR\r\n");
  m.add("AT+CMQTTREL=0", "\r\nERROR\r\n");
  m.add("AT+CMQTTSTART", "\r\nOK\r\n\r\n+CMQTTSTART: 0\r\n");
  m.add(std::string("AT+CMQTTACCQ=0,\"") + kCtrl + "\",1", "\r\nOK\r\n");
  m.add("AT+CMQTTSSLCFG=0,2", "\r\nOK\r\n");
  m.addRaw("AT+CMQTTWILLTOPIC=0," + num(kState.size()), "\r\n>", kState.size(), "\r\nOK\r\n");
  m.addRaw("AT+CMQTTWILLMSG=0,7,0", "\r\n>", 7, "\r\nOK\r\n");
  m.add(std::string("AT+CMQTTCONNECT=0,\"tcp://") + host + ":8883\",60,1,\"" + kCtrl + "\",\"" + kPw + "\"",
        std::string("\r\nOK\r\n\r\n+CMQTTCONNECT: ") + connResult + "\r\n");
}

static void simSubscribe(MockModem& m) {
  m.addRaw("AT+CMQTTSUBTOPIC=0," + num(kCmd.size()) + ",0", "\r\n>", kCmd.size(), "\r\nOK\r\n");
  m.add("AT+CMQTTSUB=0", "\r\nOK\r\n\r\n+CMQTTSUB: 0,0\r\n");
}

static void simPublish(MockModem& m, const std::string& topic, size_t len) {
  m.addRaw("AT+CMQTTTOPIC=0," + num(topic.size()), "\r\n>", topic.size(), "\r\nOK\r\n");
  m.addRaw("AT+CMQTTPAYLOAD=0," + (len ? num(len) : std::string("*")), "\r\n>", len ? len : kRawLast, "\r\nOK\r\n");
  m.add("AT+CMQTTPUB=0,0,60", "\r\nOK\r\n\r\n+CMQTTPUB: 0,0\r\n");
}

static std::string simIncoming(const std::string& topic, const std::string& payload) {
  return "\r\n+CMQTTRXSTART: 0," + num(topic.size()) + "," + num(payload.size()) + "\r\n+CMQTTRXTOPIC: 0," + num(topic.size()) + "\r\n" + topic +
         "\r\n+CMQTTRXPAYLOAD: 0," + num(payload.size()) + "\r\n" + payload + "\r\n+CMQTTRXEND: 0\r\n";
}

TEST(simcom_all_models_full_session) {
  for (size_t i = 0; i < sizeof(kSimModels) / sizeof(kSimModels[0]); ++i) {
    const SimCase& c = kSimModels[i];
    g_test = c.cgmm;
    MockModem m;
    AtTransport at(m);
    SimComDriver d(at, c.model);
    CHECK(d.model() == c.model);
    CHECK(d.isA76xx() == c.a76xx);

    simBegin(m, c.cgmm);
    CHECK(d.begin() == SPACEIOT_OK);
    CHECK(d.modelVerified());
    simNetwork(m, c.a76xx);
    CHECK(d.waitForNetwork("iot.example", nullptr, nullptr, 60000) == SPACEIOT_OK);
    bool cgact = false, netopen = false;
    for (size_t k = 0; k < m.cmds.size(); ++k) {
      if (m.cmds[k] == "AT+CGACT=1,1") cgact = true;
      if (m.cmds[k] == "AT+NETOPEN") netopen = true;
    }
    CHECK(cgact == c.a76xx);   // A76xx: CGACT
    CHECK(netopen == !c.a76xx);  // SIM7600: NETOPEN

    m.add("AT+CGSN", "\r\n869951040123456\r\n\r\nOK\r\n");
    m.add("AT+CICCID", "\r\n+ICCID: 8991101234567890123F\r\n\r\nOK\r\n");
    m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
    char imei[16], iccid[23];
    int16_t dbm = 0;
    CHECK(d.getImei(imei, sizeof(imei)) == SPACEIOT_OK);
    CHECK_EQ_STR(imei, "869951040123456");
    CHECK(d.getIccid(iccid, sizeof(iccid)) == SPACEIOT_OK);
    CHECK_EQ_STR(iccid, "8991101234567890123");
    CHECK(d.getSignalDbm(&dbm) == SPACEIOT_OK && dbm == -71);

    // HTTPS bootstrap with the provisioning token as a USERDATA header.
    simTls(m, 1);
    CHECK(d.configureTls(1, "cacert.pem") == SPACEIOT_OK);
    const std::string reply = "{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"secret\"}";
    simHttp(m, c.a76xx, reply, 200, "X-Provisioning-Token: spt_abc");
    char body[256];
    strcpy(body, "{\"imei\":\"869951040123456\"}");
    SpaceIoTHttpResult res;
    CHECK(d.httpPostJson("api.example.com", 443, "/api/controllers/bootstrap", 1, "X-Provisioning-Token", "spt_abc", body, body, sizeof(body), &res) == SPACEIOT_OK);
    CHECK(res.status == 200 && !res.truncated && res.bodyLen == reply.size());
    CHECK_EQ_STR(body, reply);
    CHECK(!m.raws.empty() && m.raws.back() == "{\"imei\":\"869951040123456\"}");

    // TLS MQTT with the last will, subscribe, publish, receive, broker drop.
    simTls(m, 2);
    CHECK(d.configureTls(2, "cacert.pem") == SPACEIOT_OK);
    simMqttConnect(m, "mqtt.example.com", "0,0");
    SpaceIoTMqttOptions o = mqttOptions();
    CHECK(d.mqttConnect(o) == SPACEIOT_OK);
    CHECK(d.mqttConnected());
    CHECK(m.raws.size() >= 3 && m.raws[m.raws.size() - 2] == kState && m.raws.back() == "offline");  // the last will
    simSubscribe(m);
    CHECK(d.mqttSubscribe(kCmd.c_str(), 0) == SPACEIOT_OK);
    CHECK(m.raws.back() == kCmd);
    simPublish(m, kState, 13);
    CHECK(d.mqttPublish(kState.c_str(), "{\"di\":[1,0]}x", 13, 0, false) == SPACEIOT_OK);
    CHECK(m.raws.back() == "{\"di\":[1,0]}x");

    g_topic.clear();
    g_payload.clear();
    d.setMessageHandler(collectMessage, nullptr);
    const std::string cmd = "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"ch\":\"DO1\",\"v\":1}";
    m.push(simIncoming(kCmd, cmd));
    d.loop();
    CHECK_EQ_STR(g_topic, kCmd);
    CHECK_EQ_STR(g_payload, cmd);
    m.push("\r\n+CMQTTCONNLOST: 0,1\r\n");
    d.loop();
    CHECK(!d.mqttConnected());
    CHECK(d.mqttPublish("t", "x", 1, 0, false) == SPACEIOT_ERR_NOT_CONNECTED);
    noScriptErrors(m);
  }
  g_test = "";
}

TEST(simcom_message_in_the_middle_of_a_command) {
  // The topic / payload lines arrive while AT+CSQ waits for OK: they reach the handler, and a
  // payload that reads "OK" does not end the command early.
  MockModem m;
  AtTransport at(m);
  SimComDriver d(at, SIMCOM_A7670E);
  g_topic.clear();
  g_payload.clear();
  d.setMessageHandler(collectMessage, nullptr);
  m.add("AT+CSQ", simIncoming(kCmd, "OK") + "\r\n+CSQ: 17,99\r\n\r\nOK\r\n");
  int16_t dbm = 0;
  CHECK(d.getSignalDbm(&dbm) == SPACEIOT_OK && dbm == -79);
  CHECK_EQ_STR(g_topic, kCmd);
  CHECK_EQ_STR(g_payload, "OK");
  // AT+CGSN answers bare digits: a message before it is not taken for the IMEI.
  m.add("AT+CGSN", simIncoming(kCmd, "{\"a\":1}") + "\r\n869951040123456\r\n\r\nOK\r\n");
  char imei[16];
  CHECK(d.getImei(imei, sizeof(imei)) == SPACEIOT_OK);
  CHECK_EQ_STR(imei, "869951040123456");
  CHECK_EQ_STR(g_payload, "{\"a\":1}");
  // Length mismatch / split message / over-long payload: dropped, never half-delivered.
  g_payload.clear();
  m.push("\r\n+CMQTTRXSTART: 0,36,9\r\n+CMQTTRXTOPIC: 0,36\r\n" + kCmd + "\r\n+CMQTTRXPAYLOAD: 0,5\r\n12345\r\n+CMQTTRXEND: 0\r\n");
  d.loop();
  CHECK(g_payload.empty());
  const std::string big(SPACEIOT_AT_LINE_MAX + 10, 'x');
  m.push(simIncoming(kCmd, big) + "\r\n+CMQTTCONNLOST: 0,3\r\n");
  d.loop();
  CHECK(g_payload.empty());
  noScriptErrors(m);
}

TEST(simcom_netopen_fallback_refusals_and_long_host) {
  MockModem m;
  AtTransport at(m);
  SimComDriver d(at, SIMCOM_A7672S);
  // A76xx whose CGACT is refused: AT+NETOPEN ("already opened" → ERROR) then the query says open.
  m.add("AT+CPIN?", "\r\n+CPIN: READY\r\n\r\nOK\r\n");
  m.add("AT+CEREG?", "\r\n+CEREG: 0,5\r\n\r\nOK\r\n");
  m.add("AT+COPS?", "\r\n+COPS: 0\r\n\r\nOK\r\n");
  m.add("AT+CGDCONT=1,\"IP\",\"iot.example\"", "\r\nOK\r\n");
  m.add("AT+CGAUTH=1,3,\"secret\",\"user\"", "\r\nOK\r\n");
  m.add("AT+CGACT=1,1", "\r\nERROR\r\n");
  m.add("AT+NETOPEN?", "\r\n+NETOPEN: 0\r\n\r\nOK\r\n");
  m.add("AT+NETOPEN", "\r\n+IP ERROR: Network is already opened\r\n\r\nERROR\r\n");
  m.add("AT+NETOPEN?", "\r\n+NETOPEN: 1\r\n\r\nOK\r\n");
  m.add("AT+CGPADDR=1", "\r\n+CGPADDR: 1,0.0.0.0\r\n\r\nOK\r\n");  // no address yet
  CHECK(d.waitForNetwork("iot.example", "user", "secret", 60000) == SPACEIOT_ERR_NO_NETWORK);
  noScriptErrors(m);
  CHECK(d.waitForNetwork("iot.example", "us\"er", nullptr, 1000) == SPACEIOT_ERR_INVALID_ARG);

  // Broker refusals: 30 / 31 → MQTT_AUTH (the client re-bootstraps after 3); 32 → TLS.
  const char* host = "47f727b158824824b55272645a26cad3.s1.eu.hivemq.cloud";  // 51 chars: fits the AVR command buffer
  SpaceIoTMqttOptions o = mqttOptions();
  o.host = host;
  simMqttConnect(m, host, "0,30");
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_MQTT_AUTH);
  simMqttConnect(m, host, "0,32");
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_TLS);
  CHECK(!d.mqttConnected());
  noScriptErrors(m);
  o.password = "pw\",\"x";
  const size_t before = m.cmds.size();
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.cmds.size() == before);

  // A 7xx module error (here 715, TLS handshake) surfaces as the status, with ERR_HTTP.
  m.add("AT+HTTPTERM", "\r\nOK\r\n");
  m.add("AT+HTTPINIT", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=\"URL\",\"https://api.example.com:443/x\"", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=\"CONTENT\",\"application/json\"", "\r\nOK\r\n");
  m.add("AT+HTTPPARA=\"SSLCFG\",1", "\r\nOK\r\n");
  m.addRaw("AT+HTTPDATA=2,10", "\r\nDOWNLOAD\r\n", 2, "\r\nOK\r\n");
  m.add("AT+HTTPACTION=1", "\r\nOK\r\n\r\n+HTTPACTION: 1,715,0\r\n");
  m.add("AT+HTTPTERM", "\r\nOK\r\n");
  char buf[64] = "{}";
  SpaceIoTHttpResult r;
  CHECK(d.httpPostJson("api.example.com", 443, "/x", 1, nullptr, nullptr, buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_HTTP);
  CHECK(r.status == 715);
  CHECK(d.httpPostJson("api.example.com", 443, "/x", 1, "X-Provisioning-Token", "a\r\nEvil: 1", buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_INVALID_ARG);
  noScriptErrors(m);
}

static const char kTestCa[] PROGMEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

TEST(simcom_ca_upload) {
  MockModem m;
  AtTransport at(m);
  SimComDriver d(at, SIMCOM_SIM7600G_H);
  const size_t n = strlen(kTestCa);
  m.addRaw("AT+CCERTDOWN=\"cacert.pem\"," + num(n), "\r\n>", n, "\r\nOK\r\n");
  CHECK(d.installCaCert("cacert.pem", reinterpret_cast<SPACEIOT_FLASH_STR>(kTestCa)) == SPACEIOT_OK);
  CHECK(m.raws.size() == 1 && m.raws[0] == kTestCa);
  CHECK(d.installCaCert("bad name", reinterpret_cast<SPACEIOT_FLASH_STR>(kTestCa)) == SPACEIOT_ERR_INVALID_ARG);
  noScriptErrors(m);
}

TEST(simcom_client_zero_touch_command_and_ack) {
  MockModem m;
  AtTransport at(m);
  SimComDriver d(at, SIMCOM_A7670E);
  RamStorage storage;
  SpaceIoTClient client(d, storage);
  SpaceIoTSettings s = avrSettings();
  s.bootstrapCaFile = "cacert.pem";
  s.mqttCaFile = "cacert.pem";
  CHECK(client.begin(s) == SPACEIOT_OK);
  client.setCommandHandler(applyCommand, nullptr);
  simBegin(m, "A7670E-LASE");
  simNetwork(m, true);
  m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
  m.add("AT+CGSN", "\r\n869951040123456\r\n\r\nOK\r\n");
  m.add("AT+CICCID", "\r\n+ICCID: 89911012345678909876\r\n\r\nOK\r\n");
  simTls(m, 1);
  simHttp(m, true,
          "{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"pw_0123456789abcdefABCDEF-xyz\",\"mqttHost\":\"mqtt.example.com\",\"mqttPort\":8883}",
          200, "X-Provisioning-Token: spt_abc");
  simTls(m, 2);
  simMqttConnect(m, "mqtt.example.com", "0,0");
  simSubscribe(m);
  CHECK(client.connect() == SPACEIOT_OK);
  CHECK(client.state() == SPACEIOT_STATE_CONNECTED);
  CHECK_EQ_STR(client.ctrlId(), kCtrl);
  CHECK(std::string(m.raws[0]).find("macAddress") == std::string::npos);  // IMEI + ICCID identity
  noScriptErrors(m);

  // An incoming DO command → applied once → ACK published on the ack topic.
  g_applied = 0;
  const std::string cmd = "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"ch\":\"DO3\",\"v\":1}";
  simPublish(m, kAck, 0);
  m.push(simIncoming(kCmd, cmd));
  client.loop();
  CHECK(g_applied == 1 && g_kind == 'D' && g_index == 2 && g_value == 1.0f);
  CHECK_EQ_STR(m.raws.back(), "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"st\":\"ok\"}");
  noScriptErrors(m);
}
