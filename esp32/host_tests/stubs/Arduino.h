// Minimal host stand-ins for the Arduino-ESP32 APIs spaceiot_secure_transport.h uses (syntax check only).
#pragma once
#include <stdint.h>
#include <string>
class String {
 public:
  String(const char* s = "") : s_(s ? s : "") {}
  const char* c_str() const { return s_.c_str(); }
  unsigned int length() const { return (unsigned int)s_.size(); }
 private:
  std::string s_;
};
