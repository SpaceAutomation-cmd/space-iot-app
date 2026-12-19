/**
 * Firmware files for any of the 10 MCUs × 10 4G modules — PURE helpers.
 *
 * - Default pinout per MCU: when no saved board profile matches the chosen MCU + 4G module, a
 *   "Default <MCU> pinout (no custom PCB profile)" is synthesized from the catalog rules, with the
 *   same pinoutHash the server would compute (SHA-256 of canonicalPins), so config.h is always
 *   complete. It is not stored anywhere until someone saves it in the Board Pinout Library.
 * - Starter sketch: a ready-to-compile <controller>.ino for the SpaceIoT library
 *   (firmware/libraries/SpaceIoT), with the modem port the MCU needs (HardwareSerial on the ESP32
 *   family / Mega / STM32 / RP2040 / RA4M1, SoftwareSerial on the ATmega328P / ESP8266).
 */

import { AVR_TEMPLATE_PINS, TEMPLATE_PINS, canonicalPins, ioCountsOfPins, validatePins } from './boardProfiles';
import type { BoardPins, BoardProfileView, DigitalInPin, PinIssue } from './boardProfiles';
import { CHANNEL_LIMITS, DEFAULT_MCU, DEFAULT_MODEM, MCU_CATALOG, catalogMacro, isMcuId, isModemId, mcuSpec, modemSpec, pinLabel } from './hardwareCatalog';
import type { McuId, ModemId } from './hardwareCatalog';
import { IO_KINDS, sameIoCounts } from './controllerChannels';
import type { IoCounts, IoKind } from './controllerChannels';

/** ASCII I/O summary for generated files (sketches stay 7-bit clean): "0 DI, 0 DO, 4 AI, 0 AO". */
const asciiIo = (io: IoCounts) => IO_KINDS.map((k) => `${io[k]} ${k.toUpperCase()}`).join(', ');

// ─── SHA-256 (sync, for pinoutHash of a synthesized profile) ──────────────────

const isPrime = (n: number) => { for (let d = 2; d * d <= n; d++) if (n % d === 0) return false; return n > 1; };
const PRIMES = (() => { const out: number[] = []; for (let n = 2; out.length < 64; n++) if (isPrime(n)) out.push(n); return out; })();
const frac32 = (x: number) => Math.floor((x - Math.floor(x)) * 0x100000000) >>> 0;
const K = PRIMES.map((p) => frac32(Math.cbrt(p)));
const H0 = PRIMES.slice(0, 8).map((p) => frac32(Math.sqrt(p)));
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** SHA-256 of a UTF-8 string as 64 lowercase hex characters. */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const len = bytes.length;
  const total = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(len / 0x20000000));
  dv.setUint32(total - 4, (len << 3) >>> 0);
  const h = H0.slice();
  const w = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, hh].forEach((v, i) => { h[i] = (h[i] + v) >>> 0; });
  }
  return h.map((x) => x.toString(16).padStart(8, '0')).join('');
}

// ─── Default pinout per MCU ───────────────────────────────────────────────────

const di = (gpios: number[], o: { pullup?: boolean; pulldown?: boolean; activeLow?: boolean } = {}) => gpios.map((gpio, i) => ({ channel: `DI${i + 1}`, gpio, ...o }));
const ch = (prefix: string, gpios: number[]) => gpios.map((gpio, i) => ({ channel: `${prefix}${i + 1}`, gpio }));
const stm = (port: string, bit: number) => 'ABCDE'.indexOf(port) * 16 + bit;
const pinsOf = (d: BoardPins['di'], o: number[], ai: number[], ao: number[], modem: BoardPins['modem']): BoardPins => ({ di: d, do: ch('DO', o), ai: ch('AI', ai), ao: ch('AO', ao), modem });

/**
 * A wiring that passes the MCU's pin rules (4 DI, 4 DO, 2 AI, 2 AO + the modem UART). The ESP32
 * and ATmega328P maps are the firmware's reference boards. The ESP8266 has too few GPIOs and one
 * ADC for that, so its default is the pin-safe smaller mix 2 DI / 2 DO / 1 AI / 0 AO (DI GPIO 4 / 5,
 * DO GPIO 12 / 14, AI A0, modem SoftwareSerial RX GPIO 13 / TX GPIO 15).
 */
export const DEFAULT_PINS: Record<McuId, BoardPins> = {
  'ESP32': TEMPLATE_PINS,
  'ESP32-S3': pinsOf(di([4, 5, 6, 7], { pulldown: true }), [10, 11, 12, 13], [1, 2], [14, 15], { rxGpio: 17, txGpio: 18 }),
  'ESP32-C3': pinsOf(di([3, 4, 5, 6], { pulldown: true }), [7, 10, 11, 2], [0, 1], [8, 9], { rxGpio: 20, txGpio: 21 }),
  'ESP8266': pinsOf(di([4, 5], { pullup: true, activeLow: true }), [12, 14], [17], [], { rxGpio: 13, txGpio: 15 }),
  'ATmega328P': AVR_TEMPLATE_PINS,
  'ATmega2560': pinsOf(di([22, 23, 24, 25], { pullup: true, activeLow: true }), [26, 27, 28, 29], [54, 55], [5, 6], { rxGpio: 19, txGpio: 18, pwrKeyGpio: 30, statusGpio: 31 }),
  'STM32F103C8': pinsOf(di([4, 5, 6, 7], { pullup: true, activeLow: true }), [stm('B', 12), stm('B', 13), stm('B', 14), stm('B', 15)], [0, 1], [stm('B', 0), stm('B', 1)], { rxGpio: stm('A', 10), txGpio: stm('A', 9), pwrKeyGpio: stm('B', 8), statusGpio: stm('B', 9) }),
  'STM32F407': pinsOf(di([stm('E', 0), stm('E', 1), stm('E', 2), stm('E', 3)], { pullup: true, activeLow: true }), [stm('D', 12), stm('D', 13), stm('D', 14), stm('D', 15)], [0, 1], [stm('A', 4), stm('A', 5)], { rxGpio: stm('A', 10), txGpio: stm('A', 9), pwrKeyGpio: stm('D', 0), statusGpio: stm('D', 1) }),
  'RP2040': pinsOf(di([2, 3, 4, 5], { pullup: true, activeLow: true }), [6, 7, 8, 9], [26, 27], [10, 11], { rxGpio: 1, txGpio: 0, pwrKeyGpio: 14, statusGpio: 15 }),
  'RA4M1': pinsOf(di([2, 3, 4, 5], { pullup: true, activeLow: true }), [6, 11, 12, 13], [15, 16], [9, 10], { rxGpio: 0, txGpio: 1, pwrKeyGpio: 17, statusGpio: 18 }),
};

const idPart = (id: string) => id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
/** Board profile code a synthesized default uses (unique per MCU + module; fits PROFILE_CODE_PATTERN). */
export const defaultProfileCode = (mcu: McuId, modem: ModemId) => `SPACEIOT_DEF_${idPart(mcu)}_${idPart(modem)}`;
export const DEFAULT_PROFILE_REVISION = 'v1.0';

export type FirmwareProfile = BoardProfileView & {
  /** true = synthesized from the catalog (not a saved board profile). */
  synthetic: boolean;
  /** Pin-rule errors of a synthesized map (only the ESP8266 has any). */
  errors: PinIssue[];
};

// ─── I/O presets (Only AI / Only DI / Only DO / Standard / Custom) ────────────

export type IoPresetId = 'standard' | 'only-ai' | 'only-di' | 'only-do' | 'custom';
export const IO_PRESETS: ReadonlyArray<{ id: IoPresetId; label: string; hint: string }> = [
  { id: 'standard', label: 'Standard', hint: '4 DI · 4 DO · 2 AI · 2 AO where the MCU allows (ESP8266: 2 DI · 2 DO · 1 AI)' },
  { id: 'only-ai', label: 'Only AI', hint: 'Up to 4 analog inputs, nothing else' },
  { id: 'only-di', label: 'Only DI', hint: '4 digital inputs, nothing else' },
  { id: 'only-do', label: 'Only DO', hint: '4 digital outputs (relays), nothing else' },
  { id: 'custom', label: 'Custom', hint: 'Any mix: 0 to N of each type, at least one channel' },
];

/** The counts a preset asks for on this MCU; Custom has none (the pin map decides). */
export function presetCounts(id: IoPresetId, mcuIn: McuId | '' | null | undefined): IoCounts | null {
  const mcu: McuId = isMcuId(mcuIn) ? mcuIn : DEFAULT_MCU;
  switch (id) {
    case 'standard': return ioCountsOfPins(DEFAULT_PINS[mcu]);
    case 'only-ai': return { di: 0, do: 0, ai: 4, ao: 0 };
    case 'only-di': return { di: 4, do: 0, ai: 0, ao: 0 };
    case 'only-do': return { di: 0, do: 4, ai: 0, ao: 0 };
    default: return null;
  }
}

/** The preset a pin map / count set matches ('custom' when none does). Presets are capped by the MCU's pins. */
export function detectIoPreset(io: IoCounts, mcuIn: McuId | '' | null | undefined): IoPresetId {
  for (const p of IO_PRESETS) {
    if (p.id === 'custom') continue;
    const want = presetCounts(p.id, mcuIn);
    if (want && sameIoCounts(ioCountsOfPins(pinsForCounts(mcuIn, want)), io)) return p.id;
  }
  return 'custom';
}

type AnyPin = { channel: string; gpio: number; activeLow?: boolean; pullup?: boolean; pulldown?: boolean };

/** Can `gpio` carry a channel of `kind` on this MCU (ignoring pins already used)? */
function pinFits(mcu: McuId, kind: IoKind, gpio: number): boolean {
  const m = MCU_CATALOG[mcu];
  if (!m.pins.includes(gpio) || m.reserved.some((r) => r.pins.includes(gpio))) return false;
  if (kind === 'ai') return m.adc.includes(gpio);
  if (m.analogOnly.includes(gpio)) return false;
  if (kind === 'di') return true;
  if (m.inputOnly.includes(gpio)) return false;
  return kind === 'do' || m.ao.pins.includes(gpio);
}

/**
 * Up to `want` free pins for `kind`: the MCU's default map for that type first, then its other
 * default I/O pins, then any other pin without a warning, then pins with one. Never a modem pin
 * or a pin in `used`.
 */
function freePins(mcu: McuId, kind: IoKind, want: number, used: Set<number>): number[] {
  const base = DEFAULT_PINS[mcu];
  const m = MCU_CATALOG[mcu];
  const warned = (g: number) => m.warnings.some((w) => w.pins.includes(g));
  const order = [
    ...base[kind].map((p) => p.gpio),
    ...IO_KINDS.filter((k) => k !== kind).flatMap((k) => base[k].map((p) => p.gpio)),
    ...m.pins.filter((g) => !warned(g)),
    ...m.pins.filter(warned),
  ];
  const out: number[] = [];
  for (const g of order) {
    if (out.length >= want) break;
    if (used.has(g) || out.includes(g) || !pinFits(mcu, kind, g)) continue;
    out.push(g);
  }
  return out;
}

/** A DI entry on `gpio`: the default map's own settings for that pin, else its DI style where the pin supports it. */
function diPin(mcu: McuId, gpio: number, index: number): DigitalInPin {
  const m = MCU_CATALOG[mcu];
  const base = DEFAULT_PINS[mcu].di;
  const same = base.find((p) => p.gpio === gpio);
  const style = same ?? base[0] ?? { channel: 'DI1', gpio };
  const out: DigitalInPin = { channel: `DI${index + 1}`, gpio };
  if (style.pullup && m.pullUp.includes(gpio)) { out.pullup = true; if (style.activeLow) out.activeLow = true; }
  else if (style.pulldown && m.pullDown.includes(gpio)) out.pulldown = true;
  else if (same?.activeLow) out.activeLow = true;
  return out;
}

/**
 * A pin map with (up to) the requested channels of each type that passes the MCU's rules, keeping
 * the modem UART of the MCU's default map. Scarce kinds are placed first (AO, AI, DO, DI) so an
 * ADC pin is not spent on a DI. When the MCU runs out of suitable pins the map has fewer channels
 * of that type (the summary shows what was placed).
 */
export function pinsForCounts(mcuIn: McuId | '' | null | undefined, counts: IoCounts): BoardPins {
  const mcu: McuId = isMcuId(mcuIn) ? mcuIn : DEFAULT_MCU;
  const base = DEFAULT_PINS[mcu];
  const modem = { ...base.modem };
  const used = new Set<number>([modem.rxGpio, modem.txGpio, ...(modem.pwrKeyGpio == null ? [] : [modem.pwrKeyGpio]), ...(modem.statusGpio == null ? [] : [modem.statusGpio])]);
  const picked: Record<IoKind, number[]> = { di: [], do: [], ai: [], ao: [] };
  for (const kind of ['ao', 'ai', 'do', 'di'] as const) {
    const want = Math.max(0, Math.min(CHANNEL_LIMITS[kind], Math.floor(counts[kind] || 0)));
    picked[kind] = freePins(mcu, kind, want, used);
    picked[kind].forEach((g) => used.add(g));
  }
  const keepActiveLow = (g: number) => base.do.find((p) => p.gpio === g)?.activeLow === true;
  return {
    di: picked.di.map((g, i) => diPin(mcu, g, i)),
    do: picked.do.map((g, i) => ({ channel: `DO${i + 1}`, gpio: g, ...(keepActiveLow(g) ? { activeLow: true } : {}) })),
    ai: picked.ai.map((g, i) => ({ channel: `AI${i + 1}`, gpio: g })),
    ao: picked.ao.map((g, i) => ({ channel: `AO${i + 1}`, gpio: g })),
    modem,
  };
}

/** The pin map for a preset ('standard' = the MCU's default map; 'custom' keeps `current`). */
export function pinsForPreset(id: IoPresetId, mcuIn: McuId | '' | null | undefined, current?: BoardPins | null): BoardPins {
  const mcu: McuId = isMcuId(mcuIn) ? mcuIn : DEFAULT_MCU;
  if (id === 'custom') return JSON.parse(JSON.stringify(current ?? DEFAULT_PINS[mcu]));
  if (id === 'standard') return JSON.parse(JSON.stringify(DEFAULT_PINS[mcu]));
  return pinsForCounts(mcu, presetCounts(id, mcu)!);
}

/** One more channel of `kind` on a free suitable pin (modem pins included in "used"), or null when none is left / at the limit. */
export function addIoChannel(pins: BoardPins, kind: IoKind, mcuIn: McuId | '' | null | undefined): BoardPins | null {
  const mcu: McuId = isMcuId(mcuIn) ? mcuIn : DEFAULT_MCU;
  if (pins[kind].length >= CHANNEL_LIMITS[kind]) return null;
  const m = pins.modem;
  const used = new Set<number>([
    ...IO_KINDS.flatMap((k) => (pins[k] as AnyPin[]).map((p) => p.gpio)),
    m.rxGpio, m.txGpio, ...(m.pwrKeyGpio == null ? [] : [m.pwrKeyGpio]), ...(m.statusGpio == null ? [] : [m.statusGpio]),
  ].filter((g) => typeof g === 'number'));
  const [g] = freePins(mcu, kind, 1, used);
  if (g === undefined) return null;
  const next: BoardPins = JSON.parse(JSON.stringify(pins));
  const i = next[kind].length;
  if (kind === 'di') next.di.push(diPin(mcu, g, i));
  else if (kind === 'do') next.do.push({ channel: `DO${i + 1}`, gpio: g });
  else next[kind].push({ channel: `${kind.toUpperCase()}${i + 1}`, gpio: g });
  return next;
}

/** The pin map without the last channel of `kind` (channel names stay DI1..DIn in order). */
export function removeIoChannel(pins: BoardPins, kind: IoKind): BoardPins {
  const next: BoardPins = JSON.parse(JSON.stringify(pins));
  next[kind].pop();
  return next;
}

/** Board revision of a synthesized default with a non-standard I/O mix, e.g. "v1.0-0-0-4-0" (fits HW_REVISION_PATTERN). */
export const defaultProfileRevision = (io: IoCounts | null | undefined, mcu: McuId): string =>
  !io || sameIoCounts(io, ioCountsOfPins(DEFAULT_PINS[mcu])) ? DEFAULT_PROFILE_REVISION : `${DEFAULT_PROFILE_REVISION}-${io.di}-${io.do}-${io.ai}-${io.ao}`;

/**
 * "Default <MCU> pinout (no custom PCB profile)" for an MCU + 4G module, optionally with an I/O
 * mix (a preset's counts); the pins are then placed by pinsForCounts.
 */
export function synthesizeDefaultProfile(mcuIn: McuId | '' | null | undefined, modemIn: ModemId | '' | null | undefined, io?: IoCounts | null): FirmwareProfile {
  const mcu: McuId = isMcuId(mcuIn) ? mcuIn : DEFAULT_MCU;
  const modem: ModemId = isModemId(modemIn) ? modemIn : DEFAULT_MODEM;
  const pins: BoardPins = io && !sameIoCounts(io, ioCountsOfPins(DEFAULT_PINS[mcu])) ? pinsForCounts(mcu, io) : JSON.parse(JSON.stringify(DEFAULT_PINS[mcu]));
  const placed = ioCountsOfPins(pins);
  const custom = !sameIoCounts(placed, ioCountsOfPins(DEFAULT_PINS[mcu]));
  const v = validatePins(pins, mcu);
  return {
    id: '', code: defaultProfileCode(mcu, modem), hardwareRevision: defaultProfileRevision(placed, mcu),
    name: custom ? `Default ${mcu} pinout, ${asciiIo(placed)} (no custom PCB profile)` : `Default ${mcu} pinout (no custom PCB profile)`, mcu, modem, hasWifiMac: MCU_CATALOG[mcu].hasWifiMac,
    description: null, status: 'active', isDefault: false, pinoutHash: sha256Hex(canonicalPins(pins)), pins,
    clonedFrom: null, warnings: v.warnings, synthetic: true, errors: v.errors,
  };
}

/**
 * The profile the firmware files are generated from: the selected saved profile, otherwise the
 * default pinout for the chosen MCU + module ('' = the catalog default ESP32 / EC200U-CN), with
 * the requested I/O mix when one is given (Register Controller's I/O profile selector).
 */
export function resolveFirmwareProfile(selected: BoardProfileView | null | undefined, mcu: McuId | '', modem: ModemId | '', io?: IoCounts | null): FirmwareProfile {
  if (selected) return { ...selected, synthetic: false, errors: [] };
  return synthesizeDefaultProfile(mcu, modem, io);
}

// ─── Starter sketch (.ino) ────────────────────────────────────────────────────

/** Arduino sketch name from the Controller ID: letters, digits and _ only (folder = file name). */
export function sketchName(controllerId: string | null | undefined): string {
  const s = (controllerId ?? '').trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  return /^[A-Za-z0-9]/.test(s) ? s : 'spaceiot_controller';
}
export const sketchFilename = (controllerId: string | null | undefined) => `${sketchName(controllerId)}.ino`;
export const sketchDownload = (controllerId: string | null | undefined, text: string) => ({ filename: sketchFilename(controllerId), type: 'text/x-arduino', text });

export interface SketchInput {
  profile: Pick<BoardProfileView, 'code' | 'hardwareRevision' | 'pins'> & Partial<Pick<BoardProfileView, 'mcu' | 'modem'>>;
  controllerId?: string | null;
  controllerLabel?: string | null;
}

/** How the sketch reaches the modem UART on this MCU. */
export function modemPortFor(mcuIn: McuId | string | null | undefined, pins: BoardPins): { kind: 'hardware' | 'software'; name: string; decl: string[]; begin: string[] } {
  const m = mcuSpec(mcuIn);
  const rx = pins.modem.rxGpio;
  const unitName = () => (m.uart.kind === 'units' ? m.uart.units.find((u) => u.rx.includes(rx))?.name ?? m.uart.units[0].name : 'Serial1');
  switch (m.family) {
    case 'esp32':
      return { kind: 'hardware', name: 'HardwareSerial(1)', decl: ['HardwareSerial modemPort(1);  // UART1 on the MODEM_RX_PIN / MODEM_TX_PIN GPIOs'], begin: ['  modemPort.begin(MODEM_BAUD, SERIAL_8N1, MODEM_RX_PIN, MODEM_TX_PIN);'] };
    case 'esp8266':
    case 'avr':
      if (m.uart.kind === 'soft') {
        return {
          kind: 'software', name: 'SoftwareSerial',
          decl: ['#include <SoftwareSerial.h>', 'SoftwareSerial modemPort(MODEM_RX_PIN, MODEM_TX_PIN);  // SoftwareSerial: MODEM_BAUD, not 115200'],
          begin: [
            '  modemPort.begin(MODEM_BAUD);',
            '  // A modem still at its 115200 factory default is moved to MODEM_BAUD once (saved with &W).',
            '  if (modem.begin() != SPACEIOT_OK) {',
            '    modemPort.begin(115200);',
            '    modemPort.print(F("AT+IPR="));',
            '    modemPort.print((unsigned long)MODEM_BAUD);',
            '    modemPort.print(F(";&W\\r"));',
            '    delay(300);',
            '    modemPort.begin(MODEM_BAUD);',
            '  }',
          ],
        };
      }
      // ATmega2560: Serial1 (RX 19), Serial2 (RX 17) or Serial3 (RX 15).
      return { kind: 'hardware', name: unitName(), decl: [`#define modemPort ${unitName()}  // hardware UART on ${pinLabel(m.id, rx)}`], begin: ['  modemPort.begin(MODEM_BAUD);'] };
    case 'stm32':
      return { kind: 'hardware', name: `HardwareSerial (${unitName()})`, decl: [`HardwareSerial modemPort(MODEM_RX_PIN, MODEM_TX_PIN);  // ${unitName()}`], begin: ['  modemPort.begin(MODEM_BAUD);'] };
    case 'rp2040': {
      const port = unitName().includes('Serial2') ? 'Serial2' : 'Serial1';
      return { kind: 'hardware', name: port, decl: [`#define modemPort ${port}  // ${unitName()}`], begin: ['  modemPort.setRX(MODEM_RX_PIN);', '  modemPort.setTX(MODEM_TX_PIN);', '  modemPort.begin(MODEM_BAUD);'] };
    }
    default:
      return { kind: 'hardware', name: 'Serial1', decl: ['#define modemPort Serial1  // D0 RX / D1 TX (USB is a separate port)'], begin: ['  modemPort.begin(MODEM_BAUD);'] };
  }
}

/** A complete Arduino sketch for the profile's MCU + 4G module; config.h goes in the same folder. */
export function generateSketch(input: SketchInput): string {
  const mcu = mcuSpec(input.profile.mcu);
  const modem = modemSpec(input.profile.modem);
  const pins = input.profile.pins;
  const port = modemPortFor(mcu.id, pins);
  const name = sketchName(input.controllerId);
  const ascii = (s: string) => s.replace(/[^\x20-\x7e]/g, '').replace(/\*\//g, '* /');
  const p = (n: number) => pinLabel(mcu.id, n);
  const io = ioCountsOfPins(pins);
  const L: string[] = [];
  L.push('/*');
  L.push(`  ${name}.ino - SpaceIoT 4G I/O controller: ${mcu.name} + ${modem.name}`);
  if (input.controllerLabel) L.push(`  Controller: ${ascii(input.controllerLabel)}`);
  L.push(`  Board profile: ${ascii(input.profile.code)} ${ascii(input.profile.hardwareRevision)}`);
  L.push('');
  L.push(`  1. Put this file and the generated config.h in a folder named ${name}/ (Arduino needs the`);
  L.push('     folder and the .ino to share a name). Never commit config.h: it holds a token / password.');
  L.push('  2. Install the SpaceIoT library (firmware/libraries/SpaceIoT) into your Arduino libraries folder.');
  L.push(`  3. Board: ${mcu.fqbn}. Upload, then open the serial monitor at 115200 baud.`);
  L.push('');
  L.push(`  Modem: ${modem.id} TX -> ${p(pins.modem.rxGpio)}, ${modem.id} RX <- ${p(pins.modem.txGpio)} (${port.name})${mcu.logicVolts === 5 ? ', through a 5 V level shifter' : ''}.`);
  L.push(`  I/O: ${asciiIo(io)} (SPACEIOT_*_COUNT in config.h; a type with 0 channels is compiled out).`);
  const groups = [
    io.di ? `DI ${pins.di.map((x) => p(x.gpio)).join(' ')}` : '',
    io.do ? `DO ${pins.do.map((x) => p(x.gpio)).join(' ')}` : '',
    io.ai ? `AI ${pins.ai.map((x) => p(x.gpio)).join(' ')}` : '',
    io.ao ? `AO ${pins.ao.map((x) => p(x.gpio)).join(' ')} (${mcu.ao.kind === 'dac' ? 'DAC' : 'PWM'})` : '',
  ].filter(Boolean);
  L.push(`  ${groups.join(' | ')}`);
  L.push(`  Identity at bootstrap: ${mcu.hasWifiMac ? 'Wi-Fi MAC + IMEI (+ ICCID)' : 'IMEI + SIM ICCID (no Wi-Fi MAC)'}.`);
  for (const note of modem.notes) {
    L.push('');
    L.push(`  NOTE (${modem.id}): ${note}`);
  }
  L.push('*/');
  L.push('#include <SpaceIoTDefs.h>');
  L.push('#include "config.h"');
  L.push('#include <SpaceIoT.h>');
  L.push('#include <SpaceIoTBoard.h>');
  if (mcu.family === 'esp32') L.push('#if __has_include(<esp_mac.h>)', '#include <esp_mac.h>', '#else', '#include <esp_system.h>', '#endif');
  if (mcu.family === 'esp8266') L.push('#include <ESP8266WiFi.h>');
  L.push('');
  L.push(`#if !defined(${catalogMacro('MCU', mcu.id)}) || !defined(${catalogMacro('MODEM', modem.id)})`);
  L.push(`#error "config.h is for another MCU / 4G module: regenerate it for ${mcu.id} + ${modem.id}."`);
  L.push('#endif');
  L.push('');
  L.push('#if !defined(SPACEIOT_DI_COUNT) || !defined(SPACEIOT_DO_COUNT) || !defined(SPACEIOT_AI_COUNT) || !defined(SPACEIOT_AO_COUNT)');
  L.push('#error "config.h has no SPACEIOT_*_COUNT channel counts: regenerate it in SpaceIoT."');
  L.push('#endif');
  L.push('');
  L.push('#define FW_VERSION "spaceiot-lib-" SPACEIOT_LIBRARY_VERSION');
  L.push('#define TELEMETRY_EVERY_MS 10000UL');
  L.push('#define RETRY_EVERY_MS 60000UL');
  L.push('');
  L.push(...port.decl);
  L.push('AtTransport at(modemPort);');
  L.push(`SpaceIoTSelectedModem modem(at);  // SpaceIoT ${modem.vendor} driver`);
  L.push(`SpaceIoTDefaultStorage storage;    // ${mcu.storage === 'nvs' ? 'NVS (Preferences)' : mcu.storage === 'eeprom' ? 'EEPROM' : 'flash (EEPROM emulation)'}`);
  L.push('SpaceIoTClient client(modem, storage);');
  L.push('SpaceIoTBoard board;');
  L.push('');
  L.push('static SpaceIoTSettings settings;');
  if (mcu.hasWifiMac) L.push('static char macText[18];');
  L.push('static uint32_t lastTelemetry = 0, nextAttempt = 0, uptimeS = 0, uptimeMark = 0;');
  L.push('');
  if (mcu.hasWifiMac) {
    L.push('static void readMac() {');
    L.push('  uint8_t m[6] = {0};');
    L.push(mcu.family === 'esp32' ? '  esp_read_mac(m, ESP_MAC_WIFI_STA);' : '  WiFi.macAddress(m);');
    L.push('  snprintf(macText, sizeof(macText), "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);');
    L.push('}');
    L.push('');
  }
  L.push('static void loadSettings() {');
  L.push('  settings.boardProfileCode = BOARD_PROFILE_CODE;');
  L.push('  settings.hardwareRevision = BOARD_HW_REV;');
  L.push('  settings.pinoutHash = BOARD_PINOUT_HASH;');
  L.push('  settings.firmwareVersion = FW_VERSION;');
  L.push('#if PROVISIONING_MODE == PROVISIONING_ZERO_TOUCH');
  L.push('  settings.provisioningToken = PROVISIONING_TOKEN;');
  L.push('  settings.bootstrapHost = BOOTSTRAP_HOST;');
  L.push('  settings.bootstrapPort = BOOTSTRAP_PORT;');
  L.push('  settings.bootstrapPath = BOOTSTRAP_PATH;');
  L.push('  settings.bootstrapCaFile = BOOTSTRAP_TLS_CA_FILE;');
  L.push('#else');
  L.push('  settings.ctrlId = CTRL_ID;');
  L.push('  settings.mqttPassword = CTRL_MQTT_PASSWORD;');
  L.push('#endif');
  L.push('  settings.mqttHost = MQTT_HOST;');
  L.push('  settings.mqttPort = MQTT_PORT;');
  L.push('  settings.mqttTls = MQTT_USE_TLS != 0;');
  L.push('  settings.mqttCaFile = MQTT_TLS_CA_FILE;');
  L.push('  settings.keepAliveS = MQTT_KEEPALIVE_S;');
  L.push('  settings.apn = CELL_APN;');
  L.push('  settings.apnUser = CELL_APN_USER;');
  L.push('  settings.apnPass = CELL_APN_PASS;');
  L.push(mcu.hasWifiMac ? '  settings.macAddress = macText;' : '  settings.macAddress = nullptr;  // no Wi-Fi MAC: the server identifies this board by IMEI + ICCID');
  L.push('  settings.aoFullScaleV = AO_FULL_SCALE_V;');
  L.push('}');
  L.push('');
  L.push('// One line per telemetry sample on the serial monitor; only the channel types this board has.');
  L.push('static void logSample(const SpaceIoTIoState& s) {');
  L.push('#if SPACEIOT_DI_COUNT > 0');
  L.push('  Serial.print(F("DI"));');
  L.push("  for (uint8_t i = 0; i < SPACEIOT_DI_COUNT; ++i) { Serial.print(' '); Serial.print(s.di[i]); }");
  L.push('#endif');
  L.push('#if SPACEIOT_DO_COUNT > 0');
  L.push('  Serial.print(F(" DO"));');
  L.push("  for (uint8_t i = 0; i < SPACEIOT_DO_COUNT; ++i) { Serial.print(' '); Serial.print(s.dout[i]); }");
  L.push('#endif');
  L.push('#if SPACEIOT_AI_COUNT > 0');
  L.push('  Serial.print(F(" AI"));');
  L.push("  for (uint8_t i = 0; i < SPACEIOT_AI_COUNT; ++i) { Serial.print(' '); Serial.print(s.aiV[i], 3); }");
  L.push('#endif');
  L.push('#if SPACEIOT_AO_COUNT > 0');
  L.push('  Serial.print(F(" AO"));');
  L.push("  for (uint8_t i = 0; i < SPACEIOT_AO_COUNT; ++i) { Serial.print(' '); Serial.print(s.aoV[i], 2); }");
  L.push('#endif');
  L.push('  (void)s;');
  L.push('  Serial.println();');
  L.push('}');
  L.push('');
  L.push('void setup() {');
  L.push('  board.begin();  // outputs OFF before anything else');
  L.push('  Serial.begin(115200);');
  L.push('  Serial.println(F("SpaceIoT " FW_VERSION " - " BOARD_PROFILE_CODE " " BOARD_HW_REV));');
  if (mcu.hasWifiMac) L.push('  readMac();');
  L.push('  loadSettings();');
  L.push(...port.begin);
  L.push('  modem.powerOn(MODEM_PWRKEY_PIN, MODEM_STATUS_PIN);');
  L.push('  if (client.begin(settings) != SPACEIOT_OK) Serial.println(F("config.h: invalid credentials / settings"));');
  L.push('#if SPACEIOT_DO_COUNT > 0 || SPACEIOT_AO_COUNT > 0');
  L.push('  client.setCommandHandler(&SpaceIoTBoard::apply, &board);  // DO relay / AO commands');
  L.push('#else');
  L.push('  // No outputs on this board: every command is refused with an ACK ("no_handler").');
  L.push('#endif');
  L.push('}');
  L.push('');
  L.push('void loop() {');
  L.push('  const uint32_t now = millis();');
  L.push('  uptimeS += (now - uptimeMark) / 1000UL;');
  L.push('  uptimeMark = now - (now - uptimeMark) % 1000UL;');
  L.push('');
  L.push('  client.loop();');
  L.push('  board.failsafe(client.connected());');
  L.push('');
  L.push('  if (!client.connected() && (int32_t)(now - nextAttempt) >= 0) {');
  L.push('    const int r = client.connect();  // network, bootstrap when needed, TLS MQTT');
  L.push('    if (r == SPACEIOT_OK) {');
  L.push('      Serial.print(F("connected as "));');
  L.push('      Serial.println(client.ctrlId());');
  L.push('      lastTelemetry = now - TELEMETRY_EVERY_MS;');
  L.push('    } else {');
  L.push('      Serial.print(F("connect failed: "));');
  L.push('      Serial.print(spaceiotErrorName(r));');
  L.push('      if (client.lastHttpStatus()) {');
  L.push('        Serial.print(F(" HTTP "));');
  L.push('        Serial.print(client.lastHttpStatus());');
  L.push("        Serial.print(' ');");
  L.push('        Serial.print(client.lastServerCode());  // e.g. CONTROLLER_PENDING_APPROVAL');
  L.push('      }');
  L.push('      Serial.println();');
  L.push('      nextAttempt = millis() + RETRY_EVERY_MS;');
  L.push('    }');
  L.push('  }');
  L.push('');
  L.push('  if (client.connected() && now - lastTelemetry >= TELEMETRY_EVERY_MS) {');
  L.push('    lastTelemetry = now;');
  L.push('    const SpaceIoTIoState& sample = board.sample();');
  L.push('    client.publishState(sample, uptimeS);');
  L.push('    logSample(sample);');
  L.push('  }');
  L.push('}');
  return `${L.join('\n')}\n`;
}
