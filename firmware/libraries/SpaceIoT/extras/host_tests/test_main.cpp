// Host unit tests for the SpaceIoT library: AtTransport, every 4G driver with mock AT responses
// (Quectel EC200U-CN / EC200A / EC25 / EG25-G, SIMCom SIM7600G-H / SIM7600E-H / A7670E / A7672S,
// Fibocom L610, Neoway NL668) and the SpaceIoTClient protocol layer.
// Build and run: see run_tests.sh (g++ -std=c++11 -DSPACEIOT_HOST_TEST, no Arduino needed).
#include <stdio.h>
#include <string.h>

#include <string>

#include "MockModem.h"
#include "../../src/SpaceIoT.h"
#include "../../src/drivers/FibocomDriver.h"
#include "../../src/drivers/NeowayDriver.h"
#include "../../src/drivers/SimComDriver.h"

// ── Fake clock and pins ──────────────────────────────────────────────────────
static uint32_t g_now = 0;
static int g_pins[64];
static int g_pinWrites = 0;
uint32_t spaceiot_host_millis() { return g_now; }
void spaceiot_host_idle() { g_now += 1; }
void spaceiot_host_pin_mode(uint8_t, uint8_t) {}
void spaceiot_host_digital_write(uint8_t pin, uint8_t v) { g_pins[pin % 64] = v; ++g_pinWrites; }
int spaceiot_host_digital_read(uint8_t pin) { return g_pins[pin % 64]; }

// ── Tiny test runner ─────────────────────────────────────────────────────────
static int g_failed = 0, g_checks = 0, g_tests = 0;
static const char* g_test = "";
#define CHECK(cond)                                                                    \
  do {                                                                                 \
    ++g_checks;                                                                        \
    if (!(cond)) { ++g_failed; printf("  FAIL %s:%d [%s] %s\n", __FILE__, __LINE__, g_test, #cond); } \
  } while (0)
#define CHECK_EQ_STR(a, b) CHECK(std::string(a) == std::string(b))
#define TEST(name) static void name(); static Registrar reg_##name(#name, name); static void name()
struct Registrar;
static Registrar* g_head = nullptr;
struct Registrar {
  const char* name;
  void (*fn)();
  Registrar* next;
  Registrar(const char* n, void (*f)()) : name(n), fn(f), next(nullptr) {
    Registrar** p = &g_head;
    while (*p) p = &(*p)->next;
    *p = this;
  }
};
static void noScriptErrors(MockModem& m) {
  for (size_t i = 0; i < m.errors.size(); ++i) printf("    script: %s\n", m.errors[i].c_str());
  CHECK(m.errors.empty());
  CHECK(m.done());
}

// ── AtTransport ──────────────────────────────────────────────────────────────

TEST(at_ok_error_cme_and_capture) {
  MockModem m;
  AtTransport at(m);
  m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
  m.add("AT+FOO", "\r\nERROR\r\n");
  m.add("AT+BAR", "\r\n+CME ERROR: 10\r\n");
  m.add("AT+GSN", "\r\n869951040123456\r\n\r\nOK\r\n");
  CHECK(at.start(F("AT+CSQ")).exec(1000, F("+CSQ:")) == SPACEIOT_OK);
  CHECK_EQ_STR(at.response(), "+CSQ: 21,99");
  CHECK(at.start(F("AT+FOO")).exec(1000) == SPACEIOT_ERR_AT);
  CHECK(at.start(F("AT+BAR")).exec(1000) == SPACEIOT_ERR_AT);
  CHECK_EQ_STR(at.response(), "+CME ERROR: 10");
  CHECK(at.start(F("AT+GSN")).exec(1000) == SPACEIOT_OK);
  CHECK_EQ_STR(at.response(), "869951040123456");
  int32_t v = 0;
  CHECK(AtTransport::field("+QMTCONN: 0,0,5", 2, &v) && v == 5);
  CHECK(AtTransport::field("+X: -3", 0, &v) && v == -3);
  CHECK(!AtTransport::field("+X: 1", 3, &v));
  noScriptErrors(m);
}

TEST(at_timeout_is_bounded_and_echo_ignored) {
  MockModem m;
  AtTransport at(m);
  m.add("AT", "");  // silent modem
  const uint32_t start = g_now;
  CHECK(at.start(F("AT")).exec(250) == SPACEIOT_ERR_TIMEOUT);
  CHECK(g_now - start >= 250 && g_now - start < 400);
  m.add("ATE0", "ATE0\r\r\nOK\r\n");  // echo still on for this one
  CHECK(at.start(F("ATE0")).exec(500) == SPACEIOT_OK);
  noScriptErrors(m);
}

static std::string g_urcs;
static void collectUrc(void*, const char* line) { g_urcs += line; g_urcs += "|"; }

TEST(at_urcs_are_dispatched_during_and_between_commands) {
  MockModem m;
  AtTransport at(m);
  g_urcs.clear();
  at.setUrcHandler(collectUrc, nullptr);
  m.add("AT+CSQ", "\r\n+QMTSTAT: 0,1\r\n+CSQ: 9,0\r\nOK\r\n");
  CHECK(at.start(F("AT+CSQ")).exec(500, F("+CSQ:")) == SPACEIOT_OK);
  CHECK_EQ_STR(at.response(), "+CSQ: 9,0");
  m.push("\r\n+QMTRECV: 0,0,\"t\",2,\"hi\"\r\n+QMTREC");  // second line is still partial
  at.poll();
  CHECK_EQ_STR(g_urcs, "+QMTSTAT: 0,1|+QMTRECV: 0,0,\"t\",2,\"hi\"|");
  m.push("V: 0,0,\"t\",1,\"x\"\r\n");
  at.poll();
  CHECK_EQ_STR(g_urcs, "+QMTSTAT: 0,1|+QMTRECV: 0,0,\"t\",2,\"hi\"|+QMTRECV: 0,0,\"t\",1,\"x\"|");
  noScriptErrors(m);
}

TEST(at_overlong_line_is_dropped_not_truncated) {
  MockModem m;
  AtTransport at(m);
  g_urcs.clear();
  at.setUrcHandler(collectUrc, nullptr);
  std::string big = "+QMTRECV: 0,0,\"t\"," + std::string(SPACEIOT_AT_LINE_MAX + 20, 'A');
  m.push("\r\n" + big + "\r\n+QMTSTAT: 0,2\r\n");
  at.poll();
  CHECK_EQ_STR(g_urcs, "+QMTSTAT: 0,2|");
}

TEST(at_quoted_arguments_cannot_inject) {
  MockModem m;
  AtTransport at(m);
  CHECK(at.start(F("AT+QMTOPEN=0,")).addQuoted("evil\",\"x").exec(100) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(at.start(F("AT+X=")).addQuoted("a\r\nAT+QPOWD").exec(100) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.tx.empty());  // nothing reached the modem
  std::string longArg(SPACEIOT_CMD_MAX, 'x');
  CHECK(at.start(F("AT+X=")).add(longArg.c_str()).exec(100) == SPACEIOT_ERR_OVERFLOW);
  CHECK(m.tx.empty());
}

TEST(at_prompt_and_raw_body) {
  MockModem m;
  AtTransport at(m);
  m.addRaw("AT+QMTPUBEX=0,0,0,0,\"t\",5", "\r\n> ", 5, "\r\nOK\r\n\r\n+QMTPUBEX: 0,0,0\r\n");
  CHECK(at.start(F("AT+QMTPUBEX=0,0,0,0,\"t\",5")).execPrompt(500) == SPACEIOT_OK);
  at.writeRaw("hello", 5);
  CHECK(at.waitFor(F("+QMTPUBEX:"), 500) == SPACEIOT_OK);
  CHECK(m.raws.size() == 1 && m.raws[0] == "hello");
  // HTTP body read: exact fit, then truncated (the rest is drained, terminator never stored).
  m.push("{\"a\":1}\r\nOK\r\n");
  char buf[32];
  size_t n = 0;
  bool cut = true;
  CHECK(at.readRawUntilOk(buf, sizeof(buf), &n, &cut, 500) == SPACEIOT_OK);
  CHECK_EQ_STR(buf, "{\"a\":1}");
  CHECK(n == 7 && !cut);
  m.push("0123456789ABCDEFGHIJ\r\nOK\r\n");
  char small[8];
  CHECK(at.readRawUntilOk(small, sizeof(small), &n, &cut, 500) == SPACEIOT_ERR_OVERFLOW);
  CHECK_EQ_STR(small, "0123456");
  CHECK(cut && m.available() == 0);
  noScriptErrors(m);
}

// ── QuectelDriver (all four models) ──────────────────────────────────────────

struct ModelCase {
  QuectelModel model;
  const char* cgmm;
  bool has3g;
};
static const ModelCase kModels[] = {
    {QUECTEL_EC200U_CN, "EC200U", false},
    {QUECTEL_EC200A, "EC200A", false},
    {QUECTEL_EC25, "EC25", true},
    {QUECTEL_EG25_G, "EG25", true},
};

static void scriptBegin(MockModem& m, const char* cgmm) {
  m.add("AT", "");  // first probe unanswered (modem still booting)
  m.add("AT", "\r\nOK\r\n");
  m.add("ATE0", "\r\nOK\r\n");
  m.add("AT+CMEE=1", "\r\nOK\r\n");
  m.add("AT+CGMM", std::string("\r\n") + cgmm + "\r\n\r\nOK\r\n");
}

static void scriptNetwork(MockModem& m, bool via3g) {
  m.add("AT+CPIN?", "\r\n+CPIN: READY\r\n\r\nOK\r\n");
  m.add("AT+CEREG?", "\r\n+CEREG: 0,2\r\n\r\nOK\r\n");  // searching
  if (via3g) m.add("AT+CGREG?", "\r\n+CGREG: 0,2\r\n\r\nOK\r\n");
  if (via3g) {
    m.add("AT+CEREG?", "\r\n+CEREG: 0,0\r\n\r\nOK\r\n");
    m.add("AT+CGREG?", "\r\n+CGREG: 0,5\r\n\r\nOK\r\n");  // roaming on 3G
  } else {
    m.add("AT+CEREG?", "\r\n+CEREG: 0,1\r\n\r\nOK\r\n");
  }
  m.add("AT+QIACT?", "\r\nOK\r\n");  // no context yet
  m.add("AT+QICSGP=1,1,\"iot.example\",\"\",\"\",0", "\r\nOK\r\n");
  m.add("AT+QIACT=1", "\r\nOK\r\n");
}

static void scriptTls(MockModem& m, int ctx) {
  char c[8];
  snprintf(c, sizeof(c), "%d", ctx);
  m.add(std::string("AT+QSSLCFG=\"sslversion\",") + c + ",3", "\r\nOK\r\n");
  m.add(std::string("AT+QSSLCFG=\"ciphersuite\",") + c + ",0xFFFF", "\r\nOK\r\n");
  m.add(std::string("AT+QSSLCFG=\"seclevel\",") + c + ",1", "\r\nOK\r\n");
  m.add(std::string("AT+QSSLCFG=\"cacert\",") + c + ",\"UFS:cacert.pem\"", "\r\nOK\r\n");
  m.add(std::string("AT+QSSLCFG=\"sni\",") + c + ",1", "\r\nERROR\r\n");  // older firmware: tolerated
  m.add(std::string("AT+QSSLCFG=\"ignorelocaltime\",") + c + ",1", "\r\nOK\r\n");
}

static void scriptMqttConnect(MockModem& m, const char* connResult) {
  m.add("AT+QMTDISC=0", "\r\nERROR\r\n");
  m.add("AT+QMTCLOSE=0", "\r\nERROR\r\n");
  m.add("AT+QMTCFG=\"ssl\",0,1,2", "\r\nOK\r\n");
  m.add("AT+QMTCFG=\"version\",0,4", "\r\nOK\r\n");
  m.add("AT+QMTCFG=\"pdpcid\",0,1", "\r\nOK\r\n");
  m.add("AT+QMTCFG=\"recv/mode\",0,0,1", "\r\nOK\r\n");
  m.add("AT+QMTCFG=\"session\",0,1", "\r\nOK\r\n");
  m.add("AT+QMTCFG=\"keepalive\",0,60", "\r\nOK\r\n");
  m.add("AT+QMTCFG=\"will\",0,1,0,0,\"controllers/c4g-00112233445566aa/state\",\"offline\"", "\r\nOK\r\n");
  m.add("AT+QMTOPEN=0,\"mqtt.example.com\",8883", "\r\nOK\r\n\r\n+QMTOPEN: 0,0\r\n");
  m.add("AT+QMTCONN=0,\"c4g-00112233445566aa\",\"c4g-00112233445566aa\",\"pw_0123456789abcdefABCDEF-xyz\"",
        std::string("\r\nOK\r\n\r\n+QMTCONN: ") + connResult + "\r\n");
}

static SpaceIoTMqttOptions mqttOptions() {
  SpaceIoTMqttOptions o;
  o.host = "mqtt.example.com";
  o.port = 8883;
  o.clientId = "c4g-00112233445566aa";
  o.username = "c4g-00112233445566aa";
  o.password = "pw_0123456789abcdefABCDEF-xyz";
  o.keepAliveS = 60;
  o.useTls = true;
  o.sslContext = 2;
  o.willTopic = "controllers/c4g-00112233445566aa/state";
  o.willMessage = "offline";
  o.willQos = 0;
  o.willRetain = false;
  return o;
}

static std::string g_topic, g_payload;
static void collectMessage(void*, const char* topic, const char* payload, size_t len) {
  g_topic = topic;
  g_payload.assign(payload, len);
}

TEST(quectel_all_models_full_session) {
  for (size_t i = 0; i < sizeof(kModels) / sizeof(kModels[0]); ++i) {
    const ModelCase& c = kModels[i];
    g_test = c.cgmm;
    MockModem m;
    AtTransport at(m);
    QuectelDriver d(at, c.model);
    CHECK(d.model() == c.model);
    CHECK(d.accepts3g() == c.has3g);

    scriptBegin(m, c.cgmm);
    CHECK(d.begin() == SPACEIOT_OK);
    CHECK(d.modelVerified());

    scriptNetwork(m, c.has3g);
    CHECK(d.waitForNetwork("iot.example", nullptr, nullptr, 60000) == SPACEIOT_OK);

    m.add("AT+GSN", "\r\n869951040123456\r\n\r\nOK\r\n");
    m.add("AT+QCCID", "\r\n+QCCID: 8991101234567890123F\r\n\r\nOK\r\n");
    m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
    char imei[16], iccid[23];
    int16_t dbm = 0;
    CHECK(d.getImei(imei, sizeof(imei)) == SPACEIOT_OK);
    CHECK_EQ_STR(imei, "869951040123456");
    CHECK(d.getIccid(iccid, sizeof(iccid)) == SPACEIOT_OK);
    CHECK_EQ_STR(iccid, "8991101234567890123");
    CHECK(d.getSignalDbm(&dbm) == SPACEIOT_OK && dbm == -71);

    // HTTPS bootstrap POST with the provisioning token header.
    scriptTls(m, 1);
    CHECK(d.configureTls(1, "UFS:cacert.pem") == SPACEIOT_OK);
    m.add("AT+QHTTPCFG=\"contextid\",1", "\r\nOK\r\n");
    m.add("AT+QHTTPCFG=\"requestheader\",1", "\r\nOK\r\n");
    m.add("AT+QHTTPCFG=\"responseheader\",0", "\r\nOK\r\n");
    m.add("AT+QHTTPCFG=\"sslctxid\",1", "\r\nOK\r\n");
    m.addRaw("AT+QHTTPURL=*", "\r\nCONNECT\r\n", kRawFirst, "\r\nOK\r\n");
    m.addRaw("AT+QHTTPPOST=*", "\r\nCONNECT\r\n", kRawFirst, "\r\nOK\r\n\r\n+QHTTPPOST: 0,200,64\r\n");
    const char* reply = "{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"secret\"}";
    m.add("AT+QHTTPREAD=80", std::string("\r\nCONNECT\r\n") + reply + "\r\nOK\r\n\r\n+QHTTPREAD: 0\r\n");
    char body[256];
    strcpy(body, "{\"imei\":\"869951040123456\"}");
    SpaceIoTHttpResult res;
    CHECK(d.httpPostJson("api.example.com", 443, "/api/controllers/bootstrap", 1, "X-Provisioning-Token", "spt_abc", body, body, sizeof(body), &res) == SPACEIOT_OK);
    CHECK(res.status == 200 && !res.truncated);
    CHECK_EQ_STR(body, reply);
    CHECK(m.raws.size() >= 2);
    if (m.raws.size() >= 2) {
      CHECK_EQ_STR(m.raws[0], "https://api.example.com:443/api/controllers/bootstrap");
      const std::string& req = m.raws[1];  // its length matched the declared QHTTPPOST length exactly
      CHECK(req.find("POST /api/controllers/bootstrap HTTP/1.1\r\nHost: api.example.com\r\n") == 0);
      CHECK(req.find("\r\nX-Provisioning-Token: spt_abc\r\n") != std::string::npos);
      CHECK(req.find("\r\nContent-Length: 26\r\n") != std::string::npos);
      CHECK(req.size() >= 26 && req.compare(req.size() - 26, 26, "{\"imei\":\"869951040123456\"}") == 0);
    }

    // TLS MQTT with last will, subscribe, publish, receive, broker drop.
    scriptTls(m, 2);
    CHECK(d.configureTls(2, "UFS:cacert.pem") == SPACEIOT_OK);
    scriptMqttConnect(m, "0,0,0");
    CHECK(d.mqttConnect(mqttOptions()) == SPACEIOT_OK);
    CHECK(d.mqttConnected());
    m.add("AT+QMTSUB=0,1,\"controllers/c4g-00112233445566aa/cmd\",0", "\r\nOK\r\n\r\n+QMTSUB: 0,1,0,0\r\n");
    CHECK(d.mqttSubscribe("controllers/c4g-00112233445566aa/cmd", 0) == SPACEIOT_OK);
    m.addRaw("AT+QMTPUBEX=0,0,0,0,\"controllers/c4g-00112233445566aa/state\",13", "\r\n> ", kRawLast, "\r\nOK\r\n\r\n+QMTPUBEX: 0,0,0\r\n");
    CHECK(d.mqttPublish("controllers/c4g-00112233445566aa/state", "{\"di\":[1,0]}x", 13, 0, false) == SPACEIOT_OK);
    CHECK(m.raws.back() == "{\"di\":[1,0]}x");

    g_topic.clear();
    g_payload.clear();
    d.setMessageHandler(collectMessage, nullptr);
    const char* cmd = "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"ch\":\"DO1\",\"v\":1}";
    char urc[200];
    snprintf(urc, sizeof(urc), "\r\n+QMTRECV: 0,0,\"controllers/c4g-00112233445566aa/cmd\",%u,\"%s\"\r\n", (unsigned)strlen(cmd), cmd);
    m.push(urc);
    d.loop();
    CHECK_EQ_STR(g_topic, "controllers/c4g-00112233445566aa/cmd");
    CHECK_EQ_STR(g_payload, cmd);
    m.push("\r\n+QMTSTAT: 0,1\r\n");
    d.loop();
    CHECK(!d.mqttConnected());
    CHECK(d.mqttPublish("t", "x", 1, 0, false) == SPACEIOT_ERR_NOT_CONNECTED);
    noScriptErrors(m);
  }
  g_test = "";
}

TEST(quectel_lte_only_models_do_not_accept_3g) {
  MockModem m;
  AtTransport at(m);
  QuectelDriver d(at, QUECTEL_EC200U_CN);
  m.add("AT+CPIN?", "\r\n+CPIN: READY\r\n\r\nOK\r\n");
  for (int i = 0; i < 3; ++i) m.add("AT+CEREG?", "\r\n+CEREG: 0,3\r\n\r\nOK\r\n");  // denied
  CHECK(d.waitForNetwork("iot.example", nullptr, nullptr, 2500) == SPACEIOT_ERR_NO_NETWORK);
  for (size_t i = 0; i < m.cmds.size(); ++i) CHECK(m.cmds[i] != "AT+CGREG?");
  CHECK(m.errors.empty());
}

TEST(quectel_model_mismatch_and_no_sim) {
  MockModem m;
  AtTransport at(m);
  QuectelDriver d(at, QUECTEL_EG25_G);
  scriptBegin(m, "EC200U");
  CHECK(d.begin() == SPACEIOT_OK);
  CHECK(!d.modelVerified());
  m.add("AT+CPIN?", "\r\n+CME ERROR: 10\r\n");
  m.add("AT+CPIN?", "\r\n+CME ERROR: 10\r\n");
  CHECK(d.waitForNetwork("iot.example", nullptr, nullptr, 1500) == SPACEIOT_ERR_NO_SIM);
  CHECK(d.waitForNetwork("bad\"apn", nullptr, nullptr, 1500) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.errors.empty());
}

TEST(quectel_mqtt_auth_refusal_and_header_injection) {
  MockModem m;
  AtTransport at(m);
  QuectelDriver d(at, QUECTEL_EC25);
  scriptMqttConnect(m, "0,0,5");  // not authorized
  CHECK(d.mqttConnect(mqttOptions()) == SPACEIOT_ERR_MQTT_AUTH);
  CHECK(!d.mqttConnected());
  noScriptErrors(m);
  char buf[64] = "{}";
  SpaceIoTHttpResult r;
  CHECK(d.httpPostJson("api.example.com", 443, "/x", 1, "X-Provisioning-Token", "a\r\nEvil: 1", buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(d.httpPostJson("api.example.com/../", 443, "x", 1, nullptr, nullptr, buf, buf, sizeof(buf), &r) == SPACEIOT_ERR_INVALID_ARG);
  SpaceIoTMqttOptions o = mqttOptions();
  o.password = "pw\",\"x";
  CHECK(d.mqttConnect(o) == SPACEIOT_ERR_INVALID_ARG);
  CHECK(m.cmds.size() == 11);  // nothing more was sent
}

TEST(quectel_recv_parser) {
  char a[] = "+QMTRECV: 0,0,\"t/cmd\",7,\"{\"a\":1}\"";
  const char* t;
  const char* p;
  size_t n;
  CHECK(QuectelDriver::parseRecv(a, &t, &p, &n));
  CHECK_EQ_STR(t, "t/cmd");
  CHECK_EQ_STR(p, "{\"a\":1}");
  CHECK(n == 7);
  char b[] = "+QMTRECV: 0,0,\"t/cmd\",\"x,y\"";  // modules without the length field
  CHECK(QuectelDriver::parseRecv(b, &t, &p, &n) && n == 3);
  char c[] = "+QMTRECV: 0,0,\"t/cmd\",9,\"{\"a\":1}\"";  // length disagrees (payload split by CR/LF)
  CHECK(!QuectelDriver::parseRecv(c, &t, &p, &n));
  char d[] = "+QMTRECV: 0,0,\"t/cmd\",7,\"{\"a\":1";  // cut
  CHECK(!QuectelDriver::parseRecv(d, &t, &p, &n));
}

// ── SpaceIoTClient ───────────────────────────────────────────────────────────

static int g_applied = 0;
static char g_kind = 0;
static uint8_t g_index = 0;
static float g_value = 0;
static bool applyCommand(void*, char kind, uint8_t index, float value, const char** reject) {
  if (kind == 'A' && index == 1) { *reject = "ao2_disabled"; return false; }
  ++g_applied;
  g_kind = kind;
  g_index = index;
  g_value = value;
  return true;
}

static SpaceIoTSettings avrSettings() {
  SpaceIoTSettings s;
  memset(&s, 0, sizeof(s));
  s.boardProfileCode = "SPACEIOT_4G_IO_AVR";
  s.hardwareRevision = "v1.0";
  s.pinoutHash = "0916c883cf4952fe3040ef04b610713d69b7a9fa3d981691d42e4597ea5c3a12";
  s.firmwareVersion = "spaceiot-lib-1.0.0";
  s.provisioningToken = "spt_abc";
  s.bootstrapHost = "api.example.com";
  s.bootstrapPort = 443;
  s.bootstrapPath = "/api/controllers/bootstrap";
  s.bootstrapCaFile = "UFS:cacert.pem";
  s.mqttHost = "fallback.example.com";
  s.mqttPort = 8883;
  s.mqttTls = true;
  s.mqttCaFile = "UFS:cacert.pem";
  s.apn = "iot.example";
  s.macAddress = nullptr;  // ATmega328P: no Wi-Fi MAC → IMEI + ICCID
  s.aoFullScaleV = 5.0f;
  return s;
}

TEST(client_zero_touch_without_mac_then_commands_and_acks) {
  MockModem m;
  AtTransport at(m);
  QuectelDriver d(at, QUECTEL_EC200U_CN);
  RamStorage storage;
  SpaceIoTClient client(d, storage);
  SpaceIoTSettings s = avrSettings();
  CHECK(client.begin(s) == SPACEIOT_OK);
  CHECK(client.state() == SPACEIOT_STATE_NEEDS_BOOTSTRAP);
  client.setCommandHandler(applyCommand, nullptr);

  scriptBegin(m, "EC200U");
  scriptNetwork(m, false);
  m.add("AT+CSQ", "\r\n+CSQ: 21,99\r\n\r\nOK\r\n");
  m.add("AT+GSN", "\r\n869951040123456\r\n\r\nOK\r\n");
  m.add("AT+QCCID", "\r\n+QCCID: 89911012345678909876\r\n\r\nOK\r\n");
  scriptTls(m, 1);
  m.add("AT+QHTTPCFG=\"contextid\",1", "\r\nOK\r\n");
  m.add("AT+QHTTPCFG=\"requestheader\",1", "\r\nOK\r\n");
  m.add("AT+QHTTPCFG=\"responseheader\",0", "\r\nOK\r\n");
  m.add("AT+QHTTPCFG=\"sslctxid\",1", "\r\nOK\r\n");
  m.addRaw("AT+QHTTPURL=*", "\r\nCONNECT\r\n", kRawFirst, "\r\nOK\r\n");
  m.addRaw("AT+QHTTPPOST=*", "\r\nCONNECT\r\n", kRawFirst, "\r\nOK\r\n\r\n+QHTTPPOST: 0,200,180\r\n");
  m.add("AT+QHTTPREAD=80",
        "\r\nCONNECT\r\n{\"ctrlId\":\"c4g-00112233445566aa\",\"mqttPassword\":\"pw_0123456789abcdefABCDEF-xyz\",\"mqttHost\":\"mqtt.example.com\","
        "\"mqttPort\":8883,\"apn\":null,\"topics\":{\"state\":\"controllers/c4g-00112233445566aa/state\"}}\r\nOK\r\n");
  scriptTls(m, 2);
  scriptMqttConnect(m, "0,0,0");
  m.add("AT+QMTSUB=0,1,\"controllers/c4g-00112233445566aa/cmd\",0", "\r\nOK\r\n\r\n+QMTSUB: 0,1,0,0\r\n");
  CHECK(client.connect() == SPACEIOT_OK);
  CHECK(client.state() == SPACEIOT_STATE_CONNECTED);
  CHECK_EQ_STR(client.ctrlId(), "c4g-00112233445566aa");
  CHECK(client.lastHttpStatus() == 200);
  SpaceIoTCredentials saved;
  CHECK(storage.load(saved));
  CHECK_EQ_STR(saved.mqttHost, "mqtt.example.com");
  CHECK(saved.mqttPort == 8883);
  // The bootstrap body: IMEI + ICCID, no macAddress, board identity.
  const std::string& req = m.raws[1];
  const std::string body = req.substr(req.find("\r\n\r\n") + 4);
  CHECK_EQ_STR(body, "{\"imei\":\"869951040123456\",\"iccid\":\"89911012345678909876\",\"boardProfileCode\":\"SPACEIOT_4G_IO_AVR\","
                     "\"hardwareRevision\":\"v1.0\",\"pinoutHash\":\"0916c883cf4952fe3040ef04b610713d69b7a9fa3d981691d42e4597ea5c3a12\","
                     "\"firmwareVersion\":\"spaceiot-lib-1.0.0\"}");
  CHECK(req.find("macAddress") == std::string::npos);
  noScriptErrors(m);

  // Telemetry on the state topic.
  SpaceIoTIoState io = {{1, 0, 1, 0}, {0, 1, 0, 0}, {1.2345f, 0.0f}, {2.5f, 0.0f}, 0, 0, 0, 0};  // counts 0 = the 4/4/2/2 layout
  m.addRaw("AT+QMTPUBEX=0,0,0,0,\"controllers/c4g-00112233445566aa/state\",*", "\r\n> ", kRawLast, "\r\nOK\r\n\r\n+QMTPUBEX: 0,0,0\r\n");
  CHECK(client.publishState(io, 42) == SPACEIOT_OK);
  CHECK_EQ_STR(m.raws.back(), "{\"di\":[1,0,1,0],\"do\":[0,1,0,0],\"ai_v\":[1.235,0.000],\"ao_v\":[2.50,0.00],\"uptime_s\":42,"
                              "\"fw\":\"spaceiot-lib-1.0.0\",\"proto\":2,\"csq\":21,\"rssi_dbm\":-71}");

  // A DO command → applied once → ACK ok; the same ID again → ACK "duplicate", not re-applied.
  const char* cmd = "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"ch\":\"DO2\",\"v\":1}";
  char urc[220];
  snprintf(urc, sizeof(urc), "\r\n+QMTRECV: 0,0,\"controllers/c4g-00112233445566aa/cmd\",%u,\"%s\"\r\n", (unsigned)strlen(cmd), cmd);
  g_applied = 0;
  m.addRaw("AT+QMTPUBEX=0,0,0,0,\"controllers/c4g-00112233445566aa/ack\",*", "\r\n> ", kRawLast, "\r\nOK\r\n\r\n+QMTPUBEX: 0,0,0\r\n");
  m.push(urc);
  client.loop();
  CHECK(g_applied == 1 && g_kind == 'D' && g_index == 1 && g_value == 1.0f);
  CHECK_EQ_STR(m.raws.back(), "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"st\":\"ok\"}");
  m.addRaw("AT+QMTPUBEX=0,0,0,0,\"controllers/c4g-00112233445566aa/ack\",*", "\r\n> ", kRawLast, "\r\nOK\r\n\r\n+QMTPUBEX: 0,0,0\r\n");
  m.push(urc);
  client.loop();
  CHECK(g_applied == 1);
  CHECK_EQ_STR(m.raws.back(), "{\"id\":\"1b4e28ba-2fa1-11d2-883f-0016d3cca427\",\"st\":\"ok\",\"code\":\"duplicate\"}");
  // A command on another topic is ignored (no ACK, no apply).
  m.push("\r\n+QMTRECV: 0,0,\"controllers/c4g-ffffffffffffffff/cmd\",3,\"abc\"\r\n");
  client.loop();
  CHECK(client.pendingAcks() == 0 && g_applied == 1);
  noScriptErrors(m);
}

TEST(client_command_validation) {
  MockModem m;
  AtTransport at(m);
  QuectelDriver d(at, QUECTEL_EC25);
  RamStorage storage;
  SpaceIoTClient client(d, storage);
  SpaceIoTSettings s = avrSettings();
  s.provisioningToken = nullptr;
  s.ctrlId = "c4g-00112233445566aa";
  s.mqttPassword = "pw_0123456789abcdefABCDEF-xyz";
  CHECK(client.begin(s) == SPACEIOT_OK);
  CHECK(client.state() == SPACEIOT_STATE_PROVISIONED);
  client.setCommandHandler(applyCommand, nullptr);
  g_applied = 0;
  client.handleCommand("{\"ch\":\"DO1\",\"v\":1}", 18);  // no id: nothing to ACK
  CHECK(client.pendingAcks() == 0);
  client.handleCommand("{\"id\":\"1B4E28BA-2FA1-11D2-883F-0016D3CCA427\",\"ch\":\"DO1\",\"v\":1}", 60);  // upper-case id
  CHECK(client.pendingAcks() == 0);
  client.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000001\",\"ch\":\"DO17\",\"v\":1}", 60);  // > SPACEIOT_DO_MAX
  client.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000002\",\"ch\":\"DO1\",\"v\":2}", 60);
  CHECK(client.pendingAcks() == 2);  // bad_channel + bad_value
  CHECK(g_applied == 0);
  for (int i = 0; i < 6; ++i) client.handleCommand("{\"id\":\"00000000-0000-0000-0000-00000000000f\",\"ch\":\"XX1\",\"v\":1}", 60);
  CHECK(client.pendingAcks() == SPACEIOT_ACK_QUEUE);  // bounded queue (4 on 32-bit, 2 on AVR)
  SpaceIoTClient c2(d, storage);
  CHECK(c2.begin(s) == SPACEIOT_OK);
  c2.setCommandHandler(applyCommand, nullptr);
  c2.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000003\",\"ch\":\"AO1\",\"v\":5.5}", 60);  // > full scale
  c2.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000004\",\"ch\":\"AO1\",\"v\":4.75}", 60);
  CHECK(g_applied == 1 && g_kind == 'A' && g_index == 0 && g_value > 4.74f && g_value < 4.76f);
  SpaceIoTClient c3(d, storage);
  CHECK(c3.begin(s) == SPACEIOT_OK);
  c3.setCommandHandler(applyCommand, nullptr);
  c3.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000005\",\"ch\":\"AO2\",\"v\":1}", 60);  // handler refuses
  CHECK(g_applied == 1 && c3.pendingAcks() == 1);
  // Invalid settings.
  SpaceIoTSettings bad = s;
  bad.ctrlId = "not-an-id";
  CHECK(SpaceIoTClient(d, storage).begin(bad) == SPACEIOT_ERR_INVALID_ARG);
}

TEST(client_zero_to_n_io_commands_and_state) {
  MockModem m;
  AtTransport at(m);
  QuectelDriver d(at, QUECTEL_EC25);
  RamStorage storage;
  SpaceIoTClient client(d, storage);
  SpaceIoTSettings s = avrSettings();
  s.provisioningToken = nullptr;
  s.ctrlId = "c4g-00112233445566aa";
  s.mqttPassword = "pw_0123456789abcdefABCDEF-xyz";
  CHECK(client.begin(s) == SPACEIOT_OK);
  client.setCommandHandler(applyCommand, nullptr);
  g_applied = 0;
  // Two-digit DO channels reach the board's handler (it refuses channels the board does not have).
  client.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000011\",\"ch\":\"DO8\",\"v\":1}", 60);
  CHECK(g_applied == 1 && g_kind == 'D' && g_index == 7);
#if SPACEIOT_DO_MAX >= 16
  client.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000012\",\"ch\":\"DO16\",\"v\":0}", 60);
  CHECK(g_applied == 2 && g_kind == 'D' && g_index == 15 && g_value == 0.0f);
#endif
  const int applied = g_applied;
  client.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000013\",\"ch\":\"DO05\",\"v\":1}", 60);  // leading zero
  client.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000014\",\"ch\":\"AO3\",\"v\":1}", 60);
  client.handleCommand("{\"id\":\"00000000-0000-0000-0000-000000000015\",\"ch\":\"DO100\",\"v\":1}", 60);
  CHECK(g_applied == applied);

  // Only AI: 4 analog inputs, the other types are empty arrays.
  SpaceIoTIoState ai = {{0}, {0}, {1.2f, 2.4f, 0.8f, 1.9f}, {0.0f}, 0, 0, 4, 0};
  char out[256];
  CHECK(SpaceIoTClient::formatState(out, sizeof(out), ai, 7, "fw", 0) > 0);
  CHECK_EQ_STR(std::string(out), "{\"di\":[],\"do\":[],\"ai_v\":[1.200,2.400,0.800,1.900],\"ao_v\":[],\"uptime_s\":7,\"fw\":\"fw\",\"proto\":2}");
  // Only DO / Only DI / custom 2-2-1-0.
  SpaceIoTIoState dout = {{0}, {1, 0, 1, 0}, {0.0f}, {0.0f}, 0, 4, 0, 0};
  CHECK(SpaceIoTClient::formatState(out, sizeof(out), dout, 1, "", 0) > 0);
  CHECK_EQ_STR(std::string(out), "{\"di\":[],\"do\":[1,0,1,0],\"ai_v\":[],\"ao_v\":[],\"uptime_s\":1,\"fw\":\"\",\"proto\":2}");
  SpaceIoTIoState din = {{1, 1, 0, 1}, {0}, {0.0f}, {0.0f}, 4, 0, 0, 0};
  CHECK(SpaceIoTClient::formatState(out, sizeof(out), din, 1, "", 0) > 0);
  CHECK(std::string(out).find("{\"di\":[1,1,0,1],\"do\":[],\"ai_v\":[],\"ao_v\":[]") == 0);
  SpaceIoTIoState mix = {{1, 0}, {0, 1}, {3.3f}, {0.0f}, 2, 2, 1, 0};
  CHECK(SpaceIoTClient::formatState(out, sizeof(out), mix, 1, "", 0) > 0);
  CHECK(std::string(out).find("{\"di\":[1,0],\"do\":[0,1],\"ai_v\":[3.300],\"ao_v\":[]") == 0);
  // The largest board fits the publish buffer of this build (224 bytes on AVR, 384 otherwise).
  SpaceIoTIoState full = {{0}, {0}, {0.0f}, {0.0f}, SPACEIOT_DI_MAX, SPACEIOT_DO_MAX, SPACEIOT_AI_MAX, SPACEIOT_AO_MAX};
  for (uint8_t i = 0; i < SPACEIOT_AI_MAX; ++i) full.aiV[i] = 999.999f;
  char big[400];
  const size_t n = SpaceIoTClient::formatState(big, sizeof(big), full, 4294967295UL, "spaceiot-lib-1.0.0-rc.12345", -51);
  CHECK(n > 0 && n < (sizeof(void*) == 2 ? 224u : 384u));
  printf("  largest state JSON: %u bytes (%u DI, %u DO, %u AI, %u AO)\n", (unsigned)n, (unsigned)SPACEIOT_DI_MAX, (unsigned)SPACEIOT_DO_MAX,
         (unsigned)SPACEIOT_AI_MAX, (unsigned)SPACEIOT_AO_MAX);
}

TEST(client_refused_bootstrap_reports_server_code) {
  MockModem m;
  AtTransport at(m);
  QuectelDriver d(at, QUECTEL_EG25_G);
  RamStorage storage;
  SpaceIoTClient client(d, storage);
  SpaceIoTSettings s = avrSettings();
  CHECK(client.begin(s) == SPACEIOT_OK);
  scriptBegin(m, "EG25");
  m.add("AT+CPIN?", "\r\n+CPIN: READY\r\n\r\nOK\r\n");
  m.add("AT+CEREG?", "\r\n+CEREG: 0,1\r\n\r\nOK\r\n");
  m.add("AT+QIACT?", "\r\n+QIACT: 1,1,1,\"10.1.2.3\"\r\n\r\nOK\r\n");  // context already active: reused
  m.add("AT+CSQ", "\r\n+CSQ: 99,99\r\n\r\nOK\r\n");
  m.add("AT+GSN", "\r\n869951040123456\r\n\r\nOK\r\n");
  m.add("AT+QCCID", "\r\n+QCCID: 89911012345678909876\r\n\r\nOK\r\n");
  scriptTls(m, 1);
  m.add("AT+QHTTPCFG=\"contextid\",1", "\r\nOK\r\n");
  m.add("AT+QHTTPCFG=\"requestheader\",1", "\r\nOK\r\n");
  m.add("AT+QHTTPCFG=\"responseheader\",0", "\r\nOK\r\n");
  m.add("AT+QHTTPCFG=\"sslctxid\",1", "\r\nOK\r\n");
  m.addRaw("AT+QHTTPURL=*", "\r\nCONNECT\r\n", kRawFirst, "\r\nOK\r\n");
  m.addRaw("AT+QHTTPPOST=*", "\r\nCONNECT\r\n", kRawFirst, "\r\nOK\r\n\r\n+QHTTPPOST: 0,404,90\r\n");
  m.add("AT+QHTTPREAD=80", "\r\nCONNECT\r\n{\"error\":\"x\",\"code\":\"CONTROLLER_PENDING_APPROVAL\"}\r\nOK\r\n");
  CHECK(client.connect() == SPACEIOT_ERR_HTTP);
  CHECK(client.lastHttpStatus() == 404);
  CHECK_EQ_STR(client.lastServerCode(), "CONTROLLER_PENDING_APPROVAL");
  CHECK(client.state() == SPACEIOT_STATE_NEEDS_BOOTSTRAP);
  SpaceIoTCredentials none;
  CHECK(!storage.load(none));
  noScriptErrors(m);
}

TEST(client_pure_helpers) {
  char out[24];
  CHECK(SpaceIoTClient::formatFixed(out, sizeof(out), 1.2345f, 3) && std::string(out) == "1.235");
  CHECK(SpaceIoTClient::formatFixed(out, sizeof(out), 0.999f, 2) && std::string(out) == "1.00");
  CHECK(SpaceIoTClient::formatFixed(out, sizeof(out), -2.5f, 1) && std::string(out) == "-2.5");
  CHECK(SpaceIoTClient::formatFixed(out, sizeof(out), 0.0f / 0.0f, 2) && std::string(out) == "0.00");
  CHECK(SpaceIoTClient::formatFixed(out, 4, 123.45f, 2) == 0);  // does not fit
  float v = 0;
  CHECK(SpaceIoTClient::jsonNumber("{\"mqttPort\": 8883}", "mqttPort", &v) && v == 8883.0f);
  CHECK(!SpaceIoTClient::jsonNumber("{\"mqttPort\":null}", "mqttPort", &v));
  CHECK(SpaceIoTClient::jsonString("{\"a\":\"x\",\"ab\":\"y\"}", "ab", out, sizeof(out)) && std::string(out) == "y");
  CHECK(!SpaceIoTClient::jsonString("{\"mqttHost\":null}", "mqttHost", out, sizeof(out)));
  CHECK(!SpaceIoTClient::jsonString("{\"a\":\"x\\\"y\"}", "a", out, sizeof(out)));  // escapes refused
  CHECK(SpaceIoTClient::validCtrlId("c4g-00112233445566aa"));
  CHECK(!SpaceIoTClient::validCtrlId("c4g-00112233445566AA"));
  SpaceIoTIoState io = {{0, 0, 0, 0}, {0, 0, 0, 0}, {0, 0}, {0, 0}, 0, 0, 0, 0};
  char small[40];
  CHECK(SpaceIoTClient::formatState(small, sizeof(small), io, 1, "fw", 0) == 0);  // never a cut JSON
}

#include "test_simcom.inc"

#include "test_fibocom_neoway.inc"

TEST(static_ram_budget_report) {
  // Host pointers are wider than AVR's 16-bit ones, so these are upper bounds of the AVR figures.
  printf("  sizeof: AtTransport=%u QuectelDriver=%u SpaceIoTClient=%u (line %u, resp %u, cmd %u)\n", (unsigned)sizeof(AtTransport),
         (unsigned)sizeof(QuectelDriver), (unsigned)sizeof(SpaceIoTClient), (unsigned)SPACEIOT_AT_LINE_MAX, (unsigned)SPACEIOT_AT_RESP_MAX,
         (unsigned)SPACEIOT_CMD_MAX);
  printf("  sizeof: SimComDriver=%u FibocomDriver=%u NeowayDriver=%u (topic %u)\n", (unsigned)sizeof(SimComDriver),
         (unsigned)sizeof(FibocomDriver), (unsigned)sizeof(NeowayDriver), (unsigned)SPACEIOT_TOPIC_MAX);
  CHECK(sizeof(AtTransport) < SPACEIOT_AT_LINE_MAX + SPACEIOT_AT_RESP_MAX + SPACEIOT_CMD_MAX + 64);
  // The incoming-topic buffer is the only sizeable driver state (SIMCom / Fibocom / Neoway).
  CHECK(sizeof(SimComDriver) < SPACEIOT_TOPIC_MAX + 64 && sizeof(FibocomDriver) < SPACEIOT_TOPIC_MAX + 64 && sizeof(NeowayDriver) < SPACEIOT_TOPIC_MAX + 64);
}

int main() {
  for (Registrar* r = g_head; r; r = r->next) {
    g_test = r->name;
    ++g_tests;
    const int before = g_failed;
    r->fn();
    printf("%s %s\n", g_failed == before ? "ok  " : "FAIL", r->name);
  }
  printf("\n%d tests, %d checks, %d failed\n", g_tests, g_checks, g_failed);
  return g_failed ? 1 : 0;
}
