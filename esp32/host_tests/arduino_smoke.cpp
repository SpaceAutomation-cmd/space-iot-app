// Compiles the ARDUINO half of spaceiot_secure_transport.h against host stubs (stubs/) and checks
// that a generated setup-AP password is stored once and reused on the next boot.
#include <stdio.h>
#include <string.h>
#include "spaceiot_secure_transport.h"
String Preferences::stored_;

int main() {
  int failures = 0;
  spaceiot::NetClient client;
  spaceiot::secureClient(client);
#if SPACEIOT_MQTT_TLS
  if (client.ca_ != SPACEIOT_ROOT_CA) { printf("FAIL: CA not set\n"); failures++; }
#endif
  String first = spaceiot::setupApPassword();
  String second = spaceiot::setupApPassword();
  if (!spaceiot::isValidApPassword(first.c_str())) { printf("FAIL: invalid generated password\n"); failures++; }
#ifndef SPACEIOT_AP_PASSWORD
  if (strcmp(first.c_str(), second.c_str()) != 0) { printf("FAIL: password not persisted\n"); failures++; }
#endif
  if (strstr(SPACEIOT_ROOT_CA, "BEGIN CERTIFICATE") == nullptr) { printf("FAIL: no CA\n"); failures++; }
  printf("arduino smoke: %d failures\n", failures);
  return failures ? 1 : 0;
}
