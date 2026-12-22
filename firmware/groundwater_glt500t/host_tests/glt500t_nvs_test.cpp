// Host simulation of the GLT500T calibration NVS (glt500t_calibration.h) on an in-memory Preferences
// stand-in (stubs/Preferences.h): restarts, brownouts at every point of a save, corrupted primary /
// backup records, records written by older firmware (v2.0-v2.2, no CRC / backup), partial records,
// an unusable NVS, and the sketches' boot logic (defaults written only on a blank NVS).
//
// Run: firmware/groundwater_glt500t/host_tests/run_tests.sh   (g++ -std=gnu++11 -Wall -Wextra -Werror)
#include "Arduino.h"
#include "Preferences.h"
#include "../glt500t_calibration.h"

#include <stdio.h>

using namespace glt500t;

static int failures = 0, checks = 0;
#define CHECK(cond, ...) do { checks++; if (!(cond)) { failures++; printf("FAIL %s:%d: %s -- ", __FILE__, __LINE__, #cond); printf(__VA_ARGS__); printf("\n"); } } while (0)

static const char* NS = NVS_NAMESPACE;

static Calibration field() {
  Calibration c;
  c.airZeroV = 0.8123f; c.wireLengthM = 52.5f; c.casingHeightM = 0.6f; c.correctionM = -0.2f; c.waterDensityKgM3 = 1012.5f;
  c.airCalibrated = true;
  return c;
}
static Calibration other() {        // every field different from field()
  Calibration c;
  c.airZeroV = 0.7901f; c.wireLengthM = 61.25f; c.casingHeightM = 0.9f; c.correctionM = 0.35f; c.waterDensityKgM3 = 1003.0f;
  c.airCalibrated = false;
  return c;
}
static bool same(const Calibration& a, const Calibration& b) { return sameCalibration(a, b); }

static void putLegacyFloat(const char* key, float v) { Preferences p; p.begin(NS, false); p.putFloat(key, v); p.end(); }
static void putLegacyBool(const char* key, bool v) { Preferences p; p.begin(NS, false); p.putBool(key, v); p.end(); }
static float rawFloat(const char* key) { float v = NAN; auto* r = HostNvs::raw(NS, key); if (r && r->size() == 4) memcpy(&v, r->data(), 4); return v; }
static void setRawFloat(const char* key, float v) { auto* r = HostNvs::raw(NS, key); if (r && r->size() == 4) memcpy(r->data(), &v, 4); }

// The EC200U sketch's loadSettings() (glt500t_ec200u.ino): defaults only for a blank NVS.
static LoadStatus bootEc200u(Calibration& cal) {
  cal = Calibration();
  cal.wireLengthM = 30.0f;                         // DEFAULT_WIRE_LENGTH_M
  LoadStatus st = LOAD_BLANK;
  load(cal, &st);
  if (st == LOAD_BLANK) save(cal);
  return st;
}

static void testCrcAndLayout() {
  const char* s = "123456789";
  CHECK(crc32(reinterpret_cast<const uint8_t*>(s), 9) == 0xCBF43926UL, "crc32 check value");
  CHECK(sizeof(BackupRecord) == 36, "backup record is 36 bytes (got %u)", (unsigned)sizeof(BackupRecord));
  CHECK(strlen(KEY_CASING) <= 15 && strlen(KEY_WIRE) <= 15 && strlen(KEY_CRC) <= 15 && strlen(KEY_BACKUP) <= 15, "NVS keys <= 15 chars");
  CHECK(strcmp(NS, "glt500t") == 0, "namespace unchanged");
}

static void testBlankFirstBoot() {
  HostNvs::wipe();
  Calibration cal;
  LoadStatus st = LOAD_OK;
  bool stored = load(cal, &st);
  CHECK(!stored && st == LOAD_BLANK, "blank NVS: false / LOAD_BLANK (got %s)", loadStatusName(st));
  CHECK(HostNvs::writes() == 0, "load() writes nothing on a blank NVS (%d writes)", HostNvs::writes());
  CHECK(same(cal, Calibration()), "factory defaults");

  HostNvs::wipe();
  st = bootEc200u(cal);
  CHECK(st == LOAD_BLANK && cal.wireLengthM == 30.0f, "EC200U first boot: wire 30 m");
  Calibration again;
  st = bootEc200u(again);
  CHECK(st == LOAD_OK && same(again, cal), "second boot: the stored defaults (got %s)", loadStatusName(st));
}

static void testRestartsKeepCalibration() {
  HostNvs::wipe();
  CHECK(save(field()), "save");
  int writes = HostNvs::writes();
  for (int i = 0; i < 100; i++) {
    Calibration cal;
    LoadStatus st = bootEc200u(cal);
    if (st != LOAD_OK || !same(cal, field())) { CHECK(false, "restart %d: %s", i, loadStatusName(st)); break; }
  }
  CHECK(HostNvs::writes() == writes, "100 restarts write nothing (flash wear): %d extra writes", HostNvs::writes() - writes);
  // applyCommand still stores through the sealed record.
  Calibration cal = field();
  CommandResult r = applyCommand("CORRECTION=-0.450", cal, NAN, LEVEL_NO_DATA);
  CHECK(r.ok, "CORRECTION applied: %s", r.reason);
  Calibration after;
  LoadStatus st = bootEc200u(after);
  CHECK(st == LOAD_OK && fabsf(after.correctionM + 0.45f) < 1e-6f && after.wireLengthM == 52.5f && after.airZeroV == 0.8123f,
        "command survives a reboot (%s)", loadStatusName(st));
  r = applyCommand("AIR_CAL=0.8000", cal, NAN, LEVEL_UNDER_RANGE);
  CHECK(r.ok, "AIR_CAL=<V> stores a value without a live probe: %s", r.reason);
}

// A power cut after each possible number of NVS writes during save(new) over old.
static void testBrownoutAtEveryPoint() {
  const int WRITES_PER_SAVE = 8;   // backup, 5 floats, air_cal, crc
  for (int n = 0; n <= WRITES_PER_SAVE; n++) {
    HostNvs::wipe();
    CHECK(save(field()), "save old");
    HostNvs::cutAfter(n);
    bool ok = save(other());
    HostNvs::powerOn();
    CHECK(ok == (n >= WRITES_PER_SAVE), "cut after %d writes: save() reports %d", n, ok);
    Calibration cal;
    LoadStatus st = bootEc200u(cal);
    bool isOld = same(cal, field()), isNew = same(cal, other());
    CHECK(isOld || isNew, "cut after %d writes: never a mix or defaults (status %s, wire %.3f)", n, loadStatusName(st), cal.wireLengthM);
    if (n <= 1) CHECK(isOld && st == LOAD_OK, "cut after %d: the old record (CRC intact) [%s]", n, loadStatusName(st));
    else if (n < WRITES_PER_SAVE) CHECK(isNew && st == LOAD_RECOVERED_BACKUP, "cut after %d: the new record from the backup [%s]", n, loadStatusName(st));
    else CHECK(isNew && st == LOAD_OK, "complete save [%s]", loadStatusName(st));
    Calibration next;
    st = bootEc200u(next);
    CHECK(st == LOAD_OK && same(next, cal), "cut after %d: repaired, the next boot is clean [%s]", n, loadStatusName(st));
  }
  // A power cut during the repair write itself is just another interrupted save.
  HostNvs::wipe();
  save(field());
  setRawFloat(KEY_WIRE, 77.0f);
  HostNvs::cutAfter(3);
  Calibration cal;
  bootEc200u(cal);
  HostNvs::powerOn();
  LoadStatus st = bootEc200u(cal);
  CHECK(same(cal, field()) && (st == LOAD_OK || st == LOAD_RECOVERED_BACKUP), "brownout during the repair: still the saved record [%s]", loadStatusName(st));
}

static void testCorruptPrimaryRecoversFromBackup() {
  const char* keys[] = {KEY_AIR_ZERO, KEY_WIRE, KEY_CASING, KEY_CORRECTION, KEY_DENSITY};
  const float bad[] = {0.75f, 99.0f, 1.2f, 0.11f, 1100.0f};      // plausible values: only the CRC can tell
  for (int k = 0; k < 5; k++) {
    for (int garbage = 0; garbage < 2; garbage++) {
      HostNvs::wipe();
      save(field());
      setRawFloat(keys[k], garbage ? NAN : bad[k]);
      Calibration cal;
      LoadStatus st = bootEc200u(cal);
      CHECK(st == LOAD_RECOVERED_BACKUP && same(cal, field()), "%s %s: recovered [%s]", keys[k], garbage ? "NaN" : "changed", loadStatusName(st));
      CHECK(rawFloat(keys[k]) == (k == 0 ? 0.8123f : k == 1 ? 52.5f : k == 2 ? 0.6f : k == 3 ? -0.2f : 1012.5f), "%s rewritten", keys[k]);
      st = bootEc200u(cal);
      CHECK(st == LOAD_OK, "%s: clean on the next boot [%s]", keys[k], loadStatusName(st));
    }
  }
  // Primary keys deleted (partial erase) and CRC gone: the backup brings them all back.
  HostNvs::wipe();
  save(field());
  { Preferences p; p.begin(NS, false); p.remove(KEY_WIRE); p.remove(KEY_CASING); p.remove(KEY_CRC); p.end(); }
  Calibration cal;
  LoadStatus st = bootEc200u(cal);
  CHECK(st == LOAD_RECOVERED_BACKUP && same(cal, field()), "missing keys restored from the backup [%s]", loadStatusName(st));
  // Corrupt CRC value only.
  HostNvs::wipe();
  save(field());
  { auto* r = HostNvs::raw(NS, KEY_CRC); (*r)[0] ^= 0x5A; }
  st = bootEc200u(cal);
  CHECK(st == LOAD_RECOVERED_BACKUP && same(cal, field()), "bad CRC: backup [%s]", loadStatusName(st));
}

static void testCorruptBackup() {
  HostNvs::wipe();
  save(field());
  { auto* r = HostNvs::raw(NS, KEY_BACKUP); (*r)[10] ^= 0xFF; }
  Calibration cal;
  LoadStatus st = bootEc200u(cal);
  CHECK(st == LOAD_OK && same(cal, field()), "corrupt backup, intact primary: primary [%s]", loadStatusName(st));
  Preferences p; p.begin(NS, false);
  Calibration b;
  CHECK(readBackup(p, b) && same(b, field()), "backup rewritten from the primary");
  p.end();
  // Both damaged: every valid primary field is kept.
  HostNvs::wipe();
  save(field());
  setRawFloat(KEY_CASING, 25.0f);                        // out of range
  { auto* r = HostNvs::raw(NS, KEY_BACKUP); r->resize(10); }
  st = bootEc200u(cal);
  Calibration want = field(); want.casingHeightM = 0.0f;
  CHECK(st == LOAD_SALVAGED && same(cal, want), "both damaged: salvaged, only the bad casing defaulted [%s, casing %.3f]", loadStatusName(st), cal.casingHeightM);
}

static void testLegacyRecords() {
  // v2.0-v2.2 record: the same keys, no CRC, no backup.
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.8123f); putLegacyFloat("wire_length_m", 52.5f); putLegacyFloat("casing_height_m", 0.6f);
  putLegacyFloat("correction_m", -0.2f); putLegacyFloat("dens", 1012.5f); putLegacyBool("air_cal", true);
  Calibration cal;
  LoadStatus st = bootEc200u(cal);
  CHECK(st == LOAD_MIGRATED && same(cal, field()), "full legacy record kept exactly [%s]", loadStatusName(st));
  CHECK(HostNvs::raw(NS, KEY_CRC) && HostNvs::raw(NS, KEY_BACKUP), "CRC and backup added");
  st = bootEc200u(cal);
  CHECK(st == LOAD_OK && same(cal, field()), "then a clean record [%s]", loadStatusName(st));

  // Older record without casing / density keys: the stored fields stay, only the new ones default.
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.8123f); putLegacyFloat("wire_length_m", 52.5f); putLegacyFloat("correction_m", -0.2f); putLegacyBool("air_cal", true);
  st = bootEc200u(cal);
  CHECK(st == LOAD_MIGRATED && cal.airZeroV == 0.8123f && cal.wireLengthM == 52.5f && cal.correctionM == -0.2f && cal.airCalibrated,
        "partial record: air zero, wire, correction kept [%s]", loadStatusName(st));
  CHECK(cal.casingHeightM == 0.0f && cal.waterDensityKgM3 == 1000.0f, "missing casing 0 m, density 1000");

  // No wire_length_m key (v2.2 load() used to discard everything): air zero and correction stay.
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.8123f); putLegacyFloat("correction_m", -0.2f); putLegacyBool("air_cal", true);
  st = bootEc200u(cal);
  CHECK(st == LOAD_MIGRATED && cal.airZeroV == 0.8123f && cal.correctionM == -0.2f && cal.wireLengthM == 30.0f,
        "no wire key: air zero / correction kept, wire = the sketch default [%s]", loadStatusName(st));

  // One invalid field (v2.2 dropped the whole record and wrote defaults over it).
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.8123f); putLegacyFloat("wire_length_m", 52.5f); putLegacyFloat("casing_height_m", 25.0f);
  putLegacyFloat("correction_m", -0.2f); putLegacyFloat("dens", 1012.5f); putLegacyBool("air_cal", true);
  st = bootEc200u(cal);
  Calibration want = field(); want.casingHeightM = 0.0f;
  CHECK(st == LOAD_MIGRATED && same(cal, want), "invalid casing: only casing defaulted [%s]", loadStatusName(st));

  // Casing no longer below the wire: the casing is reset, never the wire.
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.8123f); putLegacyFloat("wire_length_m", 5.0f); putLegacyFloat("casing_height_m", 6.0f); putLegacyBool("air_cal", true);
  st = bootEc200u(cal);
  CHECK(cal.wireLengthM == 5.0f && cal.casingHeightM == 0.0f && cal.airZeroV == 0.8123f, "casing >= wire: wire kept [%s]", loadStatusName(st));

  // Before the air_cal key: a non-factory air zero was captured in the field.
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.8123f); putLegacyFloat("wire_length_m", 52.5f);
  st = bootEc200u(cal);
  CHECK(cal.airCalibrated, "no air_cal key, air zero 0.8123 V: calibrated");
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.5f); putLegacyFloat("wire_length_m", 52.5f);
  st = bootEc200u(cal);
  CHECK(!cal.airCalibrated, "no air_cal key, factory 0.500 V: not calibrated");

  // A brownout during the first (migration) save: the backup written first carries the record.
  HostNvs::wipe();
  putLegacyFloat("air_zero_v", 0.8123f); putLegacyFloat("wire_length_m", 52.5f); putLegacyFloat("casing_height_m", 0.6f);
  putLegacyFloat("correction_m", -0.2f); putLegacyFloat("dens", 1012.5f); putLegacyBool("air_cal", true);
  HostNvs::cutAfter(1);
  bootEc200u(cal);
  HostNvs::powerOn();
  st = bootEc200u(cal);
  CHECK(same(cal, field()), "migration cut short: nothing lost [%s]", loadStatusName(st));
}

static void testNvsError() {
  HostNvs::wipe();
  save(field());
  HostNvs::failBegin() = true;
  int writes = HostNvs::writes();
  Calibration cal;
  LoadStatus st = bootEc200u(cal);
  CHECK(st == LOAD_NVS_ERROR && cal.wireLengthM == 30.0f, "NVS unusable: defaults in RAM [%s]", loadStatusName(st));
  CHECK(HostNvs::writes() == writes, "and nothing written");
  HostNvs::failBegin() = false;
  st = bootEc200u(cal);
  CHECK(st == LOAD_OK && same(cal, field()), "NVS back: the stored record is still there [%s]", loadStatusName(st));
}

int main() {
  testCrcAndLayout();
  testBlankFirstBoot();
  testRestartsKeepCalibration();
  testBrownoutAtEveryPoint();
  testCorruptPrimaryRecoversFromBackup();
  testCorruptBackup();
  testLegacyRecords();
  testNvsError();
  printf("%d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
