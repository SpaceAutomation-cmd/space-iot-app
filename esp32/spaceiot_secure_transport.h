/**
 * SpaceIoT ESP32 transport and setup-AP policy (audit M-09), shared by the sketches in esp32/.
 * Keep it next to the sketch you build, with device_secrets.h (git-ignored).
 *
 * Transport
 *   - MQTT over TLS on 8883 and HTTPS, both VERIFYING the server certificate against
 *     SPACEIOT_ROOT_CA (default: the ISRG roots used by Let's Encrypt; override with root_ca.h, see
 *     below). The certificate check is never skipped, so the broker host must be a DNS name the
 *     certificate covers, not a bare IP.
 *   - Plaintext (MQTT 1883, http:// URLs) only when device_secrets.h sets
 *       #define SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY 1
 *     for a bench broker on an isolated LAN. The build then prints a warning. Never ship it: the
 *     device API key (MQTT password, X-API-Key) would cross the network in clear text.
 *
 * Setup access point password (sketches with a Wi-Fi setup portal)
 *   - SPACEIOT_AP_PASSWORD (8-63 characters) from device_secrets.h, e.g. printed on the unit label;
 *   - otherwise a random 12-character password generated on first boot from the ESP32 hardware RNG,
 *     stored in NVS (namespace "spaceiot-ap") and printed on the serial console at every boot.
 *   There is no committed default password.
 *
 * Custom CA: create root_ca.h next to the sketch containing
 *   #define ROOT_CA_PEM "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"
 *
 * The pure helpers in namespace spaceiot (no Arduino types) are host-tested by
 * backend/src/__tests__/esp32Transport.test.ts.
 */
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifndef SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY
#define SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY 0
#endif

#if SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY
#warning "SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY=1: MQTT and HTTP are UNENCRYPTED. Bench use on an isolated LAN only; never ship this build."
#define SPACEIOT_MQTT_TLS 0
#define SPACEIOT_MQTT_DEFAULT_PORT 1883
#else
#define SPACEIOT_MQTT_TLS 1
#define SPACEIOT_MQTT_DEFAULT_PORT 8883
#endif

#ifdef SPACEIOT_AP_PASSWORD
static_assert(sizeof(SPACEIOT_AP_PASSWORD) >= 9 && sizeof(SPACEIOT_AP_PASSWORD) <= 64,
              "SPACEIOT_AP_PASSWORD must be 8-63 characters (WPA2)");
#endif

namespace spaceiot {

/** Setup-AP password characters: no look-alikes (0/O, 1/l/I, 2/Z, 5/S, 6/b, 8/B). */
static const char AP_PASSWORD_ALPHABET[] = "acdefghjkmnpqrstuvwxyzACDEFGHJKLMNPQRTUVWXY3479";
static const size_t AP_PASSWORD_LENGTH = 12;

/**
 * Random setup-AP password: AP_PASSWORD_LENGTH characters + NUL into `out` (13 bytes).
 * Unbiased (rejection sampling); `rng` is esp_random() on the device.
 */
inline void makeApPassword(uint32_t (*rng)(), char* out) {
  const uint32_t n = sizeof(AP_PASSWORD_ALPHABET) - 1;
  const uint32_t limit = (0xFFFFFFFFu / n) * n;
  for (size_t i = 0; i < AP_PASSWORD_LENGTH; i++) {
    uint32_t r;
    do { r = rng(); } while (r >= limit);
    out[i] = AP_PASSWORD_ALPHABET[r % n];
  }
  out[AP_PASSWORD_LENGTH] = '\0';
}

/** WPA2 passphrase rules: 8-63 printable ASCII characters. */
inline bool isValidApPassword(const char* s) {
  if (!s) return false;
  const size_t len = strlen(s);
  if (len < 8 || len > 63) return false;
  for (size_t i = 0; i < len; i++) if (s[i] < 0x20 || s[i] > 0x7E) return false;
  return true;
}

/** https:// always; http:// only in a SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY build. */
inline bool urlAllowed(const char* url) {
  if (!url) return false;
  if (strncmp(url, "https://", 8) == 0) return true;
  return SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY && strncmp(url, "http://", 7) == 0;
}

}  // namespace spaceiot

#ifdef ARDUINO
#include <Arduino.h>
#include <Preferences.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#define SPACEIOT_HAVE_ESP_RANDOM_H 0
#if defined(__has_include)
#  if __has_include(<esp_random.h>)
#    undef SPACEIOT_HAVE_ESP_RANDOM_H
#    define SPACEIOT_HAVE_ESP_RANDOM_H 1
#  endif
#endif
#if SPACEIOT_HAVE_ESP_RANDOM_H
#include <esp_random.h>   // Arduino-ESP32 3.x (ESP-IDF 5)
#else
#include <esp_system.h>   // Arduino-ESP32 2.x declares esp_random() here
#endif

#if defined(__has_include)
#  if __has_include("root_ca.h")
#    include "root_ca.h"
#  endif
#endif
#ifdef ROOT_CA_PEM
static const char SPACEIOT_ROOT_CA[] = ROOT_CA_PEM;
#else
// ISRG Root X1 (RSA, valid to 2035-06-04)
//   SHA-256 96:BC:EC:06:26:49:76:F3:74:60:77:9A:CF:28:C5:A7:CF:E8:A3:C0:AA:E1:1A:8F:FC:EE:05:C0:BD:DF:08:C6
// ISRG Root X2 (ECDSA, valid to 2040-09-17)
//   SHA-256 69:72:9B:8E:15:A8:6E:FC:17:7A:57:AF:B7:17:1D:FC:64:AD:D2:8C:2F:CA:8C:F1:50:7E:34:45:3C:CB:14:70
static const char SPACEIOT_ROOT_CA[] = R"PEM(
-----BEGIN CERTIFICATE-----
MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw
TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh
cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4
WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJu
ZXQgU2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBY
MTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAK3oJHP0FDfzm54rVygc
h77ct984kIxuPOZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+
0TM8ukj13Xnfs7j/EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6U
A5/TR5d8mUgjU+g4rk8Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+sW
T8KOEUt+zwvo/7V3LvSye0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3qyH
B5T0Y3HsLuJvW5iB4YlcNHlsdu87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x+UC
B5iPNgiV5+I3lg02dZ77DnKxHZu8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0SHzUv
KBds0pjBqAlkd25HN7rOrFleaJ1/ctaJxQZBKT5ZPt0m9STJEadao0xAH0ahmbWn
OlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBbI+e0ocS3MFEvzG6uBQE3xDk3SzynTn
jh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqioymCzLq9gwQbooMDQaHWBfEbwrbw
qHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo//fb4hVC1CLQJ13hef4Y53CI
rU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNV
HRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiIyBpY9umbbjANBgkq
hkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu+ILlaS/V9lZL
ubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+EgPbk6ZGQ
3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkSsisRcOj/KK
NFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHIInNzktHCgKQ5
ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhdjsnvzqvHu7Ur
TkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5AW0wdeRlN8NwdC
jNPElpzVmbUq4JUagEiuTDkHzsxHpFKVK7q4+63SM1N95R1NbdWhscdCb+ZAJzVc
oyi3B43njTOQ5yOf+1CceWxG1bQVs5ZufpsMljq4Ui0/1lvh+wjChP4kqKOJ2qxq
4RgqsahDYVvTH9w7jXbyLeiNdd8XM2w9U/t7y0Ff/9yi0GE44Za4rF2LN9d11TPA
mRGunUHBcnWEvgJBQl9nJEiU0Zsnvgc/ubhPgXRR4Xq37Z0j4r7g1SgEEzwxA57d
emyPxgcYxn/eR44/KJ4EBs+lVDR3veyJm+kXQ99b21/+jh5Xos1AnX5iItreGCc=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIICGzCCAaGgAwIBAgIQQdKd0XLq7qeAwSxs6S+HUjAKBggqhkjOPQQDAzBPMQsw
CQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJuZXQgU2VjdXJpdHkgUmVzZWFyY2gg
R3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBYMjAeFw0yMDA5MDQwMDAwMDBaFw00
MDA5MTcxNjAwMDBaME8xCzAJBgNVBAYTAlVTMSkwJwYDVQQKEyBJbnRlcm5ldCBT
ZWN1cml0eSBSZXNlYXJjaCBHcm91cDEVMBMGA1UEAxMMSVNSRyBSb290IFgyMHYw
EAYHKoZIzj0CAQYFK4EEACIDYgAEzZvVn4CDCuwJSvMWSj5cz3es3mcFDR0HttwW
+1qLFNvicWDEukWVEYmO6gbf9yoWHKS5xcUy4APgHoIYOIvXRdgKam7mAHf7AlF9
ItgKbppbd9/w+kHsOdx1ymgHDB/qo0IwQDAOBgNVHQ8BAf8EBAMCAQYwDwYDVR0T
AQH/BAUwAwEB/zAdBgNVHQ4EFgQUfEKWrt5LSDv6kviejM9ti6lyN5UwCgYIKoZI
zj0EAwMDaAAwZQIwe3lORlCEwkSHRhtFcP9Ymd70/aTSVaYgLXTWNLxBo1BfASdW
tL4ndQavEi51mI38AjEAi/V3bNTIZargCyzuFJ0nN6T5U6VR5CmD1/iQMVtCnwr1
/q4AaOeMSQ+2b1tbFfLn
-----END CERTIFICATE-----
)PEM";
#endif

namespace spaceiot {

/** The MQTT / HTTPS client type of this build (TLS unless SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY). */
#if SPACEIOT_MQTT_TLS
typedef WiFiClientSecure NetClient;
#else
typedef WiFiClient NetClient;
#endif

/** Trust SPACEIOT_ROOT_CA (verification on); a plaintext dev client needs nothing. */
inline void secureClient(WiFiClientSecure& c) { c.setCACert(SPACEIOT_ROOT_CA); }
inline void secureClient(WiFiClient&) {}

/** This unit's setup-AP password (see the header comment). Never a shared constant. */
inline String setupApPassword() {
#ifdef SPACEIOT_AP_PASSWORD
  return String(SPACEIOT_AP_PASSWORD);
#else
  Preferences p;
  p.begin("spaceiot-ap", false);
  String pw = p.getString("pw", "");
  if (!isValidApPassword(pw.c_str())) {
    char buf[AP_PASSWORD_LENGTH + 1];
    makeApPassword(esp_random, buf);
    pw = String(buf);
    p.putString("pw", pw);
  }
  p.end();
  return pw;
#endif
}

}  // namespace spaceiot
#endif  // ARDUINO
