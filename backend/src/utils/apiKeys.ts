/**
 * Device API keys at rest (security Phase 1, M4).
 *
 * New keys are stored ONLY as "sha256:<hex digest>" — in the same `apiKey` field, so existing
 * unique indexes keep working without a migration. The plaintext is shown to the user / device
 * exactly once. Keys are 256-bit random values, so a fast unsalted SHA-256 is sufficient (no
 * dictionary to attack) and does not depend on a server secret that could be rotated away.
 *
 * Transition: documents created before this change still hold the plaintext key. They are still
 * accepted (constant-time comparison) and are upgraded to the hashed form on their next successful
 * authentication, so provisioned devices keep working without re-flashing.
 */
import crypto from 'crypto';

export const HASHED_KEY_PREFIX = 'sha256:';
export const API_KEY_PREFIX_LENGTH = 8;

export const isHashedApiKey = (stored: unknown): boolean =>
  typeof stored === 'string' && stored.startsWith(HASHED_KEY_PREFIX);

export function hashApiKey(key: string): string {
  return HASHED_KEY_PREFIX + crypto.createHash('sha256').update(key, 'utf8').digest('hex');
}

/** A new random key: `key` is returned to the caller once; only `stored` is persisted. */
export function generateApiKey(): { key: string; stored: string; prefix: string } {
  const key = crypto.randomBytes(32).toString('hex');
  return { key, stored: hashApiKey(key), prefix: key.slice(0, API_KEY_PREFIX_LENGTH) };
}

/** Constant-time string comparison (via fixed-length digests, so lengths are not leaked). */
function digestEqual(a: string, b: string): boolean {
  const da = crypto.createHash('sha256').update(a, 'utf8').digest();
  const db = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * 'hashed' — matches a hashed key; 'legacy' — matches a plaintext key from before M4 (the caller
 * should upgrade it with hashApiKey); null — no match.
 */
export function verifyApiKey(presented: unknown, stored: unknown): 'hashed' | 'legacy' | null {
  if (typeof presented !== 'string' || !presented || typeof stored !== 'string' || !stored) return null;
  if (isHashedApiKey(stored)) return digestEqual(hashApiKey(presented), stored) ? 'hashed' : null;
  return digestEqual(presented, stored) ? 'legacy' : null;
}
