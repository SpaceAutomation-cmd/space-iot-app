#pragma once
#include "Arduino.h"
class Preferences {
 public:
  bool begin(const char*, bool) { return true; }
  String getString(const char*, const String& d) { return stored_.length() ? stored_ : d; }
  size_t putString(const char*, const String& v) { stored_ = v; return v.length(); }
  void end() {}
  static String stored_;
};
