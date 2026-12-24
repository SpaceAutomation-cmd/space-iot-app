#pragma once
#include "WiFiClient.h"
class WiFiClientSecure : public WiFiClient {
 public:
  void setCACert(const char* ca) { ca_ = ca; }
  const char* ca_ = nullptr;
};
