/**
 * Audit-log sanitizer. Everything written to ActivityLog.details / before / after passes through
 * here so secrets can never be persisted in the audit trail:
 *   - keys that look secret (password, otp, token, secret, apiKey, hash, cookie, authorization …)
 *     are replaced by "[REDACTED]" (the key stays, so "password changed" is still visible);
 *   - Mongo operator keys ($set …) and prototype keys are dropped;
 *   - depth, array length and string length are bounded;
 *   - ObjectIds and Dates become strings.
 */
const SECRET_KEY = /pass(word)?|pwd|otp|token|secret|api[-_]?key|apikey|hash|salt|cookie|authori[sz]ation|credential|private|totp|2fa|mqttpass/i;
/**
 * Exact key names that match SECRET_KEY but are not secrets: board pin-map fingerprints
 * (pinoutHash, expectedPinoutHash, lastReportedPinoutHash) and a provisioning token's database id.
 */
const PUBLIC_KEYS = new Set(['pinoutHash', 'expectedPinoutHash', 'lastReportedPinoutHash', 'tokenId']);
const MAX_DEPTH = 4;
const MAX_ARRAY = 50;
const MAX_STRING = 500;
const MAX_KEYS = 60;

export const REDACTED = '[REDACTED]';

export function sanitizeForAudit(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof (value as any)?.toHexString === 'function') return (value as any).toHexString();   // ObjectId
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((v) => sanitizeForAudit(v, depth + 1));
  const src = typeof (value as any)?.toObject === 'function' ? (value as any).toObject() : value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src as Record<string, unknown>).slice(0, MAX_KEYS)) {
    if (k.startsWith('$') || k === '__proto__' || k === 'constructor' || k === '__v') continue;
    if (SECRET_KEY.test(k) && !PUBLIC_KEYS.has(k)) { out[k] = REDACTED; continue; }
    const clean = sanitizeForAudit(v, depth + 1);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

/** Pick `fields` from a document (or plain object) and sanitize them — for before/after snapshots. */
export function auditSnapshot(doc: unknown, fields: readonly string[]): Record<string, unknown> {
  const src = doc && typeof (doc as any).toObject === 'function' ? (doc as any).toObject() : (doc ?? {});
  const picked: Record<string, unknown> = {};
  for (const f of fields) {
    const v = f.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), src);
    if (v !== undefined) picked[f] = v;
  }
  return sanitizeForAudit(picked) as Record<string, unknown>;
}
