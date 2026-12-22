// GLT500T submersible level sensor: field calibration, BGL, field status and the 30-second Air
// Calibration for ESP32 (Arduino core).
//
// Header-only, ready to include in the groundwater controller sketches. It does NOT read the ADC,
// touch any pin, relay or other sensor channel: the sketch passes in the probe voltage it measures.
//
// Same rules as the SCADA dashboard and the API (keep all three identical):
//   backend/src/services/glt500tCalibration.ts          (canonical)
//   frontend/public/ground-monitoring/glt500t-calibration.js
// backend/src/__tests__/groundCalibration.test.ts compares every GLT500T_* constant below with them.
//
//   head_m (depth_m)  = ((level_voltage_v - air_zero_v) / 2.0) * 60 * (1000 / water_density_kg_m3)
//   dtw_m             = wire_length_m - head_m
//   bgl_raw_m         = dtw_m - casing_height_m
//   water_level_bgl_m = bgl_raw_m + correction_m
//
// The head is not clamped. A level voltage outside 0.35-2.6 V (sensor unplugged, floating ADC pin)
// is under_range / over_range, and an ADC that does not answer is adc_error: no level from either.
//
// NVS (Preferences namespace "glt500t", key names unchanged since v2.0 so a firmware update keeps
// the stored calibration): air_zero_v, wire_length_m, casing_height_m, correction_m, dens (water
// density), air_cal (1 = air zero captured in the field) = the PRIMARY record, sealed by cal_crc
// (CRC-32). cal_bak = BACKUP copy (one blob, CRC-32), written BEFORE the primary keys. Brownout-safe:
// a power cut part-way through a save leaves either the old primary (valid CRC) or a valid backup.
// load() never wipes a stored value: a record without cal_crc (older firmware) or with missing keys
// is read field by field, each missing / invalid field defaulted on its own; a corrupt primary is
// restored from the backup. Factory defaults are written only when NVS holds no calibration at all.
// Factory constants live in flash and are never written.
//
// Commands on {prefix}/{siteId}/calibration/cmd (glt500t::applyCommand):
//   AIR_CAL            capture the current (averaged) level voltage as air_zero_v
//   AIR_CAL=START      30-second routine (glt500t::AirCalRoutine, run by the sketch: result.startAirCal)
//   AIR_CAL=<V>        store this air zero (SCADA sends the voltage it saved; Reset to Factory sends 0.500)
//   WIRE=<m>  CASING=<m>  CORRECTION=<+/-m>  DENSITY=<kg/m3>
//   {"air_zero_v":0.81,"wire_length_m":52,"casing_height_m":0.6,"correction_m":-0.2,"water_density_kg_m3":1000}
//                      (any subset, atomic)
#pragma once

#include <Arduino.h>
#include <Preferences.h>
#include <math.h>
#include <stddef.h>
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
static constexpr float GLT500T_DEFAULT_WATER_DENSITY_KG_M3 = 1000.0f;
static constexpr float GLT500T_MIN_WATER_DENSITY_KG_M3 = 900.0f;
static constexpr float GLT500T_MAX_WATER_DENSITY_KG_M3 = 1300.0f;
// 30-second Air Calibration (AIR_CAL=START)
static constexpr uint32_t GLT500T_AIR_CAL_DURATION_S = 30;
static constexpr uint32_t GLT500T_AIR_CAL_SETTLE_S = 2;
static constexpr uint32_t GLT500T_AIR_CAL_MIN_SAMPLES = 150;
static constexpr uint32_t GLT500T_AIR_CAL_MIN_TELEMETRY_SAMPLES = 5;   // dashboard fallback only
static constexpr float GLT500T_AIR_WINDOW_MIN_V = 0.7f;
static constexpr float GLT500T_AIR_WINDOW_MAX_V = 0.88f;
static constexpr float GLT500T_AIR_CAL_MAX_SPREAD_V = 0.003f;
// Field status thresholds (m) and the dip-meter match limit (dashboard / API)
static constexpr float GLT500T_BELOW_AIR_ZERO_TOLERANCE_M = 0.15f;
static constexpr float GLT500T_NOT_SUBMERGED_HEAD_M = 0.02f;
static constexpr float GLT500T_CABLE_EXCEEDED_TOLERANCE_M = 0.05f;
static constexpr float GLT500T_DIP_MATCH_MAX_CORRECTION_M = 2.0f;

enum LevelStatus : uint8_t { LEVEL_OK = 0, LEVEL_UNDER_RANGE = 1, LEVEL_OVER_RANGE = 2, LEVEL_NO_DATA = 3 };

inline const char* levelStatusName(LevelStatus s) {
  switch (s) {
    case LEVEL_OK: return "ok";
    case LEVEL_UNDER_RANGE: return "under_range";
    case LEVEL_OVER_RANGE: return "over_range";
    default: return "no_data";
  }
}

// Field status of one reading (the banner on the dashboard's Live Data card); first match wins.
enum FieldStatus : uint8_t {
  FIELD_ADC_ERROR = 0, FIELD_OUT_OF_RANGE, FIELD_BELOW_AIR_ZERO, FIELD_CHECK_CABLE_LENGTH,
  FIELD_NOT_SUBMERGED, FIELD_AIR_CAL_REQUIRED, FIELD_OK, FIELD_NO_DATA
};

inline const char* fieldStatusName(FieldStatus s) {
  switch (s) {
    case FIELD_ADC_ERROR: return "adc_error";
    case FIELD_OUT_OF_RANGE: return "out_of_range";
    case FIELD_BELOW_AIR_ZERO: return "below_air_zero";
    case FIELD_CHECK_CABLE_LENGTH: return "check_cable_length";
    case FIELD_NOT_SUBMERGED: return "not_submerged";
    case FIELD_AIR_CAL_REQUIRED: return "air_cal_required";
    case FIELD_OK: return "ok";
    default: return "no_data";
  }
}

// adc_error, out_of_range and below_air_zero hide the water level.
inline bool fieldStatusShowsLevel(FieldStatus s) {
  return s == FIELD_CHECK_CABLE_LENGTH || s == FIELD_NOT_SUBMERGED || s == FIELD_AIR_CAL_REQUIRED || s == FIELD_OK;
}

struct Calibration {
  float airZeroV = GLT500T_FACTORY_ZERO_V;
  float wireLengthM = GLT500T_DEFAULT_WIRE_LENGTH_M;
  float casingHeightM = GLT500T_DEFAULT_CASING_HEIGHT_M;
  float correctionM = GLT500T_DEFAULT_CORRECTION_M;
  float waterDensityKgM3 = GLT500T_DEFAULT_WATER_DENSITY_KG_M3;
  bool airCalibrated = false;   // air zero captured in the field (else factory 0.500 V)
};

struct Reading {
  bool valid = false;           // a water level may be shown (fieldStatusShowsLevel)
  LevelStatus status = LEVEL_NO_DATA;
  FieldStatus fieldStatus = FIELD_NO_DATA;
  float waterDepthM = NAN;      // head: water above the probe (not clamped)
  float dtwM = NAN;             // depth to water from the casing top
  float bglRawM = NAN;          // dtw - casing
  float sensorDepthM = NAN;
  float bglM = NAN;             // bgl_raw + correction; negative = water above ground level
};

inline bool isNum(float v) { return !isnan(v) && !isinf(v); }
inline float roundTo(float v, float f) { return roundf(v * f) / f; }
inline float round1(float v) { return roundTo(v, 10.0f); }
inline float round3(float v) { return roundTo(v, 1000.0f); }
inline float round4(float v) { return roundTo(v, 10000.0f); }

inline LevelStatus levelStatusFromVoltage(float v) {
  if (!isNum(v)) return LEVEL_NO_DATA;
  if (v < GLT500T_LEVEL_MIN_VALID_V) return LEVEL_UNDER_RANGE;
  if (v > GLT500T_LEVEL_MAX_VALID_V) return LEVEL_OVER_RANGE;
  return LEVEL_OK;
}

inline float sensorDepthBelowGround(const Calibration& c) { return c.wireLengthM - c.casingHeightM; }

// Head (m): not clamped, negative = the signal is below the air zero.
inline float waterDepthFromVoltage(float v, float airZeroV, float densityKgM3 = GLT500T_DEFAULT_WATER_DENSITY_KG_M3) {
  return ((v - airZeroV) / GLT500T_SPAN_V) * GLT500T_SENSOR_RANGE_M * (GLT500T_DEFAULT_WATER_DENSITY_KG_M3 / densityKgM3);
}

inline float waterLevelBgl(const Calibration& c, float waterDepthM) {
  return (c.wireLengthM - waterDepthM) - c.casingHeightM + c.correctionM;
}

inline FieldStatus fieldStatusOf(float v, bool adcError, float headM, float dtwM, bool airCalibrated) {
  if (adcError) return FIELD_ADC_ERROR;
  LevelStatus s = levelStatusFromVoltage(v);
  if (s == LEVEL_NO_DATA) return FIELD_NO_DATA;
  if (s != LEVEL_OK) return FIELD_OUT_OF_RANGE;
  if (headM < -GLT500T_BELOW_AIR_ZERO_TOLERANCE_M) return FIELD_BELOW_AIR_ZERO;
  if (dtwM < -GLT500T_CABLE_EXCEEDED_TOLERANCE_M) return FIELD_CHECK_CABLE_LENGTH;
  if (headM < GLT500T_NOT_SUBMERGED_HEAD_M) return FIELD_NOT_SUBMERGED;
  if (!airCalibrated) return FIELD_AIR_CAL_REQUIRED;
  return FIELD_OK;
}

// One level voltage -> head, DTW, BGL and the field status. A hiding status never yields a level.
inline Reading evaluate(float v, const Calibration& c, bool adcError = false) {
  Reading r;
  r.sensorDepthM = sensorDepthBelowGround(c);
  r.status = levelStatusFromVoltage(v);
  if (!adcError && r.status == LEVEL_OK) {
    r.waterDepthM = waterDepthFromVoltage(v, c.airZeroV, c.waterDensityKgM3);
    r.dtwM = c.wireLengthM - r.waterDepthM;
    r.bglRawM = r.dtwM - c.casingHeightM;
  }
  r.fieldStatus = fieldStatusOf(v, adcError, r.waterDepthM, r.dtwM, c.airCalibrated);
  if (fieldStatusShowsLevel(r.fieldStatus)) {
    r.bglM = waterLevelBgl(c, r.waterDepthM);
    r.valid = true;
  }
  return r;
}

// ---- Validation (same limits as the API's validateSiteDimensions / validateAirCalibration) ----------
inline bool validAirZero(float v) { return isNum(v) && v >= GLT500T_AIR_ZERO_MIN_V && v <= GLT500T_AIR_ZERO_MAX_V; }
inline bool validWire(float v) { return isNum(v) && v >= GLT500T_MIN_WIRE_LENGTH_M && v <= GLT500T_MAX_WIRE_LENGTH_M; }
inline bool validCasing(float v) { return isNum(v) && v >= 0 && v <= GLT500T_MAX_CASING_HEIGHT_M; }
inline bool validCorrection(float v) { return isNum(v) && fabsf(v) <= GLT500T_MAX_ABS_CORRECTION_M; }
inline bool validDensity(float v) { return isNum(v) && v >= GLT500T_MIN_WATER_DENSITY_KG_M3 && v <= GLT500T_MAX_WATER_DENSITY_KG_M3; }

inline bool validate(const Calibration& c) {
  return validAirZero(c.airZeroV) && validWire(c.wireLengthM) && validCasing(c.casingHeightM) &&
         validCorrection(c.correctionM) && validDensity(c.waterDensityKgM3) && c.wireLengthM - c.casingHeightM > 0;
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

// ---- 64-sample ring: trimmed mean (drop the lowest and highest 1/8) and noise (standard deviation) --
class SampleRing {
 public:
  static constexpr uint8_t CAPACITY = 64;
  void add(float v) {
    if (!isNum(v)) return;
    v_[head_] = v;
    head_ = (uint8_t)((head_ + 1) % CAPACITY);
    if (count_ < CAPACITY) count_++;
  }
  void clear() { count_ = 0; head_ = 0; }
  uint8_t count() const { return count_; }
  float trimmedMean() const {
    if (!count_) return NAN;
    float s[CAPACITY];
    memcpy(s, v_, sizeof(float) * count_);
    for (uint8_t i = 1; i < count_; i++) {                 // insertion sort: at most 64 values
      float x = s[i];
      int j = i - 1;
      while (j >= 0 && s[j] > x) { s[j + 1] = s[j]; j--; }
      s[j + 1] = x;
    }
    uint8_t cut = count_ / 8;
    double sum = 0;
    for (uint8_t i = cut; i < count_ - cut; i++) sum += s[i];
    return (float)(sum / (count_ - 2 * cut));
  }
  // Population standard deviation of the samples in the ring (volts).
  float stddev() const {
    if (count_ < 2) return NAN;
    double m = 0;
    for (uint8_t i = 0; i < count_; i++) m += v_[i];
    m /= count_;
    double q = 0;
    for (uint8_t i = 0; i < count_; i++) q += (v_[i] - m) * (v_[i] - m);
    return (float)sqrt(q / count_);
  }
 private:
  float v_[CAPACITY] = {};
  uint8_t head_ = 0, count_ = 0;
};

// ---- 30-second Air Calibration (AIR_CAL=START) ------------------------------------------------------
// The sketch calls start(), then feed() with every ADC sample (NAN or a fault status = sensor fault)
// and poll() until it returns true. The first AIR_CAL_SETTLE_S are ignored; the rest are averaged.
// Spread = highest - lowest 1-second average. Checks in order: sensor_fault, insufficient_samples,
// out_of_air_window (average outside 0.70-0.88 V), not_steady (spread above 3 mV).
class AirCalRoutine {
 public:
  struct Result { bool ok = false; const char* reason = ""; float averageV = NAN; float spreadV = NAN; uint32_t samples = 0; };

  void start(uint32_t nowMs) {
    running_ = true; fault_ = false; startMs_ = nowMs;
    sum_ = 0; n_ = 0; secSum_ = 0; secN_ = 0; secIndex_ = 0; secMin_ = INFINITY; secMax_ = -INFINITY;
  }
  bool running() const { return running_; }
  uint32_t elapsedMs(uint32_t nowMs) const { return running_ ? nowMs - startMs_ : 0; }

  void feed(float v, LevelStatus status, uint32_t nowMs) {
    if (!running_) return;
    uint32_t t = nowMs - startMs_;
    if (t < GLT500T_AIR_CAL_SETTLE_S * 1000UL || t >= GLT500T_AIR_CAL_DURATION_S * 1000UL) return;
    if (status != LEVEL_OK || levelStatusFromVoltage(v) != LEVEL_OK) { fault_ = true; return; }
    uint32_t sec = t / 1000UL;
    if (secN_ && sec != secIndex_) closeSecond();
    secIndex_ = sec;
    secSum_ += v; secN_++;
    sum_ += v; n_++;
  }

  // True once the 30 s are over; `out` then holds the result and the routine stops.
  bool poll(uint32_t nowMs, Result& out) {
    if (!running_ || nowMs - startMs_ < GLT500T_AIR_CAL_DURATION_S * 1000UL) return false;
    running_ = false;
    if (secN_) closeSecond();
    out = Result();
    out.samples = n_;
    if (fault_) { out.reason = "sensor_fault"; return true; }
    if (n_ < GLT500T_AIR_CAL_MIN_SAMPLES) { out.reason = "insufficient_samples"; return true; }
    out.averageV = round4((float)(sum_ / n_));
    out.spreadV = round4((float)(secMax_ - secMin_));
    if (out.averageV < GLT500T_AIR_WINDOW_MIN_V || out.averageV > GLT500T_AIR_WINDOW_MAX_V) { out.reason = "out_of_air_window"; return true; }
    if (out.spreadV > GLT500T_AIR_CAL_MAX_SPREAD_V + 1e-6f) { out.reason = "not_steady"; return true; }
    out.ok = true;
    return true;
  }

  void cancel() { running_ = false; }

 private:
  void closeSecond() {
    double avg = secSum_ / secN_;
    if (avg < secMin_) secMin_ = avg;
    if (avg > secMax_) secMax_ = avg;
    secSum_ = 0; secN_ = 0;
  }
  bool running_ = false, fault_ = false;
  uint32_t startMs_ = 0, n_ = 0, secN_ = 0, secIndex_ = 0;
  double sum_ = 0, secSum_ = 0, secMin_ = INFINITY, secMax_ = -INFINITY;
};

// ---- NVS (Preferences) ----------------------------------------------------------------------------
static constexpr const char* NVS_NAMESPACE = "glt500t";
// Primary record: the v2.0 keys (never renamed; NVS keys are at most 15 characters).
static constexpr const char* KEY_AIR_ZERO = "air_zero_v";
static constexpr const char* KEY_WIRE = "wire_length_m";
static constexpr const char* KEY_CASING = "casing_height_m";
static constexpr const char* KEY_CORRECTION = "correction_m";
static constexpr const char* KEY_DENSITY = "dens";
static constexpr const char* KEY_AIR_CAL = "air_cal";
static constexpr const char* KEY_CRC = "cal_crc";       // CRC-32 of the primary record (v2.3+)
static constexpr const char* KEY_BACKUP = "cal_bak";    // BackupRecord blob (v2.3+)
static constexpr uint32_t BACKUP_MAGIC = 0x4C543543UL;  // "C5TL"
static constexpr uint16_t BACKUP_VERSION = 1;

// How load() found the stored calibration.
enum LoadStatus : uint8_t {
  LOAD_OK = 0,             // primary record intact (CRC matches)
  LOAD_RECOVERED_BACKUP,   // primary corrupt / incomplete: restored from the backup, primary rewritten
  LOAD_MIGRATED,           // record from older firmware (no CRC) or with missing keys: kept field by field
  LOAD_SALVAGED,           // primary corrupt and no valid backup: every valid field kept
  LOAD_BLANK,              // NVS holds no calibration at all (first-ever boot): defaults, nothing stored
  LOAD_NVS_ERROR           // NVS could not be opened: defaults in RAM only, nothing written
};

inline const char* loadStatusName(LoadStatus s) {
  switch (s) {
    case LOAD_OK: return "ok";
    case LOAD_RECOVERED_BACKUP: return "recovered_from_backup";
    case LOAD_MIGRATED: return "migrated";
    case LOAD_SALVAGED: return "salvaged";
    case LOAD_BLANK: return "blank";
    default: return "nvs_error";
  }
}

// CRC-32 (IEEE 802.3, reflected, init / xorout 0xFFFFFFFF): "123456789" -> 0xCBF43926.
inline uint32_t crc32(const uint8_t* data, size_t len, uint32_t crc = 0) {
  crc = ~crc;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xEDB88320UL & (0UL - (crc & 1UL)));
  }
  return ~crc;
}

// CRC of the primary record's values (the same bytes on every ESP32 and on the host simulation).
inline uint32_t recordCrc(const Calibration& c) {
  uint8_t buf[5 * sizeof(float) + 1];
  memcpy(buf, &c.airZeroV, sizeof(float));
  memcpy(buf + 4, &c.wireLengthM, sizeof(float));
  memcpy(buf + 8, &c.casingHeightM, sizeof(float));
  memcpy(buf + 12, &c.correctionM, sizeof(float));
  memcpy(buf + 16, &c.waterDensityKgM3, sizeof(float));
  buf[20] = c.airCalibrated ? 1 : 0;
  return crc32(buf, sizeof buf);
}

struct BackupRecord {
  uint32_t magic = BACKUP_MAGIC;
  uint16_t version = BACKUP_VERSION;
  uint16_t size = sizeof(BackupRecord);
  float airZeroV = 0, wireLengthM = 0, casingHeightM = 0, correctionM = 0, waterDensityKgM3 = 0;
  uint8_t airCalibrated = 0;
  uint8_t reserved[3] = {0, 0, 0};
  uint32_t crc = 0;        // CRC-32 of every byte above
};

inline BackupRecord toBackup(const Calibration& c) {
  BackupRecord b;
  b.airZeroV = c.airZeroV; b.wireLengthM = c.wireLengthM; b.casingHeightM = c.casingHeightM;
  b.correctionM = c.correctionM; b.waterDensityKgM3 = c.waterDensityKgM3; b.airCalibrated = c.airCalibrated ? 1 : 0;
  b.crc = crc32(reinterpret_cast<const uint8_t*>(&b), offsetof(BackupRecord, crc));
  return b;
}

// The backup in NVS, when present, intact (magic, version, size, CRC) and valid.
inline bool readBackup(Preferences& p, Calibration& out) {
  if (!p.isKey(KEY_BACKUP) || p.getBytesLength(KEY_BACKUP) != sizeof(BackupRecord)) return false;
  BackupRecord b;
  if (p.getBytes(KEY_BACKUP, &b, sizeof b) != sizeof b) return false;
  if (b.magic != BACKUP_MAGIC || b.version != BACKUP_VERSION || b.size != sizeof(BackupRecord)) return false;
  if (b.crc != crc32(reinterpret_cast<const uint8_t*>(&b), offsetof(BackupRecord, crc))) return false;
  Calibration c;
  c.airZeroV = b.airZeroV; c.wireLengthM = b.wireLengthM; c.casingHeightM = b.casingHeightM;
  c.correctionM = b.correctionM; c.waterDensityKgM3 = b.waterDensityKgM3; c.airCalibrated = b.airCalibrated != 0;
  if (!validate(c)) return false;
  out = c;
  return true;
}

inline bool sameCalibration(const Calibration& a, const Calibration& b) {
  return a.airZeroV == b.airZeroV && a.wireLengthM == b.wireLengthM && a.casingHeightM == b.casingHeightM &&
         a.correctionM == b.correctionM && a.waterDensityKgM3 == b.waterDensityKgM3 && a.airCalibrated == b.airCalibrated;
}

// Write order: backup blob first, then the primary keys, then the primary CRC last. A power cut at any
// point leaves the old primary with its valid CRC, or a valid backup holding the new values.
inline bool writeRecord(Preferences& p, const Calibration& c) {
  BackupRecord b = toBackup(c);
  bool ok = p.putBytes(KEY_BACKUP, &b, sizeof b) == sizeof b;
  ok = ok && p.putFloat(KEY_AIR_ZERO, c.airZeroV) == sizeof(float);
  ok = ok && p.putFloat(KEY_WIRE, c.wireLengthM) == sizeof(float);
  ok = ok && p.putFloat(KEY_CASING, c.casingHeightM) == sizeof(float);
  ok = ok && p.putFloat(KEY_CORRECTION, c.correctionM) == sizeof(float);
  ok = ok && p.putFloat(KEY_DENSITY, c.waterDensityKgM3) == sizeof(float);
  ok = ok && p.putBool(KEY_AIR_CAL, c.airCalibrated) > 0;
  ok = ok && p.putUInt(KEY_CRC, recordCrc(c)) == sizeof(uint32_t);
  return ok;
}

// One float key: true and `out` set when present and accepted by `valid`; `out` untouched otherwise.
inline bool readField(Preferences& p, const char* key, bool (*valid)(float), float& out) {
  if (!p.isKey(key)) return false;
  float v = p.getFloat(key, NAN);
  if (!valid(v)) return false;
  out = v;
  return true;
}

// Field-by-field read of the primary keys: every present, valid field is kept; a missing / invalid
// one keeps the value already in `c` (the caller's default). Returns how many fields were kept.
inline int readFields(Preferences& p, Calibration& c, bool& complete) {
  int kept = 0;
  bool air = readField(p, KEY_AIR_ZERO, validAirZero, c.airZeroV);
  kept += air;
  kept += readField(p, KEY_WIRE, validWire, c.wireLengthM);
  kept += readField(p, KEY_CASING, validCasing, c.casingHeightM);
  kept += readField(p, KEY_CORRECTION, validCorrection, c.correctionM);
  kept += readField(p, KEY_DENSITY, validDensity, c.waterDensityKgM3);
  bool airKey = p.isKey(KEY_AIR_CAL);
  // Before the air_cal key existed, a stored air zero other than the factory 0.500 V was a field value.
  c.airCalibrated = airKey ? p.getBool(KEY_AIR_CAL, false) : (air && fabsf(c.airZeroV - GLT500T_FACTORY_ZERO_V) > 0.00005f);
  complete = kept == 5 && airKey;
  // The probe must hang below the casing top: a casing that no longer fits the wire is reset, never the wire.
  if (!(c.wireLengthM - c.casingHeightM > 0)) c.casingHeightM = GLT500T_DEFAULT_CASING_HEIGHT_M;
  return kept;
}

inline bool anyPrimaryKey(Preferences& p) {
  return p.isKey(KEY_AIR_ZERO) || p.isKey(KEY_WIRE) || p.isKey(KEY_CASING) || p.isKey(KEY_CORRECTION) ||
         p.isKey(KEY_DENSITY) || p.isKey(KEY_AIR_CAL) || p.isKey(KEY_CRC);
}

// Loads the stored calibration into `out`. Values in `out` on entry are the defaults for any field
// NVS does not hold (the sketch may set its own first-boot wire length before calling). Never erases
// a stored value: the primary record is used when its CRC matches; otherwise the backup; otherwise
// (older firmware, missing keys, no backup) every valid stored field is kept and only the missing
// ones take the default. Any repair or migration is written back at once (backup first).
// Returns false for LOAD_BLANK (first-ever boot: the caller stores the defaults) and LOAD_NVS_ERROR
// (NVS not usable: the caller must NOT write).
inline bool load(Calibration& out, LoadStatus* status = nullptr) {
  LoadStatus st;
  Preferences p;
  if (!p.begin(NVS_NAMESPACE, false)) {
    if (status) *status = LOAD_NVS_ERROR;
    return false;
  }
  Calibration defaults = out;
  if (!validate(defaults)) defaults = Calibration();
  Calibration backup;
  bool haveBackup = readBackup(p, backup);
  bool havePrimary = anyPrimaryKey(p);

  if (!havePrimary && !haveBackup) {
    p.end();
    out = defaults;
    if (status) *status = LOAD_BLANK;
    return false;
  }

  Calibration primary = defaults;
  bool complete = false;
  if (havePrimary) readFields(p, primary, complete);
  bool hasCrc = p.isKey(KEY_CRC);
  bool crcOk = complete && hasCrc && p.getUInt(KEY_CRC, 0) == recordCrc(primary) && validate(primary);

  Calibration result;
  bool rewrite = false;
  if (crcOk) {
    result = primary;
    st = LOAD_OK;
    rewrite = !haveBackup || !sameCalibration(backup, primary);     // keep the backup in step
  } else if (haveBackup) {
    // The primary does not match its CRC (a save cut short) or is incomplete: the backup holds the
    // record that save was writing.
    result = backup;
    st = LOAD_RECOVERED_BACKUP;
    rewrite = true;
  } else if (!hasCrc) {
    result = primary;                                               // older firmware: keep every stored field
    st = LOAD_MIGRATED;
    rewrite = true;
  } else {
    result = primary;                                               // corrupt, no usable backup
    st = LOAD_SALVAGED;
    rewrite = true;
  }
  if (!validate(result)) { result = defaults; st = LOAD_SALVAGED; }
  if (rewrite) writeRecord(p, result);
  p.end();
  out = result;
  if (status) *status = st;
  return true;
}

// Stores a calibration that passes validate() (backup first, then the CRC-sealed primary); returns
// false (nothing written) otherwise.
inline bool save(const Calibration& c) {
  if (!validate(c)) return false;
  Preferences p;
  if (!p.begin(NVS_NAMESPACE, false)) return false;
  bool ok = writeRecord(p, c);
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
  char pat[32];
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
  bool startAirCal = false;   // AIR_CAL=START: the sketch runs AirCalRoutine (nothing stored yet)
  char key[16] = "";          // ACK key: AIR_CAL, WIRE, CASING, CORRECTION, DENSITY or CAL (JSON)
  float value = NAN;          // the stored value (single commands)
  const char* reason = "";
};

inline CommandResult fail(CommandResult r, const char* reason) { r.ok = false; r.reason = reason; return r; }

// Applies one command to `cal` and stores it. `liveV` / `liveStatus`: the sketch's averaged level
// voltage and its status (used by a bare AIR_CAL). `cal` changes only when the result is ok.
// AIR_CAL=START returns handled, !ok, startAirCal: a sketch without the 30-second routine just
// publishes the "unsupported" reason and the dashboard falls back to its own 30-second average.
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
    if (k > 0) { next.airZeroV = round4(v); next.airCalibrated = true; n++; }
    if ((k = jsonFloat(msg, "wire_length_m", v)) < 0 || (k > 0 && !validWire(v))) return fail(r, "wire_length_m out of range 0.1-1000");
    if (k > 0) { next.wireLengthM = round3(v); n++; }
    if ((k = jsonFloat(msg, "casing_height_m", v)) < 0 || (k > 0 && !validCasing(v))) return fail(r, "casing_height_m out of range 0-20");
    if (k > 0) { next.casingHeightM = round3(v); n++; }
    if ((k = jsonFloat(msg, "correction_m", v)) < 0 || (k > 0 && !validCorrection(v))) return fail(r, "correction_m out of range -60-60");
    if (k > 0) { next.correctionM = round3(v); n++; }
    if ((k = jsonFloat(msg, "water_density_kg_m3", v)) < 0 || (k > 0 && !validDensity(v))) return fail(r, "water_density_kg_m3 out of range 900-1300");
    if (k > 0) { next.waterDensityKgM3 = round1(v); n++; }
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
    if (eq && strcasecmp(eq + 1, "START") == 0) {
      r.startAirCal = true;
      return fail(r, "unsupported: AIR_CAL=START needs the 30 s routine");
    }
    if (eq) {
      if (!parseNumber(eq + 1, v)) return fail(r, "not a number");
      if (levelStatusFromVoltage(v) != LEVEL_OK || !validAirZero(v)) return fail(r, "air zero out of range 0.35-1.5");
    } else {
      if (liveStatus != LEVEL_OK) return fail(r, "sensor fault: connect sensor in open air");
      v = liveV;
      if (!validAirZero(v)) return fail(r, "air zero out of range 0.35-1.5");
    }
    v = round4(v);
    next.airZeroV = v;
    next.airCalibrated = true;
  } else if (strcmp(r.key, "WIRE") == 0 || strcmp(r.key, "CASING") == 0 || strcmp(r.key, "CORRECTION") == 0) {
    r.handled = true;
    if (!eq || !parseNumber(eq + 1, v)) return fail(r, "not a number");
    v = round3(v);
    if (r.key[0] == 'W') { if (!validWire(v)) return fail(r, "out of range 0.1-1000"); next.wireLengthM = v; }
    else if (r.key[1] == 'A') { if (!validCasing(v)) return fail(r, "out of range 0-20"); next.casingHeightM = v; }
    else { if (!validCorrection(v)) return fail(r, "out of range -60-60"); next.correctionM = v; }
  } else if (strcmp(r.key, "DENSITY") == 0) {
    r.handled = true;
    if (!eq || !parseNumber(eq + 1, v)) return fail(r, "not a number");
    v = round1(v);
    if (!validDensity(v)) return fail(r, "out of range 900-1300");
    next.waterDensityKgM3 = v;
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
