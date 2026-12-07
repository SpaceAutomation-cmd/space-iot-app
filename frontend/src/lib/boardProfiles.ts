/**
 * ESP32 board profiles + generated config.h (Fleet commissioning) — PURE helpers.
 *
 * Pin rules and the canonical pin map mirror backend services/boardProfiles.ts (the server is
 * the authority: it validates again and computes pinoutHash). config.h is generated from a
 * server profile (its pinoutHash is embedded verbatim) for either:
 *   - zero-touch batch mode: one file for a whole batch; the device reads IMEI / MAC / ICCID and
 *     gets CTRL_ID + its own MQTT password from POST /api/controllers/bootstrap, then stores them in NVS;
 *   - single-device manual mode: CTRL_ID + the one-time MQTT password from "Issue credentials".
 */

export interface DigitalInPin { channel: string; gpio: number; activeLow?: boolean; pullup?: boolean; pulldown?: boolean }
export interface DigitalOutPin { channel: string; gpio: number; activeLow?: boolean }
export interface AnalogPin { channel: string; gpio: number }
export interface ModemPins { rxGpio: number; txGpio: number; pwrKeyGpio?: number | null; statusGpio?: number | null }
export interface BoardPins { di: DigitalInPin[]; do: DigitalOutPin[]; ai: AnalogPin[]; ao: AnalogPin[]; modem: ModemPins }
export interface PinIssue { path: string; code: string; message: string }

export interface BoardProfileView {
  id: string; code: string; hardwareRevision: string; name: string; mcu: string; modem: string;
  description: string | null; status: 'active' | 'archived'; isDefault: boolean; pinoutHash: string;
  pins: BoardPins; clonedFrom: string | null; warnings: PinIssue[]; controllers?: number;
}

export const ESP32_GPIOS = Array.from({ length: 40 }, (_, i) => i).filter((g) => ![20, 24, 28, 29, 30, 31].includes(g));
export const FLASH_GPIOS = [6, 7, 8, 9, 10, 11];
export const INPUT_ONLY_GPIOS = [34, 35, 36, 37, 38, 39];
export const DAC_GPIOS = [25, 26];
export const ADC_GPIOS = [32, 33, 34, 35, 36, 37, 38, 39, 0, 2, 4, 12, 13, 14, 15, 25, 26, 27];
export const STRAPPING_GPIOS = [0, 2, 5, 12, 15];
/** Fixed by the controller telemetry protocol (model io-4di4do-2ai2ao). */
export const CHANNEL_COUNTS = { di: 4, do: 4, ai: 2, ao: 2 } as const;
export const PROFILE_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_]{1,39}$/;
export const HW_REVISION_PATTERN = /^v\d{1,3}(\.\d{1,3}){0,2}[a-z0-9-]{0,12}$/;

/** Same rules and codes as the backend; errors block saving, warnings do not. */
export function validatePins(pins: BoardPins): { errors: PinIssue[]; warnings: PinIssue[] } {
  const errors: PinIssue[] = [];
  const warnings: PinIssue[] = [];
  const used = new Map<number, string>();
  const use = (path: string, gpio: unknown, opts: { output?: boolean; dac?: boolean; adc?: boolean } = {}) => {
    if (typeof gpio !== 'number' || !Number.isInteger(gpio) || !ESP32_GPIOS.includes(gpio)) {
      errors.push({ path, code: 'GPIO_INVALID', message: `GPIO ${String(gpio)} does not exist on the ESP32` });
      return;
    }
    if (FLASH_GPIOS.includes(gpio)) errors.push({ path, code: 'GPIO_FLASH_RESERVED', message: `GPIO ${gpio} is wired to the SPI flash (GPIO 6–11 are reserved)` });
    if (opts.output && INPUT_ONLY_GPIOS.includes(gpio)) errors.push({ path, code: 'GPIO_INPUT_ONLY', message: `GPIO ${gpio} is input-only (GPIO 34–39) and cannot drive an output` });
    if (opts.dac && !DAC_GPIOS.includes(gpio)) errors.push({ path, code: 'AO_REQUIRES_DAC', message: `Analog outputs need a DAC pin (GPIO 25 or 26), not GPIO ${gpio}` });
    if (opts.adc && !ADC_GPIOS.includes(gpio)) errors.push({ path, code: 'AI_REQUIRES_ADC', message: `GPIO ${gpio} has no ADC` });
    if (STRAPPING_GPIOS.includes(gpio)) warnings.push({ path, code: 'GPIO_STRAPPING', message: `GPIO ${gpio} is a boot strapping pin; check the external circuit does not change the boot mode` });
    const prev = used.get(gpio);
    if (prev) errors.push({ path, code: 'GPIO_DUPLICATE', message: `GPIO ${gpio} is already used by ${prev}` });
    else used.set(gpio, path);
  };
  const channels = (kind: keyof typeof CHANNEL_COUNTS, list: Array<{ channel: string }>) => {
    const prefix = kind.toUpperCase();
    if (!Array.isArray(list)) { errors.push({ path: kind, code: 'CHANNELS_INVALID', message: `${prefix} list is missing` }); return false; }
    if (list.length !== CHANNEL_COUNTS[kind]) errors.push({ path: kind, code: 'CHANNEL_COUNT', message: `Exactly ${CHANNEL_COUNTS[kind]} ${prefix} channels (controller model io-4di4do-2ai2ao)` });
    list.forEach((p, i) => {
      if (p?.channel !== `${prefix}${i + 1}`) errors.push({ path: `${kind}.${i}.channel`, code: 'CHANNEL_ORDER', message: `Channel ${i + 1} must be named ${prefix}${i + 1}` });
    });
    return true;
  };
  if (channels('di', pins?.di)) pins.di.forEach((p, i) => {
    use(`di.${i}.gpio`, p?.gpio);
    if (p?.pullup && p?.pulldown) errors.push({ path: `di.${i}`, code: 'PULL_CONFLICT', message: `${p.channel}: choose pull-up or pull-down, not both` });
    if ((p?.pullup || p?.pulldown) && INPUT_ONLY_GPIOS.includes(p?.gpio)) errors.push({ path: `di.${i}`, code: 'NO_INTERNAL_PULL', message: `GPIO ${p.gpio} has no internal pull-up/down; use an external resistor` });
  });
  if (channels('do', pins?.do)) pins.do.forEach((p, i) => use(`do.${i}.gpio`, p?.gpio, { output: true }));
  if (channels('ai', pins?.ai)) pins.ai.forEach((p, i) => use(`ai.${i}.gpio`, p?.gpio, { adc: true }));
  if (channels('ao', pins?.ao)) pins.ao.forEach((p, i) => use(`ao.${i}.gpio`, p?.gpio, { output: true, dac: true }));
  if (!pins?.modem) errors.push({ path: 'modem', code: 'MODEM_REQUIRED', message: 'Modem UART pins are required' });
  else {
    use('modem.rxGpio', pins.modem.rxGpio);
    use('modem.txGpio', pins.modem.txGpio, { output: true });
    if (pins.modem.pwrKeyGpio !== undefined && pins.modem.pwrKeyGpio !== null) use('modem.pwrKeyGpio', pins.modem.pwrKeyGpio, { output: true });
    if (pins.modem.statusGpio !== undefined && pins.modem.statusGpio !== null) use('modem.statusGpio', pins.modem.statusGpio);
  }
  return { errors, warnings };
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

/** Starting point for a new profile: the firmware's v1.0 prototype map. */
export const TEMPLATE_PINS: BoardPins = {
  di: [{ channel: 'DI1', gpio: 32, pulldown: true }, { channel: 'DI2', gpio: 33, pulldown: true }, { channel: 'DI3', gpio: 36 }, { channel: 'DI4', gpio: 39 }],
  do: [{ channel: 'DO1', gpio: 18 }, { channel: 'DO2', gpio: 19 }, { channel: 'DO3', gpio: 21 }, { channel: 'DO4', gpio: 22 }],
  ai: [{ channel: 'AI1', gpio: 34 }, { channel: 'AI2', gpio: 35 }],
  ao: [{ channel: 'AO1', gpio: 25 }, { channel: 'AO2', gpio: 26 }],
  modem: { rxGpio: 16, txGpio: 17 },
};

/** Safe copy of an API profile. */
export function pickProfile(raw: unknown): BoardProfileView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, any>;
  if (typeof r.id !== 'string' || typeof r.code !== 'string' || typeof r.pinoutHash !== 'string' || !r.pins) return null;
  return {
    id: r.id, code: r.code, hardwareRevision: String(r.hardwareRevision ?? ''), name: String(r.name ?? ''), mcu: String(r.mcu ?? 'ESP32'),
    modem: String(r.modem ?? 'EC200U-CN'), description: typeof r.description === 'string' ? r.description : null,
    status: r.status === 'archived' ? 'archived' : 'active', isDefault: r.isDefault === true, pinoutHash: r.pinoutHash,
    pins: r.pins as BoardPins, clonedFrom: typeof r.clonedFrom === 'string' ? r.clonedFrom : null,
    warnings: Array.isArray(r.warnings) ? r.warnings : [], ...(typeof r.controllers === 'number' ? { controllers: r.controllers } : {}),
  };
}

// ─── config.h ─────────────────────────────────────────────────────────────────

export type ProvisioningMode = 'zero-touch' | 'manual';
export interface ConfigHInput {
  profile: Pick<BoardProfileView, 'code' | 'hardwareRevision' | 'pinoutHash' | 'pins' | 'name'>;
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
  generatedAt?: Date;
}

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
  const L: string[] = [];
  L.push('// SpaceIoT 4G I/O controller — ESP32 + EC200U-CN — config.h');
  L.push(`// Board: ${cString(p.code)} ${cString(p.hardwareRevision)} — ${cString(p.name)}`);
  if (input.controllerLabel) L.push(`// Controller: ${cString(input.controllerLabel)}`);
  L.push(`// Generated by SpaceIoT${input.generatedAt ? ` on ${input.generatedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}. Keep this file private; never commit it.`);
  L.push('#pragma once', '');
  L.push('// ── Board profile (checked by the server at bootstrap: a different PCB revision is refused) ──');
  L.push(def('BOARD_PROFILE_CODE', str(p.code)));
  L.push(def('BOARD_HW_REV', str(p.hardwareRevision)));
  L.push(def('BOARD_PINOUT_HASH', str(p.pinoutHash), 'SHA-256 of the canonical pin map'), '');
  L.push('// ── Pins (from the board profile — do not edit; create a new hardware revision instead) ──');
  pins.di.forEach((x, i) => L.push(def(`PIN_DI${i + 1}`, x.gpio, [x.pullup ? 'internal pull-up' : x.pulldown ? 'internal pull-down' : 'no internal pull', x.activeLow ? 'active LOW' : ''].filter(Boolean).join(', '))));
  pins.do.forEach((x, i) => L.push(def(`PIN_DO${i + 1}`, x.gpio, x.activeLow ? 'active LOW' : undefined)));
  pins.ai.forEach((x, i) => L.push(def(`PIN_AI${i + 1}`, x.gpio)));
  pins.ao.forEach((x, i) => L.push(def(`PIN_AO${i + 1}`, x.gpio, 'DAC')));
  L.push(def('DI_PINS_INIT', list(pins.di.map((_, i) => `PIN_DI${i + 1}`))));
  L.push(def('DI_PULL_INIT', list(pins.di.map(pull))));
  L.push(def('DI_ACTIVE_LOW_INIT', list(pins.di.map((x) => (x.activeLow ? 1 : 0)))));
  L.push(def('DO_PINS_INIT', list(pins.do.map((_, i) => `PIN_DO${i + 1}`))));
  L.push(def('DO_ACTIVE_LOW_INIT', list(pins.do.map((x) => (x.activeLow ? 1 : 0)))));
  L.push(def('AI_PINS_INIT', list(pins.ai.map((_, i) => `PIN_AI${i + 1}`))));
  L.push(def('AO_PINS_INIT', list(pins.ao.map((_, i) => `PIN_AO${i + 1}`))));
  L.push(def('MODEM_RX_PIN', pins.modem.rxGpio, 'ESP32 RX <- EC200U TX'));
  L.push(def('MODEM_TX_PIN', pins.modem.txGpio, 'ESP32 TX -> EC200U RX'));
  L.push(def('MODEM_PWRKEY_PIN', pins.modem.pwrKeyGpio ?? -1, pins.modem.pwrKeyGpio == null ? 'not wired' : undefined));
  L.push(def('MODEM_STATUS_PIN', pins.modem.statusGpio ?? -1, pins.modem.statusGpio == null ? 'not wired' : undefined));
  L.push(def('MODEM_BAUD', 115200), '');

  if (mode === 'zero-touch') {
    L.push('// ── Provisioning: ZERO-TOUCH batch mode ──');
    L.push('// The controller reads its IMEI, MAC and ICCID, calls the bootstrap API while it is ARMED,');
    L.push('// and stores its own CTRL_ID + MQTT password in NVS (Preferences). One file per batch.');
    L.push(def('PROVISIONING_MODE', 'PROVISIONING_ZERO_TOUCH'));
    L.push(def('PROVISIONING_TOKEN', str(input.provisioningToken?.trim() || PLACEHOLDERS.token), 'scoped batch token (expires; revocable)'));
    L.push(def('BOOTSTRAP_HOST', str(input.bootstrapHost?.trim() || PLACEHOLDERS.host)));
    L.push(def('BOOTSTRAP_PORT', input.bootstrapPort ?? 443));
    L.push(def('BOOTSTRAP_PATH', str('/api/controllers/bootstrap')));
    L.push(def('BOOTSTRAP_TLS_CA_FILE', str('UFS:cacert.pem'), 'CA certificate on the EC200U file system'));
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
  L.push(def('MQTT_TLS_CA_FILE', str('UFS:cacert.pem')));
  L.push(def('MQTT_SSL_CONTEXT', 2));
  L.push(def('MQTT_KEEPALIVE_S', 60), '');
  L.push('// ── Cellular ──');
  L.push(def('CELL_APN', str(input.apn?.trim() || 'www'), input.apn ? undefined : 'CHECK for your SIM operator'));
  L.push(def('CELL_APN_USER', str('')));
  L.push(def('CELL_APN_PASS', str('')), '');
  L.push('// ── Analog input scaling and output safety ──');
  L.push('static const float AI_TERMINAL_SCALE[2] = {1.0f, 1.0f};   // ADC pin volts -> terminal volts');
  L.push(def('FAILSAFE_AFTER_S', 0, 'seconds without MQTT before outputs go safe; 0 = hold'));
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
