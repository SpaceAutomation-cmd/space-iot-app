/**
 * Firmware ↔ broker contract (audit H-01, H-02, M-07, M-08). No Arduino toolchain runs in CI, so
 * these checks read the sketch sources:
 *  - every ESP32 sketch logs in with client ID = username = the 24-hex Device _id and password =
 *    the apiKey (services/mqttAcl.ts refuses anonymous clients), and never with an empty user;
 *  - sketches that take devices/{id}/control commands ACK them on devices/{id}/ack (commandId);
 *  - manifold_controller.ino subscribes to manifolds/{code}/config and applies MODE / ALARM_CONFIG;
 *  - glt500t_ec200u.ino verifies the broker certificate by default.
 * Run with: npm test.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { readFileSync } from 'fs';

const readRepo = (rel: string) => readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8');
/** Source without // and /* *\/ comments (device.ino keeps an old, commented-out copy). */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:"])\/\/.*$/gm, '$1');

const CONTROL_SKETCHES = ['esp32/device.ino', 'esp32/dynamic_wifi_device.ino', 'esp32/esp32_wifi_device.ino'];

describe('ESP32 sketches authenticate to the broker (H-01)', () => {
  for (const rel of [...CONTROL_SKETCHES, 'esp32/manifold_controller.ino']) {
    test(`${rel}: deviceId + apiKey login, no anonymous connect`, () => {
      const src = code(readRepo(rel));
      assert.doesNotMatch(src, /MQTT_USER\s*=\s*""/, 'no empty MQTT username');
      assert.doesNotMatch(src, /MQTT_PASSWORD\s*=\s*""/, 'no empty MQTT password');
      assert.doesNotMatch(src, /"ESP32[-_]"\s*\+/, 'client ID is the device id itself, not a prefixed / random one');
      assert.doesNotMatch(src, /\.connect\(\s*clientId\.c_str\(\)\s*\)/, 'no credential-less connect()');
      assert.match(src, /SPACEIOT_DEVICE_ID/);
      assert.match(src, /SPACEIOT_DEVICE_API_KEY/);
      assert.match(src, /__has_include\("device_secrets\.h"\)/, 'credentials come from a git-ignored header');
    });
  }

  for (const rel of CONTROL_SKETCHES) {
    test(`${rel}: placeholder identity does not compile`, () => {
      const src = code(readRepo(rel));
      assert.match(src, /static_assert\(sizeof\(SPACEIOT_DEVICE_ID\) == 25/);
      assert.match(src, /static_assert\(sizeof\(SPACEIOT_DEVICE_API_KEY\) > 1/);
      assert.match(src, /\.connect\(\s*DEVICE_ID,\s*MQTT_USER,\s*MQTT_PASSWORD/);
      assert.match(src, /MQTT_USER = SPACEIOT_DEVICE_ID/);
    });
  }

  test('manifold_controller.ino: connect(DEVICE_ID, DEVICE_ID, apiKey) with an offline last will; MAC ids ignored', () => {
    const src = code(readRepo('esp32/manifold_controller.ino'));
    assert.match(src, /mqttClient\.connect\(DEVICE_ID\.c_str\(\), DEVICE_ID\.c_str\(\), DEVICE_API_KEY\.c_str\(\),\s*onlineTopic\.c_str\(\), 0, true, "false"\)/);
    assert.match(src, /isDeviceObjectId\(DEVICE_ID\)/);
    assert.doesNotMatch(src, /WiFi\.macAddress\(mac\)/, 'no MAC-derived identity');
    assert.match(src, /publish\(topic\.c_str\(\), "true", true\)/, 'online is the literal "true" the backend reads');
  });

  test('device_secrets.h is git-ignored', () => {
    assert.match(readRepo('.gitignore'), /esp32\/\*\*\/device_secrets\.h/);
  });
});

describe('control ACKs (H-02)', () => {
  for (const rel of ['esp32/scada_device.ino', ...CONTROL_SKETCHES]) {
    test(`${rel}: ACKs commandId on devices/{id}/ack, QoS 0 control subscription`, () => {
      const src = code(readRepo(rel));
      assert.match(src, /devices\/%s\/ack|"\/ack"/);
      assert.match(src, /\["commandId"\]/);
      assert.match(src, /\["success"\]/);
      assert.doesNotMatch(src, /subscribe\(controlTopic\.c_str\(\), 1\)/);
    });
  }
  test('scada_device.ino ACKs restarting commands before ESP.restart()', () => {
    const src = code(readRepo('esp32/scada_device.ino'));
    const cb = src.slice(src.indexOf('void onMqttMessage('), src.indexOf('bool connectMQTT('));
    const ackAt = cb.indexOf('doc["cmd"] == "reset_wifi" || doc["cmd"] == "reboot"');
    assert.ok(ackAt > 0, 'restart commands are ACKed');
    assert.ok(ackAt < cb.indexOf('ESP.restart()'), 'before the first restart in the callback');
  });
});

describe('manifold config reaches the device (M-07)', () => {
  test('manifold_controller.ino subscribes to manifolds/{code}/config and handles MODE + ALARM_CONFIG', () => {
    const src = code(readRepo('esp32/manifold_controller.ino'));
    assert.match(src, /"\/config"/);
    assert.match(src, /mqttClient\.subscribe\(configTopic\.c_str\(\)\)/);
    assert.match(src, /type == "MODE"/);
    assert.match(src, /type == "ALARM_CONFIG"/);
    assert.match(src, /type == "AUTO_OFF_TIMER"/);
  });
  test('valveController publishes MODE / ALARM_CONFIG / AUTO_OFF_TIMER on manifolds/{code}/config at QoS 0, no retain', () => {
    const src = readRepo('backend/src/controllers/valveController.ts');
    assert.equal(src.match(/`manifolds\/\$\{manifold\.manifoldId\}\/config`/g)?.length, 3);
    assert.equal(src.match(/\{ qos: 0, retain: false \}/g)?.length, 3);
  });
});

describe('GLT500T EC200U TLS verification default (M-08)', () => {
  const src = readRepo('firmware/groundwater_glt500t/glt500t_ec200u/glt500t_ec200u.ino');
  test('MQTT_TLS_VERIFY_SERVER defaults to 1', () => {
    assert.match(src, /#ifndef MQTT_TLS_VERIFY_SERVER\s*\n#define MQTT_TLS_VERIFY_SERVER\s+1\s*\n#endif/);
    assert.doesNotMatch(code(src), /#define MQTT_TLS_VERIFY_SERVER\s+0/, 'only the commented example disables it');
  });
  test('turning verification off needs the explicit development acknowledgement', () => {
    assert.match(src, /#if MQTT_TLS_VERIFY_SERVER == 0 && MQTT_TLS_INSECURE_DEV_ONLY != 1\s*\n#error/);
    assert.match(src, /#warning "MQTT_TLS_VERIFY_SERVER 0/);
  });
});

describe('GLT500T sketches: task watchdog and TLS 1.2 (F-07, F-08)', () => {
  const dir = 'firmware/groundwater_glt500t';
  const cell = code(readRepo(`${dir}/glt500t_ec200u/glt500t_ec200u.ino`));
  const wifi = code(readRepo(`${dir}/glt500t_wifi/glt500t_wifi.ino`));
  for (const [name, src] of [['glt500t_ec200u', cell], ['glt500t_wifi', wifi]] as const) {
    test(`${name} starts the watchdog in setup() and feeds it in loop()`, () => {
      assert.match(src, /esp_task_wdt_reconfigure\(&wdt\)/, 'ESP32 core 3.x');
      assert.match(src, /esp_task_wdt_init\(WDT_TIMEOUT_S, true\)/, 'ESP32 core 2.x');
      assert.match(src, /esp_task_wdt_add\(NULL\)/);
      assert.match(src.slice(src.indexOf('void setup() {')), /^void setup\(\) \{[^}]*?beginWdt\(\);[^}]*?Wire\.begin/, 'before the first I2C access');
      assert.match(src, /void loop\(\) \{\s*feedWdt\(\);/);
    });
  }
  test('glt500t_ec200u feeds it in every modem wait loop, so a slow network never restarts the unit', () => {
    for (const fn of ['bool waitFor(', 'AtResult at(', 'bool waitPrompt(']) {
      const body = cell.slice(cell.indexOf(fn));
      assert.match(body.slice(0, body.indexOf('\n}\n')), /while \([^\n]*timeoutMs\) \{\s*feedWdt\(\);/, fn);
    }
  });
  test('glt500t_wifi limits the TLS handshake to less than the watchdog time', () => {
    assert.match(wifi, /tlsClient\.setHandshakeTimeout\(TLS_HANDSHAKE_S\)/);
    const num = (n: string) => Number(wifi.match(new RegExp(`#define ${n}\\s+(\\d+)`))?.[1]);
    // DNS 31 s + TCP connect 30 s + CONNACK 15 s come on top of the handshake.
    assert.ok(num('TLS_HANDSHAKE_S') + 76 < num('WDT_TIMEOUT_S'));
  });
  test('glt500t_ec200u allows TLS 1.2 only', () => {
    assert.deepEqual([...cell.matchAll(/\\"sslversion\\",%u,(\d)/g)].map((m) => m[1]), ['3']);
  });
});
