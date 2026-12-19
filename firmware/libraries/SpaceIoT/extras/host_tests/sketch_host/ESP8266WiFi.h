// Host stand-in for the ESP8266 core's WiFi.macAddress().
#pragma once
struct HostWiFi {
  uint8_t* macAddress(uint8_t* m) { for (int i = 0; i < 6; ++i) m[i] = (uint8_t)(0xA0 + i); return m; }
};
static HostWiFi WiFi;
