// Host tests for the plain C++ half of esp32/spaceiot_device_safety.h.
#include <stdio.h>
#include "../spaceiot_device_safety.h"
using namespace spaceiot;

static int failures = 0;
#define CHECK(c) do { if (!(c)) { failures++; printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #c); } } while (0)

static void failsafe() {
  OfflineFailsafe f(300000);
  CHECK(!f.update(true, 0));
  CHECK(!f.update(false, 1000));
  CHECK(!f.update(false, 300999));
  CHECK(f.update(false, 301000));    // 300 s offline: once
  CHECK(!f.update(false, 900000));
  CHECK(!f.update(true, 900001));    // link back: nothing is switched on, timer re-armed
  CHECK(!f.update(false, 900002));
  CHECK(!f.update(true, 1100000));   // short outage
  CHECK(!f.update(false, 1100001));
  CHECK(!f.update(false, 1400000));
  CHECK(f.update(false, 1400001));
  OfflineFailsafe boot(300000);      // never connected since power-up
  CHECK(!boot.update(false, 0));
  CHECK(boot.update(false, 300000));
  OfflineFailsafe wrap(300000);      // millis() wraps after 49 days
  CHECK(!wrap.update(false, 0xFFFFFF00u));
  CHECK(!wrap.update(false, 1000));
  CHECK(wrap.update(false, 300000));
}

static void valvePins() {
  const int now[4] = {12, 13, 14, 15}, other[4] = {16, 17, 18, 19};
  CHECK(planValvePins(now, now, true) == PINS_KEEP);     // the same map every minute never touches a running valve
  CHECK(planValvePins(now, now, false) == PINS_KEEP);
  CHECK(planValvePins(now, other, true) == PINS_WAIT);
  CHECK(planValvePins(now, other, false) == PINS_APPLY);
  const int bad[][4] = {{16, 17, 18, 18}, {16, 17, 18, 34}, {16, 17, 18, 39}, {6, 17, 18, 19}, {0, 17, 18, 19},
                        {1, 17, 18, 19}, {3, 17, 18, 19}, {20, 17, 18, 19}, {24, 17, 18, 19}, {-1, 17, 18, 19}, {40, 17, 18, 19}};
  for (const auto& b : bad) CHECK(planValvePins(now, b, false) == PINS_REJECT);
}

static void valveTimer() {
  CHECK(!valveOffDue(true, true, 60000, 0, 0, 59999));
  CHECK(valveOffDue(true, true, 60000, 0, 0, 60000));      // ON or FAULT: the relay is on, so the timer ends it
  CHECK(!valveOffDue(false, true, 60000, 0, 0, 90000));    // already OFF
  CHECK(!valveOffDue(true, false, 0, 0, 0, 90000));        // no timer, no limit
  CHECK(!valveOffDue(true, false, 0, 1000, 5000, 5999));
  CHECK(valveOffDue(true, false, 0, 1000, 5000, 6000));    // max-on limit
  CHECK(!valveOffDue(true, true, 500, 0xFFFFFF00u, 0, 0xFFFFFF10u));   // deadline after the millis() wrap
  CHECK(valveOffDue(true, true, 500, 0xFFFFFF00u, 0, 500));
}

static void button() {
  ResetButton b;
  CHECK(b.update(false, 0) == BUTTON_NONE);
  CHECK(b.update(true, 100) == BUTTON_NONE);
  CHECK(b.update(false, 3000) == BUTTON_NONE);    // 2.9 s
  CHECK(b.update(true, 5000) == BUTTON_NONE);
  CHECK(b.update(true, 9000) == BUTTON_NONE);     // nothing until release
  CHECK(b.update(false, 9001) == BUTTON_SETUP);
  CHECK(b.update(false, 9002) == BUTTON_NONE);
  CHECK(b.update(true, 20000) == BUTTON_NONE);
  CHECK(b.update(true, 30000) == BUTTON_ERASE);
  CHECK(b.update(true, 40000) == BUTTON_NONE);
  CHECK(b.update(false, 40001) == BUTTON_NONE);   // not also "setup"
}

int main() {
  failsafe();
  valvePins();
  valveTimer();
  button();
  printf("device safety: %d failures\n", failures);
  return failures ? 1 : 0;
}
