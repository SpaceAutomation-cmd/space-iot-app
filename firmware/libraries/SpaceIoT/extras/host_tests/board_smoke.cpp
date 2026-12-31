// Host smoke test: the ATmega328P example's generated config (config.example.h) + SpaceIoTDefs.h +
// SpaceIoT.h (driver selection from SPACEIOT_MODEM_EC200U_CN) + SpaceIoTBoard.h compile together
// and behave: outputs OFF at begin(), active-LOW inputs, PWM AO scaling, commands, fail-safe.
#include <stdio.h>
#include <stdint.h>

static uint32_t g_now = 0;
static int g_level[32];
static int g_pwm[32];
static int g_adc[32];
uint32_t spaceiot_host_millis() { return g_now; }
void spaceiot_host_idle() { ++g_now; }
void spaceiot_host_pin_mode(uint8_t, uint8_t) {}
void spaceiot_host_digital_write(uint8_t pin, uint8_t v) { g_level[pin % 32] = v; }
int spaceiot_host_digital_read(uint8_t pin) { return g_level[pin % 32]; }
static uint32_t millis() { return g_now; }
static int analogRead(uint32_t pin) { return g_adc[pin % 32]; }
static void analogWrite(uint32_t pin, int v) { g_pwm[pin % 32] = v; }
#define A0 14
#define A1 15
#define A2 16
#define A3 17

#include "../../src/SpaceIoTDefs.h"
#include "../../examples/ATmega328P_4G_SCADA/config.example.h"
#include "../../src/SpaceIoT.h"
#include "../../src/SpaceIoTBoard.h"

static int failed = 0;
#define CHECK(c) do { if (!(c)) { ++failed; printf("  FAIL board_smoke:%d %s\n", __LINE__, #c); } } while (0)

int main() {
  // The selected driver is the Quectel one for SPACEIOT_MODEM_EC200U_CN.
  SpaceIoTSelectedModem* typeCheck = nullptr;
  QuectelDriver* asQuectel = typeCheck;
  (void)asQuectel;
  CHECK(SPACEIOT_QUECTEL_MODEL == QUECTEL_EC200U_CN);
  CHECK(SPACEIOT_HAS_WIFI_MAC == 0);
  CHECK(MODEM_BAUD == 9600);

  for (int i = 0; i < 32; ++i) g_level[i] = 1;  // relays "on" before boot
  SpaceIoTBoard board;
  board.begin();
  CHECK(g_level[6] == LOW && g_level[11] == LOW && g_level[12] == LOW && g_level[13] == LOW);  // DO OFF
  CHECK(g_pwm[9] == 0 && g_pwm[10] == 0);                                                     // AO 0 V

  g_level[2] = LOW;   // DI1 contact closed (active LOW with pull-up) → 1
  g_level[3] = HIGH;  // DI2 open → 0
  g_adc[14] = 1023;   // AI1 full scale = 5 V × AI_TERMINAL_SCALE (1.0)
  g_adc[15] = 0;
  const SpaceIoTIoState& s = board.sample();
  CHECK(s.di[0] == 1 && s.di[1] == 0);
  CHECK(s.aiV[0] > 4.99f && s.aiV[0] < 5.01f);

  const char* reject = nullptr;
  CHECK(SpaceIoTBoard::apply(&board, 'D', 1, 1.0f, &reject) && g_level[11] == HIGH);
  CHECK(SpaceIoTBoard::apply(&board, 'A', 0, 2.5f, &reject) && g_pwm[9] == 128);
  CHECK(board.state().aoV[0] > 2.50f && board.state().aoV[0] < 2.52f);

  // The generated example config sets FAILSAFE_AFTER_S 300: outputs go safe after 5 minutes offline (F-01).
  CHECK(FAILSAFE_AFTER_S == 300);
  board.failsafe(false);
  g_now += 299UL * 1000UL;
  board.failsafe(false);
  CHECK(g_level[11] == HIGH && g_pwm[9] == 128);  // short outage: unchanged
  board.failsafe(true);                           // the link returns: the timer starts again
  board.failsafe(false);
  g_now += 299UL * 1000UL;
  board.failsafe(false);
  CHECK(g_level[11] == HIGH && g_pwm[9] == 128);
  g_now += 1000UL;
  board.failsafe(false);
  CHECK(g_level[11] == LOW && g_pwm[9] == 0);
  board.failsafe(true);
  CHECK(g_level[11] == LOW && g_pwm[9] == 0);     // stays off until a new command

  printf("board_smoke: %s\n", failed ? "FAILED" : "ok");
  return failed ? 1 : 0;
}
