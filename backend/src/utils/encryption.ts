/**
 * Reversible encryption for stored secrets: Wi-Fi passwords (models/WiFiConfig.ts) and TTN API keys
 * (models/TTNApplication.ts). Key: WIFI_ENCRYPTION_KEY (64 hex, validated in utils/validateEnv.ts).
 *
 * Format (audit L-04): `gcm:v1:<iv>:<tag>:<ciphertext>` (hex), AES-256-GCM with a 12-byte IV and a
 * 16-byte tag, so any change to a stored value is detected (decrypt throws) instead of yielding
 * attacker-chosen plaintext. Values written earlier as AES-256-CBC `<iv>:<ciphertext>` (no MAC) are
 * still read; services/ciphertextMigration.ts re-encrypts them to v1 at start-up.
 * Errors never include the stored value or the plaintext.
 */
import crypto from 'crypto';

export const CIPHERTEXT_PREFIX = 'gcm:v1:';
const GCM = 'aes-256-gcm';
const GCM_IV_LENGTH = 12;
const LEGACY_CBC = 'aes-256-cbc';

let _encryptionKey: Buffer | null = null;

const getEncryptionKey = (): Buffer => {
  if (!_encryptionKey) {
    if (!process.env.WIFI_ENCRYPTION_KEY) {
      throw new Error(
        'WIFI_ENCRYPTION_KEY environment variable is required. ' +
        'Generate one with: openssl rand -hex 32'
      );
    }
    _encryptionKey = Buffer.from(process.env.WIFI_ENCRYPTION_KEY, 'hex');
  }
  return _encryptionKey;
};

/** True for a value in the current authenticated format. */
export function isCurrentCiphertext(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(CIPHERTEXT_PREFIX);
}

export function encrypt(plaintext: string): string {
  const iv = crypto.randomBytes(GCM_IV_LENGTH);
  const cipher = crypto.createCipheriv(GCM, getEncryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${CIPHERTEXT_PREFIX}${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ct.toString('hex')}`;
}

export function decrypt(ciphertext: string): string {
  if (typeof ciphertext !== 'string') throw new Error('Invalid ciphertext');
  if (ciphertext.startsWith(CIPHERTEXT_PREFIX)) {
    const parts = ciphertext.slice(CIPHERTEXT_PREFIX.length).split(':');
    if (parts.length !== 3 || parts[0].length !== GCM_IV_LENGTH * 2 || parts[1].length !== 32) {
      throw new Error('Invalid ciphertext format');
    }
    try {
      const decipher = crypto.createDecipheriv(GCM, getEncryptionKey(), Buffer.from(parts[0], 'hex'));
      decipher.setAuthTag(Buffer.from(parts[1], 'hex'));
      return Buffer.concat([decipher.update(Buffer.from(parts[2], 'hex')), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Ciphertext failed authentication (wrong key or tampered value)');
    }
  }
  if (/^gcm:v\d+:/.test(ciphertext)) throw new Error('Unsupported ciphertext version');
  // Legacy AES-256-CBC "iv:encryptedData" (read-only; re-encrypted at start-up).
  const parts = ciphertext.split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Invalid ciphertext format: expected "gcm:v1:..." or legacy "iv:encryptedData"');
  }
  const decipher = crypto.createDecipheriv(LEGACY_CBC, getEncryptionKey(), Buffer.from(parts[0], 'hex'));
  let decrypted = decipher.update(parts[1], 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/** Test hook: forget the cached key (after changing WIFI_ENCRYPTION_KEY). */
export function resetEncryptionKeyCacheForTests(): void {
  _encryptionKey = null;
}
