/**
 * SpaceIoT SCADA Device Firmware v2.3.0
 *
 * Hardware:
 *   - 8 relay outputs  : GPIO 5, 18, 19, 21, 22, 23, 26, 4
 *   - 7 digital inputs : GPIO 32, 33, 35, 36, 39, 27, 14
 *   - Pressure sensor  : ADC pin 34 (0–10 bar, 12-bit)
 *   - DAC setpoint     : GPIO 25  (0–10 bar output)
 *   - Reset button     : GPIO 13 to 3.3 V. Hold 3 s, release → setup network (details are kept).
 *                        Hold 10 s → erase Wi-Fi and device details
 *
 * Boot flow:
 *   1. Load stored WiFi creds + deviceId + apiKey from NVS
 *   2. No creds → AP mode (SpaceIoT_Setup) + config portal
 *   3. Creds exist → connect WiFi → register with backend → MQTT. Keeps retrying for ever;
 *      saved Wi-Fi details are never erased because of an outage (F-03)
 *
 * Fail-safe: all relays OFF and setpoint 0 after SPACEIOT_FAILSAFE_AFTER_S (300 s) without the
 * server. They stay off until a new command arrives.
 *
 * Libraries (install via Arduino Library Manager):
 *   - PubSubClient  by Nick O'Leary
 *   - ArduinoJson   by Benoit Blanchon
 */

#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>

// ─── Configuration ────────────────────────────────────────────────────────────

#define FIRMWARE_VERSION   "2.3.0"
#define AP_SSID            "SpaceIoT_Setup"
// Setup-AP password: per device (spaceiot_secure_transport.h), never a committed constant (M-09).
#define AP_IP              "192.168.10.1"

// Production defaults — overridden by NVS values set via portal
#define BACKEND_URL_DEFAULT  "https://api.spaceautotech.com"
#define MQTT_BROKER_DEFAULT  "api.spaceautotech.com"
#define MQTT_PORT            8883   // HiveMQ Cloud uses TLS on 8883

// ── TLS trust (audit FW-02, M-09) ─────────────────────────────────────────────
// HTTPS registration and MQTT over TLS VERIFY the server certificate against SPACEIOT_ROOT_CA,
// defined in spaceiot_secure_transport.h (default: the ISRG roots, Let's Encrypt; a root_ca.h next
// to this sketch defining ROOT_CA_PEM overrides it). The certificate check is never skipped.
// Optional device_secrets.h (git-ignored): SPACEIOT_AP_PASSWORD, SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY.
//
// Identity issued before flashing (needed with an external broker such as HiveMQ Cloud, where the
// login must be created in the broker console first): set all three in device_secrets.h, one file
// per unit. The unit then never registers itself; only Wi-Fi comes from the setup network.
//   SPACEIOT_DEVICE_ID, SPACEIOT_DEVICE_API_KEY, SPACEIOT_MQTT_HOST   (see esp32/README.md)
#if defined(__has_include)
#  if __has_include("device_secrets.h")
#    include "device_secrets.h"
#  endif
#endif
#include "spaceiot_secure_transport.h"
#include "spaceiot_device_safety.h"   // fail-safe, watchdog, reset button (F-03)

#if defined(SPACEIOT_DEVICE_ID) || defined(SPACEIOT_DEVICE_API_KEY)
#  if !defined(SPACEIOT_DEVICE_ID) || !defined(SPACEIOT_DEVICE_API_KEY) || !defined(SPACEIOT_MQTT_HOST)
#    error "Set SPACEIOT_DEVICE_ID, SPACEIOT_DEVICE_API_KEY and SPACEIOT_MQTT_HOST together in device_secrets.h"
#  endif
static_assert(sizeof(SPACEIOT_DEVICE_ID) == 25, "SPACEIOT_DEVICE_ID must be the 24-character device id");
static_assert(sizeof(SPACEIOT_DEVICE_API_KEY) > 1, "SPACEIOT_DEVICE_API_KEY is empty");
#  define SPACEIOT_FIXED_IDENTITY 1
#else
#  define SPACEIOT_FIXED_IDENTITY 0
#endif

#define UPLINK_INTERVAL_MS 5000     // sensor publish every 5s
#define HEARTBEAT_MS       10000    // online ping every 10s
#define SETUP_PORTAL_MS    600000   // setup network closes after 10 min when Wi-Fi details are saved
#define WIFI_FIRST_TRY_MS  60000    // new details that have never worked: reopen the setup network after this
#define REGISTER_RETRY_MS  60000    // first pause between registration attempts, doubled up to 10 min
#define MQTT_BACKOFF_MAX   30000    // max reconnect backoff

// ─── Pin map ──────────────────────────────────────────────────────────────────

const int RELAY_PINS[8]  = {5, 18, 19, 21, 22, 23, 26, 4};
const int INPUT_PINS[7]  = {32, 33, 35, 36, 39, 27, 14};
const int ANALOG_PIN     = 34;
const int DAC_PIN        = 25;
const int RESET_PIN      = 13;

// ─── State ────────────────────────────────────────────────────────────────────

Preferences prefs;
WebServer         apServer(80);
DNSServer         dnsServer;
WiFiClientSecure  wifiClientSecure;
PubSubClient      mqttClient(wifiClientSecure);

String storedSSID     = "";
String storedPass     = "";
String deviceId       = "";
String apiKey         = "";
String backendUrl     = BACKEND_URL_DEFAULT;
String mqttHost       = MQTT_BROKER_DEFAULT;
String mqttUser       = "";
String mqttPass       = "";
String pairCode       = "";   // 6-char owner code entered in portal

bool   apModeActive   = false;   // true whenever AP portal is running
unsigned long apStartedAt = 0;
bool   relayState[8]  = {false};
bool   inputState[7]  = {false};
float  pressureBar    = 0.0;
float  setPoint       = 0.0;

unsigned long lastUplink    = 0;
unsigned long lastHeartbeat = 0;
unsigned long mqttBackoff   = 1000;
unsigned long lastMqttTry   = 0;
unsigned long lastRegisterTry = 0;
unsigned long registerBackoff = REGISTER_RETRY_MS;
spaceiot::ResetButton     resetButton;
spaceiot::OfflineFailsafe failsafe(SPACEIOT_FAILSAFE_AFTER_S * 1000UL);

// ─── MQTT topics (set after registration) ────────────────────────────────────

char topicData[64];
char topicOnline[64];
char topicControl[64];
char topicAck[64];      // devices/{id}/ack — acknowledges each control command (commandId)

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 1 — WiFi config portal (AP mode)
// ─────────────────────────────────────────────────────────────────────────────

String buildPortalPage() {
  String page = R"rawhtml(<!DOCTYPE html>
<html><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>SpaceIoT Setup</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#060b18;font-family:'Segoe UI',Arial,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{background:#0d1525;border:1px solid rgba(0,229,255,0.2);border-radius:16px;padding:28px;width:100%;max-width:400px}
  .logo{font-size:22px;font-weight:700;color:#fff;text-align:center;margin-bottom:4px}
  .logo span{color:#00e5ff}
  .sub{font-size:11px;color:rgba(255,255,255,0.3);text-align:center;letter-spacing:3px;margin-bottom:24px}
  .label{font-size:11px;font-weight:600;color:rgba(255,255,255,0.5);text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;display:block}
  .network-list{margin-bottom:16px;border:1px solid rgba(255,255,255,0.08);border-radius:8px;overflow:hidden;max-height:180px;overflow-y:auto}
  .network{padding:10px 14px;cursor:pointer;border-bottom:1px solid rgba(255,255,255,0.05);color:rgba(255,255,255,0.7);font-size:13px;display:flex;justify-content:space-between;align-items:center;transition:background 0.15s}
  .network:last-child{border-bottom:none}
  .network:hover,.network.selected{background:rgba(0,229,255,0.08)}
  .network.selected{border-left:2px solid #00e5ff}
  .rssi{font-size:11px;color:rgba(255,255,255,0.3)}
  .rssi.good{color:#22c55e}.rssi.ok{color:#f59e0b}.rssi.weak{color:#ef4444}
  input[type=password],input[type=text],input[type=url]{width:100%;padding:11px 14px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:8px;color:#fff;font-size:13px;outline:none;margin-bottom:14px;transition:border 0.15s}
  input:focus{border-color:rgba(0,229,255,0.5)}
  .btn{width:100%;padding:13px;background:linear-gradient(135deg,#00b8d4,#4f46e5);border:none;border-radius:8px;color:#fff;font-size:14px;font-weight:600;cursor:pointer;margin-top:4px}
  .scanning{text-align:center;color:rgba(255,255,255,0.3);font-size:12px;padding:16px}
  #status{margin-top:12px;text-align:center;font-size:12px;color:rgba(255,255,255,0.4);min-height:18px}
  .adv-toggle{font-size:11px;color:rgba(0,229,255,0.6);cursor:pointer;text-align:center;margin:12px 0 4px;text-decoration:underline}
  .adv{display:none;padding-top:8px;border-top:1px solid rgba(255,255,255,0.06);margin-top:4px}
  .hint{font-size:10px;color:rgba(255,255,255,0.25);margin-top:-10px;margin-bottom:12px}
</style>
</head>
<body>
<div class="card">
  <div class="logo">Space<span>IoT</span></div>
  <div class="sub">DEVICE SETUP</div>
  <span class="label">Select WiFi Network</span>
  <div class="network-list" id="netList"><div class="scanning">Scanning...</div></div>
  <span class="label">WiFi Password</span>
  <input type="password" id="pass" placeholder="Enter WiFi password"/>
  <input type="hidden" id="ssid"/>
  <p id="ssid-label" style="font-size:11px;color:rgba(0,229,255,0.7);margin-top:-10px;margin-bottom:10px;min-height:14px"></p>
  <span class="label">Device Owner Code</span>
  <input type="text" id="pairCode" placeholder="6-char code from dashboard" maxlength="6" style="text-transform:uppercase"/>
  <p class="hint" style="margin-top:-10px;margin-bottom:12px">Get this code from the SpaceIoT dashboard → Add ESP32</p>
  <div class="adv-toggle" onclick="toggleAdv()">⚙ Advanced settings</div>
  <div class="adv" id="adv">
    <span class="label" style="margin-top:8px">Backend URL</span>
    <input type="url" id="backend" value="BACKEND_PLACEHOLDER"/>
    <p class="hint">e.g. https://api.spaceautotech.com (https:// only: the reply carries the device API key)</p>
  </div>
  <button class="btn" onclick="saveWifi()">Connect &amp; Save</button>
  <div id="status"></div>
</div>
<script>
function toggleAdv(){var d=document.getElementById('adv');d.style.display=d.style.display==='block'?'none':'block';}
function rssiLabel(r){if(r>-60)return'good';if(r>-75)return'ok';return'weak';}
function rssiBars(r){if(r>-60)return'▬▬▬';if(r>-75)return'▬▬';return'▬';}
function loadNetworks(){
  fetch('/scan').then(r=>r.json()).then(function(nets){
    var el=document.getElementById('netList');
    if(!nets.length){el.innerHTML='<div class="scanning">No networks found. <a href="#" onclick="loadNetworks()" style="color:#00e5ff">Retry</a></div>';return;}
    el.innerHTML=nets.map(function(n){
      var display=n.ssid.replace(/&/g,'&amp;').replace(/</g,'&lt;');
      var attr=n.ssid.replace(/&/g,'&amp;').replace(/"/g,'&quot;');
      return '<div class="network" data-ssid="'+attr+'" onclick="selectNet(this)"><span>'+display+'</span><span class="rssi '+rssiLabel(n.rssi)+'">'+rssiBars(n.rssi)+' '+n.rssi+'dBm'+(n.secure?' 🔒':'')+'</span></div>';
    }).join('');
    document.querySelectorAll('.network').forEach(function(div){
      div.addEventListener('click',function(){selectNet(this);});
    });
  }).catch(function(){document.getElementById('netList').innerHTML='<div class="scanning">Scan failed. <a href="#" onclick="loadNetworks()" style="color:#00e5ff">Retry</a></div>';});
}
function selectNet(el){
  document.querySelectorAll('.network').forEach(function(n){n.classList.remove('selected');});
  el.classList.add('selected');
  var ssid=el.getAttribute('data-ssid');
  document.getElementById('ssid').value=ssid;
  document.getElementById('ssid-label').textContent='Selected: '+ssid;
  document.getElementById('pass').focus();
}
function saveWifi(){
  var ssid=document.getElementById('ssid').value;
  var pass=document.getElementById('pass').value;
  var backend=document.getElementById('backend').value.trim();
  var code=document.getElementById('pairCode').value.trim().toUpperCase();
  if(!ssid){document.getElementById('status').textContent='Please select a network first';return;}
  document.getElementById('status').textContent='Saving... Device will restart shortly.';
  var fd=new FormData();
  fd.append('ssid',ssid);fd.append('pass',pass);
  fd.append('backend',backend);fd.append('pairCode',code);
  fetch('/save',{method:'POST',body:fd})
    .then(function(){document.getElementById('status').innerHTML='<span style="color:#22c55e">✓ Saved! Connecting to WiFi...</span>';})
    .catch(function(){document.getElementById('status').textContent='Error — please try again';});
}
loadNetworks();
</script>
</body></html>)rawhtml";
  page.replace("BACKEND_PLACEHOLDER", backendUrl);
  return page;
}

void handlePortalRoot() {
  apServer.send(200, "text/html", buildPortalPage());
}

void handlePortalScan() {
  int n = WiFi.scanNetworks();
  String json = "[";
  for (int i = 0; i < n; i++) {
    if (i > 0) json += ",";
    String s = WiFi.SSID(i);
    s.replace("\"", "\\\"");
    json += "{\"ssid\":\"" + s + "\","
            "\"rssi\":"   + WiFi.RSSI(i) + ","
            "\"secure\":"  + (WiFi.encryptionType(i) != WIFI_AUTH_OPEN ? "true" : "false") + "}";
  }
  json += "]";
  apServer.send(200, "application/json", json);
}

void handlePortalSave() {
  String ssid     = apServer.arg("ssid");
  String pass     = apServer.arg("pass");
  String backend  = apServer.arg("backend");
  String code     = apServer.arg("pairCode");

  if (ssid.length() == 0) {
    apServer.send(400, "text/plain", "SSID required");
    return;
  }

  prefs.begin("wifi", false);
  prefs.putString("ssid", ssid);
  prefs.putString("pass", pass);
  prefs.remove("ok");   // not proven yet
  prefs.end();

  prefs.begin("config", false);
  if (backend.length() > 0) prefs.putString("backendUrl", backend);
  if (code.length() > 0)    prefs.putString("pairCode",   code);
  prefs.end();

  apServer.send(200, "text/plain", "Saved");
  delay(1000);
  ESP.restart();
}

void startAPMode() {
  apModeActive = true;
  apStartedAt = millis();
  Serial.println("[AP] Starting config portal...");
  WiFi.mode(WIFI_AP);
  WiFi.softAPConfig(
    IPAddress(192, 168, 10, 1),
    IPAddress(192, 168, 10, 1),
    IPAddress(255, 255, 255, 0)
  );
  const String apPassword = spaceiot::setupApPassword();   // this unit's own password
  WiFi.softAP(AP_SSID, apPassword.c_str());
  Serial.print("[AP] SSID " AP_SSID ", password: ");
  Serial.println(apPassword);
  Serial.print("[AP] Portal at http://");
  Serial.println(AP_IP);

  apServer.on("/",     HTTP_GET,  handlePortalRoot);
  apServer.on("/scan", HTTP_GET,  handlePortalScan);
  apServer.on("/save", HTTP_POST, handlePortalSave);

  // ── OS captive portal detection handlers ─────────────────────────────────
  // These prevent the OS from thinking "no internet" and dismissing the network.
  // By returning 302 instead of 204/200, we signal "needs portal" to all OSes.
  auto redir = []() {
    apServer.sendHeader("Location", "http://192.168.10.1/", true);
    apServer.send(302, "text/plain", "");
  };
  apServer.on("/generate_204",              HTTP_GET, redir); // Android
  apServer.on("/gen_204",                   HTTP_GET, redir); // Android alt
  apServer.on("/hotspot-detect.html",       HTTP_GET, redir); // iOS / macOS
  apServer.on("/library/test/success.html", HTTP_GET, redir); // iOS alt
  apServer.on("/connecttest.txt",           HTTP_GET, redir); // Windows
  apServer.on("/ncsi.txt",                  HTTP_GET, redir); // Windows alt
  apServer.on("/canonical.html",            HTTP_GET, redir); // Firefox
  apServer.onNotFound(redir);                                  // everything else

  apServer.begin();

  // DNS server: resolve all domains to 192.168.10.1 (triggers captive portal on phones)
  dnsServer.start(53, "*", IPAddress(192, 168, 10, 1));
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 2 — Auto-registration with backend
// ─────────────────────────────────────────────────────────────────────────────

bool registerWithBackend() {
  Serial.println("[REG] Registering with backend...");

  HTTPClient http;
  WiFiClientSecure secureClient;
  secureClient.setCACert(SPACEIOT_ROOT_CA);  // FW-02: verify the backend certificate
  secureClient.setHandshakeTimeout(30);      // seconds; well inside the watchdog time

  // M-09: the registration reply carries the device API key, so never over plain HTTP.
  if (!spaceiot::urlAllowed(backendUrl.c_str())) {
    Serial.println("[REG] Refusing a plain http:// backend URL: set an https:// URL in the portal");
    return false;
  }
  bool isHttps = backendUrl.startsWith("https://");
  if (isHttps) {
    http.begin(secureClient, backendUrl + "/api/devices/register");
  } else {
    http.begin(backendUrl + "/api/devices/register");
  }
  http.addHeader("Content-Type", "application/json");

  StaticJsonDocument<256> body;
  body["mac"]             = WiFi.macAddress();
  body["firmwareVersion"] = FIRMWARE_VERSION;
  body["ip"]              = WiFi.localIP().toString();
  body["relayCount"]      = 8;
  body["inputCount"]      = 7;
  if (pairCode.length() > 0) body["pairCode"] = pairCode;

  String payload;
  serializeJson(body, payload);

  int code = http.POST(payload);

  if (code == 200 || code == 201) {
    String resp = http.getString();
    StaticJsonDocument<512> doc;
    if (deserializeJson(doc, resp) == DeserializationError::Ok) {
      deviceId = doc["deviceId"].as<String>();
      apiKey   = doc["apiKey"].as<String>();

      // Save MQTT broker credentials returned by backend
      if (doc.containsKey("mqttBroker") && doc["mqttBroker"].as<String>().length() > 0)
        mqttHost = doc["mqttBroker"].as<String>();
      int portAt = mqttHost.indexOf(':');   // older backends sent "host:8883"
      if (portAt > 0) mqttHost = mqttHost.substring(0, portAt);
      if (doc.containsKey("mqttUser") && doc["mqttUser"].as<String>().length() > 0)
        mqttUser = doc["mqttUser"].as<String>();
      if (doc.containsKey("mqttPassword") && doc["mqttPassword"].as<String>().length() > 0)
        mqttPass = doc["mqttPassword"].as<String>();

      prefs.begin("device", false);
      prefs.putString("deviceId", deviceId);
      prefs.putString("apiKey",   apiKey);
      prefs.putString("mqttUser", mqttUser);
      prefs.putString("mqttPass", mqttPass);
      prefs.putString("mqttHost", mqttHost);
      prefs.end();

      // Clear pair code — single use
      if (pairCode.length() > 0) {
        prefs.begin("config", false);
        prefs.remove("pairCode");
        prefs.end();
        pairCode = "";
      }

      Serial.println("[REG] Registered: " + deviceId);
      Serial.println("[REG] MQTT broker: " + mqttHost);
      http.end();
      return true;
    }
  }

  Serial.printf("[REG] Failed (HTTP %d)\n", code);
  http.end();
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 3 — MQTT
// ─────────────────────────────────────────────────────────────────────────────

void buildTopics() {
  snprintf(topicData,    sizeof(topicData),    "devices/%s/data",    deviceId.c_str());
  snprintf(topicOnline,  sizeof(topicOnline),  "devices/%s/online",  deviceId.c_str());
  snprintf(topicControl, sizeof(topicControl), "devices/%s/control", deviceId.c_str());
  snprintf(topicAck,     sizeof(topicAck),     "devices/%s/ack",     deviceId.c_str());
}

// Acknowledge a control command so the backend can close it (ACKNOWLEDGED / FAILED) instead of
// letting it EXPIRE. Commands without a commandId (older backends) are not acknowledged.
void publishAck(const char* commandId, bool success, const char* message) {
  if (commandId == nullptr || commandId[0] == '\0') return;
  StaticJsonDocument<192> ack;
  ack["commandId"] = commandId;
  ack["success"]   = success;
  if (message != nullptr) ack["message"] = message;
  char buf[192];
  size_t n = serializeJson(ack, buf, sizeof(buf));
  mqttClient.publish(topicAck, (const uint8_t*)buf, n, false);   // QoS 0, never retained
}

void onMqttMessage(char* topic, byte* payload, unsigned int len) {
  StaticJsonDocument<256> doc;
  if (deserializeJson(doc, payload, len) != DeserializationError::Ok) return;
  // Copy: the doc's strings point into `payload`, which the next publish may reuse.
  char commandId[65] = {0};
  strlcpy(commandId, doc["commandId"] | "", sizeof(commandId));

  // Relay index out of range: report failure instead of silently ignoring it.
  if (doc.containsKey("relay") && doc["relay"] != "all") {
    int idx = doc["relay"].as<int>();
    if (idx < 0 || idx >= 8) { publishAck(commandId, false, "relay index out of range"); return; }
  }

  // Restarting commands must ACK first: nothing runs after ESP.restart().
  if (doc["cmd"] == "reset_wifi" || doc["cmd"] == "reboot" || doc["cmd"] == "change_wifi") {
    publishAck(commandId, true, nullptr);
    mqttClient.loop();
    delay(100);
  }

  // Relay control: {"relay": 0, "state": true}
  if (doc.containsKey("relay")) {
    if (doc["relay"] == "all") {
      bool s = doc["state"].as<bool>();
      for (int i = 0; i < 8; i++) {
        relayState[i] = s;
        digitalWrite(RELAY_PINS[i], s ? HIGH : LOW);
      }
      Serial.printf("[CTRL] All relays → %s\n", s ? "ON" : "OFF");
    } else {
      int  idx   = doc["relay"].as<int>();
      bool state = doc["state"].as<bool>();
      if (idx >= 0 && idx < 8) {
        relayState[idx] = state;
        digitalWrite(RELAY_PINS[idx], state ? HIGH : LOW);
        Serial.printf("[CTRL] Relay %d → %s\n", idx, state ? "ON" : "OFF");
      }
    }
  }

  // Setpoint control: {"setpoint": 4.5}
  if (doc.containsKey("setpoint")) {
    setPoint = constrain(doc["setpoint"].as<float>(), 0.0f, 10.0f);
    int dacVal = map((int)(setPoint * 100), 0, 1000, 0, 255);
    dacWrite(DAC_PIN, dacVal);
    Serial.printf("[CTRL] Setpoint → %.2f bar\n", setPoint);
  }

  // Remote WiFi reset: {"cmd": "reset_wifi"} — clears creds and opens portal
  if (doc["cmd"] == "reset_wifi") {
    Serial.println("[CTRL] WiFi reset command received — clearing credentials");
    mqttClient.publish(topicOnline, "false", true);
    mqttClient.disconnect();
    delay(200);
    prefs.begin("wifi", false);
    prefs.clear();
    prefs.end();
    Serial.println("[CTRL] Restarting into config portal...");
    delay(500);
    ESP.restart();
  }

  // Remote WiFi change: {"cmd": "change_wifi", "ssid": "...", "pass": "..."}
  if (doc["cmd"] == "change_wifi") {
    String newSsid = doc["ssid"] | "";
    String newPass = doc["pass"] | "";
    if (newSsid.length() > 0) {
      Serial.println("[CTRL] Change WiFi — saving new credentials");
      mqttClient.publish(topicOnline, "false", true);
      mqttClient.disconnect();
      delay(200);
      prefs.begin("wifi", false);
      prefs.putString("ssid", newSsid);
      prefs.putString("pass", newPass);
      prefs.remove("ok");   // not proven yet
      prefs.end();
      Serial.println("[CTRL] WiFi credentials updated — restarting");
      delay(500);
      ESP.restart();
    }
  }

  // Remote reboot: {"cmd": "reboot"}
  if (doc["cmd"] == "reboot") {
    Serial.println("[CTRL] Reboot command received");
    mqttClient.publish(topicOnline, "false", true);
    delay(200);
    ESP.restart();
  }

  // Relay / setpoint / value commands were applied above.
  if (doc.containsKey("relay") || doc.containsKey("setpoint") || doc.containsKey("value")) {
    publishAck(commandId, true, nullptr);
  }
}

bool connectMQTT() {
  if (mqttClient.connected()) return true;

  unsigned long now = millis();
  if (now - lastMqttTry < mqttBackoff) return false;
  lastMqttTry = now;

  Serial.println("[MQTT] Connecting...");
  wifiClientSecure.setCACert(SPACEIOT_ROOT_CA);   // FW-02: verify the broker certificate
  wifiClientSecure.setHandshakeTimeout(30);       // seconds; well inside the watchdog time
  mqttClient.setServer(mqttHost.c_str(), MQTT_PORT);
  mqttClient.setCallback(onMqttMessage);
  mqttClient.setKeepAlive(60);
  mqttClient.setBufferSize(512);

  // Use HiveMQ credentials if available, fallback to deviceId/apiKey
  const char* user = mqttUser.length() > 0 ? mqttUser.c_str() : deviceId.c_str();
  const char* pass = mqttPass.length() > 0 ? mqttPass.c_str() : apiKey.c_str();

  Serial.printf("[MQTT] Host: %s Port: %d User: %s\n", mqttHost.c_str(), MQTT_PORT, user);

  // Last will: mark device offline on unexpected disconnect
  bool ok = mqttClient.connect(
    deviceId.c_str(),
    user,
    pass,
    topicOnline, 0, true, "false"
  );

  if (ok) {
    mqttClient.subscribe(topicControl);
    mqttClient.publish(topicOnline, "true", true);
    mqttBackoff = 1000;  // reset backoff
    Serial.println("[MQTT] Connected");
    return true;
  }

  // Exponential backoff: 1s → 2s → 4s → … → 30s
  mqttBackoff = min(mqttBackoff * 2, (unsigned long)MQTT_BACKOFF_MAX);
  Serial.printf("[MQTT] Failed (rc=%d), retry in %lus\n", mqttClient.state(), mqttBackoff / 1000);
  char tlsErr[100];
  if (wifiClientSecure.lastError(tlsErr, sizeof(tlsErr)) != 0) {
    // e.g. certificate verification failed: the broker is not signed by ROOT_CA_PEM.
    Serial.printf("[MQTT] TLS error: %s\n", tlsErr);
  }
  return false;
}

void publishData() {
  if (!mqttClient.connected()) {
    Serial.println("[UPLINK] Skip — MQTT not connected");
    return;
  }

  StaticJsonDocument<512> doc;
  doc["deviceId"]  = deviceId;
  doc["ts"]        = millis();
  doc["pressure"]  = pressureBar;
  doc["setpoint"]  = setPoint;
  doc["rssi"]      = WiFi.RSSI();
  doc["ip"]        = WiFi.localIP().toString();

  JsonArray relays = doc.createNestedArray("relays");
  for (int i = 0; i < 8; i++) relays.add(relayState[i]);

  JsonArray inputs = doc.createNestedArray("inputs");
  for (int i = 0; i < 7; i++) inputs.add(inputState[i]);

  char buf[512];
  serializeJson(doc, buf);
  bool ok = mqttClient.publish(topicData, buf);
  Serial.printf("[UPLINK] %s → %s (pressure=%.2f rssi=%d)\n",
    ok ? "OK" : "FAIL", topicData, pressureBar, WiFi.RSSI());
}

void publishHeartbeat() {
  if (!mqttClient.connected()) return;
  mqttClient.publish(topicOnline, "true", true);
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 4 — Sensors
// ─────────────────────────────────────────────────────────────────────────────

void readSensors() {
  for (int i = 0; i < 7; i++) {
    inputState[i] = digitalRead(INPUT_PINS[i]);
  }
  int adc = analogRead(ANALOG_PIN);
  pressureBar = (adc / 4095.0f) * 10.0f;
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 5 — WiFi reconnect (non-blocking)
// ─────────────────────────────────────────────────────────────────────────────

bool wifiConnected    = false;
bool wifiProven       = false;   // the saved details have connected at least once (NVS "ok")
unsigned long lastReconnectAttempt = 0;
#define WIFI_RECONNECT_INTERVAL 20000   // try every 20s, for as long as it takes

void checkWiFi() {
  if (WiFi.status() == WL_CONNECTED) {
    if (!wifiConnected) {
      wifiConnected = true;
      Serial.print("[WiFi] Connected: ");
      Serial.println(WiFi.localIP());
      if (!wifiProven) {
        wifiProven = true;
        prefs.begin("wifi", false);
        prefs.putBool("ok", true);
        prefs.end();
      }
    }
    return;
  }

  wifiConnected = false;
  unsigned long now = millis();
  // Only details that never worked (a mistyped password) reopen the setup network. It closes again
  // after SETUP_PORTAL_MS and the unit retries, so an outage at this moment is not a dead end.
  if (!wifiProven && now >= WIFI_FIRST_TRY_MS) {
    Serial.println("[WiFi] These details have never worked: opening the setup network (2.4 GHz networks only)");
    startAPMode();
    return;
  }
  if (now - lastReconnectAttempt < WIFI_RECONNECT_INTERVAL) return;
  lastReconnectAttempt = now;

  // The details stay saved: a router outage must not need a site visit (F-03).
  Serial.printf("[WiFi] Not connected, trying %s again\n", storedSSID.c_str());

  // Full reconnect (more reliable than WiFi.reconnect() on some networks)
  WiFi.disconnect();
  delay(200);
  WiFi.begin(storedSSID.c_str(), storedPass.c_str());
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 6 — Reset button and output fail-safe
// ─────────────────────────────────────────────────────────────────────────────

void checkReset() {
  switch (resetButton.update(digitalRead(RESET_PIN) == HIGH, millis())) {
    case spaceiot::BUTTON_SETUP:
      if (apModeActive) break;
      Serial.println("[RESET] Opening the setup network (saved details are kept)");
      if (mqttClient.connected()) mqttClient.publish(topicOnline, "false", true);
      mqttClient.disconnect();
      wifiConnected = false;
      startAPMode();
      break;
    case spaceiot::BUTTON_ERASE:
      Serial.println("[RESET] Clearing credentials...");
      prefs.begin("wifi",   false); prefs.clear(); prefs.end();
      prefs.begin("device", false); prefs.clear(); prefs.end();
      delay(500);
      ESP.restart();
      break;
    case spaceiot::BUTTON_NONE:
      break;
  }
}

/** All relays OFF and setpoint 0 after SPACEIOT_FAILSAFE_AFTER_S without the server. */
void checkFailsafe() {
  if (!failsafe.update(!apModeActive && wifiConnected && mqttClient.connected(), millis())) return;
  Serial.println("[SAFE] No server connection: relays OFF, setpoint 0");
  for (int i = 0; i < 8; i++) {
    relayState[i] = false;
    digitalWrite(RELAY_PINS[i], LOW);
  }
  setPoint = 0.0;
  dacWrite(DAC_PIN, 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// setup()
// ─────────────────────────────────────────────────────────────────────────────

void setup() {
  // Relay outputs OFF first
  for (int i = 0; i < 8; i++) spaceiot::beginOutput(RELAY_PINS[i], LOW);
  Serial.begin(115200);
  delay(500);
  Serial.println("\n=== SpaceIoT SCADA Device v" FIRMWARE_VERSION " ===");

  // Digital inputs
  for (int i = 0; i < 7; i++) {
    pinMode(INPUT_PINS[i], INPUT);
  }
  // Reset button: pulled down, so an unconnected pin never reads as pressed (F-15)
  pinMode(RESET_PIN, INPUT_PULLDOWN);

  spaceiot::beginWatchdog();

  // Load stored credentials
  prefs.begin("wifi", true);
  storedSSID = prefs.getString("ssid", "");
  storedPass = prefs.getString("pass", "");
  wifiProven = prefs.getBool("ok", false);
  prefs.end();

  // Load config-portal settings first (lower priority)
  prefs.begin("config", true);
  backendUrl = prefs.getString("backendUrl", BACKEND_URL_DEFAULT);
  mqttHost   = prefs.getString("mqttHost",   MQTT_BROKER_DEFAULT);
  pairCode   = prefs.getString("pairCode",   "");
  prefs.end();

  // Load registration credentials — mqttHost from here overrides portal value
  prefs.begin("device", true);
  deviceId = prefs.getString("deviceId", "");
  apiKey   = prefs.getString("apiKey",   "");
  mqttUser = prefs.getString("mqttUser", "");
  mqttPass = prefs.getString("mqttPass", "");
  String savedMqttHost = prefs.getString("mqttHost", "");
  prefs.end();
  if (savedMqttHost.length() > 0) mqttHost = savedMqttHost;
#if SPACEIOT_FIXED_IDENTITY
  // device_secrets.h wins over anything saved by an earlier self-registration.
  deviceId = SPACEIOT_DEVICE_ID;
  apiKey   = SPACEIOT_DEVICE_API_KEY;
  mqttUser = "";   // log in as deviceId / apiKey
  mqttPass = "";
  mqttHost = SPACEIOT_MQTT_HOST;
#endif
  // Backends before this version sent "host:8883"; the port is fixed (MQTT_PORT), DNS needs the host alone.
  int portAt = mqttHost.indexOf(':');
  if (portAt > 0) mqttHost = mqttHost.substring(0, portAt);

  Serial.println("[CFG] Backend: " + backendUrl);
  Serial.println("[CFG] MQTT:    " + mqttHost);  // shows final resolved host

  // No WiFi creds → start config portal
  if (storedSSID.length() == 0) {
    startAPMode();
    return;
  }

  // Attempt WiFi connection
  Serial.printf("[WiFi] Connecting to %s...\n", storedSSID.c_str());
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);          // disable modem sleep — keeps connection alive on mobile hotspots
  WiFi.setAutoReconnect(true);   // reconnect automatically on drop
  WiFi.begin(storedSSID.c_str(), storedPass.c_str());

  lastReconnectAttempt = millis();
  // loop() waits for the connection, registers and connects MQTT.
}

// ─────────────────────────────────────────────────────────────────────────────
// loop()
// ─────────────────────────────────────────────────────────────────────────────

void loop() {
  spaceiot::feedWatchdog();
  checkReset();
  checkFailsafe();

  // AP mode: serve config portal (no saved Wi-Fi details, or opened with the reset button)
  if (apModeActive) {
    dnsServer.processNextRequest();
    apServer.handleClient();
    if (storedSSID.length() > 0 && millis() - apStartedAt >= SETUP_PORTAL_MS) {
      Serial.println("[AP] Setup network closed, going back to the saved Wi-Fi");
      delay(200);
      ESP.restart();
    }
    return;
  }

  readSensors();
  checkWiFi();

  // Register with the backend once (first boot), then keep the stored identity
  if (wifiConnected && (deviceId.length() == 0 || apiKey.length() == 0) &&
      (lastRegisterTry == 0 || millis() - lastRegisterTry >= registerBackoff)) {
    if (registerWithBackend()) buildTopics();
    else if (lastRegisterTry != 0) registerBackoff = min(registerBackoff * 2, 600000UL);
    lastRegisterTry = millis();
  }

  if (wifiConnected && deviceId.length() > 0) {
    if (topicData[0] == '\0') buildTopics();
    connectMQTT();         // reconnects if disconnected (with backoff)
    mqttClient.loop();     // process incoming control messages

    unsigned long now = millis();

    // Uplink: publish sensor data every UPLINK_INTERVAL_MS
    if (now - lastUplink >= UPLINK_INTERVAL_MS) {
      publishData();
      lastUplink = now;
    }

    // Heartbeat: publish online ping every HEARTBEAT_MS
    if (now - lastHeartbeat >= HEARTBEAT_MS) {
      publishHeartbeat();
      lastHeartbeat = now;
    }
  }
}
