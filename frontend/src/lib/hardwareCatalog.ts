/**
 * Controller hardware catalog (Firmware Library Phase 1): 10 MCUs × 10 4G modules, per-MCU pin
 * rules, pin labels and config.h macro names — PURE, used by the Board Pinout Library, the
 * Register Controller modal and the config.h generator.
 *
 * The section between the SHARED markers is text-identical to backend/src/services/hardwareCatalog.ts
 * (tests/firmwareCatalog.test.mjs fails otherwise). The server validates every saved pin map again.
 *
 * Pin numbers are the numbers the Arduino core for that MCU uses:
 *   ESP32 / ESP32-S3 / ESP32-C3 / RP2040  GPIO numbers
 *   ESP8266                               GPIO 0–16, A0 = 17
 *   ATmega328P / RA4M1                    D0–D13 = 0–13, A0–A5 = 14–19 (Arduino Uno layout)
 *   ATmega2560                            D0–D53 = 0–53, A0–A15 = 54–69 (Arduino Mega layout)
 *   STM32                                 port × 16 + bit (PA0 = 0, PB0 = 16, PC13 = 45, PD2 = 50 …)
 */

// ─── BEGIN SHARED HARDWARE CATALOG ────────────────────────────────────────────

export const MCU_IDS = ['ESP32', 'ESP32-S3', 'ESP32-C3', 'ESP8266', 'ATmega328P', 'ATmega2560', 'STM32F103C8', 'STM32F407', 'RP2040', 'RA4M1'] as const;
export type McuId = typeof MCU_IDS[number];
export const MODEM_IDS = ['EC200U-CN', 'EC200A', 'EC25', 'EG25-G', 'SIM7600G-H', 'SIM7600E-H', 'A7670E', 'A7672S', 'L610', 'NL668'] as const;
export type ModemId = typeof MODEM_IDS[number];
export const DEFAULT_MCU: McuId = 'ESP32';
export const DEFAULT_MODEM: ModemId = 'EC200U-CN';

export type McuFamily = 'esp32' | 'esp8266' | 'avr' | 'stm32' | 'rp2040' | 'renesas';
export type PinStyle = 'gpio' | 'esp8266' | 'uno' | 'mega' | 'stm32' | 'rp2040';
/** A rule that applies to a set of pins; `{pin}` in the message is replaced by the pin label. */
export interface PinRule { pins: number[]; code: string; message: string }
export interface UartUnit { name: string; rx: number[]; tx: number[] }
export interface McuSpec {
  id: McuId;
  name: string;
  family: McuFamily;
  fqbn: string;
  /** Has a factory Wi-Fi MAC; boards without one authenticate at bootstrap by IMEI + ICCID. */
  hasWifiMac: boolean;
  storage: 'nvs' | 'eeprom' | 'flash';
  logicVolts: 3.3 | 5;
  ramBytes: number;
  flashBytes: number;
  pinStyle: PinStyle;
  /** Every pin that exists and may be wired. */
  pins: number[];
  /** Pins that are errors to use at all (flash, USB, SWD, the USB serial port …). */
  reserved: PinRule[];
  inputOnly: number[];
  /** Pins that are analog inputs only (no digital I/O). */
  analogOnly: number[];
  adc: number[];
  ao: { kind: 'dac' | 'pwm'; pins: number[]; message: string };
  pullUp: number[];
  pullDown: number[];
  warnings: PinRule[];
  /** Modem UART: any pins (GPIO matrix), SoftwareSerial (any RX except `rxExclude`) or fixed hardware units. */
  uart: { kind: 'any' } | { kind: 'soft'; rxExclude: number[] } | { kind: 'units'; units: UartUnit[] };
  modemBaud: number;
  /** SpaceIoT library support in Phase 1. */
  library: 'supported' | 'experimental';
  notes: string[];
}
export interface ModemSpec {
  id: ModemId;
  name: string;
  vendor: 'Quectel' | 'SIMCom' | 'Fibocom' | 'Neoway';
  family: 'quectel' | 'simcom' | 'fibocom' | 'neoway';
  lteCategory: 'Cat 1' | 'Cat 1 bis' | 'Cat 4';
  /** SpaceIoT library driver (every catalogued module has a full driver: Quectel, SIMCom, Fibocom, Neoway). */
  driver: 'supported';
  /** Where the TLS CA certificate is stored on the module file system. */
  caFile: string;
  notes: string[];
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const without = (list: number[], drop: number[]) => list.filter((p) => !drop.includes(p));
const stm = (port: string, bit: number) => 'ABCDE'.indexOf(port) * 16 + bit;

const ESP32_PINS = without(range(0, 39), [20, 24, 28, 29, 30, 31]);
const ESP32_S3_PINS = [...range(0, 21), ...range(26, 48)];
const STM32F103_PINS = [...range(0, 31), 45, 46, 47];
const STM32F407_PINS = range(0, 79);

export const MCU_CATALOG: Record<McuId, McuSpec> = {
  'ESP32': {
    id: 'ESP32', name: 'ESP32 (WROOM-32)', family: 'esp32', fqbn: 'esp32:esp32:esp32', hasWifiMac: true, storage: 'nvs', logicVolts: 3.3,
    ramBytes: 327680, flashBytes: 4194304, pinStyle: 'gpio', pins: ESP32_PINS,
    reserved: [{ pins: range(6, 11), code: 'GPIO_FLASH_RESERVED', message: '{pin} is wired to the SPI flash (GPIO 6–11 are reserved)' }],
    inputOnly: range(34, 39), analogOnly: [],
    adc: [32, 33, 34, 35, 36, 37, 38, 39, 0, 2, 4, 12, 13, 14, 15, 25, 26, 27],
    ao: { kind: 'dac', pins: [25, 26], message: 'Analog outputs need a DAC pin (GPIO 25 or 26), not {pin}' },
    pullUp: without(ESP32_PINS, range(34, 39)), pullDown: without(ESP32_PINS, range(34, 39)),
    warnings: [{ pins: [0, 2, 5, 12, 15], code: 'GPIO_STRAPPING', message: '{pin} is a boot strapping pin; check the external circuit does not change the boot mode' }],
    uart: { kind: 'any' }, modemBaud: 115200, library: 'supported', notes: [],
  },
  'ESP32-S3': {
    id: 'ESP32-S3', name: 'ESP32-S3', family: 'esp32', fqbn: 'esp32:esp32:esp32s3', hasWifiMac: true, storage: 'nvs', logicVolts: 3.3,
    ramBytes: 524288, flashBytes: 8388608, pinStyle: 'gpio', pins: ESP32_S3_PINS,
    reserved: [{ pins: range(26, 32), code: 'GPIO_FLASH_RESERVED', message: '{pin} is wired to the SPI flash / PSRAM (GPIO 26–32 are reserved)' }],
    inputOnly: [], analogOnly: [], adc: range(1, 20),
    ao: { kind: 'pwm', pins: without(ESP32_S3_PINS, range(26, 32)), message: '{pin} cannot drive a PWM analog output' },
    pullUp: ESP32_S3_PINS, pullDown: ESP32_S3_PINS,
    warnings: [
      { pins: [0, 3, 45, 46], code: 'GPIO_STRAPPING', message: '{pin} is a boot strapping pin; check the external circuit does not change the boot mode' },
      { pins: range(33, 37), code: 'GPIO_PSRAM', message: '{pin} is used by octal PSRAM on N8R8 / N16R8 modules' },
      { pins: [19, 20], code: 'GPIO_USB', message: '{pin} is the native USB D-/D+ pin' },
    ],
    uart: { kind: 'any' }, modemBaud: 115200, library: 'supported', notes: ['No DAC: AO1/AO2 are PWM outputs (add an RC filter for 0–10 V stages).'],
  },
  'ESP32-C3': {
    id: 'ESP32-C3', name: 'ESP32-C3', family: 'esp32', fqbn: 'esp32:esp32:esp32c3', hasWifiMac: true, storage: 'nvs', logicVolts: 3.3,
    ramBytes: 409600, flashBytes: 4194304, pinStyle: 'gpio', pins: range(0, 21),
    reserved: [{ pins: range(12, 17), code: 'GPIO_FLASH_RESERVED', message: '{pin} is wired to the SPI flash (GPIO 12–17 are reserved)' }],
    inputOnly: [], analogOnly: [], adc: range(0, 4),
    ao: { kind: 'pwm', pins: without(range(0, 21), range(12, 17)), message: '{pin} cannot drive a PWM analog output' },
    pullUp: range(0, 21), pullDown: range(0, 21),
    warnings: [
      { pins: [2, 8, 9], code: 'GPIO_STRAPPING', message: '{pin} is a boot strapping pin; check the external circuit does not change the boot mode' },
      { pins: [18, 19], code: 'GPIO_USB', message: '{pin} is the native USB D-/D+ pin' },
    ],
    uart: { kind: 'any' }, modemBaud: 115200, library: 'supported', notes: ['No DAC: AO1/AO2 are PWM outputs.'],
  },
  'ESP8266': {
    id: 'ESP8266', name: 'ESP8266 (ESP-12E / NodeMCU)', family: 'esp8266', fqbn: 'esp8266:esp8266:nodemcuv2', hasWifiMac: true, storage: 'eeprom', logicVolts: 3.3,
    ramBytes: 81920, flashBytes: 4194304, pinStyle: 'esp8266', pins: range(0, 17),
    reserved: [{ pins: range(6, 11), code: 'GPIO_FLASH_RESERVED', message: '{pin} is wired to the SPI flash (GPIO 6–11 are reserved)' }],
    inputOnly: [], analogOnly: [17], adc: [17],
    ao: { kind: 'pwm', pins: without(range(0, 15), range(6, 11)), message: '{pin} cannot drive a PWM analog output (GPIO 16 and A0 have no PWM)' },
    pullUp: range(0, 15), pullDown: [16],
    warnings: [
      { pins: [0, 2, 15], code: 'GPIO_STRAPPING', message: '{pin} is a boot strapping pin; check the external circuit does not change the boot mode' },
      { pins: [1, 3], code: 'GPIO_USB_SERIAL', message: '{pin} is the USB serial port (TX0 / RX0)' },
    ],
    uart: { kind: 'soft', rxExclude: [16, 17] }, modemBaud: 57600, library: 'experimental',
    notes: ['One ADC input only (A0): a 2-AI profile needs an external ADC, which Phase 1 does not support.'],
  },
  'ATmega328P': {
    id: 'ATmega328P', name: 'ATmega328P (Arduino Uno / Nano)', family: 'avr', fqbn: 'arduino:avr:uno', hasWifiMac: false, storage: 'eeprom', logicVolts: 5,
    ramBytes: 2048, flashBytes: 32768, pinStyle: 'uno', pins: range(0, 19),
    reserved: [{ pins: [0, 1], code: 'GPIO_SERIAL_RESERVED', message: '{pin} is the hardware Serial / USB port (D0 RX, D1 TX); use D2–D13 or A0–A5' }],
    inputOnly: [], analogOnly: [], adc: range(14, 19),
    ao: { kind: 'pwm', pins: [3, 5, 6, 9, 10, 11], message: 'Analog outputs need a PWM pin (D3, D5, D6, D9, D10, D11), not {pin}' },
    pullUp: range(0, 19), pullDown: [],
    warnings: [],
    uart: { kind: 'soft', rxExclude: [0, 1] }, modemBaud: 9600, library: 'supported',
    notes: ['5 V logic: the modem UART needs a level shifter.', 'The modem runs on SoftwareSerial at 9600 baud (set once with AT+IPR=9600;&W).'],
  },
  'ATmega2560': {
    id: 'ATmega2560', name: 'ATmega2560 (Arduino Mega)', family: 'avr', fqbn: 'arduino:avr:mega', hasWifiMac: false, storage: 'eeprom', logicVolts: 5,
    ramBytes: 8192, flashBytes: 262144, pinStyle: 'mega', pins: range(0, 69),
    reserved: [{ pins: [0, 1], code: 'GPIO_SERIAL_RESERVED', message: '{pin} is the hardware Serial / USB port (D0 RX, D1 TX)' }],
    inputOnly: [], analogOnly: [], adc: range(54, 69),
    ao: { kind: 'pwm', pins: [...range(2, 13), 44, 45, 46], message: 'Analog outputs need a PWM pin (D2–D13, D44–D46), not {pin}' },
    pullUp: range(0, 69), pullDown: [],
    warnings: [],
    uart: { kind: 'units', units: [{ name: 'Serial1', rx: [19], tx: [18] }, { name: 'Serial2', rx: [17], tx: [16] }, { name: 'Serial3', rx: [15], tx: [14] }] },
    modemBaud: 115200, library: 'supported', notes: ['5 V logic: the modem UART needs a level shifter.'],
  },
  'STM32F103C8': {
    id: 'STM32F103C8', name: 'STM32F103C8 (Blue Pill)', family: 'stm32', fqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8', hasWifiMac: false, storage: 'flash', logicVolts: 3.3,
    ramBytes: 20480, flashBytes: 65536, pinStyle: 'stm32', pins: STM32F103_PINS,
    reserved: [
      { pins: [stm('A', 11), stm('A', 12)], code: 'GPIO_USB_RESERVED', message: '{pin} is the USB D-/D+ pin' },
      { pins: [stm('A', 13), stm('A', 14)], code: 'GPIO_DEBUG_RESERVED', message: '{pin} is the SWD debug port (SWDIO / SWCLK)' },
    ],
    inputOnly: [], analogOnly: [], adc: [...range(0, 7), 16, 17],
    ao: { kind: 'pwm', pins: [0, 1, 2, 3, 6, 7, 8, 9, 10, 16, 17, 22, 23, 24, 25], message: '{pin} has no timer PWM channel for an analog output' },
    pullUp: STM32F103_PINS, pullDown: STM32F103_PINS,
    warnings: [
      { pins: [stm('B', 2)], code: 'GPIO_STRAPPING', message: '{pin} is BOOT1; check the external circuit does not change the boot mode' },
      { pins: [45, 46, 47], code: 'GPIO_WEAK_DRIVE', message: '{pin} can only sink 3 mA; drive a transistor, not a relay coil' },
    ],
    uart: { kind: 'units', units: [
      { name: 'USART1', rx: [stm('A', 10)], tx: [stm('A', 9)] },
      { name: 'USART2', rx: [stm('A', 3)], tx: [stm('A', 2)] },
      { name: 'USART3', rx: [stm('B', 11)], tx: [stm('B', 10)] },
    ] },
    modemBaud: 115200, library: 'experimental', notes: ['No DAC: AO1/AO2 are PWM outputs.'],
  },
  'STM32F407': {
    id: 'STM32F407', name: 'STM32F407 (F407VE)', family: 'stm32', fqbn: 'STMicroelectronics:stm32:GenF4:pnum=BLACK_F407VE', hasWifiMac: false, storage: 'flash', logicVolts: 3.3,
    ramBytes: 196608, flashBytes: 524288, pinStyle: 'stm32', pins: STM32F407_PINS,
    reserved: [
      { pins: [stm('A', 11), stm('A', 12)], code: 'GPIO_USB_RESERVED', message: '{pin} is the USB OTG FS D-/D+ pin' },
      { pins: [stm('A', 13), stm('A', 14)], code: 'GPIO_DEBUG_RESERVED', message: '{pin} is the SWD debug port (SWDIO / SWCLK)' },
    ],
    inputOnly: [], analogOnly: [], adc: [...range(0, 7), 16, 17, ...range(32, 37)],
    ao: { kind: 'dac', pins: [stm('A', 4), stm('A', 5)], message: 'Analog outputs need a DAC pin (PA4 or PA5), not {pin}' },
    pullUp: STM32F407_PINS, pullDown: STM32F407_PINS,
    warnings: [
      { pins: [stm('B', 2)], code: 'GPIO_STRAPPING', message: '{pin} is BOOT1; check the external circuit does not change the boot mode' },
      { pins: [stm('C', 14), stm('C', 15)], code: 'GPIO_OSC', message: '{pin} is the 32 kHz LSE crystal pin on most boards' },
    ],
    uart: { kind: 'units', units: [
      { name: 'USART1', rx: [stm('A', 10), stm('B', 7)], tx: [stm('A', 9), stm('B', 6)] },
      { name: 'USART2', rx: [stm('A', 3), stm('D', 6)], tx: [stm('A', 2), stm('D', 5)] },
      { name: 'USART3', rx: [stm('B', 11), stm('D', 9), stm('C', 11)], tx: [stm('B', 10), stm('D', 8), stm('C', 10)] },
      { name: 'UART4', rx: [stm('A', 1), stm('C', 11)], tx: [stm('A', 0), stm('C', 10)] },
      { name: 'UART5', rx: [stm('D', 2)], tx: [stm('C', 12)] },
      { name: 'USART6', rx: [stm('C', 7)], tx: [stm('C', 6)] },
    ] },
    modemBaud: 115200, library: 'experimental', notes: [],
  },
  'RP2040': {
    id: 'RP2040', name: 'RP2040 (Raspberry Pi Pico)', family: 'rp2040', fqbn: 'rp2040:rp2040:rpipico', hasWifiMac: false, storage: 'flash', logicVolts: 3.3,
    ramBytes: 270336, flashBytes: 2097152, pinStyle: 'rp2040', pins: [...range(0, 22), 26, 27, 28],
    reserved: [],
    inputOnly: [], analogOnly: [], adc: [26, 27, 28],
    ao: { kind: 'pwm', pins: [...range(0, 22), 26, 27, 28], message: '{pin} cannot drive a PWM analog output' },
    pullUp: [...range(0, 22), 26, 27, 28], pullDown: [...range(0, 22), 26, 27, 28],
    warnings: [],
    uart: { kind: 'units', units: [{ name: 'UART0 (Serial1)', rx: [1, 13, 17], tx: [0, 12, 16] }, { name: 'UART1 (Serial2)', rx: [5, 9, 21], tx: [4, 8, 20] }] },
    modemBaud: 115200, library: 'experimental', notes: ['No DAC: AO1/AO2 are PWM outputs.'],
  },
  'RA4M1': {
    id: 'RA4M1', name: 'Renesas RA4M1 (Arduino Uno R4 Minima)', family: 'renesas', fqbn: 'arduino:renesas_uno:minima', hasWifiMac: false, storage: 'eeprom', logicVolts: 5,
    ramBytes: 32768, flashBytes: 262144, pinStyle: 'uno', pins: range(0, 19),
    reserved: [],
    inputOnly: [], analogOnly: [], adc: range(14, 19),
    ao: { kind: 'pwm', pins: [3, 5, 6, 9, 10, 11, 14], message: 'Analog outputs need a PWM pin (D3, D5, D6, D9, D10, D11) or the DAC (A0), not {pin}' },
    pullUp: range(0, 19), pullDown: [],
    warnings: [],
    uart: { kind: 'units', units: [{ name: 'Serial1', rx: [0], tx: [1] }] },
    modemBaud: 115200, library: 'experimental', notes: ['5 V logic: the modem UART needs a level shifter.', 'The modem uses Serial1 on D0 / D1 (USB is separate).'],
  },
};

export const MODEM_CATALOG: Record<ModemId, ModemSpec> = {
  'EC200U-CN': { id: 'EC200U-CN', name: 'Quectel EC200U-CN', vendor: 'Quectel', family: 'quectel', lteCategory: 'Cat 1', driver: 'supported', caFile: 'UFS:cacert.pem', notes: [] },
  'EC200A': { id: 'EC200A', name: 'Quectel EC200A', vendor: 'Quectel', family: 'quectel', lteCategory: 'Cat 4', driver: 'supported', caFile: 'UFS:cacert.pem', notes: [] },
  'EC25': { id: 'EC25', name: 'Quectel EC25', vendor: 'Quectel', family: 'quectel', lteCategory: 'Cat 4', driver: 'supported', caFile: 'UFS:cacert.pem', notes: [] },
  'EG25-G': { id: 'EG25-G', name: 'Quectel EG25-G', vendor: 'Quectel', family: 'quectel', lteCategory: 'Cat 4', driver: 'supported', caFile: 'UFS:cacert.pem', notes: [] },
  'SIM7600G-H': { id: 'SIM7600G-H', name: 'SIMCom SIM7600G-H', vendor: 'SIMCom', family: 'simcom', lteCategory: 'Cat 4', driver: 'supported', caFile: 'cacert.pem', notes: [] },
  'SIM7600E-H': { id: 'SIM7600E-H', name: 'SIMCom SIM7600E-H', vendor: 'SIMCom', family: 'simcom', lteCategory: 'Cat 4', driver: 'supported', caFile: 'cacert.pem', notes: [] },
  'A7670E': { id: 'A7670E', name: 'SIMCom A7670E', vendor: 'SIMCom', family: 'simcom', lteCategory: 'Cat 1', driver: 'supported', caFile: 'cacert.pem', notes: [] },
  'A7672S': { id: 'A7672S', name: 'SIMCom A7672S', vendor: 'SIMCom', family: 'simcom', lteCategory: 'Cat 1', driver: 'supported', caFile: 'cacert.pem', notes: [] },
  'L610': { id: 'L610', name: 'Fibocom L610', vendor: 'Fibocom', family: 'fibocom', lteCategory: 'Cat 1', driver: 'supported', caFile: 'cacert.pem', notes: ['AT command set from the vendor manual, verified by host tests only: check your module firmware against the SpaceIoT README driver matrix before field use.'] },
  'NL668': { id: 'NL668', name: 'Neoway NL668', vendor: 'Neoway', family: 'neoway', lteCategory: 'Cat 4', driver: 'supported', caFile: 'cacert.pem', notes: ['AT command set from the vendor manual, verified by host tests only: check your module firmware against the SpaceIoT README driver matrix before field use.'] },
};

export const isMcuId = (v: unknown): v is McuId => typeof v === 'string' && (MCU_IDS as readonly string[]).includes(v);
export const isModemId = (v: unknown): v is ModemId => typeof v === 'string' && (MODEM_IDS as readonly string[]).includes(v);
export const mcuSpec = (id: unknown): McuSpec => MCU_CATALOG[isMcuId(id) ? id : DEFAULT_MCU];
export const modemSpec = (id: unknown): ModemSpec => MODEM_CATALOG[isModemId(id) ? id : DEFAULT_MODEM];
/** MCUs without a Wi-Fi MAC: bootstrap authenticates them by IMEI + ICCID. */
export const NON_WIFI_MCUS: McuId[] = MCU_IDS.filter((id) => !MCU_CATALOG[id].hasWifiMac);

/** config.h macro name: SPACEIOT_MCU_ESP32_S3, SPACEIOT_MODEM_EC200U_CN … */
export const catalogMacro = (kind: 'MCU' | 'MODEM', id: string) => `SPACEIOT_${kind}_${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

/** Human label of a pin number for an MCU ("GPIO 25", "D7", "A0", "PA9", "GP16"). */
export function pinLabel(mcu: unknown, pin: number): string {
  const m = mcuSpec(mcu);
  if (typeof pin !== 'number' || !Number.isInteger(pin)) return `pin ${String(pin)}`;
  switch (m.pinStyle) {
    case 'esp8266': return pin === 17 ? 'A0' : `GPIO ${pin}`;
    case 'uno': return pin >= 14 ? `A${pin - 14}` : `D${pin}`;
    case 'mega': return pin >= 54 ? `A${pin - 54}` : `D${pin}`;
    case 'stm32': return pin >= 0 && pin < 80 ? `P${'ABCDE'[pin >> 4]}${pin & 15}` : `pin ${pin}`;
    case 'rp2040': return `GP${pin}`;
    default: return `GPIO ${pin}`;
  }
}

/** The C expression config.h uses for a pin (numbers on ESP32 / RP2040; A0, PA9 … where the core defines them). */
export function pinMacroValue(mcu: unknown, pin: number): string {
  const m = mcuSpec(mcu);
  if (m.pinStyle === 'stm32') return pinLabel(mcu, pin);
  if ((m.pinStyle === 'uno' && pin >= 14) || (m.pinStyle === 'mega' && pin >= 54) || (m.pinStyle === 'esp8266' && pin === 17)) return pinLabel(mcu, pin);
  return String(pin);
}

/** Parses "25", "GPIO25", "D7", "A0", "PA9", "GP16" into the pin number (NaN when it is not a pin name). */
export function parsePin(mcu: unknown, text: string): number {
  const t = text.trim().toUpperCase().replace(/\s+/g, '');
  if (/^\d{1,3}$/.test(t)) return Number(t);
  const m = mcuSpec(mcu);
  let r: RegExpExecArray | null;
  if ((r = /^(?:GPIO|GP|IO)(\d{1,2})$/.exec(t))) return Number(r[1]);
  if ((r = /^D(\d{1,2})$/.exec(t)) && (m.pinStyle === 'uno' || m.pinStyle === 'mega')) return Number(r[1]);
  if ((r = /^A(\d{1,2})$/.exec(t))) {
    const n = Number(r[1]);
    if (m.pinStyle === 'uno') return n <= 5 ? 14 + n : NaN;
    if (m.pinStyle === 'mega') return n <= 15 ? 54 + n : NaN;
    if (m.pinStyle === 'esp8266') return n === 0 ? 17 : NaN;
  }
  if ((r = /^P([A-E])(\d{1,2})$/.exec(t)) && m.pinStyle === 'stm32' && Number(r[2]) < 16) return 'ABCDE'.indexOf(r[1]) * 16 + Number(r[2]);
  return NaN;
}

export interface PinListIssue { path: string; code: string; message: string }
export interface PinMapLike {
  di?: Array<{ channel?: string; gpio?: unknown; pullup?: boolean; pulldown?: boolean }>;
  do?: Array<{ channel?: string; gpio?: unknown }>;
  ai?: Array<{ channel?: string; gpio?: unknown }>;
  ao?: Array<{ channel?: string; gpio?: unknown }>;
  modem?: { rxGpio?: unknown; txGpio?: unknown; pwrKeyGpio?: unknown; statusGpio?: unknown };
}
/** The standard mix of model io-4di4do-2ai2ao (the seeded reference boards). */
export const CHANNEL_COUNTS = { di: 4, do: 4, ai: 2, ao: 2 } as const;
/**
 * A board may have 0 to N channels of each type (Only AI, Only DI, Only DO or any custom mix)
 * with at least one channel in total. N is the protocol limit; the MCU's own pins usually run
 * out first (every channel needs a valid pin of its kind).
 */
export const CHANNEL_LIMITS = { di: 16, do: 16, ai: 8, ao: 2 } as const;

/**
 * Validates a board pin map for one MCU. Errors block saving; warnings do not. Codes:
 * GPIO_INVALID, GPIO_FLASH_RESERVED / GPIO_SERIAL_RESERVED / GPIO_USB_RESERVED / GPIO_DEBUG_RESERVED,
 * GPIO_INPUT_ONLY, GPIO_ANALOG_ONLY, AO_REQUIRES_DAC / AO_REQUIRES_PWM, AI_REQUIRES_ADC, GPIO_DUPLICATE,
 * PULL_CONFLICT, NO_INTERNAL_PULL, UART_PINS_INVALID, CHANNELS_INVALID, CHANNEL_COUNT (more than
 * CHANNEL_LIMITS), IO_REQUIRED (no channel at all), CHANNEL_ORDER, MODEM_REQUIRED, MCU_UNKNOWN; warnings GPIO_STRAPPING and the MCU's other warning codes.
 */
export function validatePinMap(pins: PinMapLike, mcu: unknown = DEFAULT_MCU): { errors: PinListIssue[]; warnings: PinListIssue[] } {
  const errors: PinListIssue[] = [];
  const warnings: PinListIssue[] = [];
  if (!isMcuId(mcu)) {
    errors.push({ path: 'mcu', code: 'MCU_UNKNOWN', message: `Unknown MCU ${String(mcu)}; choose one of ${MCU_IDS.join(', ')}` });
    return { errors, warnings };
  }
  const m = MCU_CATALOG[mcu];
  const label = (p: number) => pinLabel(mcu, p);
  const fill = (msg: string, p: number) => msg.replace('{pin}', label(p));
  const used = new Map<number, string>();
  const valid = (g: unknown): g is number => typeof g === 'number' && Number.isInteger(g) && m.pins.includes(g);
  const claim = (path: string, gpio: unknown, opts: { output?: boolean; ao?: boolean; adc?: boolean } = {}) => {
    if (!valid(gpio)) {
      errors.push({ path, code: 'GPIO_INVALID', message: `${typeof gpio === 'number' && Number.isInteger(gpio) ? label(gpio) : `GPIO ${String(gpio)}`} does not exist on the ${m.id}` });
      return;
    }
    for (const r of m.reserved) if (r.pins.includes(gpio)) errors.push({ path, code: r.code, message: fill(r.message, gpio) });
    if (opts.output && m.inputOnly.includes(gpio)) errors.push({ path, code: 'GPIO_INPUT_ONLY', message: `${label(gpio)} is input-only and cannot drive an output` });
    if (!opts.adc && m.analogOnly.includes(gpio)) errors.push({ path, code: 'GPIO_ANALOG_ONLY', message: `${label(gpio)} is an analog input only` });
    if (opts.ao && !m.ao.pins.includes(gpio)) errors.push({ path, code: m.ao.kind === 'dac' ? 'AO_REQUIRES_DAC' : 'AO_REQUIRES_PWM', message: fill(m.ao.message, gpio) });
    if (opts.adc && !m.adc.includes(gpio)) errors.push({ path, code: 'AI_REQUIRES_ADC', message: `${label(gpio)} has no ADC` });
    for (const w of m.warnings) if (w.pins.includes(gpio)) warnings.push({ path, code: w.code, message: fill(w.message, gpio) });
    const prev = used.get(gpio);
    if (prev) errors.push({ path, code: 'GPIO_DUPLICATE', message: `${label(gpio)} is already used by ${prev}` });
    else used.set(gpio, path);
  };
  const channels = (kind: keyof typeof CHANNEL_LIMITS, list: unknown): list is Array<{ channel?: string; gpio?: unknown }> => {
    const prefix = kind.toUpperCase();
    if (!Array.isArray(list)) { errors.push({ path: kind, code: 'CHANNELS_INVALID', message: `${prefix} list is missing` }); return false; }
    if (list.length > CHANNEL_LIMITS[kind]) errors.push({ path: kind, code: 'CHANNEL_COUNT', message: `At most ${CHANNEL_LIMITS[kind]} ${prefix} channels` });
    list.forEach((p, i) => {
      if (p?.channel !== `${prefix}${i + 1}`) errors.push({ path: `${kind}.${i}.channel`, code: 'CHANNEL_ORDER', message: `Channel ${i + 1} must be named ${prefix}${i + 1}` });
    });
    return true;
  };
  const di = pins?.di;
  if (channels('di', di)) di.forEach((p, i) => {
    claim(`di.${i}.gpio`, p?.gpio);
    const pin = p?.gpio as number;
    if (p?.pullup && p?.pulldown) errors.push({ path: `di.${i}`, code: 'PULL_CONFLICT', message: `${p.channel}: choose pull-up or pull-down, not both` });
    else if (valid(pin) && ((p?.pullup && !m.pullUp.includes(pin)) || (p?.pulldown && !m.pullDown.includes(pin)))) {
      errors.push({ path: `di.${i}`, code: 'NO_INTERNAL_PULL', message: `${label(pin)} has no internal pull-${p?.pullup ? 'up' : 'down'} on the ${m.id}; use an external resistor` });
    }
  });
  const dO = pins?.do;
  if (channels('do', dO)) dO.forEach((p, i) => claim(`do.${i}.gpio`, p?.gpio, { output: true }));
  const ai = pins?.ai;
  if (channels('ai', ai)) ai.forEach((p, i) => claim(`ai.${i}.gpio`, p?.gpio, { adc: true }));
  const ao = pins?.ao;
  if (channels('ao', ao)) ao.forEach((p, i) => claim(`ao.${i}.gpio`, p?.gpio, { output: true, ao: true }));
  const total = [di, dO, ai, ao].reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0);
  if (total === 0) errors.push({ path: 'di', code: 'IO_REQUIRED', message: 'Configure at least one I/O channel (DI, DO, AI or AO)' });
  const modem = pins?.modem;
  if (!modem) errors.push({ path: 'modem', code: 'MODEM_REQUIRED', message: 'Modem UART pins are required' });
  else {
    claim('modem.rxGpio', modem.rxGpio);
    claim('modem.txGpio', modem.txGpio, { output: true });
    if (modem.pwrKeyGpio !== undefined && modem.pwrKeyGpio !== null) claim('modem.pwrKeyGpio', modem.pwrKeyGpio, { output: true });
    if (modem.statusGpio !== undefined && modem.statusGpio !== null) claim('modem.statusGpio', modem.statusGpio);
    const rx = modem.rxGpio;
    const tx = modem.txGpio;
    if (valid(rx) && valid(tx)) {
      if (m.uart.kind === 'soft' && m.uart.rxExclude.includes(rx)) {
        errors.push({ path: 'modem.rxGpio', code: 'UART_PINS_INVALID', message: `${label(rx)} cannot be a SoftwareSerial RX pin on the ${m.id}` });
      } else if (m.uart.kind === 'units' && !m.uart.units.some((u) => u.rx.includes(rx) && u.tx.includes(tx))) {
        const list = m.uart.units.map((u) => `${u.name} RX ${u.rx.map(label).join('/')} TX ${u.tx.map(label).join('/')}`).join('; ');
        errors.push({ path: 'modem.rxGpio', code: 'UART_PINS_INVALID', message: `The modem needs a hardware UART pair on the ${m.id}: ${list}` });
      }
    }
  }
  return { errors, warnings };
}

// ─── END SHARED HARDWARE CATALOG ──────────────────────────────────────────────
