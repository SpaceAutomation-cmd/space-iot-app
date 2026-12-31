/**
 * Board profiles (MCU + 4G module from lib/hardwareCatalog.ts) + generated config.h (Fleet
 * commissioning) — PURE helpers.
 *
 * Pin rules and the canonical pin map mirror backend services/boardProfiles.ts (the server is
 * the authority: it validates again and computes pinoutHash). config.h is generated from a
 * server profile (its pinoutHash is embedded verbatim) for either:
 *   - zero-touch batch mode: one file for a whole batch; the device reads IMEI / MAC / ICCID and
 *     gets CTRL_ID + its own MQTT password from POST /api/controllers/bootstrap, then stores them in NVS;
 *   - single-device manual mode: CTRL_ID + the one-time MQTT password from "Issue credentials".
 */

import {
  CHANNEL_COUNTS, CHANNEL_LIMITS, DEFAULT_MCU, DEFAULT_MODEM, catalogMacro, isMcuId, isModemId, mcuSpec, modemSpec, pinMacroValue, validatePinMap,
} from './hardwareCatalog';
import type { McuId, ModemId } from './hardwareCatalog';

export interface DigitalInPin { channel: string; gpio: number; activeLow?: boolean; pullup?: boolean; pulldown?: boolean }
export interface DigitalOutPin { channel: string; gpio: number; activeLow?: boolean }
export interface AnalogPin { channel: string; gpio: number }
export interface ModemPins { rxGpio: number; txGpio: number; pwrKeyGpio?: number | null; statusGpio?: number | null }
export interface BoardPins { di: DigitalInPin[]; do: DigitalOutPin[]; ai: AnalogPin[]; ao: AnalogPin[]; modem: ModemPins }
export interface PinIssue { path: string; code: string; message: string }

export interface BoardProfileView {
  id: string; code: string; hardwareRevision: string; name: string; mcu: McuId; modem: ModemId;
  /** false: MCU without a Wi-Fi MAC — the controller bootstraps with IMEI + ICCID. */
  hasWifiMac: boolean;
  description: string | null; status: 'active' | 'archived'; isDefault: boolean; pinoutHash: string;
  pins: BoardPins; clonedFrom: string | null; warnings: PinIssue[]; controllers?: number;
}

export const ESP32_GPIOS = Array.from({ length: 40 }, (_, i) => i).filter((g) => ![20, 24, 28, 29, 30, 31].includes(g));
export const FLASH_GPIOS = [6, 7, 8, 9, 10, 11];
export const INPUT_ONLY_GPIOS = [34, 35, 36, 37, 38, 39];
export const DAC_GPIOS = [25, 26];
export const ADC_GPIOS = [32, 33, 34, 35, 36, 37, 38, 39, 0, 2, 4, 12, 13, 14, 15, 25, 26, 27];
export const STRAPPING_GPIOS = [0, 2, 5, 12, 15];
/** CHANNEL_COUNTS: the standard 4 DI / 4 DO / 2 AI / 2 AO mix; CHANNEL_LIMITS: 0 to N per type (at least one channel). */
export { CHANNEL_COUNTS, CHANNEL_LIMITS };
export const PROFILE_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_]{1,39}$/;
export const HW_REVISION_PATTERN = /^v\d{1,3}(\.\d{1,3}){0,2}[a-z0-9-]{0,12}$/;

/** Same rules and codes as the backend, for the profile's MCU (ESP32 when omitted); errors block saving, warnings do not. */
export function validatePins(pins: BoardPins, mcu: unknown = DEFAULT_MCU): { errors: PinIssue[]; warnings: PinIssue[] } {
  return validatePinMap(pins, mcu);
}

/** Issues grouped by the GPIO field they belong to ("do.1.gpio" → issues) for inline highlighting. */
export function issuesByField(issues: PinIssue[]): Record<string, PinIssue[]> {
  const out: Record<string, PinIssue[]> = {};
  for (const i of issues) {
    const key = /\.\d+$/.test(i.path) ? `${i.path}.gpio` : i.path;
    (out[key] ??= []).push(i);
  }
  return out;
}

const bool = (v: unknown) => v === true;
const optGpio = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);
/** Canonical JSON — identical to the backend's, so pinoutHash = sha256(canonicalPins(pins)). */
export function canonicalPins(p: BoardPins): string {
  return JSON.stringify({
    di: (p.di ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio, activeLow: bool(x.activeLow), pullup: bool(x.pullup), pulldown: bool(x.pulldown) })),
    do: (p.do ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio, activeLow: bool(x.activeLow) })),
    ai: (p.ai ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio })),
    ao: (p.ao ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio })),
    modem: { rxGpio: p.modem?.rxGpio, txGpio: p.modem?.txGpio, pwrKeyGpio: optGpio(p.modem?.pwrKeyGpio), statusGpio: optGpio(p.modem?.statusGpio) },
  });
}

export const shortHash = (h: string | null | undefined) => (h ? h.slice(0, 12) : '—');

/** Channels per type in a pin map: { di, do, ai, ao }. */
export function ioCountsOfPins(p: Pick<BoardPins, 'di' | 'do' | 'ai' | 'ao'> | null | undefined): { di: number; do: number; ai: number; ao: number } {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  return { di: n(p?.di), do: n(p?.do), ai: n(p?.ai), ao: n(p?.ao) };
}
/** The standard 4 DI / 4 DO / 2 AI / 2 AO mix (CHANNEL_COUNTS). */
export const isStandardIo = (n: { di: number; do: number; ai: number; ao: number }) =>
  n.di === CHANNEL_COUNTS.di && n.do === CHANNEL_COUNTS.do && n.ai === CHANNEL_COUNTS.ai && n.ao === CHANNEL_COUNTS.ao;

/** Starting point for a new ESP32 profile: the firmware's v1.0 prototype map. */
export const TEMPLATE_PINS: BoardPins = {
  di: [{ channel: 'DI1', gpio: 32, pulldown: true }, { channel: 'DI2', gpio: 33, pulldown: true }, { channel: 'DI3', gpio: 36 }, { channel: 'DI4', gpio: 39 }],
  do: [{ channel: 'DO1', gpio: 18 }, { channel: 'DO2', gpio: 19 }, { channel: 'DO3', gpio: 21 }, { channel: 'DO4', gpio: 22 }],
  ai: [{ channel: 'AI1', gpio: 34 }, { channel: 'AI2', gpio: 35 }],
  ao: [{ channel: 'AO1', gpio: 25 }, { channel: 'AO2', gpio: 26 }],
  modem: { rxGpio: 16, txGpio: 17 },
};

/** Starting point for an ATmega328P profile: the SpaceIoT library reference (SPACEIOT_4G_IO_AVR v1.0). */
export const AVR_TEMPLATE_PINS: BoardPins = {
  di: [{ channel: 'DI1', gpio: 2, pullup: true, activeLow: true }, { channel: 'DI2', gpio: 3, pullup: true, activeLow: true }, { channel: 'DI3', gpio: 4, pullup: true, activeLow: true }, { channel: 'DI4', gpio: 5, pullup: true, activeLow: true }],
  do: [{ channel: 'DO1', gpio: 6 }, { channel: 'DO2', gpio: 11 }, { channel: 'DO3', gpio: 12 }, { channel: 'DO4', gpio: 13 }],
  ai: [{ channel: 'AI1', gpio: 14 }, { channel: 'AI2', gpio: 15 }],
  ao: [{ channel: 'AO1', gpio: 9 }, { channel: 'AO2', gpio: 10 }],
  modem: { rxGpio: 7, txGpio: 8, pwrKeyGpio: 16, statusGpio: 17 },
};

/** Template pins for an MCU when there is one (ESP32, ATmega328P); null = keep the current map. */
export function templatePinsFor(mcu: McuId): BoardPins | null {
  if (mcu === 'ESP32') return TEMPLATE_PINS;
  if (mcu === 'ATmega328P') return AVR_TEMPLATE_PINS;
  return null;
}

/** Safe copy of an API profile. */
export function pickProfile(raw: unknown): BoardProfileView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, any>;
  if (typeof r.id !== 'string' || typeof r.code !== 'string' || typeof r.pinoutHash !== 'string' || !r.pins) return null;
  return {
    id: r.id, code: r.code, hardwareRevision: String(r.hardwareRevision ?? ''), name: String(r.name ?? ''),
    mcu: isMcuId(r.mcu) ? r.mcu : DEFAULT_MCU, modem: isModemId(r.modem) ? r.modem : DEFAULT_MODEM,
    hasWifiMac: mcuSpec(isMcuId(r.mcu) ? r.mcu : DEFAULT_MCU).hasWifiMac, description: typeof r.description === 'string' ? r.description : null,
    status: r.status === 'archived' ? 'archived' : 'active', isDefault: r.isDefault === true, pinoutHash: r.pinoutHash,
    pins: r.pins as BoardPins, clonedFrom: typeof r.clonedFrom === 'string' ? r.clonedFrom : null,
    warnings: Array.isArray(r.warnings) ? r.warnings : [], ...(typeof r.controllers === 'number' ? { controllers: r.controllers } : {}),
  };
}

// ─── config.h ─────────────────────────────────────────────────────────────────

export type ProvisioningMode = 'zero-touch' | 'manual';
export interface ConfigHInput {
  profile: Pick<BoardProfileView, 'code' | 'hardwareRevision' | 'pinoutHash' | 'pins' | 'name'> & Partial<Pick<BoardProfileView, 'mcu' | 'modem'>>;
  mode: ProvisioningMode;
  /** Manual mode: the MQTT identity (c4g-…) and its one-time password. */
  ctrlId?: string | null;
  mqttPassword?: string | null;
  /** Zero-touch mode: the batch token (spt_…). */
  provisioningToken?: string | null;
  bootstrapHost?: string | null;
  bootstrapPort?: number | null;
  mqttHost?: string | null;
  mqttPort?: number | null;
  apn?: string | null;
  controllerLabel?: string | null;
  /** Seconds without MQTT before outputs go safe. Omitted / invalid = 300; 0 (hold outputs) must be chosen explicitly. */
  failsafeAfterS?: number | null;
  generatedAt?: Date;
}

/** Output fail-safe written into config.h unless the user chooses another value (audit F-01). */
export const DEFAULT_FAILSAFE_AFTER_S = 300;
export const FAILSAFE_CHOICES: ReadonlyArray<{ seconds: number; label: string }> = [
  { seconds: 60, label: '1 minute' },
  { seconds: 120, label: '2 minutes' },
  { seconds: 300, label: '5 minutes (recommended)' },
  { seconds: 600, label: '10 minutes' },
  { seconds: 1800, label: '30 minutes' },
  { seconds: 0, label: 'Never: hold outputs as they are' },
];
const failsafeSeconds = (v: number | null | undefined) =>
  (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 86400 ? v : DEFAULT_FAILSAFE_AFTER_S);

export const PLACEHOLDERS = {
  ctrlId: 'c4g-REPLACE0000000000',
  password: 'REPLACE_WITH_ONE_TIME_PASSWORD',
  token: 'REPLACE_WITH_PROVISIONING_TOKEN',
  host: 'REPLACE.example.com',
};

/** C string literal body: only printable ASCII, with \ and " escaped. */
export function cString(v: string): string {
  return v.replace(/[^\x20-\x7e]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const pad = (s: string, n: number) => (s.length >= n ? `${s} ` : s + ' '.repeat(n - s.length));
const def = (name: string, value: string | number, comment?: string) => `#define ${pad(name, 22)}${value}${comment ? `   // ${comment}` : ''}`;
const str = (v: string) => `"${cString(v)}"`;
const list = (items: Array<string | number>) => `{${items.join(', ')}}`;
const pull = (p: DigitalInPin) => (p.pullup ? 'DI_PULL_UP' : p.pulldown ? 'DI_PULL_DOWN' : 'DI_PULL_NONE');

/** The complete config.h for the firmware in firmware/spaceiot_4g_io_controller. */
export function generateConfigH(input: ConfigHInput): string {
  const { profile: p, mode } = input;
  const pins = p.pins;
  const mcu = mcuSpec(p.mcu);
  const modem = modemSpec(p.modem);
  const pin = (n: number) => pinMacroValue(mcu.id, n);
  const store = mcu.storage === 'nvs' ? 'NVS (Preferences)' : mcu.storage === 'eeprom' ? 'EEPROM' : 'flash';
  const L: string[] = [];
  L.push(`// SpaceIoT 4G I/O controller — ${mcu.id} + ${modem.id} — config.h`);
  L.push(`// Board: ${cString(p.code)} ${cString(p.hardwareRevision)} — ${cString(p.name)}`);
  if (input.controllerLabel) L.push(`// Controller: ${cString(input.controllerLabel)}`);
  L.push(`// Generated by SpaceIoT${input.generatedAt ? ` on ${input.generatedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}. Keep this file private; never commit it.`);
  L.push('#pragma once', '');
  L.push('// ── Board profile (checked by the server at bootstrap: a different PCB revision is refused) ──');
  L.push(def('BOARD_PROFILE_CODE', str(p.code)));
  L.push(def('BOARD_HW_REV', str(p.hardwareRevision)));
  L.push(def('BOARD_PINOUT_HASH', str(p.pinoutHash), 'SHA-256 of the canonical pin map'), '');
  L.push('// ── Hardware (selects the SpaceIoT library MCU support and 4G modem driver at compile time) ──');
  L.push(def(catalogMacro('MCU', mcu.id), 1, `${mcu.name}; ${mcu.hasWifiMac ? 'identity MAC + IMEI' : 'no Wi-Fi MAC: identity IMEI + ICCID'}`));
  L.push(def(catalogMacro('MODEM', modem.id), 1, modem.name));
  L.push(def(`SPACEIOT_MODEM_FAMILY_${modem.family.toUpperCase()}`, 1), '');
  const n = ioCountsOfPins(pins);
  L.push('// ── I/O channels (0 to N per type; a type with 0 channels has no pin list below) ──');
  L.push(def('SPACEIOT_DI_COUNT', n.di, 'digital inputs'));
  L.push(def('SPACEIOT_DO_COUNT', n.do, 'digital outputs'));
  L.push(def('SPACEIOT_AI_COUNT', n.ai, 'analog inputs'));
  L.push(def('SPACEIOT_AO_COUNT', n.ao, `analog outputs (${mcu.ao.kind === 'dac' ? 'DAC' : 'PWM'})`), '');
  L.push('// ── Pins (from the board profile — do not edit; create a new hardware revision instead) ──');
  pins.di.forEach((x, i) => L.push(def(`PIN_DI${i + 1}`, pin(x.gpio), [x.pullup ? 'internal pull-up' : x.pulldown ? 'internal pull-down' : 'no internal pull', x.activeLow ? 'active LOW' : ''].filter(Boolean).join(', '))));
  pins.do.forEach((x, i) => L.push(def(`PIN_DO${i + 1}`, pin(x.gpio), x.activeLow ? 'active LOW' : undefined)));
  pins.ai.forEach((x, i) => L.push(def(`PIN_AI${i + 1}`, pin(x.gpio))));
  pins.ao.forEach((x, i) => L.push(def(`PIN_AO${i + 1}`, pin(x.gpio), mcu.ao.kind === 'dac' ? 'DAC' : 'PWM')));
  // Never an empty initializer: a zero-length C++ array does not compile.
  if (n.di > 0) {
    L.push(def('DI_PINS_INIT', list(pins.di.map((_, i) => `PIN_DI${i + 1}`))));
    L.push(def('DI_PULL_INIT', list(pins.di.map(pull))));
    L.push(def('DI_ACTIVE_LOW_INIT', list(pins.di.map((x) => (x.activeLow ? 1 : 0)))));
  }
  if (n.do > 0) {
    L.push(def('DO_PINS_INIT', list(pins.do.map((_, i) => `PIN_DO${i + 1}`))));
    L.push(def('DO_ACTIVE_LOW_INIT', list(pins.do.map((x) => (x.activeLow ? 1 : 0)))));
  }
  if (n.ai > 0) L.push(def('AI_PINS_INIT', list(pins.ai.map((_, i) => `PIN_AI${i + 1}`))));
  if (n.ao > 0) L.push(def('AO_PINS_INIT', list(pins.ao.map((_, i) => `PIN_AO${i + 1}`))));
  L.push(def('MODEM_RX_PIN', pin(pins.modem.rxGpio), `${mcu.id} RX <- ${modem.id} TX`));
  L.push(def('MODEM_TX_PIN', pin(pins.modem.txGpio), `${mcu.id} TX -> ${modem.id} RX`));
  L.push(def('MODEM_PWRKEY_PIN', pins.modem.pwrKeyGpio == null ? -1 : pin(pins.modem.pwrKeyGpio), pins.modem.pwrKeyGpio == null ? 'not wired' : undefined));
  L.push(def('MODEM_STATUS_PIN', pins.modem.statusGpio == null ? -1 : pin(pins.modem.statusGpio), pins.modem.statusGpio == null ? 'not wired' : undefined));
  L.push(def('MODEM_BAUD', mcu.modemBaud), '');

  if (mode === 'zero-touch') {
    L.push('// ── Provisioning: ZERO-TOUCH batch mode ──');
    L.push(`// The controller reads its ${mcu.hasWifiMac ? 'IMEI, MAC and ICCID' : 'IMEI and ICCID'}, calls the bootstrap API while it is ARMED,`);
    L.push(`// and stores its own CTRL_ID + MQTT password in ${store}. One file per batch.`);
    L.push(def('PROVISIONING_MODE', 'PROVISIONING_ZERO_TOUCH'));
    L.push(def('PROVISIONING_TOKEN', str(input.provisioningToken?.trim() || PLACEHOLDERS.token), 'scoped batch token (expires; revocable)'));
    L.push(def('BOOTSTRAP_HOST', str(input.bootstrapHost?.trim() || PLACEHOLDERS.host)));
    L.push(def('BOOTSTRAP_PORT', input.bootstrapPort ?? 443));
    L.push(def('BOOTSTRAP_PATH', str('/api/controllers/bootstrap')));
    L.push(def('BOOTSTRAP_TLS_CA_FILE', str(modem.caFile), `CA certificate on the ${modem.id} file system`));
  } else {
    L.push('// ── Provisioning: SINGLE-DEVICE manual mode ──');
    L.push(def('PROVISIONING_MODE', 'PROVISIONING_MANUAL'));
    L.push(def('CTRL_ID', str(input.ctrlId?.trim() || PLACEHOLDERS.ctrlId), 'MQTT identity, not the human Controller ID'));
    L.push(def('CTRL_MQTT_PASSWORD', str(input.mqttPassword ?? PLACEHOLDERS.password), 'one-time password (shown once)'));
  }
  L.push('');
  L.push('// ── Broker (the bootstrap response overrides these in zero-touch mode) ──');
  L.push(def('MQTT_HOST', str(input.mqttHost?.trim() || PLACEHOLDERS.host)));
  L.push(def('MQTT_PORT', input.mqttPort ?? 8883));
  L.push(def('MQTT_USE_TLS', 1));
  L.push(def('MQTT_TLS_CA_FILE', str(modem.caFile)));
  L.push(def('MQTT_SSL_CONTEXT', 2));
  L.push(def('MQTT_KEEPALIVE_S', 60), '');
  L.push('// ── Cellular ──');
  L.push(def('CELL_APN', str(input.apn?.trim() || 'www'), input.apn ? undefined : 'CHECK for your SIM operator'));
  L.push(def('CELL_APN_USER', str('')));
  L.push(def('CELL_APN_PASS', str('')), '');
  L.push(n.ai > 0 ? '// ── Analog input scaling and output safety ──' : '// ── Output safety ──');
  if (n.ai > 0) L.push(`static const float AI_TERMINAL_SCALE[${n.ai}] = ${list(pins.ai.map(() => '1.0f'))};   // ADC pin volts -> terminal volts`);
  L.push(def('FAILSAFE_AFTER_S', failsafeSeconds(input.failsafeAfterS), 'seconds without MQTT before outputs go safe; 0 = hold'));
  return `${L.join('\n')}\n`;
}

/** True while the generated file still contains placeholders (the firmware refuses to build). */
export const hasPlaceholders = (text: string) => /REPLACE/.test(text);

/**
 * The sketch does `#include "config.h"`, so every download is named exactly config.h (never a
 * per-controller or per-revision name the user would have to rename before compiling).
 */
export const CONFIG_H_FILENAME = 'config.h';
export const FIRMWARE_SKETCH_DIR = 'firmware/spaceiot_4g_io_controller';
export const FIRMWARE_SKETCH_FILE = 'spaceiot_4g_io_controller.ino';
export const CONFIG_H_SAVE_HINT = `Save directly into ${FIRMWARE_SKETCH_DIR}/${CONFIG_H_FILENAME} and open ${FIRMWARE_SKETCH_FILE} in Arduino IDE.`;
export const SPACEIOT_LIBRARY_DIR = 'firmware/libraries/SpaceIoT';

/**
 * Which sketch a config.h belongs to: ESP32 + EC200U-CN keeps the production sketch; every other
 * combination uses a SpaceIoT library example (ESP32 family → ESP32_4G_SCADA, others → the
 * Arduino/AVR example ATmega328P_4G_SCADA).
 */
export function firmwareTarget(mcu?: McuId | string | null, modem?: ModemId | string | null, pins?: BoardPins | null): { dir: string; file: string; library: boolean } {
  const m = mcuSpec(mcu);
  // The production sketch drives exactly 4 DI / 4 DO / 2 AI / 2 AO; any other I/O mix uses the library sketch.
  const standardIo = !pins || isStandardIo(ioCountsOfPins(pins));
  if (m.id === 'ESP32' && modemSpec(modem).id === 'EC200U-CN' && standardIo) return { dir: FIRMWARE_SKETCH_DIR, file: FIRMWARE_SKETCH_FILE, library: false };
  const example = m.family === 'esp32' ? 'ESP32_4G_SCADA' : 'ATmega328P_4G_SCADA';
  return { dir: `${SPACEIOT_LIBRARY_DIR}/examples/${example}`, file: `${example}.ino`, library: true };
}
/** What the Download button saves: always config.h, as a C header. */
export const configHDownload = (text: string) => ({ filename: CONFIG_H_FILENAME, type: 'text/x-c', text });

// ─── Syntax tokens for the dark code card ─────────────────────────────────────

export type TokenKind = 'comment' | 'directive' | 'macro' | 'string' | 'number' | 'keyword' | 'plain';
export interface CodeToken { kind: TokenKind; text: string }

/** Tiny C-preprocessor tokenizer for display (no evaluation). */
export function tokenizeConfigLine(line: string): CodeToken[] {
  const out: CodeToken[] = [];
  let rest = line;
  const push = (kind: TokenKind, text: string) => { if (text) out.push({ kind, text }); };
  const m = /^(#\w+)(\s*)/.exec(rest);
  if (m) {
    push('directive', m[1]);
    push('plain', m[2]);
    rest = rest.slice(m[0].length);
    const name = /^([A-Za-z_]\w*)/.exec(rest);
    if (name && m[1] === '#define') { push('macro', name[1]); rest = rest.slice(name[1].length); }
  }
  const re = /(\/\/.*$)|("(?:[^"\\]|\\.)*")|(-?\b\d+(?:\.\d+)?f?\b)|\b(static|const|float|int|true|false)\b/g;
  let last = 0;
  for (let mm = re.exec(rest); mm; mm = re.exec(rest)) {
    push('plain', rest.slice(last, mm.index));
    push(mm[1] ? 'comment' : mm[2] ? 'string' : mm[3] ? 'number' : 'keyword', mm[0]);
    last = mm.index + mm[0].length;
  }
  push('plain', rest.slice(last));
  return out;
}

// ─── Register Controller: MCU / 4G module selectors ───────────────────────────

/**
 * Profiles offered for an MCU / 4G module choice ('' = any): active ones that match, plus the
 * currently selected profile so an existing link never disappears from the list.
 */
export function profilesForHardware(list: BoardProfileView[], mcu: McuId | '', modem: ModemId | '', keepId = ''): BoardProfileView[] {
  return list.filter((p) => p.id === keepId || (p.status === 'active' && (!mcu || p.mcu === mcu) && (!modem || p.modem === modem)));
}

/** Profile to select after the MCU / module selector changes: keep the current one if it still matches. */
export function pickProfileForHardware(list: BoardProfileView[], mcu: McuId | '', modem: ModemId | '', currentId: string): string {
  const matches = profilesForHardware(list, mcu, modem);
  if (matches.some((p) => p.id === currentId)) return currentId;
  return (matches.find((p) => p.isDefault) ?? matches[0])?.id ?? '';
}

/**
 * Label and hint of the MAC / ICCID fields for the selected MCU. MCUs without a Wi-Fi MAC
 * (ATmega, STM32, RP2040, RA4M1) authenticate at bootstrap by IMEI + ICCID, so the MAC is optional
 * there and the ICCID is what locks the identity.
 */
export function identityFieldsFor(mcu: McuId | '' | null | undefined, tofuHint: string): { macLabel: string; macHint: string; iccidHint: string } {
  if (!mcu || mcuSpec(mcu).hasWifiMac) {
    return {
      macLabel: `${mcu || 'ESP32'} MAC address`,
      macHint: `${tofuHint}. When set, bootstrap must report the same MAC.`,
      iccidHint: `${tofuHint}. 18–22 digits (AT+QCCID).`,
    };
  }
  return {
    macLabel: `MAC address (${mcu} has no Wi-Fi MAC)`,
    macHint: 'Leave empty: the controller bootstraps with IMEI + ICCID. Only set it for a board with its own Ethernet MAC; then bootstrap must report the same MAC.',
    iccidHint: `${tofuHint}. With no MAC, IMEI + ICCID identify this board. 18–22 digits (AT+QCCID).`,
  };
}
