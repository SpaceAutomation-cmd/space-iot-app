/**
 * ESP32 board profiles / pinout library (Fleet commissioning) — PURE: no database or network.
 *
 * A profile is one immutable hardware revision of a PCB (code + hardwareRevision). Its pin map is
 * validated against ESP32 rules and fingerprinted with `pinoutHash` = SHA-256 of a canonical JSON
 * of the pins, so a v1 firmware/config can never be paired with a v2 board unnoticed: the hash is
 * compiled into config.h, reported by the firmware at bootstrap and compared with the controller's
 * expected hash. The same canonical form is implemented in frontend lib/boardProfiles.ts.
 */
import crypto from 'crypto';

export interface DigitalInPin { channel: string; gpio: number; activeLow?: boolean; pullup?: boolean; pulldown?: boolean }
export interface DigitalOutPin { channel: string; gpio: number; activeLow?: boolean }
export interface AnalogPin { channel: string; gpio: number }
export interface ModemPins { rxGpio: number; txGpio: number; pwrKeyGpio?: number | null; statusGpio?: number | null }
export interface BoardPins { di: DigitalInPin[]; do: DigitalOutPin[]; ai: AnalogPin[]; ao: AnalogPin[]; modem: ModemPins }

export const PROFILE_CODE_REGEX = /^[A-Z0-9][A-Z0-9_]{1,39}$/;
export const HW_REVISION_REGEX = /^v\d{1,3}(\.\d{1,3}){0,2}[a-z0-9-]{0,12}$/;

/** GPIOs that exist on the ESP32 (WROOM/WROVER): 0–39 without 20, 24, 28–31. */
export const ESP32_GPIOS = Array.from({ length: 40 }, (_, i) => i).filter((g) => ![20, 24, 28, 29, 30, 31].includes(g));
/** SPI flash — never usable. */
export const FLASH_GPIOS = [6, 7, 8, 9, 10, 11];
/** Input-only, no internal pull-up/down. */
export const INPUT_ONLY_GPIOS = [34, 35, 36, 37, 38, 39];
export const DAC_GPIOS = [25, 26];
export const ADC_GPIOS = [32, 33, 34, 35, 36, 37, 38, 39, 0, 2, 4, 12, 13, 14, 15, 25, 26, 27];
/** Boot-strapping pins: usable, but the board may not boot if they are pulled the wrong way. */
export const STRAPPING_GPIOS = [0, 2, 5, 12, 15];

export interface PinIssue { path: string; code: string; message: string }
export interface PinValidation { errors: PinIssue[]; warnings: PinIssue[] }

/**
 * Channel counts are fixed by the telemetry protocol of the only controller model
 * (io-4di4do-2ai2ao: 4 DI, 4 DO, 2 AI, 2 AO) — a profile describes WHERE they are wired.
 */
export const CHANNEL_COUNTS = { di: 4, do: 4, ai: 2, ao: 2 } as const;

/**
 * Hardware rules. Errors block saving: flash pins 6–11, non-existent GPIOs, a GPIO used twice,
 * input-only pins (34–39) on DO / AO / modem TX / PWRKEY, AO without a DAC, AI without an ADC,
 * pull-up/down on 34–39, bad channel names or counts. Warnings (strapping pins) are shown but allowed.
 */
export function validatePins(pins: BoardPins): PinValidation {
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
  const channels = (kind: 'di' | 'do' | 'ai' | 'ao', list: Array<{ channel: string }>) => {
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
    if ((p?.pullup || p?.pulldown) && INPUT_ONLY_GPIOS.includes(p?.gpio)) {
      errors.push({ path: `di.${i}`, code: 'NO_INTERNAL_PULL', message: `GPIO ${p.gpio} has no internal pull-up/down; use an external resistor` });
    }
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

const bool = (v: unknown) => v === true;
const optGpio = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/**
 * Canonical pin map: fixed key order, channels in order, defaults made explicit, nothing else
 * (names, descriptions and status never affect the hash).
 */
export function canonicalPins(p: BoardPins): string {
  const canon = {
    di: (p.di ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio, activeLow: bool(x.activeLow), pullup: bool(x.pullup), pulldown: bool(x.pulldown) })),
    do: (p.do ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio, activeLow: bool(x.activeLow) })),
    ai: (p.ai ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio })),
    ao: (p.ao ?? []).map((x) => ({ channel: x.channel, gpio: x.gpio })),
    modem: { rxGpio: p.modem?.rxGpio, txGpio: p.modem?.txGpio, pwrKeyGpio: optGpio(p.modem?.pwrKeyGpio), statusGpio: optGpio(p.modem?.statusGpio) },
  };
  return JSON.stringify(canon);
}

/** SHA-256 (hex, 64 chars) of the canonical pin map. */
export const pinoutHash = (p: BoardPins): string => crypto.createHash('sha256').update(canonicalPins(p)).digest('hex');
export const PINOUT_HASH_REGEX = /^[0-9a-f]{64}$/;

/** The pin map of firmware/spaceiot_4g_io_controller (prototype ESP32 DevKit + EC200U). */
export const DEFAULT_PROFILE = {
  code: 'SPACEIOT_4G_IO',
  hardwareRevision: 'v1.0',
  name: 'SpaceIoT 4G I/O controller (ESP32 DevKit + EC200U-CN prototype)',
  mcu: 'ESP32',
  modem: 'EC200U-CN',
  description: 'Matches firmware/spaceiot_4g_io_controller: DI 32/33 (internal pull-down), 36/39 (external pull-down), DO 18/19/21/22, AI 34/35, AO 25/26 (DAC), modem UART2 RX 16 / TX 17.',
  pins: {
    di: [
      { channel: 'DI1', gpio: 32, pulldown: true }, { channel: 'DI2', gpio: 33, pulldown: true },
      { channel: 'DI3', gpio: 36 }, { channel: 'DI4', gpio: 39 },
    ],
    do: [{ channel: 'DO1', gpio: 18 }, { channel: 'DO2', gpio: 19 }, { channel: 'DO3', gpio: 21 }, { channel: 'DO4', gpio: 22 }],
    ai: [{ channel: 'AI1', gpio: 34 }, { channel: 'AI2', gpio: 35 }],
    ao: [{ channel: 'AO1', gpio: 25 }, { channel: 'AO2', gpio: 26 }],
    modem: { rxGpio: 16, txGpio: 17 },
  } as BoardPins,
};

// ─── Hardware identifiers ─────────────────────────────────────────────────────

/** "aa-bb-cc-dd-ee-ff" / "AABBCCDDEEFF" / "aa:bb:…" → "AA:BB:CC:DD:EE:FF"; null if not a MAC. */
export function normalizeMac(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const hex = raw.trim().replace(/[:\-.\s]/g, '').toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex) || hex === '000000000000' || hex === 'FFFFFFFFFFFF') return null;
  return hex.match(/.{2}/g)!.join(':');
}

/** ICCID: 18–22 digits (an optional trailing F from some modems is dropped); null otherwise. */
export function normalizeIccid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().replace(/\s/g, '').toUpperCase().replace(/F$/, '');
  return /^\d{18,22}$/.test(v) ? v : null;
}

export const APN_REGEX = /^[A-Za-z0-9][A-Za-z0-9.\-_]{0,62}$/;
