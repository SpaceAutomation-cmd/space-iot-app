/**
 * Controller programming projects (`.wcplc`, format "wcplc-project" v2): types, channel map,
 * validation, file read / write and the bill of materials. Pure: no DOM, no serial port, so a project
 * can be written and checked without a connected controller.
 *
 * A file is untrusted input: parseProject() rebuilds the project from known fields only.
 */

import { PlcHardware, hardwareBom, hardwareOf, hasKnownPins, parseHardware, withHardware } from '@/lib/plcHardware';
import {
  CHANNEL_TYPES, CPU_PINS, PinAssignment, PlcPinout, assignPin, firmwareChannel, parsePinout, pinAddress, pinChannels, presetPins, unassignedFirmwarePins,
} from '@/lib/plcPinout';

export const PROJECT_FORMAT = 'wcplc-project';
export const PROJECT_VERSION = 2;
export const CPU_MODEL = 'ESP32-DEVKIT-V1';
export const MAX_RULES = 4;
export const MAX_MODULES = 16;
export const MAX_PROJECT_BYTES = 1_000_000;
export const DELAY_OPTIONS_MS = [0, 500, 1000, 2000, 5000] as const;
export const MAX_COUNTER_TARGET = 1000;
export const NAME_MAX = 100;

export type OnOff = 'ON' | 'OFF';
export type RuleLogic = 'SINGLE' | 'AND' | 'OR';
export type RuleKind = 'TON' | 'TOF' | 'LATCH' | 'CTU';
export type ChannelType = 'DI' | 'DO' | 'AI' | 'AO';
export type CardProfile = 'DIO8_PROTO' | 'HYBRID8_PROTO';

export interface PlcRule {
  input: string;
  condition: OnOff;
  logic: RuleLogic;
  input2: string;
  output: string;
  action: OnOff;
  delayMs: number;
  kind: RuleKind;
  resetInput: string;
  targetCount: number;
}
export interface CardChannel { channel: number; gpio: number; mode: 'OFF' | ChannelType }
export interface PlcModule {
  model: string;
  address: string;
  id: string;
  detectedProfile?: CardProfile;
  channels?: CardChannel[];
}
export interface PlcDeployment { cpuId: string; program: PlcRule[]; verifiedAt: string }
export interface PlcProgramImport { source: 'CPU'; cpuId: string; programHash: string; importedAt: string }
export interface PlcProject {
  format: typeof PROJECT_FORMAT;
  version: typeof PROJECT_VERSION;
  name: string;
  created: string;
  modified?: string;
  /** The format only knows this ESP32 model; `hardware` says what the project is really for. */
  cpu: { model: string; id: string };
  /** Absent = ESP32 DevKit V1, USB only. Optional extra field: the desktop tool ignores it. */
  hardware?: PlcHardware;
  /** Custom ESP32 pin map. Absent = never used. Optional extra field: the desktop tool ignores it. */
  pinout?: PlcPinout;
  modules: PlcModule[];
  tags: Record<string, string>;
  mappings: Record<string, string>;
  rules: PlcRule[];
  deployment?: PlcDeployment;
  programImport?: PlcProgramImport;
}

export const RULE_KINDS: Record<RuleKind, { label: string; help: string }> = {
  TON: { label: 'On-delay timer (TON)', help: 'Output turns ON after the condition has stayed true for the delay. It turns OFF when the condition ends.' },
  TOF: { label: 'Off-delay timer (TOF)', help: 'Output turns ON as soon as the condition is true. It stays ON for the delay after the condition ends.' },
  LATCH: { label: 'Latch (SET / RESET)', help: 'Output turns ON and stays ON until the reset input turns ON.' },
  CTU: { label: 'Up counter (CTU)', help: 'Counts each time the condition becomes true. Output turns ON at the target count, until the reset input turns ON.' },
};

export const MODULE_CATALOG: Record<string, { name: string; supported: boolean }> = {
  'PROTO-IO': { name: 'Prototype I/O Module', supported: true },
  DI8: { name: '8 Channel DI Module', supported: false },
  DO8: { name: '8 Channel DO Module', supported: false },
  AI8: { name: '8 Channel AI Module', supported: false },
  AO8: { name: '8 Channel AO Module', supported: false },
};
export const MODULE_ADDRESSES = ['0x42', '0x43', '0x44', '0x45'] as const;
/** The only expansion address the rule firmware runs rules on. */
export const EXPANSION_ADDRESS = '0x42';

const PROTO_IO_PINS: Record<ChannelType, number[]> = { DI: [32, 33], DO: [23, 19], AI: [34], AO: [] };

const CARD_PINS: Record<CardProfile, number[]> = {
  DIO8_PROTO: [32, 33, 23, 19, 16, 17, 18, 27],
  HYBRID8_PROTO: [32, 33, 23, 19, 34, 35, 25, 26],
};
const cardModes = (profile: CardProfile, channel: number): string[] => {
  if (profile === 'DIO8_PROTO' || channel <= 4) return ['OFF', 'DI', 'DO'];
  return channel <= 6 ? ['OFF', 'AI'] : ['OFF', 'AO'];
};

const HEX_ID = /^[0-9A-F]{12}$/;
const TAG = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
// CPU channels above 2 exist only in a custom pin map; the rule firmware has two of each type.
const RULE_INPUT = /^(CPU\.DI([1-9]|1\d|2[0-6])|0x42\.DI[1-8])$/;
const RULE_OUTPUT = /^(CPU\.DO([1-9]|1\d|2[0-6])|0x42\.DO[1-8])$/;
const CUSTOM_INPUT = /^CPU\.DI(?![12]$)\d+$/;

// ─── Projects ────────────────────────────────────────────────────────────────

export function emptyProject(name = 'New controller project', now: Date = new Date()): PlcProject {
  return {
    format: PROJECT_FORMAT, version: PROJECT_VERSION, name, created: now.toISOString(),
    cpu: { model: CPU_MODEL, id: '' }, modules: [], tags: {}, mappings: {}, rules: [],
  };
}

export const defaultRule = (output = 'CPU.DO1'): PlcRule => ({
  input: 'CPU.DI1', condition: 'ON', logic: 'SINGLE', input2: 'CPU.DI2', output, action: 'ON',
  delayMs: 0, kind: 'TON', resetInput: 'CPU.DI2', targetCount: 0,
});

/** Fills the fields older files leave out, and clears those the rule type does not use. */
export function normalizeRule(raw: Partial<PlcRule>): PlcRule {
  const kind = raw.kind ?? 'TON';
  const memory = kind === 'LATCH' || kind === 'CTU';
  const logic = raw.logic ?? 'SINGLE';
  // An unused input is still sent to the controller, so it must not name a channel only a custom pin map has.
  const spare = (address: string | undefined, fallback: string, used: boolean) =>
    (address === undefined || (!used && CUSTOM_INPUT.test(address)) ? fallback : address);
  return {
    input: raw.input ?? '', condition: raw.condition ?? 'ON', logic,
    input2: spare(raw.input2, 'CPU.DI1', logic !== 'SINGLE'), output: raw.output ?? '', action: raw.action ?? 'ON',
    delayMs: memory ? 0 : raw.delayMs ?? 0, kind,
    resetInput: spare(raw.resetInput, 'CPU.DI2', memory), targetCount: kind === 'CTU' ? raw.targetCount ?? 0 : 0,
  };
}

export const sameRules = (a: PlcRule[], b: PlcRule[]): boolean =>
  JSON.stringify(a.map(normalizeRule)) === JSON.stringify(b.map(normalizeRule));

/** True while the last verified upload still equals the project's rules. */
export const isDeployed = (p: PlcProject): boolean =>
  !!p.deployment && p.rules.length > 0 && sameRules(p.deployment.program, p.rules) && !cpuPinProblem(p);

// ─── Channels and tags ───────────────────────────────────────────────────────

export interface PlcChannel { address: string; type: ChannelType; index: number; gpio: number; source: 'CPU' | 'MODULE' }

const channelsFromPins = (base: string, pins: Readonly<Record<ChannelType, readonly number[]>>, source: PlcChannel['source']): PlcChannel[] =>
  CHANNEL_TYPES.flatMap((type) => pins[type].map((gpio, i) => ({ address: `${base}.${type}${i + 1}`, type, index: i + 1, gpio, source })));

export function moduleChannels(m: PlcModule): PlcChannel[] {
  if (m.address !== EXPANSION_ADDRESS) return [];
  if (m.detectedProfile && m.channels?.length) {
    // The firmware numbers channels per type, in card order.
    const seen: Record<ChannelType, number> = { DI: 0, DO: 0, AI: 0, AO: 0 };
    return m.channels.flatMap((c) => {
      if (c.mode === 'OFF') return [];
      const index = ++seen[c.mode];
      return [{ address: `${m.address}.${c.mode}${index}`, type: c.mode, index, gpio: c.gpio, source: 'MODULE' as const }];
    });
  }
  return m.model === 'PROTO-IO' ? channelsFromPins(m.address, PROTO_IO_PINS, 'MODULE') : [];
}

type Pins = Pick<PlcProject, 'hardware' | 'pinout'>;
/** The custom pin map in use, or null for the preset channels. It only fits the ESP32 DevKit V1. */
export const customPins = (p: Pins): PinAssignment[] | null =>
  (p.pinout?.active && hasKnownPins(hardwareOf(p)) ? p.pinout.pins : null);

export function projectChannels(p: Pick<PlcProject, 'modules'> & Pins): PlcChannel[] {
  const custom = customPins(p);
  return [...(custom ? pinChannels(custom) : channelsFromPins('CPU', CPU_PINS, 'CPU')), ...p.modules.flatMap(moduleChannels)];
}

export const defaultTag = (address: string): string => address.replace(/[^A-Za-z0-9]/g, '_');
const ownTag = (tags: Record<string, string>, address: string): string | undefined =>
  (Object.hasOwn(tags, address) ? tags[address] : undefined);
export const tagOf = (p: Pick<PlcProject, 'tags'>, address: string): string => ownTag(p.tags, address) ?? defaultTag(address);
/** "Start_Button (CPU.DI1)", or only the address when it has no name of its own. */
export function channelLabel(p: Pick<PlcProject, 'tags'>, address: string): string {
  const tag = ownTag(p.tags, address);
  return tag && tag !== defaultTag(address) ? `${tag} (${address})` : address;
}

/** Why `tag` cannot name `address`, or null. */
export function tagError(p: PlcProject, address: string, tag: string): string | null {
  if (!tag) return null;   // empty = back to the default name
  if (!TAG.test(tag)) return 'Start with a letter; use only letters, digits and _ (48 characters at most).';
  const clash = projectChannels(p).find((c) => c.address !== address && tagOf(p, c.address).toLowerCase() === tag.toLowerCase());
  return clash ? `Already used by ${clash.address}.` : null;
}

export function withTag(p: PlcProject, address: string, tag: string): PlcProject {
  const tags = { ...p.tags };
  if (tag) tags[address] = tag; else delete tags[address];
  return { ...p, tags };
}

// ─── Custom pin map ──────────────────────────────────────────────────────────

/** Switches between the preset PLC and the custom map, which starts as a copy of the preset pins. */
export const withCustomPins = (p: PlcProject, active: boolean): PlcProject =>
  ({ ...p, pinout: { active, pins: p.pinout?.pins ?? presetPins() } });

/** Gives a pin a role (null = unused). Its name moves with it. */
export function withPin(p: PlcProject, gpio: number, mode: ChannelType | null): PlcProject {
  const before = p.pinout?.pins ?? [];
  const pins = assignPin(before, gpio, mode);
  const old = before.find((x) => x.gpio === gpio);
  const now = pins.find((x) => x.gpio === gpio);
  const next = { ...p, pinout: { active: true, pins } };
  if (!old) return next;
  const name = ownTag(p.tags, pinAddress(old));
  const cleared = withTag(next, pinAddress(old), '');
  return now && name ? withTag(cleared, pinAddress(now), name) : cleared;
}

/** Numbers (from 1) of the rules that really use the address. */
export const rulesUsing = (p: Pick<PlcProject, 'rules'>, address: string): number[] =>
  p.rules.flatMap((r, i) => (r.output === address || ruleInputs(r).includes(address) ? [i + 1] : []));

/** True when the connected rule CPU has this channel on the same pin, so its reading is this channel's. */
export function onFirmwarePin(p: Pins, address: string): boolean {
  const pin = customPins(p)?.find((x) => pinAddress(x) === address);
  if (!pin) return !customPins(p) || !address.startsWith('CPU.');
  const own = firmwareChannel(pin.gpio);
  return !!own && pinAddress(own) === address;
}

/** Why the rule firmware, whose pins are fixed, does not fit the custom map; null when it does. */
export function cpuPinProblem(p: Pick<PlcProject, 'rules'> & Pins): string | null {
  const custom = customPins(p);
  if (!custom) return null;
  for (const pin of custom) {
    const own = firmwareChannel(pin.gpio);
    if (own && own.mode !== pin.mode) return `GPIO${pin.gpio} is set to ${pin.mode}, but the rule firmware uses it as ${pinAddress(own)}.`;
  }
  for (const pin of custom) {
    const [rule] = rulesUsing(p, pinAddress(pin));
    if (!rule || onFirmwarePin(p, pinAddress(pin))) continue;
    const fixed = CPU_PINS[pin.mode][pin.channel - 1];
    return `Rule ${rule} uses ${pinAddress(pin)} on GPIO${pin.gpio}, but the rule firmware ${fixed === undefined ? 'does not have that channel' : `has it on GPIO${fixed}`}.`;
  }
  return null;
}

/** Firmware pins the custom map leaves unused. The firmware still operates them, so nothing may be wired there. */
export const unusedFirmwarePins = (p: Pins): PinAssignment[] => {
  const custom = customPins(p);
  return custom ? unassignedFirmwarePins(custom) : [];
};
/** "GPIO23 (CPU.DO1), GPIO19 (CPU.DO2)" */
export const pinList = (pins: PinAssignment[]): string => pins.map((x) => `GPIO${x.gpio} (${pinAddress(x)})`).join(', ');

// ─── Validation ──────────────────────────────────────────────────────────────

/** Rules that hold in every project: the values the controller's protocol accepts. */
function ruleShapeError(rule: PlcRule): string | null {
  if (!Object.hasOwn(RULE_KINDS, rule.kind)) return 'Choose a rule type.';
  if (!['SINGLE', 'AND', 'OR'].includes(rule.logic)) return 'Choose how the inputs are combined.';
  if (!['ON', 'OFF'].includes(rule.condition) || !['ON', 'OFF'].includes(rule.action)) return 'Conditions and actions must be ON or OFF.';
  // input2 and resetInput are sent to the controller even when unused, so they must always be valid addresses.
  if (![rule.input, rule.input2, rule.resetInput].every((a) => RULE_INPUT.test(a))) return 'The rule refers to an unknown input.';
  if (!RULE_OUTPUT.test(rule.output)) return 'The rule refers to an unknown output.';
  if (!(DELAY_OPTIONS_MS as readonly number[]).includes(rule.delayMs)) return 'The controller supports delays of 0, 0.5, 1, 2 or 5 seconds.';
  if ((rule.kind === 'LATCH' || rule.kind === 'CTU')
    && (rule.resetInput === rule.input || (rule.logic !== 'SINGLE' && rule.resetInput === rule.input2))) {
    return `The reset input must differ from the inputs that trigger the rule.${rule.logic === 'SINGLE' ? '' : ' With a second input, that takes a third one from an I/O module (step 2).'}`;
  }
  if (!Number.isInteger(rule.targetCount) || rule.targetCount < 0 || rule.targetCount > MAX_COUNTER_TARGET
    || (rule.kind === 'CTU' && rule.targetCount < 1)) return `The counter target must be a whole number from 1 to ${MAX_COUNTER_TARGET}.`;
  return null;
}

/** Inputs the rule really reads (the unused ones are only placeholders for the protocol). */
export const ruleInputs = (r: PlcRule): string[] =>
  [r.input, ...(r.logic === 'SINGLE' ? [] : [r.input2]), ...(r.kind === 'LATCH' || r.kind === 'CTU' ? [r.resetInput] : [])];

/** Why the rule cannot run in this project, or null. `index` = the rule it replaces (-1 = new). */
export function ruleError(p: Pick<PlcProject, 'modules' | 'rules'> & Pins, rule: PlcRule, index = -1): string | null {
  const shape = ruleShapeError(rule);
  if (shape) return shape;
  const available = new Set(projectChannels(p).map((c) => c.address));
  const missing = [...ruleInputs(rule), rule.output].find((a) => !available.has(a));
  if (missing) return `${missing} is not available. ${missing.startsWith('CPU.') ? 'Check the controller type and its pins' : 'Add its I/O module'} in step 2 or choose another channel.`;
  const other = p.rules.findIndex((r, i) => i !== index && r.output === rule.output);
  if (other >= 0) return `Rule ${other + 1} already controls ${rule.output}. Each output can have one rule.`;
  if (index < 0 && p.rules.length >= MAX_RULES) return `The controller holds at most ${MAX_RULES} rules.`;
  return null;
}

/** First problem in the program, or null when every rule can be uploaded. */
export function programError(p: PlcProject): string | null {
  if (!p.rules.length) return 'Add at least one rule.';
  if (p.rules.length > MAX_RULES) return `The controller holds at most ${MAX_RULES} rules.`;
  for (let i = 0; i < p.rules.length; i++) {
    const e = ruleError(p, p.rules[i], i);
    if (e) return `Rule ${i + 1}: ${e}`;
  }
  return null;
}

export const usesExpansion = (rules: PlcRule[]): boolean =>
  rules.some((r) => [...ruleInputs(r), r.output].some((a) => a.startsWith(`${EXPANSION_ADDRESS}.`)));

// ─── File read / write ───────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const fail = (message: string): never => { throw new Error(message); };
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);
const isoDate = (v: unknown): string | undefined => {
  const s = str(v, 40);
  return s && !Number.isNaN(Date.parse(s)) ? s : undefined;
};

const hardwareId = (v: unknown, what: string): string => {
  if (v === undefined || v === null || v === '') return '';
  const id = typeof v === 'string' ? v.trim().toUpperCase() : '';
  return HEX_ID.test(id) ? id : fail(`${what} must be 12 hexadecimal characters.`);
};

function parseCard(profile: unknown, raw: unknown): Pick<PlcModule, 'detectedProfile' | 'channels'> {
  if (profile === undefined) return {};
  if (profile !== 'DIO8_PROTO' && profile !== 'HYBRID8_PROTO') return fail('Unknown I/O card profile.');
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length !== 8) return fail('An I/O card must list 8 channels.');
  const channels = raw.map((c, i): CardChannel => {
    const mode = isObj(c) ? c.mode : undefined;
    if (!isObj(c) || c.channel !== i + 1 || c.gpio !== CARD_PINS[profile][i] || typeof mode !== 'string' || !cardModes(profile, i + 1).includes(mode)) {
      return fail(`I/O card channel ${i + 1} does not match its profile.`);
    }
    return { channel: i + 1, gpio: CARD_PINS[profile][i], mode: mode as CardChannel['mode'] };
  });
  return { detectedProfile: profile, channels };
}

/** A card configuration read from the controller, checked like one read from a file. */
export const cardModule = (id: string, profile: string, channels: CardChannel[]): PlcModule => ({
  model: 'PROTO-IO', address: EXPANSION_ADDRESS, id: hardwareId(id, 'Module ID'), ...parseCard(profile, channels),
});

function parseModule(raw: unknown): PlcModule {
  if (!isObj(raw)) return fail('A module entry is not valid.');
  const model = str(raw.model, 40) ?? '';
  const address = str(raw.address, 4) ?? '';
  if (!Object.hasOwn(MODULE_CATALOG, model)) return fail(`Unknown module type "${model}".`);
  if (!(MODULE_ADDRESSES as readonly string[]).includes(address)) return fail(`Module address "${address}" is not valid.`);
  return { model, address, id: hardwareId(raw.id, 'Module ID'), ...parseCard(raw.detectedProfile, raw.channels) };
}

function parseRule(raw: unknown): PlcRule {
  if (!isObj(raw)) return fail('A rule entry is not valid.');
  const { input, condition, logic, input2, output, action, delayMs, kind, resetInput, targetCount } = raw;
  // The desktop tool may store numbers as text ("500").
  const num = (v: unknown) => (typeof v === 'string' && /^\d{1,5}$/.test(v) ? Number(v) : v);
  const rule = normalizeRule({
    input, condition, logic, input2, output, action, delayMs: num(delayMs), kind, resetInput, targetCount: num(targetCount),
  } as Partial<PlcRule>);
  const error = ruleShapeError(rule);
  return error ? fail(`A rule is not valid. ${error}`) : rule;
}

function parseTags(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isObj(raw)) return fail('The tag list is not valid.');
  const entries = Object.entries(raw).filter(([key]) => key !== '__proto__').map(([key, tag]): [string, string] => {
    if (key.length > 80 || typeof tag !== 'string' || !TAG.test(tag)) return fail(`Tag for "${key.slice(0, 80)}" is not valid.`);
    return [key, tag];
  });
  return Object.fromEntries(entries);
}

function parseMappings(raw: unknown): Record<string, string> {
  if (!isObj(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([k, v]) =>
    ['DO1', 'DO2', 'RDO1', 'RDO2'].includes(k) && ['NONE', 'DI1', 'DI2'].includes(v as string))) as Record<string, string>;
}

/** Records written by an upload / CPU import. A damaged record is dropped, never trusted. */
function parseRecords(raw: Obj): Pick<PlcProject, 'deployment' | 'programImport'> {
  const out: Pick<PlcProject, 'deployment' | 'programImport'> = {};
  const d = raw.deployment;
  if (isObj(d) && typeof d.cpuId === 'string' && HEX_ID.test(d.cpuId) && isoDate(d.verifiedAt) && Array.isArray(d.program) && d.program.length <= MAX_RULES) {
    try {
      out.deployment = { cpuId: d.cpuId, program: d.program.map(parseRule), verifiedAt: d.verifiedAt as string };
    } catch { /* damaged record: the program counts as not uploaded */ }
  }
  const i = raw.programImport;
  if (isObj(i) && typeof i.cpuId === 'string' && HEX_ID.test(i.cpuId) && isoDate(i.importedAt) && typeof i.programHash === 'string' && /^[0-9A-F]{8}$/.test(i.programHash)) {
    out.programImport = { source: 'CPU', cpuId: i.cpuId, programHash: i.programHash, importedAt: i.importedAt as string };
  }
  return out;
}

/** Reads a `.wcplc` file (or a legacy `.spaceplc` one). Throws an Error with a readable message. */
export function parseProject(text: string): PlcProject {
  if (text.length > MAX_PROJECT_BYTES) return fail('The file is larger than 1 MB.');
  let raw: unknown;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return fail('The file is not a project file (it is not valid JSON).'); }
  if (!isObj(raw)) return fail('The file is not a project file.');

  if (raw.format === 'spaceplc-project') {
    const legacy = emptyProject((str(raw.name, NAME_MAX) ?? '').trim() || 'Imported controller');
    if (isObj(raw.hardware) && Array.isArray(raw.hardware.i2cModules)) legacy.modules.push({ model: 'PROTO-IO', address: EXPANSION_ADDRESS, id: '' });
    return legacy;
  }
  if (raw.format !== PROJECT_FORMAT) return fail('The file is not a controller project (.wcplc).');
  if (raw.version !== PROJECT_VERSION) return fail(`Project version ${String(raw.version).slice(0, 10)} is not supported.`);

  const name = (str(raw.name, NAME_MAX) ?? '').trim();
  if (!name) return fail(`The project needs a name of 1 to ${NAME_MAX} characters.`);
  const cpu = isObj(raw.cpu) ? raw.cpu : {};
  if (cpu.model !== CPU_MODEL) return fail(`Only ${CPU_MODEL} controllers are supported.`);
  const hardware = parseHardware(raw.hardware);
  if (!hardware) return fail('This version does not know the hardware in the project.');
  const pinout = raw.pinout === undefined ? undefined : parsePinout(raw.pinout) ?? fail('The pin assignments in the project are not valid.');
  const modules = raw.modules === undefined ? [] : raw.modules;
  const rules = raw.rules === undefined ? [] : raw.rules;
  if (!Array.isArray(modules) || modules.length > MAX_MODULES) return fail('The module list is not valid.');
  if (!Array.isArray(rules) || rules.length > MAX_RULES) return fail(`A project holds at most ${MAX_RULES} rules.`);

  const project: PlcProject = {
    format: PROJECT_FORMAT, version: PROJECT_VERSION, name, created: isoDate(raw.created) ?? new Date().toISOString(),
    ...(isoDate(raw.modified) ? { modified: raw.modified as string } : {}),
    cpu: { model: CPU_MODEL, id: hardwareId(cpu.id, 'CPU ID') },
    ...(pinout ? { pinout } : {}),
    modules: modules.map(parseModule), tags: parseTags(raw.tags), mappings: parseMappings(raw.mappings), rules: rules.map(parseRule),
    ...parseRecords(raw),
  };
  if (new Set(project.modules.map((m) => m.address)).size !== project.modules.length) return fail('Two modules use the same address.');
  // A rule on a missing channel still opens (the Rules step explains it, upload stays blocked).
  if (new Set(project.rules.map((r) => r.output)).size !== project.rules.length) return fail('Two rules control the same output.');
  return withHardware(project, hardware);
}

export const serializeProject = (p: PlcProject): string => JSON.stringify(p, null, 2);

export const safeFileName = (name: string): string => name.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'Controller_Project';

// ─── Bill of materials ───────────────────────────────────────────────────────

export interface BomRow { part: string; description: string; quantity: number }

export function bomRows(p: PlcProject): BomRow[] {
  const counts = new Map<string, number>();
  for (const m of p.modules) counts.set(m.model, (counts.get(m.model) ?? 0) + 1);
  return [
    ...hardwareBom(hardwareOf(p)),
    ...[...counts].map(([part, quantity]) => ({ part, description: MODULE_CATALOG[part]?.name ?? part, quantity })),
  ];
}

/** Quoted cell; text that a spreadsheet would run as a formula is prefixed with an apostrophe. */
const csvCell = (v: string | number): string => {
  const s = String(v);
  return `"${(typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};

export const bomCsv = (p: PlcProject): string => '\uFEFF' + [
  ['Part', 'Description', 'Quantity'],
  ...bomRows(p).map((r) => [r.part, r.description, r.quantity]),
].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';

// ─── Plain-language description and live condition ───────────────────────────

const seconds = (ms: number) => `${ms / 1000} s`;

/** One sentence that says what the rule does, with the project's tag names. */
export function describeRule(p: Pick<PlcProject, 'tags'>, raw: PlcRule): string {
  const r = normalizeRule(raw);
  const name = (a: string) => tagOf(p, a);
  const second = r.logic === 'SINGLE' ? '' : ` ${r.logic === 'AND' ? 'and' : 'or'} ${name(r.input2)} is ON`;
  const when = `${name(r.input)} is ${r.condition}${second}`;
  const out = name(r.output);
  if (r.action === 'OFF') return `Keep ${out} OFF. This rule never switches the output on.`;
  if (r.kind === 'LATCH') return `When ${when}, turn ${out} ON and keep it ON until ${name(r.resetInput)} turns ON.`;
  if (r.kind === 'CTU') return `Count each time ${when}. At ${r.targetCount}, turn ${out} ON until ${name(r.resetInput)} turns ON.`;
  if (r.kind === 'TOF') return `When ${when}, turn ${out} ON${r.delayMs ? ` and keep it ON for ${seconds(r.delayMs)} after that ends` : ', and OFF when that ends'}.`;
  return `When ${when}${r.delayMs ? ` for ${seconds(r.delayMs)}` : ''}, turn ${out} ON. Turn it OFF when that ends.`;
}

/** Whether the rule's input condition is true now; null = an input it needs has no current value. */
export function ruleCondition(rule: PlcRule, read: (address: string) => boolean | null): boolean | null {
  const first = read(rule.input);
  if (first === null) return null;
  const main = first === (rule.condition === 'ON');
  if (rule.logic === 'SINGLE') return main;
  const second = read(rule.input2);
  if (second === null) return null;
  return rule.logic === 'AND' ? main && second : main || second;
}
