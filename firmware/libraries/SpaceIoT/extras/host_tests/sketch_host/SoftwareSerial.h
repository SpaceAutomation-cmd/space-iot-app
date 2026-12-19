// Host stand-in for Arduino SoftwareSerial (ATmega328P / ESP8266 sketches): HostPort from sketch_host.cpp.
#pragma once
class SoftwareSerial : public HostPort {
 public:
  SoftwareSerial(int rx, int tx) { (void)rx; (void)tx; }
  void begin(unsigned long baud) { baud_ = baud; }
};
