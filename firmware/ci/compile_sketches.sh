#!/usr/bin/env bash
# Compiles every Arduino sketch in this repository with fixed tool, core and library versions
# (audit F-13). A sketch that does not compile, or that is missing from SKETCHES, fails the run.
#
#   bash firmware/ci/compile_sketches.sh install            # toolchain into $ARDUINO_CI_HOME
#   bash firmware/ci/compile_sketches.sh compile            # every sketch
#   bash firmware/ci/compile_sketches.sh compile manifold   # only names containing "manifold"
#
# Linux x86-64; needs bash, curl, git and jq. It uses its own folder, so an installed Arduino IDE is
# not touched. Sketches are copied and get placeholder credentials there: nothing built here can
# connect, and a real device_secrets.h / glt500t_secrets.h / config.h in your checkout is not used.
set -euo pipefail

# ── Fixed versions: change them here, in a pull request, so that CI proves the new set first ──
ARDUINO_CLI_VERSION=1.6.1
ARDUINO_CLI_SHA256=dfc19ec8da960ac5ab8b527a8964ce1ba9252b29bf025971c496efc3294f24c4
ESP32_CORE_VERSION=3.3.12
AVR_CORE_VERSION=1.8.6
LIBRARIES=(
  "PubSubClient@2.8.0"
  "ArduinoJson@7.4.3"
  "DHT sensor library@1.4.7"
  "Adafruit Unified Sensor@1.1.15"
  "Adafruit ADS1X15@2.6.2"
  "Adafruit BusIO@1.17.4"
  "Async TCP@3.6.1"
  "ESP Async WebServer@3.12.1"
)

ESP32=esp32:esp32:esp32   # "ESP32 Dev Module", the board esp32/README.md tells people to select
UNO=arduino:avr:uno

# name | sketch | board | configuration written by write_config
SKETCHES=(
  "manifold_controller|esp32/manifold_controller.ino|$ESP32|device_secrets"
  "scada_device|esp32/scada_device.ino|$ESP32|none"
  "scada_device_fixed_identity|esp32/scada_device.ino|$ESP32|device_secrets"
  "device|esp32/device.ino|$ESP32|device_secrets"
  "dynamic_wifi_device|esp32/dynamic_wifi_device.ino|$ESP32|device_secrets"
  "esp32_wifi_device|esp32/esp32_wifi_device.ino|$ESP32|device_secrets"
  "glt500t_wifi|firmware/groundwater_glt500t/glt500t_wifi/glt500t_wifi.ino|$ESP32|glt500t_secrets"
  "glt500t_ec200u|firmware/groundwater_glt500t/glt500t_ec200u/glt500t_ec200u.ino|$ESP32|glt500t_secrets"
  "4g_io_controller_zero_touch|firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino|$ESP32|4g_zero_touch"
  "4g_io_controller_manual|firmware/spaceiot_4g_io_controller/spaceiot_4g_io_controller.ino|$ESP32|4g_manual"
  "ESP32_4G_SCADA|firmware/libraries/SpaceIoT/examples/ESP32_4G_SCADA/ESP32_4G_SCADA.ino|$ESP32|example"
  "ATmega328P_4G_SCADA|firmware/libraries/SpaceIoT/examples/ATmega328P_4G_SCADA/ATmega328P_4G_SCADA.ino|$UNO|example"
)

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ARDUINO_CI_HOME="${ARDUINO_CI_HOME:-${TMPDIR:-/tmp}/spaceiot-arduino-ci}"
JOBS="${JOBS:-2}"   # sketches compiled at the same time
CLI="$ARDUINO_CI_HOME/bin/arduino-cli"
export ARDUINO_DIRECTORIES_DATA="$ARDUINO_CI_HOME/data"
export ARDUINO_DIRECTORIES_DOWNLOADS="$ARDUINO_CI_HOME/downloads"
export ARDUINO_DIRECTORIES_USER="$ARDUINO_CI_HOME/user"
export ARDUINO_BOARD_MANAGER_ADDITIONAL_URLS="file://$ARDUINO_CI_HOME/package_esp32_index.json"

retry() {
  local n
  for n in 1 2 3; do
    "$@" && return 0
    if [ "$n" -lt 3 ]; then echo "attempt $n failed: $1 ${2:-}" >&2; sleep $((n * 5)); fi
  done
  return 1
}

install_toolchain() {
  mkdir -p "$ARDUINO_CI_HOME/bin"
  local tgz="$ARDUINO_CI_HOME/arduino-cli.tar.gz"
  retry curl -fsSL -o "$tgz" "https://github.com/arduino/arduino-cli/releases/download/v$ARDUINO_CLI_VERSION/arduino-cli_${ARDUINO_CLI_VERSION}_Linux_64bit.tar.gz"
  echo "$ARDUINO_CLI_SHA256  $tgz" | sha256sum -c -
  tar -xzf "$tgz" -C "$ARDUINO_CI_HOME/bin" arduino-cli

  # The full core also downloads compilers and libraries for the S3, C3, P4 ... (over 1.5 GB). Only
  # the classic ESP32 is built here, so the index of this release is cut down to what it needs.
  retry curl -fsSL -o "$ARDUINO_CI_HOME/index.full.json" "https://github.com/espressif/arduino-esp32/releases/download/$ESP32_CORE_VERSION/package_esp32_index.json"
  jq --arg v "$ESP32_CORE_VERSION" '
    .packages[0].platforms |= map(select(.version == $v)
      | .toolsDependencies |= map(select(.name == "esp-x32" or .name == "esptool_py" or .name == "esp32-libs")))
  ' "$ARDUINO_CI_HOME/index.full.json" > "$ARDUINO_CI_HOME/package_esp32_index.json"

  retry "$CLI" core update-index
  retry "$CLI" core install "esp32:esp32@$ESP32_CORE_VERSION" "arduino:avr@$AVR_CORE_VERSION"
  retry "$CLI" lib update-index
  retry "$CLI" lib install --no-deps "${LIBRARIES[@]}"   # --no-deps: every version is listed above
}

# Placeholder credentials: valid for the sketches' own compile-time checks, useless on a network.
write_config() {
  local kind=$1 dir=$2
  case "$kind" in
    device_secrets)
      cat > "$dir/device_secrets.h" <<'EOF'
#define SPACEIOT_DEVICE_ID      "0123456789abcdef01234567"
#define SPACEIOT_DEVICE_API_KEY "ci-build-only"
#define SPACEIOT_MANIFOLD_CODE  "CI-BUILD-ONLY"
#define SPACEIOT_MQTT_HOST      "ci.invalid"
EOF
      ;;
    glt500t_secrets)
      cat > "$dir/glt500t_secrets.h" <<'EOF'
#define WIFI_SSID       "ci-build-only"
#define WIFI_PASSWORD   "ci-build-only"
#define CELL_APN        "ci"
#define MQTT_HOST       "ci.invalid"
#define MQTT_USERNAME   "ci-build-only"
#define MQTT_PASSWORD   "ci-build-only"
#define MQTT_USER       "ci-build-only"
#define MQTT_PASS       "ci-build-only"
#define SITE_ID         "ci-build-only"
#define MQTT_TOPIC_ROOT "capuf/glt500t/ci-build-only"
EOF
      # The Wi-Fi sketch has no default root CA; the 4G sketch has one, which should stay in use.
      if [ -f "$dir/glt500t_wifi.ino" ]; then
        echo '#define MQTT_ROOT_CA "-----BEGIN CERTIFICATE-----\nci-build-only\n-----END CERTIFICATE-----\n"' >> "$dir/glt500t_secrets.h"
      fi
      ;;
    4g_zero_touch | 4g_manual)
      sed -e 's/REPLACE_WITH_BATCH_PROVISIONING_TOKEN/spt_0000000000000000000000000000000000000000000/' \
          -e 's/REPLACE_WITH_MQTT_BROKER_HOST/ci.invalid/' \
          -e 's/REPLACE_WITH_CTRL_ID/c4g-0123456789abcdef/' \
          -e 's/REPLACE_WITH_CTRL_MQTT_PASSWORD/ci-build-only/' "$dir/config.example.h" > "$dir/config.h"
      if [ "$kind" = 4g_manual ]; then
        sed -i -E -e 's/^#define (PROVISIONING_MODE +PROVISIONING_ZERO_TOUCH|PROVISIONING_TOKEN|BOOTSTRAP_)/\/\/ &/' \
                  -e 's/^\/\/ (#define (PROVISIONING_MODE +PROVISIONING_MANUAL|CTRL_ID|CTRL_MQTT_PASSWORD))/\1/' "$dir/config.h"
        grep -q '^#define PROVISIONING_MODE  *PROVISIONING_MANUAL' "$dir/config.h"
      fi
      ;;
    none) ;;      # builds without a configuration file
    example) ;;   # the library examples build with their own config.example.h
    *) echo "unknown configuration '$kind'" >&2; return 1 ;;
  esac
}

# Runs in its own process (see compile_all): writes <name>.log and <name>.status.
compile_one() {
  local name sketch board config
  IFS='|' read -r name sketch board config <<< "$1"
  local base dir out="$ARDUINO_CI_HOME/build" status=ok args=()
  base="$(basename "$sketch" .ino)"
  dir="$out/src/$name/$base"   # arduino-cli wants the folder named after the sketch
  if ! {
    rm -rf "$out/src/$name" && mkdir -p "$dir" &&
    cp "$REPO/$sketch" "$dir/" &&
    find "$(dirname "$REPO/$sketch")" -maxdepth 1 -name '*.h' ! -name device_secrets.h ! -name glt500t_secrets.h \
      ! -name config.h ! -name root_ca.h -exec cp {} "$dir/" \; &&
    write_config "$config" "$dir"
  } > "$out/$name.log" 2>&1; then
    status=FAILED
  else
    [ "$config" != example ] || args=(--library "$REPO/firmware/libraries/SpaceIoT")
    "$CLI" compile --fqbn "$board" --build-path "$out/bin/$name" --warnings default ${args[@]+"${args[@]}"} "$dir" \
      >> "$out/$name.log" 2>&1 || status=FAILED
  fi
  echo "$status" > "$out/$name.status"
  echo "$status: $name"
}

compile_all() {
  local filter="${1:-}" entry name sketch selected=() failed=0 missing=0 f
  [ -x "$CLI" ] || { echo "run '$0 install' first" >&2; exit 2; }

  while IFS= read -r f; do
    if ! printf '%s\n' "${SKETCHES[@]}" | cut -d'|' -f2 | grep -qxF -- "$f"; then
      echo "NOT COMPILED: $f is not listed in SKETCHES (firmware/ci/compile_sketches.sh)"
      missing=1
    fi
  done < <(git -C "$REPO" ls-files '*.ino')

  for entry in "${SKETCHES[@]}"; do
    [[ "${entry%%|*}" == *"$filter"* ]] && selected+=("$entry")
  done
  [ "${#selected[@]}" -gt 0 ] || { echo "no sketch name contains '$filter'" >&2; exit 2; }

  mkdir -p "$ARDUINO_CI_HOME/build"
  rm -f "$ARDUINO_CI_HOME"/build/*.status "$ARDUINO_CI_HOME"/build/*.log
  printf '%s\0' "${selected[@]}" | xargs -0 -n 1 -P "$JOBS" bash "${BASH_SOURCE[0]}" compile-one

  for entry in "${selected[@]}"; do
    IFS='|' read -r name sketch _ <<< "$entry"
    f="$ARDUINO_CI_HOME/build/$name"
    echo
    if [ "$(cat "$f.status" 2>/dev/null)" = ok ]; then
      echo "== ok      $name"
      grep -E '^(Sketch uses|Global variables use)' "$f.log" || true
    else
      failed=$((failed + 1))
      echo "== FAILED  $name ($sketch)"
      cat "$f.log" 2>/dev/null || true
      [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error file=$sketch::$name does not compile (ESP32 core $ESP32_CORE_VERSION / AVR core $AVR_CORE_VERSION)"
    fi
  done
  echo
  echo "$((${#selected[@]} - failed)) of ${#selected[@]} builds compiled (logs: $ARDUINO_CI_HOME/build)"
  [ "$failed" -eq 0 ] && [ "$missing" -eq 0 ]
}

case "${1:-}" in
  install) install_toolchain ;;
  compile) compile_all "${2:-}" ;;
  compile-one) compile_one "$2" ;;
  *) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 2 ;;
esac
