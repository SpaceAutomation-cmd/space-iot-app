/**
 * Pin map of the ESP32 DevKit V1 (ESP32-WROOM-32, 30 pins): what each header pin can do, and the
 * custom assignment a project may carry. Pure.
 *
 * The rule firmware has fixed pins (CPU_PINS) and its protocol cannot change them. A custom map
 * describes the board; programs go to the controller only while they agree (cpuPinProblem in plcProject.ts).
 */
import type { ChannelType, PlcChannel } from '@/lib/plcProject';

export const CHANNEL_TYPES: ChannelType[] = ['DI', 'DO', 'AI', 'AO'];
/** The pins the rule firmware uses, in channel order. */
export const CPU_PINS: Readonly<Record<ChannelType, readonly number[]>> = { DI: [32, 33], DO: [23, 19], AI: [34, 35], AO: [25, 26] };

/** One assigned pin. The channel number is stored, so assigning another pin never renumbers it. */
export interface PinAssignment { gpio: number; mode: ChannelType; channel: number }
/** `active: false` keeps the assignments while the project uses the preset PLC. */
export interface PlcPinout { active: boolean; pins: PinAssignment[] }

/** A header position. Without `gpio` it is power, ground or reset. */
export interface HeaderPin { label: string; gpio?: number }
const io = (gpio: number, label = `GPIO${gpio}`): HeaderPin => ({ label, gpio });

/** Both headers from the antenna end to the USB connector. */
export const HEADER: { left: readonly HeaderPin[]; right: readonly HeaderPin[] } = {
  left: [{ label: 'EN' }, io(36, 'VP / GPIO36'), io(39, 'VN / GPIO39'), io(34), io(35), io(32), io(33), io(25), io(26), io(27), io(14), io(12), io(13), { label: 'GND' }, { label: 'VIN' }],
  right: [io(23), io(22), io(1, 'TX0 / GPIO1'), io(3, 'RX0 / GPIO3'), io(21), io(19), io(18), io(5), io(17, 'TX2 / GPIO17'), io(16, 'RX2 / GPIO16'), io(4), io(2), io(15), { label: 'GND' }, { label: '3V3' }],
};
const GPIOS = new Set([...HEADER.left, ...HEADER.right].flatMap((p) => (p.gpio === undefined ? [] : [p.gpio])));

const INPUT_ONLY = new Set([34, 35, 36, 39]);
const USB_SERIAL = new Set([1, 3]);
const ADC1 = new Set([32, 33, 34, 35, 36, 39]);
const ADC2 = new Set([2, 4, 12, 13, 14, 15, 25, 26, 27]);
const DAC = new Set([25, 26]);

export const isInputOnly = (gpio: number): boolean => INPUT_ONLY.has(gpio);
export const isUsbSerial = (gpio: number): boolean => USB_SERIAL.has(gpio);

/** Why the pin cannot take this role, or null. */
export function pinModeError(gpio: number, mode: ChannelType): string | null {
  if (!GPIOS.has(gpio)) return 'not on this board';
  if (USB_SERIAL.has(gpio)) return 'USB serial';
  if (INPUT_ONLY.has(gpio) && (mode === 'DO' || mode === 'AO')) return 'input only';
  if (mode === 'AI' && !ADC1.has(gpio) && !ADC2.has(gpio)) return 'no ADC';
  return null;
}

/** Warnings about the role a pin has been given. */
export function pinWarnings(gpio: number, mode: ChannelType): string[] {
  return [
    ...(mode === 'AI' && ADC2.has(gpio) ? ['ADC2 pin: analog readings are not reliable while Wi-Fi is on. Prefer GPIO32, 33, 34, 35, 36 or 39.'] : []),
    ...(mode === 'AO' && !DAC.has(gpio) ? ['PWM only. For a true analog voltage use GPIO25 or 26.'] : []),
    ...(mode === 'DI' && INPUT_ONLY.has(gpio) ? ['No internal pull-up: add an external resistor.'] : []),
    ...(gpio === 12 ? ['Boot pin: the board may not start if this is HIGH at power-up.'] : []),
    ...(gpio === 2 ? ['Boot pin: uploading new firmware may fail if this is HIGH at power-up.'] : []),
    ...(gpio === 5 || gpio === 15 ? ['Boot pin: it is HIGH for a moment at power-up.'] : []),
  ];
}

export const presetPins = (): PinAssignment[] =>
  CHANNEL_TYPES.flatMap((mode) => CPU_PINS[mode].map((gpio, i) => ({ gpio, mode, channel: i + 1 })));

/** The controller channel the rule firmware has on this pin, or null. */
export const firmwareChannel = (gpio: number): PinAssignment | null => presetPins().find((p) => p.gpio === gpio) ?? null;

/** Pins the rule firmware sets up on every start although the custom map leaves them unused. */
export const unassignedFirmwarePins = (pins: PinAssignment[]): PinAssignment[] =>
  presetPins().filter((own) => !pins.some((p) => p.gpio === own.gpio));

/**
 * Gives a pin a role (null = unused). It takes the firmware's channel number for that pin when free,
 * otherwise the lowest free one; the other pins keep theirs.
 */
export function assignPin(pins: PinAssignment[], gpio: number, mode: ChannelType | null): PinAssignment[] {
  const rest = pins.filter((p) => p.gpio !== gpio);
  if (!mode || pinModeError(gpio, mode)) return rest;
  const used = new Set(rest.filter((p) => p.mode === mode).map((p) => p.channel));
  const own = firmwareChannel(gpio);
  let channel = own?.mode === mode && !used.has(own.channel) ? own.channel : 1;
  while (used.has(channel)) channel++;
  return [...rest, { gpio, mode, channel }];
}

export const pinAddress = (p: PinAssignment): string => `CPU.${p.mode}${p.channel}`;

export const pinChannels = (pins: PinAssignment[]): PlcChannel[] =>
  CHANNEL_TYPES.flatMap((type) => pins.filter((p) => p.mode === type).sort((a, b) => a.channel - b.channel)
    .map((p) => ({ address: pinAddress(p), type, index: p.channel, gpio: p.gpio, source: 'CPU' as const })));

/** The `pinout` field of a project file; null when it is damaged or breaks a pin rule. */
export function parsePinout(raw: unknown): PlcPinout | null {
  if (!raw || typeof raw !== 'object') return null;
  const { active, pins } = raw as Record<string, unknown>;
  if (typeof active !== 'boolean' || !Array.isArray(pins) || pins.length > GPIOS.size) return null;
  const out: PinAssignment[] = [];
  for (const p of pins as unknown[]) {
    if (!p || typeof p !== 'object') return null;
    const { gpio, mode, channel } = p as Record<string, unknown>;
    const type = CHANNEL_TYPES.find((t) => t === mode);
    if (typeof gpio !== 'number' || !type || pinModeError(gpio, type)) return null;
    if (typeof channel !== 'number' || !Number.isInteger(channel) || channel < 1 || channel > GPIOS.size) return null;
    if (out.some((o) => o.gpio === gpio || (o.mode === type && o.channel === channel))) return null;
    out.push({ gpio, mode: type, channel });
  }
  return { active, pins: out };
}
