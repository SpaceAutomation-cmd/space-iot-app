import type { Response } from 'express';

/**
 * Error responses without internal details (audit SEC-12).
 *
 * Handlers used to answer 500 with `error.message`, which exposed driver / stack-level text. Now:
 *   - Mongoose ValidationError → 400 VALIDATION_ERROR with the schema's own messages (written by us,
 *     e.g. "Manifold ID must follow format: MANIFOLD-XXX"), which the screens show to users;
 *   - CastError (malformed id) → 400 INVALID_ID;
 *   - duplicate key (11000) → 409 DUPLICATE (no key values echoed);
 *   - anything else → 500 with the caller's generic message only. The full error goes to the log.
 */
export function sendServerError(res: Response, error: unknown, code: string, message: string): void {
  const e = error as { name?: string; code?: number; errors?: Record<string, { message?: string }> } | null;
  if (e?.name === 'ValidationError') {
    const details = Object.values(e.errors ?? {}).map((v) => v?.message).filter((m): m is string => typeof m === 'string');
    res.status(400).json({ error: 'VALIDATION_ERROR', code: 'VALIDATION_ERROR', message: details.join('; ') || 'Invalid input' });
    return;
  }
  if (e?.name === 'CastError') {
    res.status(400).json({ error: 'INVALID_ID', code: 'INVALID_ID', message: 'Invalid identifier' });
    return;
  }
  if (e?.code === 11000) {
    res.status(409).json({ error: 'DUPLICATE', code: 'DUPLICATE', message: 'A record with the same unique value already exists' });
    return;
  }
  res.status(500).json({ error: code, message });
}
