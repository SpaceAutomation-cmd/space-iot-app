/**
 * Output safety of the ESP32 sketches (audit F-02, F-03, F-05). CI has no Arduino toolchain, so these
 * checks read the sketch sources; the decisions themselves run in esp32/host_tests/safety_test.cpp.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { readFileSync } from 'fs';

const code = (rel: string) => readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8').replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:"])\/\/.*$/gm, '$1');
/** Body of a top-level function: from its header to the first closing brace in column 0. */
const fn = (src: string, header: string) => {
  const at = src.indexOf(header);
  assert.ok(at >= 0, `${header} exists`);
  return src.slice(at, src.indexOf('\n}', at));
};

describe('manifold_controller.ino settings (F-02)', () => {
  const src = code('esp32/manifold_controller.ino');
  test('asks the device route with its own id and key', () => {
    const f = fn(src, 'void fetchManifoldConfig()');
    assert.match(f, /"\/api\/manifolds\/device-config"/);
    assert.match(f, /addHeader\("X-Device-Id", DEVICE_ID\)/);
    assert.match(f, /addHeader\("X-API-Key", DEVICE_API_KEY\)/);
    assert.doesNotMatch(f, /updateValvePins\(/, 'polling never switches the valves off directly');
    assert.match(f, /handleServerPins\(newPins\)/);
  });
  test('pins move only through the plan, and the whole map is saved and loaded before the outputs start', () => {
    assert.match(fn(src, 'void handleServerPins('), /planValvePins\(VALVE_PINS, pins, anyValveEnergised\(\)\)/);
    assert.match(src, /putBytes\("valve_pins", VALVE_PINS, sizeof\(VALVE_PINS\)\)/);
    const setup = fn(src, 'void setup()');
    assert.ok(setup.indexOf('loadValvePins()') > 0 && setup.indexOf('loadValvePins()') < setup.indexOf('initializeValves()'));
  });
});

describe('manifold_controller.ino timed ON', () => {
  const src = code('esp32/manifold_controller.ino');
  test('a FAULT alarm leaves the relay on, so the timer runs for every valve that is not OFF', () => {
    const f = fn(src, 'void enforceValveDeadlines()');
    assert.match(f, /valveOffDue\(valves\[i\]\.status != OFF, valves\[i\]\.autoOffArmed, valves\[i\]\.autoOffDeadline,/);
    assert.doesNotMatch(f, /status != ON/);
    assert.match(fn(src, 'void loop()'), /enforceValveDeadlines\(\)/);
  });
});

describe('scada_device.ino link loss (F-03)', () => {
  const src = code('esp32/scada_device.ino');
  test('an outage never erases the Wi-Fi details', () => {
    assert.doesNotMatch(fn(src, 'void checkWiFi()'), /prefs\.(clear|remove)/);
    assert.doesNotMatch(fn(src, 'void startAPMode()'), /prefs\.(clear|remove)/);
  });
  test('fail-safe, watchdog and button run in every loop, also while the setup network is open', () => {
    const loop = fn(src, 'void loop()');
    for (const call of ['feedWatchdog()', 'checkReset()', 'checkFailsafe()']) {
      assert.ok(loop.indexOf(call) >= 0 && loop.indexOf(call) < loop.indexOf('if (apModeActive)'), call);
    }
    assert.match(src, /pinMode\(RESET_PIN, INPUT_PULLDOWN\)/);
  });
  test('an identity in device_secrets.h replaces the saved one, and the broker host never keeps a port', () => {
    const setup = fn(src, 'void setup()');
    const saved = setup.indexOf('mqttHost = savedMqttHost');
    const fixed = setup.indexOf('mqttHost = SPACEIOT_MQTT_HOST');
    assert.ok(saved > 0 && fixed > saved);
    assert.ok(setup.indexOf("mqttHost.indexOf(':')") > fixed);
    assert.match(fn(src, 'bool registerWithBackend()'), /mqttHost\.indexOf\(':'\)/);
  });
});

describe('esp32_wifi_device.ino start-up (F-05)', () => {
  const src = code('esp32/esp32_wifi_device.ino');
  const setup = fn(src, 'void setup()');
  test('outputs are OFF first and nothing in setup() turns them on', () => {
    assert.match(setup, /^void setup\(\) \{\s*for \(int i = 0; i < 6; i\+\+\) spaceiot::beginOutput\(OUTPUT_PINS\[i\], LOW\);/);
    assert.doesNotMatch(setup, /HIGH|pinsActive = true/);
  });
  test('the watchdog is fed while Wi-Fi connects, and MQTT is set up without Wi-Fi too', () => {
    assert.match(fn(src, 'bool connectToWiFi('), /attempts < 40\) \{\s*spaceiot::feedWatchdog\(\)/);
    assert.match(setup, /\n {2}mqttClient\.setServer\(/);
  });
  test('the local pages need a login', () => {
    for (const h of ['handleRoot', 'handleConnect', 'handleReset']) {
      assert.match(fn(src, `void ${h}(`), /\{\s*if \(!requireLogin\(request\)\) return;/, h);
    }
  });
});
