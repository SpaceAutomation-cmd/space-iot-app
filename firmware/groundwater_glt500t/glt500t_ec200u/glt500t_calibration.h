// GLT500T submersible level sensor: field calibration, BGL and sensor-fault rules for ESP32 (Arduino core).
//
// Header-only, ready to include in the groundwater controller sketch. It does NOT read the ADC, touch
// any pin, relay or other sensor channel: the sketch passes in the probe voltage it already measures.
//
// Same rules as the SCADA dashboard and the API (keep all three identical):
//   backend/src/services/glt500tCalibration.ts          (canonical)
//   frontend/public/ground-monitoring/glt500t-calibration.js
// backend/src/__tests__/groundCalibration.test.ts compares every GLT500T_* constant below with them.
//
//   sensor_depth_m    = wire_length_m - casing_height_m
//   water_depth_m     = max(0, ((level_voltage_v - air_zero_v) / 2.0) * 60)
//   water_level_bgl_m = (wire_length_m - casing_height_m) - water_depth_m + correction_m
//
// A level voltage outside 0.35-2.6 V (sensor unplugged, floating ADC pin) is under_range / over_range:
// no level is computed from it.
//
// NVS (Preferences namespace "glt500t"): air_zero_v, wire_length_m, casing_height_m, correction_m,
// air_cal (1 = air zero captured in the field). Factory constants live in flash and are never written.
//
// Commands on {prefix}/{siteId}/calibration/cmd (glt500t::applyCommand):
//   AIR_CAL            capture the current (averaged) level voltage as air_zero_v
//   AIR_CAL=<V>        store this air zero (sent by SCADA with the voltage it saved, so both agree)
//   WIRE=<m>  CASING=<m>  CORRECTION=<+/-m>
//   {"air_zero_v":0.81,"wire_length_m":52,"casing_height_m":0.6,"correction_m":-0.2}   (any subset, atomic)
#pragma once

#include <Arduino.h>
#include <Preferences.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace glt500t {

// ---- Sensor specification and limits (flash, immutable) ------------------------------------------
static constexpr const char* GLT500T_SENSOR_MODEL = "GLT500T";
static constexpr float GLT500T_SENSOR_RANGE_M = 60.0f;
static constexpr float GLT500T_FACTORY_ZERO_V = 0.5f;
static constexpr float GLT500T_SPAN_V = 2.0f;
static constexpr float GLT500T_LEVEL_MIN_VALID_V = 0.35f;
static constexpr float GLT500T_LEVEL_MAX_VALID_V = 2.6f;
static constexpr float GLT500T_AIR_ZERO_MIN_V = 0.35f;
static constexpr float GLT500T_AIR_ZERO_MAX_V = 1.5f;
static constexpr float GLT500T_DEFAULT_WIRE_LENGTH_M = 50.0f;
static constexpr float GLT500T_MIN_WIRE_LENGTH_M = 0.1f;
static constexpr float GLT500T_MAX_WIRE_LENGTH_M = 1000.0f;
static constexpr float GLT500T_DEFAULT_CASING_HEIGHT_M = 0.0f;
static constexpr float GLT500T_MAX_CASING_HEIGHT_M = 20.0f;
static constexpr float GLT500T_DEFAULT_CORRECTION_M = 0.0f;
static constexpr float GLT500T_MAX_ABS_CORRECTION_M = 60.0f;

enum LevelStatus : uint8_t { LEVEL_OK = 0, LEVEL_UNDER_RANGE = 1, LEVEL_OVER_RANGE = 2, LEVEL_NO_DATA = 3 };

inline const char* levelStatusName(LevelStatus s) {
  switch (s) {
    case LEVEL_OK: return "ok";
    case LEVEL_UNDER_RANGE: return "under_range";
    case LEVEL_OVER_RANGE: return "over_range";
    default: return "no_data";
  }
}

struct Calibration {
  float airZeroV = GLT500T_FACTORY_ZERO_V;
  float wireLengthM = GLT500T_DEFAULT_WIRE_LENGTH_M;
  float casingHeightM = GLT500T_DEFAULT_CASING_HEIGHT_M;
  float correctionM = GLT500T_DEFAULT_CORRECTION_M;
  bool airCalibrated = false;   // air zero captured in the field (else factory 0.500 V)
};

struct Reading {
  bool valid = false;
  LevelStatus status = LEVEL_NO_DATA;
  float waterDepthM = NAN;
  float sensorDepthM = NAN;
  float bglM = NAN;           // negative = water above ground level (not clamped)
};

inline bool isNum(float v) { return !isnan(v) && !isinf(v); }
inline float round3(float v) { return roundf(v * 1000.0f) / 1000.0f; }

inline LevelStatus levelStatusFromVoltage(float v) {
  if (!isNum(v)) return LEVEL_NO_DATA;
  if (v < GLT500T_LEVEL_MIN_VALID_V) return LEVEL_UNDER_RANGE;
  if (v > GLT500T_LEVEL_MAX_VALID_V) return LEVEL_OVER_RANGE;
  return LEVEL_OK;
}

inline float sensorDepthBelowGround(const Calibration& c) { return c.wireLengthM - c.casingHeightM; }

inline float waterDepthFromVoltage(float v, float airZeroV) {
  float d = ((v - airZeroV) / GLT500T_SPAN_V) * GLT500T_SENSOR_RANGE_M;
  return d > 0 ? d : 0;
}

inline float waterLevelBgl(const Calibration& c, float waterDepthM) {
  return (c.wireLengthM - c.casingHeightM) - waterDepthM + c.correctionM;
}

// One level voltage -> status, water depth and BGL. A fault never yields a level.
inline Reading evaluate(float v, const Calibration& c) {
  Reading r;
  r.sensorDepthM = sensorDepthBelowGround(c);
  r.status = levelStatusFromVoltage(v);
  if (r.status != LEVEL_OK) return r;
  r.waterDepthM = waterDepthFromVoltage(v, c.airZeroV);
  r.bglM = waterLevelBgl(c, r.waterDepthM);
  r.valid = true;
  return r;
}

// ---- Validation (same limits as the API's validateSiteDimensions / validateAirCalibration) ----------
inline bool validAirZero(float v) { return isNum(v) && v >= GLT500T_AIR_ZERO_MIN_V && v <= GLT500T_AIR_ZERO_MAX_V; }
inline bool validWire(float v) { return isNum(v) && v >= GLT500T_MIN_WIRE_LENGTH_M && v <= GLT500T_MAX_WIRE_LENGTH_M; }
inline bool validCasing(float v) { return isNum(v) && v >= 0 && v <= GLT500T_MAX_CASING_HEIGHT_M; }
inline bool validCorrection(float v) { return isNum(v) && fabsf(v) <= GLT500T_MAX_ABS_CORRECTION_M; }

inline bool validate(const Calibration& c) {
  return validAirZero(c.airZeroV) && validWire(c.wireLengthM) && validCasing(c.casingHeightM) &&
         validCorrection(c.correctionM) && c.wireLengthM - c.casingHeightM > 0;
}

// ---- Rolling average of the live voltage (AIR_CAL without a value) --------------------------------
class RollingWindow {
 public:
  static constexpr uint8_t CAPACITY = 16;
  void add(float v) {
    if (!isNum(v)) return;
    v_[head_] = v;
    head_ = (head_ + 1) % CAPACITY;
    if (count_ < CAPACITY) count_++;
  }
  void clear() { count_ = 0; head_ = 0; }
  uint8_t count() const { return count_; }
  float mean() const {
    if (!count_) return NAN;
    double s = 0;
    for (uint8_t i = 0; i < count_; i++) s += v_[i];
    return (float)(s / count_);
  }
 private:
  float v_[CAPACITY] = {};
  uint8_t head_ = 0, count_ = 0;
};

// ---- NVS (Preferences) ----------------------------------------------------------------------------
static constexpr const char* NVS_NAMESPACE = "glt500t";

// Loads the stored calibration; keeps factory defaults (and returns false) if none or invalid.
inline bool load(Calibration& out) {
  Preferences p;
  Calibration c;
  if (!p.begin(NVS_NAMESPACE, true)) { out = c; return false; }
  bool present = p.isKey("wire_length_m");
  if (present) {
    c.airZeroV = p.getFloat("air_zero_v", GLT500T_FACTORY_ZERO_V);
    c.wireLengthM = p.getFloat("wire_length_m", GLT500T_DEFAULT_WIRE_LENGTH_M);
    c.casingHeightM = p.getFloat("casing_height_m", GLT500T_DEFAULT_CASING_HEIGHT_M);
    c.correctionM = p.getFloat("correction_m", GLT500T_DEFAULT_CORRECTION_M);
    c.airCalibrated = p.getBool("air_cal", false);
  }
  p.end();
  if (!present || !validate(c)) { out = Calibration(); return false; }
  out = c;
  return true;
}

// Stores a calibration that passes validate(); returns false (nothing written) otherwise.
inline bool save(const Calibration& c) {
  if (!validate(c)) return false;
  Preferences p;
  if (!p.begin(NVS_NAMESPACE, false)) return false;
  bool ok = p.putFloat("air_zero_v", c.airZeroV) == sizeof(float);
  ok = ok && p.putFloat("wire_length_m", c.wireLengthM) == sizeof(float);
  ok = ok && p.putFloat("casing_height_m", c.casingHeightM) == sizeof(float);
  ok = ok && p.putFloat("correction_m", c.correctionM) == sizeof(float);
  ok = ok && p.putBool("air_cal", c.airCalibrated) > 0;
  p.end();
  return ok;
}

// ---- Command parsing ----------------------------------------------------------------------------------
// Strict "[+-]<digits>[.<digits>]": no exponent, no junk, at most 16 characters.
inline bool parseNumber(const char* s, float& out) {
  if (!s || !*s || strlen(s) > 16) return false;
  const char* p = s;
  if (*p == '-' || *p == '+') p++;
  bool dot = false, digit = false;
  for (; *p; ++p) {
    if (*p >= '0' && *p <= '9') digit = true;
    else if (*p == '.' && !dot) dot = true;
    else return false;
  }
  if (!digit) return false;
  out = strtof(s, nullptr);
  return isNum(out);
}

// Finds "key": in a flat JSON object; returns a pointer to the value or nullptr.
inline const char* jsonValue(const char* json, const char* key) {
  char pat[24];
  snprintf(pat, sizeof pat, "\"%s\"", key);
  const char* p = strstr(json, pat);
  if (!p) return nullptr;
  p += strlen(pat);
  while (*p == ' ' || *p == '\t') p++;
  if (*p != ':') return nullptr;
  p++;
  while (*p == ' ' || *p == '\t') p++;
  return p;
}

// Reads a JSON number for `key`. Returns 0 = key absent, 1 = read, -1 = present but not a number.
inline int jsonFloat(const char* json, const char* key, float& out) {
  const char* p = jsonValue(json, key);
  if (!p) return 0;
  char* end = nullptr;
  double v = strtod(p, &end);
  if (end == p || !isfinite(v)) return -1;
  out = (float)v;
  return 1;
}

struct CommandResult {
  bool handled = false;       // a calibration command (else ignore the message)
  bool ok = false;            // applied and stored in NVS
  char key[16] = "";          // ACK key: AIR_CAL, WIRE, CASING, CORRECTION or CAL (JSON)
  float value = NAN;          // the stored value (single commands)
  const char* reason = "";
};

inline CommandResult fail(CommandResult r, const char* reason) { r.ok = false; r.reason = reason; return r; }

// Applies one command to `cal` and stores it. `liveV` / `liveStatus`: the sketch's averaged level
// voltage and its status (used by a bare AIR_CAL). `cal` changes only when the result is ok.
inline CommandResult applyCommand(const char* msg, Calibration& cal, float liveV, LevelStatus liveStatus) {
  CommandResult r;
  if (!msg) return r;
  while (*msg == ' ') msg++;
  Calibration next = cal;

  if (*msg == '{') {                                      // combined JSON
    r.handled = true;
    strncpy(r.key, "CAL", sizeof r.key);
    float v;
    int n = 0, k;
    if ((k = jsonFloat(msg, "air_zero_v", v)) < 0 || (k > 0 && !validAirZero(v))) return fail(r, "air_zero_v out of range 0.35-1.5");
    if (k > 0) { next.airZeroV = round3(v); next.airCalibrated = true; n++; }
    if ((k = jsonFloat(msg, "wire_length_m", v)) < 0 || (k > 0 && !validWire(v))) return fail(r, "wire_length_m out of range 0.1-1000");
    if (k > 0) { next.wireLengthM = round3(v); n++; }
    if ((k = jsonFloat(msg, "casing_height_m", v)) < 0 || (k > 0 && !validCasing(v))) return fail(r, "casing_height_m out of range 0-20");
    if (k > 0) { next.casingHeightM = round3(v); n++; }
    if ((k = jsonFloat(msg, "correction_m", v)) < 0 || (k > 0 && !validCorrection(v))) return fail(r, "correction_m out of range -60-60");
    if (k > 0) { next.correctionM = round3(v); n++; }
    if (!n) return fail(r, "no calibration keys");
    if (!validate(next)) return fail(r, "casing must be below wire length");
    if (!save(next)) return fail(r, "nvs write failed");
    cal = next;
    r.ok = true;
    return r;
  }

  const char* eq = strchr(msg, '=');
  size_t klen = eq ? (size_t)(eq - msg) : strlen(msg);
  if (klen == 0 || klen >= sizeof r.key) return r;
  for (size_t i = 0; i < klen; i++) r.key[i] = (char)toupper((unsigned char)msg[i]);
  r.key[klen] = 0;
  float v = NAN;

  if (strcmp(r.key, "AIR_CAL") == 0) {
    r.handled = true;
    if (eq) {
      if (!parseNumber(eq + 1, v)) return fail(r, "not a number");
      if (levelStatusFromVoltage(v) != LEVEL_OK || !validAirZero(v)) return fail(r, "air zero out of range 0.35-1.5");
    } else {
      if (liveStatus != LEVEL_OK) return fail(r, "sensor fault: connect sensor in open air");
      v = liveV;
      if (!validAirZero(v)) return fail(r, "air zero out of range 0.35-1.5");
    }
    v = round3(v);
    next.airZeroV = v;
    next.airCalibrated = true;
  } else if (strcmp(r.key, "WIRE") == 0 || strcmp(r.key, "CASING") == 0 || strcmp(r.key, "CORRECTION") == 0) {
    r.handled = true;
    if (!eq || !parseNumber(eq + 1, v)) return fail(r, "not a number");
    v = round3(v);
    if (r.key[0] == 'W') { if (!validWire(v)) return fail(r, "out of range 0.1-1000"); next.wireLengthM = v; }
    else if (r.key[1] == 'A') { if (!validCasing(v)) return fail(r, "out of range 0-20"); next.casingHeightM = v; }
    else { if (!validCorrection(v)) return fail(r, "out of range -60-60"); next.correctionM = v; }
  } else {
    return r;                                             // not a calibration command
  }
  if (!validate(next)) return fail(r, "casing must be below wire length");
  if (!save(next)) return fail(r, "nvs write failed");
  cal = next;
  r.ok = true;
  r.value = v;
  return r;
}

}  // namespace glt500t
