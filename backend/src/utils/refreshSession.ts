/**
 * Refresh-token sessions (audit M1 / M2).
 *
 * Transport (M1): the 30-day refresh token lives ONLY in an httpOnly cookie scoped to /api/auth.
 * It is never returned in a response body, so page JavaScript (and an XSS payload) cannot read it.
 *   name      spaceiot_rt
 *   Path      /api/auth   (sent only to /refresh and /logout, never to the rest of the API)
 *   SameSite  REFRESH_COOKIE_SAMESITE: lax (default) | strict | none ("none" always adds Secure)
 *   Secure    COOKIE_SECURE: true / false; default true when NODE_ENV=production, false otherwise
 *             (local http://localhost:4000 -> http://localhost:5000 works without HTTPS; the two
 *             ports are the same site, so the Lax cookie is sent).
 * A refresh token in the JSON body is still ACCEPTED by /refresh and /logout (one-time migration of
 * sessions stored by older frontends in localStorage), but never sent back.
 *
 * Families (M2): every sign-in starts a family (familyId); each refresh swaps the presented token
 * for a new one of the same family in ONE atomic findOneAndUpdate (positional $set on the matching
 * element; a concurrent second use of the same token matches nothing). The replaced hash is kept in
 * usedRefreshTokens. Presenting a replaced token again is token theft or replay: the whole family is
 * revoked, a REFRESH_TOKEN_REUSE security event is written to the ActivityLog and the call answers
 * 401. A replay within REFRESH_REUSE_GRACE_MS (default 10 s) of its rotation is a parallel refresh
 * from another tab of the same browser: it answers 401 REFRESH_SUPERSEDED without revoking (the
 * other tab already holds the new cookie and access token).
 */
import crypto from 'crypto';
import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { User } from '../models/User';

export const REFRESH_COOKIE = 'spaceiot_rt';
export const REFRESH_COOKIE_PATH = '/api/auth';
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_SESSIONS = 5;
export const MAX_USED_TOKENS = 50;

export const hashRefreshToken = (raw: string): string => crypto.createHash('sha256').update(raw).digest('hex');

// ─── Cookie ──────────────────────────────────────────────────────────────────

export interface RefreshCookieOptions { sameSite: 'lax' | 'strict' | 'none'; secure: boolean }

export function refreshCookieOptions(env: NodeJS.ProcessEnv = process.env): RefreshCookieOptions {
  const raw = String(env.REFRESH_COOKIE_SAMESITE ?? '').trim().toLowerCase();
  const sameSite = raw === 'strict' || raw === 'none' ? raw : 'lax';
  const secureRaw = String(env.COOKIE_SECURE ?? '').trim().toLowerCase();
  const secure = sameSite === 'none'
    || (['true', '1', 'yes'].includes(secureRaw) ? true : ['false', '0', 'no'].includes(secureRaw) ? false : env.NODE_ENV === 'production');
  return { sameSite, secure };
}

/** Set-Cookie value for a refresh token (maxAgeMs 0 clears it). Exported for tests. */
export function refreshCookieHeader(value: string, maxAgeMs: number, env: NodeJS.ProcessEnv = process.env): string {
  const o = refreshCookieOptions(env);
  const parts = [
    `${REFRESH_COOKIE}=${encodeURIComponent(value)}`,
    `Path=${REFRESH_COOKIE_PATH}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`,
    'HttpOnly',
    `SameSite=${o.sameSite === 'none' ? 'None' : o.sameSite === 'strict' ? 'Strict' : 'Lax'}`,
  ];
  if (maxAgeMs <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (o.secure) parts.push('Secure');
  return parts.join('; ');
}

function appendSetCookie(res: Response, cookie: string) {
  const prev = res.getHeader('Set-Cookie');
  const list = prev === undefined ? [] : Array.isArray(prev) ? prev.map(String) : [String(prev)];
  res.setHeader('Set-Cookie', [...list.filter((c) => !c.startsWith(`${REFRESH_COOKIE}=`)), cookie]);
}

export const setRefreshCookie = (res: Response, raw: string) => appendSetCookie(res, refreshCookieHeader(raw, REFRESH_TTL_MS));
export const clearRefreshCookie = (res: Response) => appendSetCookie(res, refreshCookieHeader('', 0));

/** The refresh token from the cookie, else (legacy clients) from the JSON body. */
export function readRefreshToken(req: Request): { token: string; source: 'cookie' | 'body' } | null {
  const header = req.headers?.cookie;
  if (typeof header === 'string') {
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i < 0 || part.slice(0, i).trim() !== REFRESH_COOKIE) continue;
      let v = part.slice(i + 1).trim();
      try { v = decodeURIComponent(v); } catch { /* keep raw */ }
      if (v) return { token: v, source: 'cookie' };
    }
  }
  const body = (req.body as Record<string, unknown> | undefined)?.refreshToken;
  return typeof body === 'string' && body.length > 0 ? { token: body, source: 'body' } : null;
}

// ─── Families ────────────────────────────────────────────────────────────────

export interface StoredRefreshToken { token: string; expiresAt: Date; familyId?: string; createdAt?: Date }

export const newFamilyId = (): string => crypto.randomUUID();

/** A legacy entry (stored before families existed) is a family of its own. */
export const familyOf = (t: { token: string; familyId?: string }): string => t.familyId || `legacy:${t.token}`;

export function reuseGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.REFRESH_REUSE_GRACE_MS);
  return Number.isInteger(n) && n >= 0 && n <= 60_000 ? n : 10_000;
}

/** Entry for a new sign-in (a new family), keeping at most MAX_SESSIONS unexpired sessions. */
export function addSession(existing: StoredRefreshToken[], raw: string, now = new Date()): StoredRefreshToken[] {
  const entry = { token: hashRefreshToken(raw), expiresAt: new Date(now.getTime() + REFRESH_TTL_MS), familyId: newFamilyId(), createdAt: now };
  return [...existing.filter((t) => t.expiresAt > now).slice(-(MAX_SESSIONS - 1)), entry];
}

export type RotationResult =
  | { ok: true; user: any }
  | { ok: false; reason: 'reused'; familyId: string; user: any }
  | { ok: false; reason: 'superseded' | 'revoked' };

/**
 * Atomically replace the presented token (hash) by `newRaw` in the same family. Exported for tests.
 * The filter matches only while the presented token is still active, so of two concurrent calls
 * with the same token exactly one succeeds.
 */
export async function rotateRefreshToken(userId: Types.ObjectId | string, presentedRaw: string, newRaw: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<RotationResult> {
  const hash = hashRefreshToken(presentedRaw);
  const current = await User.findOne({ _id: userId, refreshTokens: { $elemMatch: { token: hash, expiresAt: { $gt: now } } } })
    .select({ refreshTokens: 1 }).lean<{ refreshTokens?: StoredRefreshToken[] } | null>();
  const active = current?.refreshTokens?.find((t) => t.token === hash);
  if (active) {
    const familyId = familyOf(active);
    const updated = await User.findOneAndUpdate(
      { _id: userId, refreshTokens: { $elemMatch: { token: hash, expiresAt: { $gt: now } } } },
      {
        $set: { 'refreshTokens.$': { token: hashRefreshToken(newRaw), expiresAt: new Date(now.getTime() + REFRESH_TTL_MS), familyId, createdAt: now } },
        $push: { usedRefreshTokens: { $each: [{ token: hash, familyId, rotatedAt: now, expiresAt: active.expiresAt }], $slice: -MAX_USED_TOKENS } },
      },
      { returnDocument: 'after' },
    );
    if (updated) return { ok: true, user: updated };
    // Lost the race to a concurrent rotation of the same token: fall through to reuse handling.
  }
  const owner = await User.findById(userId).select({ usedRefreshTokens: 1 }).lean<{ usedRefreshTokens?: Array<{ token: string; familyId: string; rotatedAt: Date }> } | null>();
  const used = owner?.usedRefreshTokens?.find((u) => u.token === hash);
  if (!used) return { ok: false, reason: 'revoked' };
  if (now.getTime() - new Date(used.rotatedAt).getTime() <= reuseGraceMs(env)) return { ok: false, reason: 'superseded' };
  const revoked = await revokeFamily(userId, used.familyId);
  return { ok: false, reason: 'reused', familyId: used.familyId, user: revoked };
}

/** Remove every active token of a family (atomic $pull). Returns the user document after the update. */
export async function revokeFamily(userId: Types.ObjectId | string, familyId: string) {
  const filter = familyId.startsWith('legacy:') ? { token: familyId.slice('legacy:'.length) } : { familyId };
  return User.findOneAndUpdate({ _id: userId }, { $pull: { refreshTokens: filter } }, { returnDocument: 'after' });
}

/** The family the raw token belongs to (active or already rotated), if any. */
export async function familyOfToken(userId: Types.ObjectId | string, raw: string): Promise<string | null> {
  const hash = hashRefreshToken(raw);
  const doc = await User.findById(userId).select({ refreshTokens: 1, usedRefreshTokens: 1 })
    .lean<{ refreshTokens?: StoredRefreshToken[]; usedRefreshTokens?: Array<{ token: string; familyId: string }> } | null>();
  const active = doc?.refreshTokens?.find((t) => t.token === hash);
  if (active) return familyOf(active);
  return doc?.usedRefreshTokens?.find((u) => u.token === hash)?.familyId ?? null;
}
