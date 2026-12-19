/**
 * Board profiles / pinout library (Fleet commissioning) — PURE: no database or network.
 *
 * A profile is one immutable hardware revision of a PCB (code + hardwareRevision). Its pin map is
 * validated against its MCU's rules (hardwareCatalog.ts) and fingerprinted with `pinoutHash` = SHA-256 of a canonical JSON
 * of the pins, so a v1 firmware/config can never be paired with a v2 board unnoticed: the hash is
 * compiled into config.h, reported by the firmware at bootstrap and compared with the controller's
 * expected hash. The same canonical form is implemented in frontend lib/boardProfiles.ts.
 */
import crypto from 'crypto';
import { CHANNEL_COUNTS, CHANNEL_LIMITS, DEFAULT_MCU, validatePinMap } from './hardwareCatalog';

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
 * A profile describes how many channels of each type the PCB has (0 to CHANNEL_LIMITS each, at
 * least one in total) and WHERE they are wired. CHANNEL_COUNTS is the standard 4 DI / 4 DO /
 * 2 AI / 2 AO mix of the seeded reference boards. A controller registered with a profile takes
 * its I/O counts from the profile's pin lists (controllerProtocol ioCountsOfPins).
 */
export { CHANNEL_COUNTS, CHANNEL_LIMITS };

/**
 * Hardware rules for the profile's MCU (services/hardwareCatalog.ts; ESP32 when omitted). Errors
 * block saving: reserved pins (ESP32 flash 6–11, AVR D0/D1 serial, STM32 USB/SWD …), non-existent
 * pins, a pin used twice, input-only pins on DO / AO / modem TX / PWRKEY, AO without a DAC/PWM pin,
 * AI without an ADC, unsupported internal pulls, a modem UART the MCU cannot use, bad channel names
 * or counts (more than CHANNEL_LIMITS of a type, or no channel at all). Warnings (strapping pins …)
 * are shown but allowed.
 */
export function validatePins(pins: BoardPins, mcu: unknown = DEFAULT_MCU): PinValidation {
  return validatePinMap(pins, mcu);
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
  mcu: 'ESP32' as const,
  modem: 'EC200U-CN' as const,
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

/**
 * Reference profile for the SpaceIoT library example firmware/libraries/SpaceIoT/examples/
 * ATmega328P_4G_SCADA (Arduino Uno / Nano + EC200U-CN). The ATmega328P has no Wi-Fi MAC, so its
 * controllers bootstrap with IMEI + ICCID. D0/D1 stay free for USB Serial; the modem is on
 * SoftwareSerial D7 (RX) / D8 (TX); AO are PWM pins D9/D10 (Timer1).
 */
export const AVR_REFERENCE_PROFILE = {
  code: 'SPACEIOT_4G_IO_AVR',
  hardwareRevision: 'v1.0',
  name: 'SpaceIoT 4G I/O reference (ATmega328P + EC200U-CN)',
  mcu: 'ATmega328P' as const,
  modem: 'EC200U-CN' as const,
  description: 'Matches the SpaceIoT library example ATmega328P_4G_SCADA: DI D2–D5 (internal pull-up, active LOW), DO D6/D11/D12/D13, AI A0/A1, AO D9/D10 (PWM), modem SoftwareSerial RX D7 / TX D8, PWRKEY A2, STATUS A3.',
  pins: {
    di: [
      { channel: 'DI1', gpio: 2, pullup: true, activeLow: true }, { channel: 'DI2', gpio: 3, pullup: true, activeLow: true },
      { channel: 'DI3', gpio: 4, pullup: true, activeLow: true }, { channel: 'DI4', gpio: 5, pullup: true, activeLow: true },
    ],
    do: [{ channel: 'DO1', gpio: 6 }, { channel: 'DO2', gpio: 11 }, { channel: 'DO3', gpio: 12 }, { channel: 'DO4', gpio: 13 }],
    ai: [{ channel: 'AI1', gpio: 14 }, { channel: 'AI2', gpio: 15 }],
    ao: [{ channel: 'AO1', gpio: 9 }, { channel: 'AO2', gpio: 10 }],
    modem: { rxGpio: 7, txGpio: 8, pwrKeyGpio: 16, statusGpio: 17 },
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
