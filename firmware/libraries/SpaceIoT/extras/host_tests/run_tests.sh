#!/bin/sh
# Builds and runs the SpaceIoT host unit tests with any C++11 compiler (g++ or clang++).
#   sh run_tests.sh            # uses $CXX or g++
# Two builds: the default 32-bit buffer sizes, and the AVR buffer sizes (SPACEIOT_AT_LINE_MAX 160,
# SPACEIOT_AT_RESP_MAX 48, SPACEIOT_CMD_MAX 176, SPACEIOT_TOPIC_MAX 48) so the small-RAM configuration is exercised too.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
CXX="${CXX:-g++}"
OUT="${TMPDIR:-/tmp}"
SRC="$HERE/../../src"
FLAGS="-std=c++11 -Wall -Wextra -Werror -DSPACEIOT_HOST_TEST -I$SRC"
FILES="$HERE/test_main.cpp $SRC/AtTransport.cpp $SRC/SpaceIoT.cpp $SRC/drivers/QuectelDriver.cpp $SRC/drivers/ModemCommon.cpp $SRC/drivers/SimComDriver.cpp $SRC/drivers/FibocomDriver.cpp $SRC/drivers/NeowayDriver.cpp"

echo "== default buffers"
$CXX $FLAGS $FILES -o "$OUT/spaceiot_host_tests"
"$OUT/spaceiot_host_tests"

echo "== AVR buffer sizes"
$CXX $FLAGS -DSPACEIOT_AT_LINE_MAX=160 -DSPACEIOT_AT_RESP_MAX=48 -DSPACEIOT_CMD_MAX=176 -DSPACEIOT_TOPIC_MAX=48 $FILES -o "$OUT/spaceiot_host_tests_small"
"$OUT/spaceiot_host_tests_small"

echo "== ATmega328P example config + SpaceIoTBoard (host smoke)"
$CXX -std=c++11 -Wall -Wextra -Werror -Wno-unused-function -I$SRC "$HERE/board_smoke.cpp" -o "$OUT/spaceiot_board_smoke"
"$OUT/spaceiot_board_smoke"
