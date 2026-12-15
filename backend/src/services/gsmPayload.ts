/**
 * Strict validation of GSM device messages (gsm/{deviceId}/data|online|location), audit M5.
 * Runs BEFORE anything is stored in MongoDB or broadcast over Socket.IO, with the same rigour as the
 * 4G controller's parseTelemetry: size limit, JSON object only, whitelisted key shape, typed and
 * range-checked values. Never throws.
 */

export const GSM_MAX_PAYLOAD_BYTES = 4096;
export const GSM_MAX_DATA_FIELDS = 32;
const GSM_MAX_STRING = 64;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
// Keys that would be dangerous as object keys anywhere downstream.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Printable text only (no control characters, no markup brackets).
const isSafeText = (v: string): boolean => [...v].every((ch) => { const c = ch.codePointAt(0) ?? 0; return c >= 0x20 && c !== 0x7f && ch !== '<' && ch !== '>'; });

export type GsmDataValue = number | boolean | string;

export type GsmMessage =
  | { ok: true; deviceId: string; kind: 'data'; data: Record<string, GsmDataValue>; signal?: number }
  | { ok: true; deviceId: string; kind: 'online'; online: boolean }
  | { ok: true; deviceId: string; kind: 'location'; location: { lat: number; lng: number; altitude?: number } }
  | { ok: false; reason: string };

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parseJsonObject(raw: string): Record<string, unknown> | string {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return 'invalid JSON';
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return 'payload must be a JSON object';
  return data as Record<string, unknown>;
}

/** Flat telemetry: up to 32 fields; numbers, booleans or short printable strings. Nested values are refused. */
export function parseGsmData(raw: string): { data: Record<string, GsmDataValue>; signal?: number } | string {
  const obj = parseJsonObject(raw);
  if (typeof obj === 'string') return obj;
  const keys = Object.keys(obj);
  if (keys.length === 0) return 'empty data object';
  if (keys.length > GSM_MAX_DATA_FIELDS) return `at most ${GSM_MAX_DATA_FIELDS} fields`;
  const data: Record<string, GsmDataValue> = {};
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key) || !FIELD_NAME.test(key)) return `invalid field name: ${key.slice(0, 40)}`;
    const v = obj[key];
    if (isFiniteNumber(v) || typeof v === 'boolean') {
      data[key] = v;
    } else if (typeof v === 'string') {
      if (v.length > GSM_MAX_STRING || !isSafeText(v)) return `field ${key}: string too long or not printable`;
      data[key] = v;
    } else {
      return `field ${key}: must be a number, boolean or short string`;
    }
  }
  let signal: number | undefined;
  if (data.signal !== undefined) {
    // NetworkDevice.signalStrength is a 0–100 percentage.
    if (!isFiniteNumber(data.signal) || data.signal < 0 || data.signal > 100) return 'signal must be a number 0-100';
    signal = data.signal;
  }
  return { data, signal };
}

export function parseGsmLocation(raw: string): { lat: number; lng: number; altitude?: number } | string {
  const obj = parseJsonObject(raw);
  if (typeof obj === 'string') return obj;
  const { lat, lng, altitude } = obj;
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) return 'lat must be a number -90..90';
  if (!isFiniteNumber(lng) || lng < -180 || lng > 180) return 'lng must be a number -180..180';
  const location: { lat: number; lng: number; altitude?: number } = { lat, lng };
  if (altitude !== undefined) {
    if (!isFiniteNumber(altitude) || altitude < -1000 || altitude > 100000) return 'altitude must be a number -1000..100000';
    location.altitude = altitude;
  }
  return location;   // any other key is dropped (whitelist)
}

export function parseGsmOnline(raw: string): boolean | string {
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'online') return true;
  if (v === 'false' || v === '0' || v === 'offline') return false;
  return 'online payload must be true/false';
}

/** Validate a whole GSM MQTT message (topic + payload). */
export function parseGsmMessage(topic: string, message: Buffer | string): GsmMessage {
  const parts = topic.split('/');
  if (parts.length !== 3 || parts[0] !== 'gsm') return { ok: false, reason: 'unexpected topic' };
  const [, deviceId, kind] = parts;
  if (!DEVICE_ID.test(deviceId)) return { ok: false, reason: 'invalid device id' };

  const size = typeof message === 'string' ? Buffer.byteLength(message) : message.length;
  if (size === 0) return { ok: false, reason: 'empty payload' };
  if (size > GSM_MAX_PAYLOAD_BYTES) return { ok: false, reason: 'payload too large' };
  const raw = typeof message === 'string' ? message : message.toString('utf8');

  if (kind === 'data') {
    const r = parseGsmData(raw);
    return typeof r === 'string' ? { ok: false, reason: r } : { ok: true, deviceId, kind, data: r.data, signal: r.signal };
  }
  if (kind === 'location') {
    const r = parseGsmLocation(raw);
    return typeof r === 'string' ? { ok: false, reason: r } : { ok: true, deviceId, kind, location: r };
  }
  if (kind === 'online') {
    const r = parseGsmOnline(raw);
    return typeof r === 'string' ? { ok: false, reason: r } : { ok: true, deviceId, kind, online: r };
  }
  return { ok: false, reason: 'unknown message type' };
}
