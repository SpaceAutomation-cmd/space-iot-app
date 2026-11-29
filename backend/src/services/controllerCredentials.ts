/**
 * Per-controller identity and MQTT credential helpers.
 *
 * - Controller IDs and passwords are generated server-side with a CSPRNG.
 * - Only a salted scrypt hash of the password is stored; the plaintext is returned once
 *   to the provisioning user and never logged or persisted.
 */
import crypto from 'crypto';
import { promisify } from 'util';
import { CONTROLLER_ID_REGEX } from './controllerProtocol';

const scrypt = promisify(crypto.scrypt) as (
  password: crypto.BinaryLike, salt: crypto.BinaryLike, keylen: number, options: crypto.ScryptOptions
) => Promise<Buffer>;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

/** 'c4g-' + 16 random hex characters (64 bits). */
export function generateControllerId(): string {
  const id = `c4g-${crypto.randomBytes(8).toString('hex')}`;
  if (!CONTROLLER_ID_REGEX.test(id)) throw new Error('generated controller ID has unexpected format');
  return id;
}

/** 32 random bytes, base64url (43 chars) — fits EC200U AT+QMTCONN password limits. */
export function generateMqttPassword(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Hash format: scrypt$N$r$p$saltB64$hashB64 */
export async function hashSecret(secret: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(secret, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64'), hash.toString('base64')].join('$');
}

/** Constant-time verification. Returns false (never throws) for malformed hashes or input. */
export async function verifySecret(secret: unknown, stored: unknown): Promise<boolean> {
  if (typeof secret !== 'string' || secret.length === 0 || secret.length > 256) return false;
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const N = Number(n), R = Number(r), P = Number(p);
  if (![N, R, P].every(Number.isInteger) || N > 1 << 20) return false;
  try {
    const expected = Buffer.from(hashB64, 'base64');
    const actual = await scrypt(secret, Buffer.from(saltB64, 'base64'), expected.length, { N, r: R, p: P });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/** Constant-time comparison for in-memory secrets of equal or different length. */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}
