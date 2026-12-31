#!/bin/sh
# Host tests for esp32/spaceiot_secure_transport.h (audit M-09) with any C++11 compiler.
#   sh esp32/host_tests/run_tests.sh      # uses $CXX or g++
# Also checks the compile-time guards: a too-short SPACEIOT_AP_PASSWORD must not compile.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
CXX="${CXX:-g++}"
OUT="${TMPDIR:-/tmp}"
FLAGS="-std=c++11 -Wall -Wextra -Werror"

echo "== TLS build (default)"
$CXX $FLAGS "$HERE/transport_test.cpp" -o "$OUT/spaceiot_esp32_transport"
"$OUT/spaceiot_esp32_transport"

echo "== plaintext dev build (SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY=1, warning expected)"
$CXX -std=c++11 -Wall -Wextra -Werror -Wno-cpp -DSPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY=1 "$HERE/transport_test.cpp" -o "$OUT/spaceiot_esp32_transport_dev"
"$OUT/spaceiot_esp32_transport_dev"

echo "== SPACEIOT_AP_PASSWORD guard"
printf '#define SPACEIOT_AP_PASSWORD "short"\n#include "spaceiot_secure_transport.h"\nint main(){return 0;}\n' > "$OUT/spaceiot_ap_short.cpp"
if $CXX -std=c++11 -fsyntax-only -I"$HERE/.." "$OUT/spaceiot_ap_short.cpp" > "$OUT/spaceiot_ap_short.log" 2>&1; then
  echo "FAIL: a 5-character SPACEIOT_AP_PASSWORD compiled"; exit 1
fi
grep -q "must be 8-63 characters" "$OUT/spaceiot_ap_short.log" || { echo "FAIL: refused for another reason:"; cat "$OUT/spaceiot_ap_short.log"; exit 1; }
printf '#define SPACEIOT_AP_PASSWORD "long-enough-pw"\n#include "spaceiot_secure_transport.h"\nint main(){return 0;}\n' > "$OUT/spaceiot_ap_ok.cpp"
$CXX -std=c++11 -fsyntax-only -I"$HERE/.." "$OUT/spaceiot_ap_ok.cpp"
echo "ok: short password refused by the static_assert, valid password accepted"

echo "== ARDUINO half against host stubs (TLS and plaintext dev builds)"
$CXX $FLAGS -DARDUINO -I"$HERE/stubs" -I"$HERE/.." "$HERE/arduino_smoke.cpp" -o "$OUT/spaceiot_esp32_arduino_smoke"
"$OUT/spaceiot_esp32_arduino_smoke"
$CXX -std=c++11 -Wall -Wextra -Werror -Wno-cpp -DARDUINO -DSPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY=1 -I"$HERE/stubs" -I"$HERE/.." "$HERE/arduino_smoke.cpp" -o "$OUT/spaceiot_esp32_arduino_smoke_dev"
"$OUT/spaceiot_esp32_arduino_smoke_dev"

echo "== output safety (spaceiot_device_safety.h)"
$CXX $FLAGS "$HERE/safety_test.cpp" -o "$OUT/spaceiot_esp32_safety"
"$OUT/spaceiot_esp32_safety"

echo "== manifold valves (spaceiot_valve_guard.h)"
$CXX $FLAGS "$HERE/valve_guard_test.cpp" -o "$OUT/spaceiot_esp32_valve_guard"
"$OUT/spaceiot_esp32_valve_guard"
