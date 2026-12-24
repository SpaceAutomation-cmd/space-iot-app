/**
 * ESP32 transport and setup-AP hardening (audit M-09). No Arduino toolchain runs here, so these
 * checks read the sources; the header's pure helpers are compiled and run by
 * esp32/host_tests/run_tests.sh (CI job "firmware-host-tests").
 *  - every sketch uses esp32/spaceiot_secure_transport.h: MQTT over TLS on 8883 and HTTPS, with the
 *    server certificate verified; plaintext only behind SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY;
 *  - no sketch commits a setup access-point password;
 *  - requests that carry the device API key refuse plain http:// URLs.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { readFileSync } from 'fs';

const readRepo = (rel: string) => readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8');
/** Source without comments (device.ino keeps an old, commented-out copy). */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:"])\/\/.*$/gm, '$1');

const SKETCHES = [
  'esp32/device.ino', 'esp32/dynamic_wifi_device.ino', 'esp32/esp32_wifi_device.ino',
  'esp32/manifold_controller.ino', 'esp32/scada_device.ino',
];
const HEADER = 'esp32/spaceiot_secure_transport.h';

describe('shared transport header', () => {
  const src = readRepo(HEADER);
  const c = code(src);

  test('TLS on 8883 by default; 1883 only in the plaintext dev build, which warns', () => {
    assert.match(c, /#ifndef SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY\s*#define SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY 0/);
    assert.match(c, /#if SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY\s*#warning[^\n]*\n#define SPACEIOT_MQTT_TLS 0\s*#define SPACEIOT_MQTT_DEFAULT_PORT 1883\s*#else\s*#define SPACEIOT_MQTT_TLS 1\s*#define SPACEIOT_MQTT_DEFAULT_PORT 8883/);
  });

  test('the certificate is always verified (CA set, never setInsecure)', () => {
    assert.doesNotMatch(c, /setInsecure/);
    assert.match(c, /c\.setCACert\(SPACEIOT_ROOT_CA\)/);
    assert.match(src, /-----BEGIN CERTIFICATE-----/);
  });

  test('setup-AP password: SPACEIOT_AP_PASSWORD (8-63 chars) or random per device from the hardware RNG, kept in NVS', () => {
    assert.match(c, /static_assert\(sizeof\(SPACEIOT_AP_PASSWORD\) >= 9 && sizeof\(SPACEIOT_AP_PASSWORD\) <= 64/);
    assert.match(c, /makeApPassword\(esp_random, buf\)/);
    assert.match(c, /p\.begin\("spaceiot-ap", false\)/);
  });
});

describe('ESP32 sketches (M-09)', () => {
  for (const rel of SKETCHES) {
    const src = code(readRepo(rel));

    test(`${rel}: uses the shared transport header`, () => {
      assert.match(src, /#\s*include "spaceiot_secure_transport\.h"/);
    });

    test(`${rel}: no plain WiFiClient for MQTT or HTTP, no 1883 literal, never setInsecure`, () => {
      assert.doesNotMatch(src, /^\s*WiFiClient\s+\w+\s*;/m, 'client is spaceiot::NetClient or WiFiClientSecure');
      assert.doesNotMatch(src, /\b1883\b/);
      assert.doesNotMatch(src, /setInsecure/);
      assert.match(src, /spaceiot::secureClient\(|setCACert\(SPACEIOT_ROOT_CA\)/, 'the broker certificate is checked');
    });

    test(`${rel}: no committed setup-AP password`, () => {
      assert.doesNotMatch(src, /(?<!SPACEIOT_)AP_PASSWORD\b\s*(=\s*)?"/, 'no AP password literal');
      if (/softAP\(/.test(src)) assert.match(src, /spaceiot::setupApPassword\(\)/);
    });
  }

  for (const rel of ['esp32/dynamic_wifi_device.ino', 'esp32/manifold_controller.ino', 'esp32/scada_device.ino']) {
    test(`${rel}: backend requests refuse plain http:// (urlAllowed) and verify the certificate`, () => {
      const src = code(readRepo(rel));
      assert.match(src, /spaceiot::urlAllowed\(/);
      assert.match(src, /http\.begin\((httpsClient|secureClient), /);
      assert.doesNotMatch(src, /"http:\/\/"\s*\+/, 'no URL built from "http://"');
      assert.doesNotMatch(src, /=\s*"http:\/\/\d/, 'no http:// backend default');
    });
  }

  test('dynamic_wifi_device.ino never prints the Wi-Fi credential response', () => {
    const src = code(readRepo('esp32/dynamic_wifi_device.ino'));
    assert.doesNotMatch(src, /Serial\.println\(payload\)/);
  });

  test('device_secrets.h stays git-ignored', () => {
    assert.match(readRepo('.gitignore'), /esp32\/\*\*\/device_secrets\.h/);
  });
});
