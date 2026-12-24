/**
 * At-rest protection for TOTP (2FA) secrets stored on User.twoFactorSecret.
 *
 * Stored format (versioned so the scheme can change later):
 *   enc:v1:<iv b64url>:<auth tag b64url>:<ciphertext b64url>    AES-256-GCM
 *
 * Key: TOTP_ENCRYPTION_KEY (64 hex chars) when set, otherwise a key derived with HKDF
 * from the required WIFI_ENCRYPTION_KEY (so a separate key is optional). When both are
 * set, decryption also tries the derived key, so adding TOTP_ENCRYPTION_KEY later does not
 * strand secrets written before it existed (they are re-encrypted on next use).
 *
 * Legacy rows hold the plain base32 secret. They are still accepted (readTotpSecret
 * reports `legacy: true`) and callers re-encrypt them after a successful verification.
 *
 * Errors never include the secret or ciphertext.
 */
import crypto from 'crypto';

export const TOTP_SECRET_PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const HKDF_INFO = 'spaceiot-totp-secret-v1';
const BASE32_RE = /^[A-Z2-7]+=*$/i;

function hexKey(name: string): Buffer | null {
  const raw = process.env[name];
  if (!raw) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${name} must be exactly 64 hex characters`);
  }
  return Buffer.from(raw, 'hex');
}

function derivedKey(): Buffer | null {
  const base = hexKey('WIFI_ENCRYPTION_KEY');
  if (!base) return null;
  return Buffer.from(crypto.hkdfSync('sha256', base, Buffer.alloc(0), HKDF_INFO, 32));
}

/** Keys in the order they are tried: the first one encrypts. */
function keys(): Buffer[] {
  const list = [hexKey('TOTP_ENCRYPTION_KEY'), derivedKey()].filter((k): k is Buffer => !!k);
  if (list.length === 0) {
    throw new Error('2FA secret encryption key missing: set WIFI_ENCRYPTION_KEY (or TOTP_ENCRYPTION_KEY)');
  }
  return list;
}

export function isEncryptedTotpSecret(stored: unknown): boolean {
  return typeof stored === 'string' && stored.startsWith(TOTP_SECRET_PREFIX);
}

export function encryptTotpSecret(plain: string): string {
  if (typeof plain !== 'string' || plain.length === 0) throw new Error('Cannot encrypt an empty 2FA secret');
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, keys()[0], iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${TOTP_SECRET_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

export interface ReadTotpSecret {
  secret: string;
  /** True when the stored value should be re-encrypted (legacy plaintext, or read with a fallback key). */
  legacy: boolean;
}

/** Returns the plain base32 secret. Throws (without leaking material) if it cannot be read. */
export function readTotpSecret(stored: string): ReadTotpSecret {
  if (typeof stored !== 'string' || stored.length === 0) throw new Error('2FA secret missing');
  if (!stored.startsWith('enc:')) {
    if (!BASE32_RE.test(stored)) throw new Error('2FA secret has an unknown format');
    return { secret: stored, legacy: true };
  }
  if (!stored.startsWith(TOTP_SECRET_PREFIX)) throw new Error('2FA secret has an unsupported version');
  const parts = stored.slice(TOTP_SECRET_PREFIX.length).split(':');
  if (parts.length !== 3 || parts.some(p => p.length === 0)) throw new Error('2FA secret is malformed');
  const [iv, tag, ct] = parts.map(p => Buffer.from(p, 'base64url'));
  const list = keys();
  for (let i = 0; i < list.length; i++) {
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, list[i], iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      // Read with a fallback key: rewrite it under the current key.
      return { secret: plain, legacy: i > 0 };
    } catch {
      // wrong key or tampered value: try the next key
    }
  }
  throw new Error('2FA secret could not be decrypted');
}
