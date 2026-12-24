// Host tests for the pure helpers in esp32/spaceiot_secure_transport.h (audit M-09).
// Built twice by run_tests.sh: default (TLS) and SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY=1.
#include <stdio.h>
#include <string.h>
#include "../spaceiot_secure_transport.h"

static int failures = 0, checks = 0;
#define CHECK(c) do { checks++; if (!(c)) { failures++; printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); } } while (0)

static uint32_t seq = 0;
static uint32_t counter() { return seq++; }
static uint32_t lcgState = 12345;
static uint32_t lcg() { lcgState = lcgState * 1664525u + 1013904223u; return lcgState; }
static uint32_t calls = 0;
static uint32_t highThenLow() { return (calls++ < 3) ? 0xFFFFFFFFu : 7u; }   // rejected, then accepted

int main() {
  // Port / TLS follow the build flag.
#if SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY
  CHECK(SPACEIOT_MQTT_TLS == 0);
  CHECK(SPACEIOT_MQTT_DEFAULT_PORT == 1883);
  CHECK(spaceiot::urlAllowed("http://192.168.1.10:5000"));
#else
  CHECK(SPACEIOT_MQTT_TLS == 1);
  CHECK(SPACEIOT_MQTT_DEFAULT_PORT == 8883);
  CHECK(!spaceiot::urlAllowed("http://192.168.1.10:5000"));
  CHECK(!spaceiot::urlAllowed("http://api.spaceautotech.com"));
#endif
  CHECK(spaceiot::urlAllowed("https://api.spaceautotech.com"));
  CHECK(!spaceiot::urlAllowed("ftp://x"));
  CHECK(!spaceiot::urlAllowed("HTTPS//x"));
  CHECK(!spaceiot::urlAllowed(""));
  CHECK(!spaceiot::urlAllowed(nullptr));

  // Generated passwords: right length, alphabet only, valid WPA2 passphrase.
  char pw[spaceiot::AP_PASSWORD_LENGTH + 1];
  spaceiot::makeApPassword(lcg, pw);
  CHECK(strlen(pw) == 12);
  CHECK(spaceiot::isValidApPassword(pw));
  for (size_t i = 0; i < strlen(pw); i++) CHECK(strchr(spaceiot::AP_PASSWORD_ALPHABET, pw[i]) != nullptr);

  // Two units (different RNG output) never share the password; no look-alike characters.
  char other[spaceiot::AP_PASSWORD_LENGTH + 1];
  spaceiot::makeApPassword(lcg, other);
  CHECK(strcmp(pw, other) != 0);
  for (const char* c = "0O1lI2Z5S6b8B"; *c; c++) CHECK(strchr(spaceiot::AP_PASSWORD_ALPHABET, *c) == nullptr);

  // Deterministic mapping: counter 0,1,2,... picks alphabet[0..11].
  seq = 0;
  spaceiot::makeApPassword(counter, pw);
  CHECK(strncmp(pw, spaceiot::AP_PASSWORD_ALPHABET, 12) == 0);

  // Rejection sampling: values in the biased tail are drawn again, not folded in.
  calls = 0;
  spaceiot::makeApPassword(highThenLow, pw);
  CHECK(calls == 3 + 12);
  CHECK(pw[0] == spaceiot::AP_PASSWORD_ALPHABET[7]);

  // WPA2 rules.
  CHECK(!spaceiot::isValidApPassword(nullptr));
  CHECK(!spaceiot::isValidApPassword("short7c"));
  CHECK(spaceiot::isValidApPassword("eightchr"));
  char longPw[65]; memset(longPw, 'a', 64); longPw[64] = '\0';
  CHECK(!spaceiot::isValidApPassword(longPw));
  longPw[63] = '\0';
  CHECK(spaceiot::isValidApPassword(longPw));
  CHECK(!spaceiot::isValidApPassword("tab\there!"));

  printf("%d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
