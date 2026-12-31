// Host tests for esp32/spaceiot_valve_guard.h: valve timers, link loss, fresh ON, messages.
#include <stdio.h>
#include <string.h>
#include "../spaceiot_valve_guard.h"
using namespace spaceiot;

static int failures = 0, checks = 0;
#define CHECK(c) do { checks++; if (!(c)) { failures++; printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #c); } } while (0)

static const uint32_t MIN = 60000, HOUR = 60 * MIN, LINK_LOSS = 5 * MIN;

static bool relay[4];
static int onWrites = 0;
static void drive(int i, bool on) { relay[i] = on; if (on) onWrites++; }
static void resetRelays() { for (int i = 0; i < 4; i++) relay[i] = false; onWrites = 0; }

/** Runs the valve task every 50 ms over [from, to); `link` = the main loop sees the broker. */
static void run(ValveBank& b, uint32_t from, uint32_t to, bool link) {
  for (uint32_t t = from; t != to; t += 50) { if (link) b.linkSeen(t); b.tick(t); }
}

// Every timer test runs from a normal start time and from just before millis() wraps to 0.
static void maxOn(uint32_t t0) {
  resetRelays();
  ValveBank b(drive, LINK_LOSS);
  CHECK(b.turnOn(0, 0, t0) == ValveBank::ON_DONE);                  // no duration
  b.turnOn(1, 9 * HOUR, t0);                                        // longer than MAX_ON
  run(b, t0, t0 + 4 * HOUR, true);
  CHECK(relay[0] && relay[1]);                                      // 1 tick before 4 h
  run(b, t0 + 4 * HOUR, t0 + 4 * HOUR + 50, true);
  CHECK(!relay[0] && !relay[1]);
  CHECK(b.valve(0).offReason == OFF_MAX_ON && b.valve(1).offReason == OFF_MAX_ON);
}

static void repeatedOn(uint32_t t0) {
  resetRelays();
  ValveBank b(drive, LINK_LOSS);
  for (uint32_t h = 0; h < 4; h++) {                                // ON again every hour, 2 h each
    CHECK(b.turnOn(0, 2 * HOUR, t0 + h * HOUR) == ValveBank::ON_DONE);
    run(b, t0 + h * HOUR, t0 + (h + 1) * HOUR, true);
  }
  CHECK(relay[0] && b.valve(0).cycles == 1);
  CHECK(b.turnOn(0, HOUR, t0 + 4 * HOUR) == ValveBank::ON_MAX_REACHED);   // not even in the last moment
  b.tick(t0 + 4 * HOUR);
  CHECK(!relay[0] && b.valve(0).offReason == OFF_MAX_ON);
  CHECK(b.turnOn(0, MIN, t0 + 4 * HOUR + 1000) == ValveBank::ON_DONE);    // after a real OFF: a new period
  CHECK(b.valve(0).onSince == t0 + 4 * HOUR + 1000);
  b.turnOn(0, 30 * MIN, t0 + 4 * HOUR + 2000);                            // a repeated ON may set a new duration
  run(b, t0 + 4 * HOUR + 2000, t0 + 4 * HOUR + 5 * MIN, true);
  CHECK(relay[0]);
}

static void timerAndFault(uint32_t t0) {
  resetRelays();
  ValveBank b(drive, LINK_LOSS);
  b.turnOn(2, 10 * MIN, t0);
  b.setFault(2);
  CHECK(!strcmp(statusName(b.valve(2)), "FAULT") && relay[2]);
  run(b, t0, t0 + 10 * MIN, true);
  CHECK(relay[2]);
  b.tick(t0 + 10 * MIN);
  CHECK(!relay[2] && b.valve(2).offReason == OFF_TIMER);
  b.turnOn(3, 0, t0);                                               // FAULT without a duration
  b.setFault(3);
  run(b, t0, t0 + 4 * HOUR, true);
  CHECK(relay[3]);
  b.tick(t0 + 4 * HOUR);
  CHECK(!relay[3] && b.valve(3).offReason == OFF_MAX_ON);
  b.setFault(3);
  CHECK(!strcmp(statusName(b.valve(3)), "OFF"));                    // an OFF valve cannot become FAULT
}

static void linkLoss(uint32_t t0) {
  resetRelays();
  ValveBank b(drive, LINK_LOSS);
  b.turnOn(0, 0, t0);
  b.turnOn(1, 2 * MIN, t0);
  run(b, t0, t0 + MIN, true);
  run(b, t0 + MIN, t0 + 5 * MIN + 55000, false);                    // 4 min 55 s without the broker
  CHECK(relay[0]);
  CHECK(!relay[1] && b.valve(1).offReason == OFF_TIMER);            // timed OFF on time during a reconnect
  CHECK(b.valve(1).offAt == t0 + 2 * MIN);
  uint32_t t = t0 + 5 * MIN + 55000;
  run(b, t, t + MIN, true);                                         // back in time: countdown cancelled
  run(b, t + MIN, t + 5 * MIN, false);                              // second short drop starts from zero
  CHECK(relay[0]);
  t += 5 * MIN;
  run(b, t, t0 + 4 * HOUR, true);
  CHECK(relay[0]);
  b.tick(t0 + 4 * HOUR);
  CHECK(!relay[0] && b.valve(0).offReason == OFF_MAX_ON);           // the drops did not extend MAX_ON

  t = t0 + 5 * HOUR;
  b.turnOn(0, 0, t);
  b.turnOn(1, 0, t);
  run(b, t, t + MIN, true);
  run(b, t + MIN, t + 6 * MIN - 50, false);
  CHECK(relay[0] && relay[1]);
  run(b, t + 6 * MIN - 50, t + 6 * MIN + 100, false);
  CHECK(!relay[0] && !relay[1]);
  CHECK(b.valve(0).offReason == OFF_LINK_LOSS && b.valve(1).offReason == OFF_LINK_LOSS);

  onWrites = 0;
  run(b, t + 6 * MIN + 100, t + 9 * MIN, true);                     // link back: nothing comes ON, reason kept
  CHECK(onWrites == 0 && b.valve(0).offReason == OFF_LINK_LOSS);
  b.turnOff(0, OFF_COMMAND, t + 9 * MIN);                           // a repeated OFF from the server
  CHECK(b.valve(0).offReason == OFF_LINK_LOSS);
}

static void offAndBoot() {
  resetRelays();
  ValveBank b(drive, LINK_LOSS);
  for (int i = 0; i < 4; i++) CHECK(!b.valve(i).on && b.valve(i).offReason == OFF_RESTART);
  run(b, 0, 10 * MIN, false);
  CHECK(onWrites == 0);                                             // nothing drives a relay ON without a command
  CHECK(!b.anyOn());
  b.turnOn(0, 0, 10 * MIN);
  CHECK(b.anyOn());
  CHECK(b.turnOff(0, OFF_COMMAND, 11 * MIN) && !relay[0]);
  relay[0] = true;                                                  // OFF is driven even when the state already says OFF
  CHECK(!b.turnOff(0, OFF_COMMAND, 12 * MIN) && !relay[0]);
  // The age of an OFF stays at 7 days instead of starting again when millis() wraps.
  for (uint32_t h = 0; h < 24 * 60; h++) b.tick(12 * MIN + h * HOUR);
  CHECK((uint32_t)(12 * MIN + (24 * 60 - 1) * HOUR - b.valve(0).offAt) == ValveBank::OFF_AGE_CAP_MS);
}

typedef OnGuard G;
static const uint64_t T = 1798700000000ULL;   // server time at uptime 0

static void freshOn() {
  G g;
  CHECK(g.checkOn(0, T + 1000, 1000) == G::NO_CLOCK);
  CHECK(!g.setClock(0, 0, 100));                                    // old backend without serverTime
  CHECK(!g.setClock(T, 0, 15001));                                  // answer too slow to trust
  CHECK(!g.synced());
  CHECK(g.setClock(T + 2000, 2000, 3000));
  g.connected(5000);
  CHECK(g.checkOn(0, T + 1000, 5500) == G::REPEATED);               // refused before; its copy does nothing either
  CHECK(g.checkOn(0, 0, 6000) == G::NO_TIMESTAMP);
  CHECK(g.checkOn(0, T + 4000, 6000) == G::BEFORE_CONNECT);         // retained or queued by the broker
  CHECK(g.checkOn(0, T + 6000, 6200) == G::FRESH);
  CHECK(g.checkOn(0, T + 6000, 6300) == G::REPEATED);
  CHECK(g.checkOn(0, T + 5500, 6400) == G::SUPERSEDED);
  CHECK(g.checkOn(1, T + 5500, 6400) == G::FRESH);                  // valves are independent
  g.noteOff(0, T + 8000, 8100);
  CHECK(g.checkOn(0, T + 7000, 8200) == G::SUPERSEDED);             // ON overtaken by an OFF
  CHECK(g.checkOn(0, T + 9000, 9000 + 30000) == G::FRESH);
  CHECK(g.checkOn(0, T + 40000, 40000 + 30001) == G::TOO_OLD);
  CHECK(g.checkOn(0, T + 200000, 100000) == G::IN_FUTURE);
  CHECK(g.checkOn(0, T + 100000, 100100) == G::FRESH);              // a wrong future time blocks nothing later

  g.connected(110000);                                              // reconnect: the last ON comes again
  CHECK(g.checkOn(0, T + 100000, 111000) == G::REPEATED);
  CHECK(g.checkOn(1, T + 109000, 111000) == G::BEFORE_CONNECT);     // sent during the drop
  CHECK(g.checkOn(0, T + 111000, 111500) == G::FRESH);
}

static void restart() {
  // ON at server time T+60 s, board restarts, connects 10 s later: memory is empty, the ON is 12 s old.
  G g;
  const uint64_t boot = T + 62000;
  g.setClock(boot + 6000, 5000, 7000);                              // read 1 s after the request, 1 s to return
  g.connected(8000);
  CHECK(g.checkOn(0, T + 60000, 10000) == G::BEFORE_CONNECT);
  CHECK(g.checkOn(0, boot + 9500, 10000) == G::FRESH);
  // A slow answer makes the clock run ahead, never behind.
  G slow;
  slow.setClock(boot + 14000, 0, 14500);
  slow.connected(15000);
  CHECK(slow.checkOn(0, T + 60000, 15100) == G::BEFORE_CONNECT);
}

static void guardWrap() {
  // Uptime is 64-bit: 49.7 days later nothing changes.
  G g;
  const uint64_t up = 0xFFFFFFFFULL - 1000;
  g.setClock(T + up, up, up);
  g.connected(up);
  CHECK(g.checkOn(0, T + up + 500, up + 600) == G::FRESH);
  CHECK(g.checkOn(0, T + up + 5000, up + 5100) == G::FRESH);
  CHECK(g.checkOn(0, T + up + 500, up + 5200) == G::SUPERSEDED);
}

static void messages() {
  char out[MQTT_BUFFER_BYTES];
  const char* code = "MANIFOLD-0A1B2C3D";
  const char* device = "0123456789abcdef01234567";
  const char* uuid = "123e4567-e89b-12d3-a456-426614174000";
  const size_t statusTopic = strlen("manifolds//status") + strlen(code), ackTopic = strlen("manifolds//ack") + strlen(code);

  resetRelays();
  ValveBank b(drive, LINK_LOSS);
  b.turnOn(0, 0, 1000);
  run(b, 1000, 1000 + 6 * MIN, false);
  ValveState v[4];
  b.copyTo(v);
  ValveInfo info[4] = {{12, false, false, 0}, {13, false, false, 0}, {14, true, false, 60}, {15, false, false, 0}};
  size_t n = statusJson(out, sizeof(out), code, device, v, info, v[0].offAt + 90000);
  CHECK(n == strlen(out) && n > 0);
  CHECK(strstr(out, "{\"valveNumber\":1,\"status\":\"OFF\",\"cycleCount\":1,\"pin\":12,\"mode\":\"MANUAL\",\"alarmActive\":false,\"timerSec\":0,\"offReason\":\"LINK_LOSS\",\"offAgoSec\":90}"));
  CHECK(strstr(out, "\"pin\":14,\"mode\":\"AUTO\",\"alarmActive\":false,\"timerSec\":60,\"offReason\":\"RESTART\""));
  printf("status, normal: %u bytes\n", (unsigned)n);

  // Largest possible values in every field.
  size_t maxStatus = 0;
  for (int reason = OFF_RESTART; reason <= OFF_ALARM; reason++) {
    for (int on = 0; on < 2; on++) {
      for (int i = 0; i < 4; i++) {
        v[i].on = on != 0; v[i].fault = true; v[i].cycles = 0xFFFFFFFFu; v[i].offReason = (OffReason)reason;
        v[i].offAt = 0xFFFFFFFFu - ValveBank::OFF_AGE_CAP_MS;
        info[i].pin = 33; info[i].autoMode = false; info[i].alarmActive = false; info[i].timerSec = MAX_VALVE_ON_S;
      }
      n = statusJson(out, sizeof(out), code, device, v, info, 0xFFFFFFFFu);
      CHECK(n > 0);
      if (n > maxStatus) maxStatus = n;
    }
  }
  CHECK(fitsMqttBuffer(statusTopic, maxStatus));
  printf("status, largest: %u bytes + topic %u = %u of %u\n", (unsigned)maxStatus, (unsigned)statusTopic, (unsigned)(maxStatus + statusTopic + 7), MQTT_BUFFER_BYTES);

  size_t maxAck = 0;
  for (int k = G::NO_CLOCK; k <= G::IN_FUTURE; k++) {
    n = ackJson(out, sizeof(out), uuid, code, device, 4, "ON", false, G::message((G::Verdict)k), 0xFFFFFFFFu);
    if (n > maxAck) maxAck = n;
  }
  CHECK(fitsMqttBuffer(ackTopic, maxAck));
  printf("ack, largest: %u bytes + topic %u = %u of %u\n", (unsigned)maxAck, (unsigned)ackTopic, (unsigned)(maxAck + ackTopic + 7), MQTT_BUFFER_BYTES);

  n = ackJson(out, sizeof(out), "a\"b\\c\n", code, device, -1, "ON", true, "ok", 5);
  CHECK(n > 0 && strstr(out, "\"commandId\":\"a\\\"b\\\\c \"") && strstr(out, "\"valveNumber\":0,"));
  char tiny[40];
  CHECK(statusJson(tiny, sizeof(tiny), code, device, v, info, 0) == 0);   // too long: reported, never cut short
  CHECK(!fitsMqttBuffer(26, 1000) && fitsMqttBuffer(17, 1000));
}

int main() {
  const uint32_t starts[] = {10 * MIN, 0xFFFFFFFFu - 2 * MIN, 0xFFFFFFFFu - 2 * HOUR, 0xFFFFFFFFu - 4 * HOUR + 20};
  for (uint32_t t0 : starts) {
    maxOn(t0);
    repeatedOn(t0);
    timerAndFault(t0);
    linkLoss(t0);
  }
  offAndBoot();
  freshOn();
  restart();
  guardWrap();
  messages();
  printf("valve guard: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
