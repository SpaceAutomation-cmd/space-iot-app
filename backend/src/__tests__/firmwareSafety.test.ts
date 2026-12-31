/**
 * Output safety of the ESP32 sketches (audit F-02, F-03, F-05). CI has no Arduino toolchain, so these
 * checks read the sketch sources; the decisions themselves run in esp32/host_tests (safety_test.cpp, valve_guard_test.cpp).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { readFileSync } from 'fs';
import { MAX_VALVE_DURATION_S, OFF_REASONS, VALVE_COMMAND_TIMEOUT_MS } from '../services/valveCommands';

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

describe('manifold_controller.ino valve safety (N-01, N-02, N-03)', () => {
  const src = code('esp32/manifold_controller.ino');
  const guard = code('esp32/spaceiot_valve_guard.h');

  test('outputs are OFF before anything slow at start-up; the wiring defaults are unchanged', () => {
    const setup = fn(src, 'void setup()');
    for (const slow of ['Serial.begin', 'delay(', 'connectWiFi()', 'fetchManifoldConfig()', 'connectMQTT()']) {
      assert.ok(setup.indexOf('startValveTask()') < setup.indexOf(slow), slow);
    }
    assert.ok(setup.indexOf('initializeValves()') < setup.indexOf('startValveTask()'));
    const init = fn(src, 'void initializeValves()');
    assert.ok(init.indexOf('beginOutput(VALVE_PINS[i], RELAY_OFF)') >= 0 && init.indexOf('beginOutput') < init.indexOf('preferences.'));
    assert.match(src, /int VALVE_PINS\[4\] = \{12, 13, 14, 15\};/);
    assert.match(src, /const int RELAY_ON = LOW;\s*const int RELAY_OFF = HIGH;/);
  });

  test('a separate task runs the timers; the watchdog monitors it and the main loop', () => {
    const task = fn(src, 'void valveTask(');
    assert.match(task, /esp_task_wdt_add\(NULL\)/);
    assert.match(task, /valveBank\.tick\(millis\(\)\)/);
    assert.match(task, /feedWatchdog\(\)/);
    assert.match(fn(src, 'void startValveTask()'), /beginWatchdog\(\);[\s\S]*xTaskCreate\(valveTask/);
    assert.match(fn(src, 'void loop()'), /feedWatchdog\(\)/);
    assert.match(fn(src, 'void connectWiFi()'), /delay\(500\);\s*spaceiot::feedWatchdog\(\)/);
    assert.match(fn(src, 'void connectMQTT()'), /feedWatchdog\(\);\s*const bool connected = mqttClient\.connect\(/);
    assert.equal(src.match(/limitHandshake\((wifiClient|httpsClient)\)/g)?.length, 2);
  });

  test('the valve task and the main loop share data only under the lock, never held during slow work', () => {
    // Remove every block that holds the lock; what is left must not touch the shared data.
    const locked: string[] = [];
    let rest = src.slice(src.indexOf('void setup()'));
    for (let at = rest.indexOf('ValveLock lock;'); at >= 0; at = rest.indexOf('ValveLock lock;')) {
      const start = rest.lastIndexOf('{', at);
      let depth = 1;
      let end = at;
      while (depth > 0) { if (rest[end] === '{') depth++; else if (rest[end] === '}') depth--; end++; }
      locked.push(rest.slice(start, end));
      rest = rest.slice(0, start) + rest.slice(end);
    }
    assert.ok(locked.length >= 8);
    for (const block of locked) assert.doesNotMatch(block, /Serial|mqttClient|WiFi|http|preferences|publish|delay|Watchdog/i, block);
    assert.doesNotMatch(rest, /valveBank\.|valvesChangedByTask/);
    assert.doesNotMatch(rest, /VALVE_PINS\[i\] = /);
    assert.doesNotMatch(rest, /digitalWrite\(/);
  });

  test('OFF is executed without any check; ON only when it is fresh', () => {
    const f = fn(src, 'void mqttCallback(');
    const off = f.slice(f.indexOf('if (action == "OFF")'), f.indexOf('else if (action == "ON")'));
    assert.match(off, /valveBank\.turnOff\(index, spaceiot::OFF_COMMAND, millis\(\)\)/);
    assert.doesNotMatch(off, /checkOn|return|if \(!/);
    const on = f.slice(f.indexOf('else if (action == "ON")'));
    assert.ok(on.indexOf('checkOn(') < on.indexOf('turnOn('));
    assert.equal(src.match(/turnOn\(/g)?.length, 1, 'no other way to switch a valve ON');
    const connect = fn(src, 'void connectMQTT()');
    assert.ok(connect.indexOf('onGuard.connected(') < connect.indexOf('mqttClient.subscribe('));
  });

  test('buffer of 1024 bytes, failed publishes are logged, limits equal the backend', () => {
    assert.match(guard, /MQTT_BUFFER_BYTES = 1024;/);
    assert.match(fn(src, 'void setup()'), /setBufferSize\(spaceiot::MQTT_BUFFER_BYTES\)/);
    assert.match(fn(src, 'bool publishMessage('), /Publish FAILED/);
    assert.match(guard, new RegExp(`MAX_VALVE_ON_S = ${MAX_VALVE_DURATION_S};`));
    assert.match(guard, new RegExp(`ON_COMMAND_MAX_AGE_MS = ${VALVE_COMMAND_TIMEOUT_MS};`));
    assert.ok(guard.includes(`names[] = {${OFF_REASONS.map((r) => `"${r}"`).join(', ')}};`));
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
