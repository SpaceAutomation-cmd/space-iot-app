/**
 * Hardware combination of a controller project: MCU + communication module, and what the platform
 * can do with it today. States only what exists in this repository:
 *  - rule program over USB: boards marked `ruleFirmware`. The controller must answer the protocol in
 *    lib/plcSerial.ts; that firmware is not in this repository;
 *  - 4G: firmware/libraries/SpaceIoT, for the chips in lib/hardwareCatalog.ts;
 *  - Wi-Fi: the esp32/ sketches, written for the original ESP32 chip;
 *  - LoRa: LoRaWAN devices through The Things Network, no device sketch included.
 * No transport carries rules: cloud links exchange I/O values and output commands.
 */
import { MCU_CATALOG, MODEM_CATALOG, MODEM_IDS } from '@/lib/hardwareCatalog';
import type { McuId as CatalogMcuId } from '@/lib/hardwareCatalog';

export type McuId = 'esp32' | 'stm32' | 'atmega328p' | 'atmega2560' | 'pico' | 'nrf52';
export type CommId = 'none' | '4g' | 'wifi' | 'lora';
/**
 * `variant` is an id from VARIANTS[mcu], `commVariant` one from COMM_VARIANTS[comm]. Absent = the
 * first entry of that list, so files written before a field existed keep their meaning.
 */
export interface PlcHardware { mcu: McuId; comm: CommId; variant?: string; commVariant?: string }

/** What a project without a `hardware` field means: every file written before the field existed. */
export const DEFAULT_HARDWARE: Readonly<PlcHardware> = Object.freeze({ mcu: 'esp32', comm: 'none' });

export const MCUS: Record<McuId, { name: string; detail: string; volts: string }> = {
  esp32: { name: 'ESP32', detail: 'DevKit V1 runs uploaded rules', volts: '3.3 V' },
  stm32: { name: 'STM32', detail: 'F103 Blue Pill runs uploaded rules', volts: '3.3 V' },
  atmega328p: { name: 'ATmega328P-AU', detail: 'Arduino UNO, Nano, Pro Mini', volts: '5 V' },
  atmega2560: { name: 'ATmega2560', detail: 'Arduino Mega boards', volts: '5 V' },
  pico: { name: 'Raspberry Pi Pico', detail: 'RP2040 and RP2350 boards', volts: '3.3 V' },
  nrf52: { name: 'nRF52', detail: 'Nordic Bluetooth boards', volts: '3.3 V' },
};

export interface McuVariant {
  id: string;
  name: string;
  chip: string;
  /** Bill of materials part number. */
  part: string;
  /** Entry in the 4G firmware library's catalogue; absent = the library does not cover this chip. */
  catalogId?: CatalogMcuId;
  /** Has its own Wi-Fi radio, so the Wi-Fi option adds nothing to the BOM. */
  wifi?: true;
  /** Logic level when it differs from the family's. */
  volts?: string;
  /** The rule firmware exists for this board. Set it only when that firmware has been released. */
  ruleFirmware?: true;
}

/** Boards per family. The first one is the default, which project files leave out. */
export const VARIANTS: Record<McuId, readonly [McuVariant, ...McuVariant[]]> = {
  esp32: [
    { id: 'devkit-v1', name: 'ESP32 DevKit V1', chip: 'ESP32-WROOM-32', part: 'CPU-ESP32', catalogId: 'ESP32', ruleFirmware: true, wifi: true },
    { id: 'devkitc-32e', name: 'ESP32-DevKitC', chip: 'ESP32-WROOM-32E', part: 'CPU-ESP32-DEVKITC', catalogId: 'ESP32', wifi: true },
    { id: 'wrover-e', name: 'ESP32-WROVER-E', chip: 'ESP32 with PSRAM', part: 'CPU-ESP32-WROVER', catalogId: 'ESP32', wifi: true },
    { id: 's2', name: 'ESP32-S2', chip: 'ESP32-S2', part: 'CPU-ESP32-S2', wifi: true },
    { id: 's3', name: 'ESP32-S3', chip: 'ESP32-S3', part: 'CPU-ESP32-S3', catalogId: 'ESP32-S3', wifi: true },
    { id: 'c3', name: 'ESP32-C3', chip: 'ESP32-C3', part: 'CPU-ESP32-C3', catalogId: 'ESP32-C3', wifi: true },
    { id: 'c6', name: 'ESP32-C6', chip: 'ESP32-C6', part: 'CPU-ESP32-C6', wifi: true },
  ],
  stm32: [
    { id: 'f103c8', name: 'STM32F103 Blue Pill', chip: 'STM32F103C8', part: 'CPU-STM32', catalogId: 'STM32F103C8', ruleFirmware: true },
    { id: 'f103rb', name: 'NUCLEO-F103RB', chip: 'STM32F103RB', part: 'CPU-STM32-F103RB' },
    { id: 'f401cc', name: 'STM32F401 Black Pill', chip: 'STM32F401CC', part: 'CPU-STM32-F401CC' },
    { id: 'f411ce', name: 'STM32F411 Black Pill', chip: 'STM32F411CE', part: 'CPU-STM32-F411CE' },
    { id: 'f407ve', name: 'STM32F407 board', chip: 'STM32F407VE', part: 'CPU-STM32-F407VE', catalogId: 'STM32F407' },
    { id: 'f446re', name: 'NUCLEO-F446RE', chip: 'STM32F446RE', part: 'CPU-STM32-F446RE' },
  ],
  atmega328p: [
    { id: 'uno-smd', name: 'Arduino UNO R3 SMD', chip: 'ATmega328P-AU', part: 'CPU-ATMEGA328P', catalogId: 'ATmega328P' },
    { id: 'uno-dip', name: 'Arduino UNO R3', chip: 'ATmega328P-PU', part: 'CPU-ATMEGA328P-UNO', catalogId: 'ATmega328P' },
    { id: 'nano', name: 'Arduino Nano', chip: 'ATmega328P-AU', part: 'CPU-ATMEGA328P-NANO', catalogId: 'ATmega328P' },
    { id: 'pro-mini-5v', name: 'Arduino Pro Mini 5 V', chip: 'ATmega328P-AU', part: 'CPU-ATMEGA328P-PROMINI', catalogId: 'ATmega328P' },
  ],
  atmega2560: [
    { id: 'mega-r3', name: 'Arduino Mega 2560 R3', chip: 'ATmega2560', part: 'CPU-ATMEGA2560', catalogId: 'ATmega2560' },
    { id: 'mega-pro', name: 'Mega 2560 Pro', chip: 'ATmega2560', part: 'CPU-ATMEGA2560-PRO', catalogId: 'ATmega2560' },
    { id: 'mega-adk', name: 'Arduino Mega ADK', chip: 'ATmega2560', part: 'CPU-ATMEGA2560-ADK', catalogId: 'ATmega2560' },
  ],
  pico: [
    { id: 'pico', name: 'Raspberry Pi Pico', chip: 'RP2040', part: 'CPU-RP2040', catalogId: 'RP2040' },
    { id: 'pico-w', name: 'Raspberry Pi Pico W', chip: 'RP2040', part: 'CPU-RP2040-PICOW', catalogId: 'RP2040', wifi: true },
    { id: 'pico2', name: 'Raspberry Pi Pico 2', chip: 'RP2350', part: 'CPU-RP2350' },
    { id: 'pico2-w', name: 'Raspberry Pi Pico 2 W', chip: 'RP2350', part: 'CPU-RP2350-PICO2W', wifi: true },
  ],
  nrf52: [
    { id: 'nrf52840-dk', name: 'nRF52840 DK', chip: 'nRF52840', part: 'CPU-NRF52840', volts: '3 V' },
    { id: 'nrf52832-dk', name: 'nRF52 DK', chip: 'nRF52832', part: 'CPU-NRF52832', volts: '3 V' },
    { id: 'feather-52840', name: 'Adafruit Feather nRF52840', chip: 'nRF52840', part: 'CPU-NRF52840-FEATHER' },
    { id: 'nano-33-ble', name: 'Arduino Nano 33 BLE', chip: 'nRF52840', part: 'CPU-NRF52840-NANO33' },
  ],
};
export const COMMS: Record<CommId, { name: string; detail: string; part: string }> = {
  none: { name: 'None / USB only', detail: 'No network link', part: '' },
  '4g': { name: '4G Module', detail: 'Mobile network, needs a SIM', part: 'COMM-4G' },
  wifi: { name: 'Wi-Fi Module', detail: 'Built in or external', part: 'COMM-WIFI' },
  lora: { name: 'LoRa Module', detail: 'Long range, small messages', part: 'COMM-LORA' },
};
export const MCU_IDS = Object.keys(MCUS) as McuId[];
export const COMM_IDS = Object.keys(COMMS) as CommId[];

export interface CommVariant {
  id: string;
  name: string;
  chip: string;
  part: string;
  /** What to know before buying or wiring this module. */
  note?: string;
}

/** Ids are stored in project files: do not rename them. */
const GENERIC = 'generic';
const GLT500T = 'glt500t';
const generic = (comm: Exclude<CommId, 'none'>): CommVariant => ({ id: GENERIC, name: COMMS[comm].name, chip: 'model not chosen', part: COMMS[comm].part });

/**
 * Modules per communication type. The first one means "not chosen yet" (Wi-Fi: the board's own radio
 * where it has one). 4G models come from the catalogue of the 4G firmware library.
 */
export const COMM_VARIANTS: Record<CommId, readonly CommVariant[]> = {
  none: [],
  '4g': [
    generic('4g'),
    ...MODEM_IDS.map((id): CommVariant => ({
      id: id.toLowerCase(), name: MODEM_CATALOG[id].name, chip: `LTE ${MODEM_CATALOG[id].lteCategory}`, part: `COMM-4G-${id}`,
      ...(MODEM_CATALOG[id].notes.length ? { note: MODEM_CATALOG[id].notes.join(' ') } : {}),
    })),
    {
      id: GLT500T, name: 'GLT500T groundwater set', chip: 'Quectel EC200U-CN', part: 'COMM-4G-GLT500T',
      note: 'The GLT500T is the level sensor; the 4G link is the EC200U-CN. This BOM line covers the 4G module only, so add the sensor yourself.',
    },
  ],
  wifi: [
    generic('wifi'),
    { id: 'esp-01s', name: 'ESP-01S', chip: 'ESP8266', part: 'COMM-WIFI-ESP01S' },
    { id: 'esp-12f', name: 'ESP-12F', chip: 'ESP8266', part: 'COMM-WIFI-ESP12F' },
    { id: 'nodemcu', name: 'NodeMCU', chip: 'ESP8266', part: 'COMM-WIFI-NODEMCU' },
    { id: 'esp32-c3-mini', name: 'ESP32-C3-MINI-1', chip: 'ESP32-C3', part: 'COMM-WIFI-ESP32C3' },
    { id: 'winc1500', name: 'ATWINC1500', chip: 'Microchip', part: 'COMM-WIFI-WINC1500' },
  ],
  lora: [
    generic('lora'),
    { id: 'sx1276', name: 'SX1276', chip: 'Semtech', part: 'COMM-LORA-SX1276' },
    { id: 'sx1278', name: 'SX1278', chip: 'Semtech', part: 'COMM-LORA-SX1278', note: 'Low band only (433 / 470 MHz). It cannot reach 865, 868 or 915 MHz gateways.' },
    { id: 'sx1262', name: 'SX1262', chip: 'Semtech', part: 'COMM-LORA-SX1262' },
    { id: 'rfm95w', name: 'HopeRF RFM95W', chip: '868 / 915 MHz', part: 'COMM-LORA-RFM95W' },
    { id: 'ra-02', name: 'Ai-Thinker Ra-02', chip: 'SX1278', part: 'COMM-LORA-RA02', note: '433 MHz only. It cannot reach 865, 868 or 915 MHz gateways.' },
    { id: 'lora-e5', name: 'Seeed LoRa-E5', chip: 'STM32WLE5', part: 'COMM-LORA-E5' },
  ],
};

export const hardwareOf = (p: { hardware?: PlcHardware }): PlcHardware => p.hardware ?? DEFAULT_HARDWARE;
export const variantOf = (h: PlcHardware): McuVariant => VARIANTS[h.mcu].find((v) => v.id === h.variant) ?? VARIANTS[h.mcu][0];
/** The GPIO numbers in lib/plcProject.ts are those of the ESP32 DevKit V1; other boards have their own. */
export const hasKnownPins = (h: PlcHardware): boolean => variantOf(h) === VARIANTS.esp32[0];
export const voltsOf = (h: PlcHardware): string => variantOf(h).volts ?? MCUS[h.mcu].volts;
/** The communication module in use; null for USB only. */
export const commVariantOf = (h: PlcHardware): CommVariant | null =>
  COMM_VARIANTS[h.comm].find((v) => v.id === h.commVariant) ?? COMM_VARIANTS[h.comm][0] ?? null;
/** The Wi-Fi link is the board's own radio: nothing to buy or wire. */
export const usesOwnWifi = (h: PlcHardware): boolean => h.comm === 'wifi' && variantOf(h).wifi === true && commVariantOf(h)?.id === GENERIC;
export const commName = (h: PlcHardware): string => (usesOwnWifi(h) ? 'built-in Wi-Fi' : commVariantOf(h)?.name ?? COMMS[h.comm].name);
export const hardwareName = (h: PlcHardware): string => `${variantOf(h).name}${h.comm === 'none' ? ', USB only' : ` + ${commName(h)}`}`;

/** The stored form: the first board and the first module of a list are not named, so older files and new ones compare equal. */
const canonical = (h: PlcHardware): PlcHardware => {
  const variant = variantOf(h);
  const link = commVariantOf(h);
  return {
    mcu: h.mcu, comm: h.comm,
    ...(variant === VARIANTS[h.mcu][0] ? {} : { variant: variant.id }),
    ...(!link || link.id === GENERIC ? {} : { commVariant: link.id }),
  };
};

/** Stores the choice. The default is left out, so ESP32 files stay identical to those of the desktop tool. */
export function withHardware<T extends { hardware?: PlcHardware }>(project: T, h: PlcHardware): T {
  const next = { ...project };
  const hardware = canonical(h);
  if (hardware.mcu === DEFAULT_HARDWARE.mcu && hardware.comm === DEFAULT_HARDWARE.comm && !hardware.variant) delete next.hardware;
  else next.hardware = hardware;
  return next;
}

/** What the chosen pair adds to the bill of materials. */
export function hardwareBom(h: PlcHardware): Array<{ part: string; description: string; quantity: number }> {
  const v = variantOf(h);
  const board = { part: v.part, description: hasKnownPins(h) ? `${v.name} Main CPU` : `${v.name} (${v.chip}) Main CPU`, quantity: 1 };
  const link = commVariantOf(h);
  if (!link || usesOwnWifi(h)) return [board];
  return [board, { part: link.part, description: link.id === GENERIC ? link.name : `${link.name} (${link.chip}) ${COMMS[h.comm].name}`, quantity: 1 }];
}

export type Support = 'yes' | 'custom' | 'no';
export interface HardwareCapabilities {
  /** The rule program can be uploaded from this screen over USB. */
  usbUpload: boolean;
  upload: string;
  transport: string;
  /** yes = SpaceIoT firmware exists; custom = the platform accepts it, the device firmware is yours to write. */
  cloud: Support;
  cloudText: string;
  io: string;
  rules: string;
  /** Wiring and purchase notes for the chosen module. */
  notes: string[];
}

const LINK: Record<CommId, { transport: string; cloud: Support; text: string }> = {
  none: { transport: 'USB cable only', cloud: 'no', text: 'None. Add a communication module to see this board online.' },
  '4g': { transport: 'MQTT over TLS on the mobile network', cloud: 'yes', text: 'Live I/O and output commands under 4G Controllers, with the SpaceIoT 4G firmware. Rules are not sent.' },
  wifi: { transport: 'MQTT over TLS on Wi-Fi', cloud: 'yes', text: 'Live data and output commands under Devices, with the SpaceIoT ESP32 firmware. Rules are not sent.' },
  lora: { transport: 'LoRaWAN to a gateway, then The Things Network', cloud: 'custom', text: 'Readings and small commands through The Things Network. You need your own device firmware. Rules are not sent.' },
};

function cloudFor(h: PlcHardware): { cloud: Support; text: string } {
  const { name, catalogId } = variantOf(h);
  const link = LINK[h.comm];
  if (h.comm === '4g' && commVariantOf(h)?.id === GLT500T) {
    return catalogId === 'ESP32'
      ? { cloud: 'yes', text: 'Water level and calibration under Ground Monitoring, with the SpaceIoT GLT500T 4G sketch. Rules are not sent.' }
      : { cloud: 'custom', text: `The SpaceIoT GLT500T sketch is for the original ESP32, not ${name}. You need your own firmware. Rules are not sent.` };
  }
  if (h.comm === '4g') {
    if (!catalogId) return { cloud: 'custom', text: `The platform accepts 4G controllers, but the SpaceIoT 4G library does not cover ${name}. You need your own firmware. Rules are not sent.` };
    if (MCU_CATALOG[catalogId].library === 'experimental') return { cloud: 'yes', text: `${link.text} Support for this chip is experimental.` };
  }
  if (h.comm === 'wifi' && variantOf(h).wifi && !usesOwnWifi(h)) {
    return { cloud: 'custom', text: `SpaceIoT firmware uses the board's own Wi-Fi, not an external ${commName(h)}. You need your own firmware for this module. Rules are not sent.` };
  }
  if (h.comm === 'wifi' && catalogId !== 'ESP32') {
    return { cloud: 'custom', text: `The platform accepts MQTT devices, but there is no SpaceIoT Wi-Fi firmware for ${name}. You need your own. Rules are not sent.` };
  }
  return { cloud: link.cloud, text: link.text };
}

function notesFor(h: PlcHardware): string[] {
  const link = commVariantOf(h);
  if (!link || usesOwnWifi(h)) return [];
  return [
    ...(link.note ? [link.note] : []),
    ...(voltsOf(h) === '5 V' ? ['This board uses 5 V logic. Add a level shifter unless the module board has one.'] : []),
  ];
}

export function hardwareCapabilities(h: PlcHardware): HardwareCapabilities {
  const { comm } = h;
  const volts = voltsOf(h);
  const variant = variantOf(h);
  const usbUpload = variant.ruleFirmware === true;
  const { cloud, text } = cloudFor(h);
  return {
    usbUpload,
    upload: !usbUpload
      ? `Not available. There is no SpaceIoT rule firmware for ${variant.name} yet.`
      : comm === 'none'
        ? `Available in Chrome or Edge. The ${variant.name} needs the rule firmware.`
        : `Available in Chrome or Edge while the ${variant.name} runs the rule firmware. The network firmware is separate and does not run rules.`,
    transport: LINK[comm].transport,
    cloud,
    cloudText: text,
    io: usbUpload
      ? `2 DI, 2 DO, 2 AI and 2 AO at ${volts}. More with the I/O module.${hasKnownPins(h) ? '' : ' The rule firmware sets the pins.'}`
      : comm === '4g' && variant.catalogId
        ? `${volts} logic. Pins come from the board profile under Provisioning.`
        : `${volts} logic. Pins depend on your board and firmware.`,
    rules: usbUpload
      ? 'Up to 4 rules, one per output.'
      : 'Draft only. You can write, check and save up to 4 rules, using the ESP32 DevKit V1 channel names.',
    notes: notesFor(h),
  };
}

const oneOf = <T extends string>(ids: T[], v: unknown): v is T => (ids as unknown[]).includes(v);
/** The `hardware` field of a project file; null when it names something this version does not know. */
export function parseHardware(raw: unknown): PlcHardware | null {
  if (raw === undefined) return DEFAULT_HARDWARE;
  if (!raw || typeof raw !== 'object') return null;
  const { mcu, comm, variant, commVariant } = raw as Record<string, unknown>;
  if (!oneOf(MCU_IDS, mcu) || !oneOf(COMM_IDS, comm)) return null;
  const board = variant === undefined ? VARIANTS[mcu][0] : VARIANTS[mcu].find((v) => v.id === variant);
  if (!board) return null;
  if (commVariant === undefined) return canonical({ mcu, comm, variant: board.id });
  const link = COMM_VARIANTS[comm].find((v) => v.id === commVariant);
  return link ? canonical({ mcu, comm, variant: board.id, commVariant: link.id }) : null;
}
