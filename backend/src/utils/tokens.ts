/**
 * JWT issuance and verification with strict token-type separation.
 *
 * Three token kinds exist:
 *   - access          → authorizes normal API routes and Socket.io connections
 *   - refresh         → accepted ONLY by POST /api/auth/refresh
 *   - totp_challenge  → accepted ONLY by POST /api/auth/login-2fa
 *
 * Each kind is signed with its own key and carries `type`, `iss` and `aud`
 * claims, so a token of one kind can never pass verification as another:
 *   - access:          JWT_SECRET (unchanged, keeps existing sessions valid)
 *   - refresh:         JWT_REFRESH_SECRET if set, otherwise a key derived from JWT_SECRET
 *   - totp_challenge:  a key derived from JWT_SECRET
 *
 * Backward compatibility (tokens issued before this module existed, deployed 2026-11-28, all
 * signed with JWT_SECRET and without iss/aud):
 *   - legacy access tokens had NO `type` claim     → REJECTED (audit L-05). They lived at most
 *                                                     7 days, so none can still be valid; the
 *                                                     frontend answers INVALID_TOKEN with a refresh.
 *
 * Access tokens live 15 minutes (audit SEC-01; JWT_EXPIRE overrides). The frontend renews them
 * silently: apiFetch refreshes once on a TOKEN_EXPIRED 401 (single flight) and retries, and the
 * Socket.IO client refreshes when a reconnect handshake is refused. Access tokens issued earlier with
 * the old 7-day lifetime stay valid until they expire.
 *   - legacy refresh tokens had `type: 'refresh'`  → accepted by verifyRefreshToken only, and only
 *                                                     before LEGACY_REFRESH_CUTOFF (30 days after
 *                                                     deployment; also DB-hash checked). After it the
 *                                                     branch refuses everything; delete it then.
 *   - legacy totp_challenge tokens                  → no longer accepted (5-minute lifetime)
 */
import crypto from 'crypto';
import jwt, { JwtPayload } from 'jsonwebtoken';

export type TokenType = 'access' | 'refresh' | 'totp_challenge';

const ALGORITHM = 'HS256' as const;

/** Legacy (pre-2026-11-28) refresh tokens are refused from this instant (30-day lifetime). */
export const LEGACY_REFRESH_CUTOFF = Date.parse('2026-12-28T00:00:00Z');
const ISSUER = 'spaceiot-api';

const AUDIENCE: Record<TokenType, string> = {
  access: 'spaceiot:access',
  refresh: 'spaceiot:refresh',
  totp_challenge: 'spaceiot:totp',
};

/** Default access-token lifetime (SEC-01). */
export const DEFAULT_ACCESS_TOKEN_TTL = '15m';
/** Longest JWT_EXPIRE accepted: the old lifetime. Anything longer falls back to the default. */
const MAX_ACCESS_TOKEN_TTL_S = 7 * 24 * 3600;
const TTL_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/**
 * Access-token lifetime: JWT_EXPIRE when it is a plain duration such as 900s, 15m, 1h or 1d (at most
 * 7 days), otherwise 15m. Read on every sign so tests and deploys can change it.
 */
export function accessTokenTtl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.JWT_EXPIRE ?? '').trim();
  const m = /^(\d{1,7})([smhd])$/.exec(raw);
  if (!m) return DEFAULT_ACCESS_TOKEN_TTL;
  const seconds = Number(m[1]) * TTL_UNITS[m[2]];
  return seconds >= 60 && seconds <= MAX_ACCESS_TOKEN_TTL_S ? raw : DEFAULT_ACCESS_TOKEN_TTL;
}

const EXPIRES_IN: Record<TokenType, () => string> = {
  access: () => accessTokenTtl(),
  refresh: () => '30d',        // unchanged: matches DB-stored refresh token expiry
  totp_challenge: () => '5m',  // unchanged
};

export class TokenError extends Error {
  constructor(
    public readonly code: 'TOKEN_EXPIRED' | 'INVALID_TOKEN' | 'INVALID_TOKEN_TYPE',
    message: string
  ) {
    super(message);
    this.name = 'TokenError';
  }
}

export interface VerifiedToken {
  userId: string;
  type: TokenType;
  legacy: boolean;
}

// ─── Keys ─────────────────────────────────────────────────────────────────────

function rootSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return secret;
}

/** Domain-separated subkey derived from JWT_SECRET (HMAC-SHA256 with a fixed label). */
function deriveKey(label: string): string {
  return crypto.createHmac('sha256', rootSecret()).update(`spaceiot-jwt:${label}`).digest('hex');
}

function signingKey(type: TokenType): string {
  switch (type) {
    case 'access':
      return rootSecret();
    case 'refresh':
      return process.env.JWT_REFRESH_SECRET || deriveKey('refresh');
    case 'totp_challenge':
      return deriveKey('totp_challenge');
  }
}

// ─── Sign ─────────────────────────────────────────────────────────────────────

function sign(type: TokenType, userId: string): string {
  return jwt.sign({ _id: userId, type }, signingKey(type), {
    algorithm: ALGORITHM,
    expiresIn: EXPIRES_IN[type](),
    issuer: ISSUER,
    audience: AUDIENCE[type],
    // Unique ID: guarantees every issued token differs, so refresh-token rotation
    // always produces a new token even when two refreshes happen in the same second.
    jwtid: crypto.randomUUID(),
  } as jwt.SignOptions);
}

export const signAccessToken = (userId: string): string => sign('access', userId);
export const signRefreshToken = (userId: string): string => sign('refresh', userId);
export const signTotpChallengeToken = (userId: string): string => sign('totp_challenge', userId);

// ─── Verify ───────────────────────────────────────────────────────────────────

function toTokenError(err: unknown): TokenError {
  if (err instanceof TokenError) return err;
  if (err instanceof jwt.TokenExpiredError) return new TokenError('TOKEN_EXPIRED', 'Token expired');
  return new TokenError('INVALID_TOKEN', 'Token is invalid');
}

function extractUserId(payload: JwtPayload): string {
  const id = payload._id;
  if (typeof id !== 'string' || id.length === 0) {
    throw new TokenError('INVALID_TOKEN', 'Token has no subject');
  }
  return id;
}

/** Verify a token in the current format: correct key, algorithm, issuer, audience and type. */
function verifyCurrent(token: string, type: TokenType): VerifiedToken {
  const payload = jwt.verify(token, signingKey(type), {
    algorithms: [ALGORITHM],
    issuer: ISSUER,
    audience: AUDIENCE[type],
  }) as JwtPayload;
  if (payload.type !== type) throw new TokenError('INVALID_TOKEN_TYPE', `Expected a ${type} token`);
  return { userId: extractUserId(payload), type, legacy: false };
}

/**
 * Verify a token that only authorizes normal API routes / sockets.
 * Rejects refresh and totp_challenge tokens (current and legacy).
 */
export function verifyAccessToken(token: string): VerifiedToken {
  try {
    // Access tokens share JWT_SECRET with legacy tokens, so verify the signature
    // once, then decide by claims which format it is.
    const payload = jwt.verify(token, rootSecret(), { algorithms: [ALGORITHM] }) as JwtPayload;

    if (payload.type === undefined && payload.aud === undefined && payload.iss === undefined) {
      // Legacy access token (pre type-claim, 7-day lifetime, retired by L-05): never accepted now.
      throw new TokenError('INVALID_TOKEN', 'Legacy access tokens are no longer accepted');
    }
    if (payload.type !== 'access') {
      throw new TokenError('INVALID_TOKEN_TYPE', 'Expected an access token');
    }
    // Current format: re-verify with full issuer/audience checks.
    return verifyCurrent(token, 'access');
  } catch (err) {
    throw toTokenError(err);
  }
}

/** Verify a token for POST /api/auth/refresh only. */
export function verifyRefreshToken(token: string, now: number = Date.now()): VerifiedToken {
  try {
    return verifyCurrent(token, 'refresh');
  } catch (err) {
    // Only fall back for signature/claim mismatches, never for expiry.
    if (err instanceof jwt.TokenExpiredError) throw toTokenError(err);
  }
  try {
    // Legacy refresh token: signed with JWT_SECRET, `type: 'refresh'`, no iss/aud.
    const payload = jwt.verify(token, rootSecret(), { algorithms: [ALGORITHM] }) as JwtPayload;
    if (payload.type !== 'refresh' || payload.aud !== undefined || payload.iss !== undefined) {
      throw new TokenError('INVALID_TOKEN_TYPE', 'Expected a refresh token');
    }
    if (now >= LEGACY_REFRESH_CUTOFF) {
      throw new TokenError('INVALID_TOKEN', 'Legacy refresh tokens are no longer accepted');
    }
    return { userId: extractUserId(payload), type: 'refresh', legacy: true };
  } catch (err) {
    throw toTokenError(err);
  }
}

/** Verify a token for POST /api/auth/login-2fa only. */
export function verifyTotpChallengeToken(token: string): VerifiedToken {
  try {
    return verifyCurrent(token, 'totp_challenge');
  } catch (err) {
    throw toTokenError(err);
  }
}
