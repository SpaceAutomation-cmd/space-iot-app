#!/usr/bin/env sh
# Host simulation of the GLT500T calibration NVS (glt500t_calibration.h). Needs g++ (GCC 6+).
# Also checks that the three copies of the header (shared, glt500t_ec200u/, glt500t_wifi/) are identical.
set -eu
cd "$(dirname "$0")"
cmp ../glt500t_calibration.h ../glt500t_ec200u/glt500t_calibration.h
cmp ../glt500t_calibration.h ../glt500t_wifi/glt500t_calibration.h
OUT="${TMPDIR:-/tmp}/glt500t_nvs_test$$"
g++ -std=gnu++11 -Wall -Wextra -Werror -Istubs -o "$OUT" glt500t_nvs_test.cpp
"$OUT"
status=$?
rm -f "$OUT" "$OUT.exe"
exit $status
