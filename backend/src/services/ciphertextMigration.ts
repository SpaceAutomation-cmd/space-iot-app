/**
 * Start-up re-encryption of legacy AES-256-CBC values to the authenticated `gcm:v1:` format
 * (audit L-04, utils/encryption.ts): TTNApplication.apiKeyEncrypted and WiFiConfig.password.
 * Idempotent, streamed, and never logs a value. A value that cannot be decrypted (wrong key) is
 * left untouched and counted, so a mis-set key never destroys data.
 */
import { TTNApplication } from '../models/TTNApplication';
import { WiFiConfig } from '../models/WiFiConfig';
import { decrypt, encrypt, isCurrentCiphertext } from '../utils/encryption';

export interface MigrationTarget {
  label: string;
  model: any;
  field: string;
}

export const CIPHERTEXT_TARGETS: MigrationTarget[] = [
  { label: 'TTNApplication.apiKeyEncrypted', model: TTNApplication, field: 'apiKeyEncrypted' },
  { label: 'WiFiConfig.password', model: WiFiConfig, field: 'password' },
];

export interface MigrationResult { label: string; migrated: number; failed: number }

export async function reencryptLegacyCiphertexts(targets: MigrationTarget[] = CIPHERTEXT_TARGETS): Promise<MigrationResult[]> {
  const results: MigrationResult[] = [];
  for (const { label, model, field } of targets) {
    let migrated = 0;
    let failed = 0;
    // One streaming pass (these collections are small: one document per TTN app / Wi-Fi device).
    for await (const d of model.find({ [field]: { $exists: true } }).select({ [field]: 1 }).lean().cursor()) {
      const old = (d as any)[field];
      if (typeof old !== 'string' || isCurrentCiphertext(old)) continue;
      let plain: string;
      try { plain = decrypt(old); } catch { failed += 1; continue; }
      // Compare-and-set on the old value: a concurrent write is never overwritten.
      const r = await model.updateOne({ _id: (d as any)._id, [field]: old }, { $set: { [field]: encrypt(plain) } });
      if ((r?.modifiedCount ?? r?.matchedCount ?? 0) > 0) migrated += 1;
    }
    results.push({ label, migrated, failed });
  }
  return results;
}
