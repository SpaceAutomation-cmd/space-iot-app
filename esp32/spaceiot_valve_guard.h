// Valve safety of manifold_controller.ino (audit N-01, N-02, N-03). Plain C++: host tests are in
// esp32/host_tests/valve_guard_test.cpp. Keep it next to the sketch.
//
//  - ValveBank    state of the 4 valves; decides when a valve goes OFF by itself, and why
//  - OnGuard      lets only a fresh ON through (not old, retained, repeated or from before a restart)
//  - statusJson / ackJson   the messages, so that their largest size is known
//
// Nothing here locks: the sketch holds its valve lock around every ValveBank call. Times are millis()
// values compared by unsigned difference (safe across the 49-day wrap); OnGuard uses 64-bit uptime.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include "spaceiot_device_safety.h"

namespace spaceiot {

/** MAX_ON: longest ON without a break. Same as MAX_VALVE_DURATION_S in backend/src/utils/valveOnTime.ts. */
static const uint32_t MAX_VALVE_ON_S = 14400;
static const uint32_t MAX_VALVE_ON_MS = MAX_VALVE_ON_S * 1000;
/** An ON older than this is refused. Same as VALVE_COMMAND_TIMEOUT_MS in the backend. */
static const uint32_t ON_COMMAND_MAX_AGE_MS = 30000;
/** MQTT packet buffer; the default of 256 bytes is too small for the status message. */
static const uint16_t MQTT_BUFFER_BYTES = 1024;

/** Why a valve is OFF. Same names as OFF_REASONS in backend/src/services/valveCommands.ts. */
enum OffReason { OFF_RESTART, OFF_COMMAND, OFF_TIMER, OFF_MAX_ON, OFF_LINK_LOSS, OFF_ALARM };
inline const char* offReasonName(OffReason r) {
  static const char* const names[] = {"RESTART", "COMMAND", "TIMER", "MAX_ON", "LINK_LOSS", "ALARM"};
  return names[r];
}

struct ValveState {
  bool on;             // relay energised, also while FAULT is shown
  bool fault;          // shown as FAULT; the relay stays on and every timer keeps running
  uint32_t onSince;    // start of this ON period; a repeated ON does not move it
  uint32_t offDue;     // end of the requested duration
  uint32_t offAt;
  uint32_t cycles;
  OffReason offReason;
};
inline const char* statusName(const ValveState& v) { return !v.on ? "OFF" : (v.fault ? "FAULT" : "ON"); }

class ValveBank {
 public:
  typedef void (*Drive)(int index, bool on);   // sets one relay
  enum OnResult { ON_DONE, ON_MAX_REACHED };

  ValveBank(Drive drive, uint32_t linkLossMs) : drive_(drive), link_(linkLossMs) { memset(v_, 0, sizeof(v_)); }

  /** ON for `durationMs` from now (0 = no duration given), but never past MAX_ON after the first ON. */
  OnResult turnOn(int i, uint32_t durationMs, uint32_t now) {
    ValveState& v = v_[i];
    link_.update(true, now);   // a command arrived, so the link is up
    if (v.on && (uint32_t)(now - v.onSince) >= MAX_VALVE_ON_MS) return ON_MAX_REACHED;   // tick() ends it
    if (!v.on) { v.onSince = now; v.cycles++; }
    v.on = true;
    v.fault = false;
    v.offDue = now + (durationMs == 0 || durationMs > MAX_VALVE_ON_MS ? MAX_VALVE_ON_MS : durationMs);
    drive_(i, true);
    return ON_DONE;
  }

  /** Always drives the relay OFF. Returns true when the valve was ON; otherwise the earlier reason stays. */
  bool turnOff(int i, OffReason reason, uint32_t now) {
    ValveState& v = v_[i];
    drive_(i, false);
    if (!v.on) return false;
    v.on = false;
    v.fault = false;
    v.offAt = now;
    v.offReason = reason;
    return true;
  }

  void setFault(int i) { if (v_[i].on) v_[i].fault = true; }

  /** The MQTT connection was seen working. Ends the link-loss countdown, not the valve timers. */
  void linkSeen(uint32_t now) { link_.update(true, now); }

  /** Called every few ms by the valve task. Returns true when it switched a valve OFF. */
  bool tick(uint32_t now) {
    const bool linkLost = link_.update(false, now);   // counts from the last linkSeen()
    bool changed = false;
    for (int i = 0; i < 4; i++) {
      ValveState& v = v_[i];
      if (!v.on) {
        if ((uint32_t)(now - v.offAt) > OFF_AGE_CAP_MS) v.offAt = now - OFF_AGE_CAP_MS;   // never wraps
        continue;
      }
      if (valveOffDue(true, true, v.offDue, v.onSince, MAX_VALVE_ON_MS, now)) {
        changed |= turnOff(i, (uint32_t)(now - v.onSince) >= MAX_VALVE_ON_MS ? OFF_MAX_ON : OFF_TIMER, now);
      } else if (linkLost) {
        changed |= turnOff(i, OFF_LINK_LOSS, now);
      }
    }
    return changed;
  }

  bool anyOn() const { return v_[0].on || v_[1].on || v_[2].on || v_[3].on; }
  const ValveState& valve(int i) const { return v_[i]; }
  void copyTo(ValveState out[4]) const { memcpy(out, v_, sizeof(v_)); }

  static const uint32_t OFF_AGE_CAP_MS = 604800000;   // 7 days

 private:
  Drive drive_;
  OfflineFailsafe link_;
  ValveState v_[4];
};

/**
 * Decides whether an ON command is fresh. PubSubClient does not say whether a message was retained,
 * so the server's own time stamp decides: the ON must be newer than the last command for that valve,
 * sent after this connection was made (and so after the last restart), and at most 30 s old.
 * The clock comes from the backend (`serverTime` of GET /api/manifolds/device-config). Without it no
 * ON is accepted. OFF commands are never checked.
 */
class OnGuard {
 public:
  enum Verdict { FRESH, REPEATED, NO_CLOCK, NO_TIMESTAMP, SUPERSEDED, BEFORE_CONNECT, TOO_OLD, IN_FUTURE };

  OnGuard() { for (int i = 0; i < 4; i++) last_[i] = 0; }

  /** `serverMs` was read by the server between the uptimes `asked` and `answered`. */
  bool setClock(uint64_t serverMs, uint64_t asked, uint64_t answered) {
    if (serverMs < 1700000000000ULL || answered < asked || answered - asked > 15000) return false;
    // Counted from `asked`, the clock is never behind the server, so an old ON never looks younger.
    offset_ = serverMs - asked;
    synced_ = true;
    return true;
  }
  bool synced() const { return synced_; }

  /** A new MQTT connection was made: whatever was sent before it is old. */
  void connected(uint64_t uptime) { connectedAt_ = uptime; }

  /** Call for every ON. */
  Verdict checkOn(int i, uint64_t sentMs, uint64_t uptime) {
    const Verdict v = judge(i, sentMs, uptime);
    seen(i, sentMs, uptime);
    return v;
  }
  /** Call for every OFF, so that an ON sent before it can no longer act. */
  void noteOff(int i, uint64_t sentMs, uint64_t uptime) { seen(i, sentMs, uptime); }

  static const char* message(Verdict v) {
    switch (v) {
      case NO_CLOCK:       return "ON refused: board has no server time yet, try again";
      case NO_TIMESTAMP:   return "ON refused: command has no time stamp";
      case SUPERSEDED:     return "ON refused: a newer command was received";
      case BEFORE_CONNECT: return "ON refused: sent before the board connected";
      case TOO_OLD:        return "ON refused: command is too old";
      case IN_FUTURE:      return "ON refused: command time is ahead of server time";
      default:             return "";
    }
  }

 private:
  static const uint64_t AHEAD_MS = 5000;
  bool ahead(uint64_t ms, uint64_t uptime) const { return synced_ && ms > uptime + offset_ + AHEAD_MS; }
  uint64_t lastOf(int i, uint64_t uptime) const { return ahead(last_[i], uptime) ? 0 : last_[i]; }

  Verdict judge(int i, uint64_t sentMs, uint64_t uptime) const {
    if (sentMs == 0) return NO_TIMESTAMP;
    const uint64_t last = lastOf(i, uptime);
    if (sentMs == last) return REPEATED;
    if (sentMs < last) return SUPERSEDED;
    if (!synced_) return NO_CLOCK;
    if (ahead(sentMs, uptime)) return IN_FUTURE;
    if (sentMs < connectedAt_ + offset_) return BEFORE_CONNECT;
    if (sentMs + ON_COMMAND_MAX_AGE_MS < uptime + offset_) return TOO_OLD;
    return FRESH;
  }
  void seen(int i, uint64_t sentMs, uint64_t uptime) {
    if (ahead(sentMs, uptime)) return;   // a wrong time stamp must not block later commands
    const uint64_t last = lastOf(i, uptime);
    last_[i] = sentMs > last ? sentMs : last;
  }

  uint64_t last_[4];
  uint64_t offset_ = 0;        // server time minus uptime
  uint64_t connectedAt_ = 0;
  bool synced_ = false;
};

/** Writes JSON into a fixed buffer. length() is 0 when it did not fit. */
class JsonOut {
 public:
  JsonOut(char* out, size_t cap) : out_(out), cap_(cap) { if (cap_) out_[0] = '\0'; }
  JsonOut& raw(const char* s) { while (*s) put(*s++); return *this; }
  JsonOut& text(const char* s) {
    put('"');
    for (; *s; s++) {
      if (*s == '"' || *s == '\\') put('\\');
      put((unsigned char)*s < 0x20 ? ' ' : *s);
    }
    put('"');
    return *this;
  }
  JsonOut& number(uint32_t n) {
    char digits[11];
    int k = 10;
    digits[10] = '\0';
    do { digits[--k] = (char)('0' + n % 10); n /= 10; } while (n);
    return raw(digits + k);
  }
  size_t length() const { return full_ ? 0 : len_; }

 private:
  void put(char c) {
    if (len_ + 1 >= cap_) { full_ = true; return; }
    out_[len_++] = c;
    out_[len_] = '\0';
  }
  char* out_;
  size_t cap_, len_ = 0;
  bool full_ = false;
};

/** The parts of the status message that only the main loop uses. */
struct ValveInfo { int pin; bool autoMode; bool alarmActive; uint32_t timerSec; };

/** manifolds/{code}/status. An OFF valve also carries offReason and offAgoSec. Returns the length, 0 = too long. */
inline size_t statusJson(char* out, size_t cap, const char* manifoldId, const char* deviceId,
                         const ValveState v[4], const ValveInfo info[4], uint32_t now) {
  JsonOut j(out, cap);
  j.raw("{\"manifoldId\":").text(manifoldId).raw(",\"deviceId\":").text(deviceId).raw(",\"timestamp\":").number(now).raw(",\"valves\":[");
  for (int i = 0; i < 4; i++) {
    j.raw(i ? ",{" : "{").raw("\"valveNumber\":").number((uint32_t)i + 1).raw(",\"status\":").text(statusName(v[i]));
    j.raw(",\"cycleCount\":").number(v[i].cycles).raw(",\"pin\":").number((uint32_t)info[i].pin);
    j.raw(",\"mode\":").text(info[i].autoMode ? "AUTO" : "MANUAL").raw(",\"alarmActive\":").raw(info[i].alarmActive ? "true" : "false");
    j.raw(",\"timerSec\":").number(info[i].timerSec);
    if (!v[i].on) j.raw(",\"offReason\":").text(offReasonName(v[i].offReason)).raw(",\"offAgoSec\":").number((uint32_t)(now - v[i].offAt) / 1000);
    j.raw("}");
  }
  j.raw("]}");
  return j.length();
}

/** manifolds/{code}/ack. Returns the length, 0 = too long. */
inline size_t ackJson(char* out, size_t cap, const char* commandId, const char* manifoldId, const char* deviceId,
                      int valveNumber, const char* action, bool success, const char* message, uint32_t now) {
  JsonOut j(out, cap);
  j.raw("{\"commandId\":").text(commandId).raw(",\"manifoldId\":").text(manifoldId).raw(",\"deviceId\":").text(deviceId);
  j.raw(",\"valveNumber\":").number((uint32_t)(valveNumber < 0 ? 0 : valveNumber)).raw(",\"action\":").text(action);
  j.raw(",\"success\":").raw(success ? "true" : "false").raw(",\"message\":").text(message).raw(",\"timestamp\":").number(now).raw("}");
  return j.length();
}

/** True when PubSubClient can send this message (its buffer also holds the topic and up to 7 header bytes). */
inline bool fitsMqttBuffer(size_t topicLength, size_t payloadLength) { return topicLength + payloadLength + 7 <= MQTT_BUFFER_BYTES; }

}  // namespace spaceiot
