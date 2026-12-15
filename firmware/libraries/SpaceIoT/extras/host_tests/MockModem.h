// Host-test doubles: a fake clock / pins and a scripted modem on the Stream interface.
// (Test code only — it may use the STL; the library itself does not.)
#pragma once

#include <stdlib.h>

#include <deque>
#include <string>
#include <vector>

#include "../../src/SpaceIoTPlatform.h"

/** rawLen values that take the byte count from the command (first / last number after '='). */
const size_t kRawFirst = (size_t)-1;
const size_t kRawLast = (size_t)-2;

/** One expected AT command and the modem's reply. */
struct Step {
  std::string expect;    // exact command (without \r); a trailing '*' matches a prefix
  std::string reply;     // bytes the modem sends back right away
  size_t rawLen;         // > 0: after the reply, the host writes this many raw bytes
  std::string afterRaw;  // reply sent once the raw bytes arrived
  Step(const std::string& e, const std::string& r, size_t n, const std::string& a) : expect(e), reply(r), rawLen(n), afterRaw(a) {}
};

class MockModem : public Stream {
 public:
  MockModem() : next(0), rawLeft_(0) {}
  std::vector<Step> script;
  size_t next;
  std::string tx;                  // everything the host wrote
  std::vector<std::string> cmds;   // commands, in order
  std::vector<std::string> raws;   // raw payloads, in order
  std::vector<std::string> errors; // script mismatches
  std::deque<char> rx;

  void push(const std::string& s) { rx.insert(rx.end(), s.begin(), s.end()); }
  Step& add(const std::string& expect, const std::string& reply) {
    script.push_back(Step(expect, reply, 0, ""));
    return script.back();
  }
  Step& addRaw(const std::string& expect, const std::string& reply, size_t rawLen, const std::string& afterRaw) {
    script.push_back(Step(expect, reply, rawLen, afterRaw));
    return script.back();
  }
  bool done() const { return next == script.size(); }

  int available() override { return (int)rx.size(); }
  int read() override {
    if (rx.empty()) return -1;
    char c = rx.front();
    rx.pop_front();
    return (unsigned char)c;
  }
  size_t write(uint8_t b) override {
    tx.push_back((char)b);
    if (rawLeft_ > 0) {
      raw_.push_back((char)b);
      if (--rawLeft_ == 0) {
        raws.push_back(raw_);
        raw_.clear();
        push(pendingAfterRaw_);
      }
      return 1;
    }
    if (b == '\r') {
      handle(line_);
      line_.clear();
    } else {
      line_.push_back((char)b);
    }
    return 1;
  }

 private:
  void handle(const std::string& cmd) {
    cmds.push_back(cmd);
    if (next >= script.size()) { errors.push_back("unexpected command: " + cmd); return; }
    const Step& s = script[next];
    const bool prefix = !s.expect.empty() && s.expect.back() == '*';
    const bool ok = prefix ? cmd.compare(0, s.expect.size() - 1, s.expect, 0, s.expect.size() - 1) == 0 : cmd == s.expect;
    if (!ok) { errors.push_back("expected [" + s.expect + "] got [" + cmd + "]"); return; }
    ++next;
    push(s.reply);
    if (s.rawLen) {
      rawLeft_ = s.rawLen == kRawFirst ? number(cmd, true) : s.rawLen == kRawLast ? number(cmd, false) : s.rawLen;
      pendingAfterRaw_ = s.afterRaw;
      if (!rawLeft_) push(pendingAfterRaw_);
    }
  }
  static size_t number(const std::string& cmd, bool first) {
    size_t eq = cmd.find('=');
    if (eq == std::string::npos) return 0;
    std::string args = cmd.substr(eq + 1);
    size_t pos = first ? 0 : args.rfind(',') + 1;
    return (size_t)strtoul(args.c_str() + pos, nullptr, 10);
  }
  std::string line_;
  std::string raw_;
  size_t rawLeft_;
  std::string pendingAfterRaw_;
};
