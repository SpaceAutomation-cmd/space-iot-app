import baseRateLimit, { ipKeyGenerator, type Options as RateLimitOptions } from 'express-rate-limit';
import type { Request } from 'express';
import { logActivity } from '../utils/logActivity';
import { verifyAccessToken } from '../utils/tokens';
import { RateLimitStore } from '../services/redis';

/**
 * Every limiter below counts in Redis when REDIS_URL is set (shared by all backend instances) and
 * in process memory otherwise (services/redis.ts RateLimitStore). Each limiter gets its own store
 * and key prefix (rl:<n>:); limiters are created in the same order on every instance.
 */
let limiterSeq = 0;
function rateLimit(options: Partial<RateLimitOptions>) {
  return baseRateLimit({ ...options, store: options.store ?? new RateLimitStore(`rl:${++limiterSeq}:`) });
}

/** Per-user key (falls back to IP if, unexpectedly, no user is attached). Run after `auth`. */
const perUserKey = (req: Request): string =>
  req.user?._id ? `user:${String(req.user._id)}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;

function controllerLimiter(windowMs: number, max: number, action: string, message: string) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: perUserKey,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      if (req.user) {
        void logActivity(req.user, 'CONTROLLER_RATE_LIMITED', 'controllers', undefined, req.params?.id, { action });
      }
      res.status(429).json({ error: 'Too many requests', message, code: 'RATE_LIMITED' });
    },
  });
}

/** 4G controller provisioning: 10 per hour per user. */
export const controllerProvisionLimiter = controllerLimiter(
  60 * 60 * 1000, 10, 'provision', 'Too many controller provisioning requests. Try again later.'
);

/**
 * Plug & Approve decisions (approve / reject a pending device): 300 per hour per user, so a whole
 * delivery batch can be approved in one sitting (bulk CSV import allows far more).
 */
export const pendingDecisionLimiter = controllerLimiter(
  60 * 60 * 1000, 300, 'pending_decision', 'Too many approve / reject requests. Try again later.'
);

/** 4G controller registration edits: 60 per hour per user. */
export const controllerUpdateLimiter = controllerLimiter(
  60 * 60 * 1000, 60, 'update_registration', 'Too many controller updates. Try again later.'
);

/** Project / plant / site writes (Phase 2B): 200 per hour per user (initial setup creates many sites). */
export const hierarchyWriteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 200,
  keyGenerator: perUserKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    if (req.user) void logActivity(req.user, 'HIERARCHY_RATE_LIMITED', 'hierarchy', undefined, req.params?.id, { method: req.method });
    res.status(429).json({ error: 'Too many requests', message: 'Too many project, plant or site changes. Try again later.', code: 'RATE_LIMITED' });
  },
});

/** Ground Monitoring sensor calibration writes (save / restore factory): 60 per hour per user. */
export const groundCalibrationWriteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: perUserKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    if (req.user) void logActivity(req.user, 'GROUND_CALIBRATION_RATE_LIMITED', 'ground_monitoring', req.params?.siteKey, undefined, { method: req.method });
    res.status(429).json({ error: 'Too many requests', message: 'Too many calibration changes. Try again later.', code: 'RATE_LIMITED' });
  },
});

/** Ground Monitoring WIRE / CORRECTION commands to field controllers: 20 per 10 minutes per user. */
export const groundCommandLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  keyGenerator: perUserKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    if (req.user) void logActivity(req.user, 'GROUND_COMMAND_RATE_LIMITED', 'ground_monitoring', typeof req.body?.topic === 'string' ? req.body.topic.slice(0, 128) : undefined);
    res.status(429).json({ error: 'Too many requests', message: 'Too many calibration commands. Try again in a few minutes.', code: 'RATE_LIMITED' });
  },
});

/** Report exports and previews (Phase 2C): 120 per hour per user (each export queries history). */
export const reportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  keyGenerator: perUserKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    if (req.user) void logActivity(req.user, 'REPORT_RATE_LIMITED', 'reports', undefined, undefined, { path: req.path });
    res.status(429).json({ error: 'Too many requests', message: 'Too many report requests. Try again later.', code: 'RATE_LIMITED' });
  },
});

/** Positive integer from env, else the default (bootstrap limits). */
const envMax = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const bootstrapRefusal = (message: string) => (_req: Request, res: any) =>
  res.status(429).json({ error: 'Too many requests', message, code: 'BOOTSTRAP_RATE_LIMITED' });

/**
 * Zero-touch bootstrap (no user session), per 15 minutes. Per source IP: BOOTSTRAP_RATE_LIMIT_PER_IP
 * (default 300 — cellular carriers put many devices behind one CGNAT address). Per IMEI:
 * BOOTSTRAP_RATE_LIMIT_PER_IMEI (default 20: firmware retries every 60–70 s, ≤ 15 calls per window,
 * so a device waiting in the Plug & Approve inbox is never throttled and bootstraps on its first
 * retry after approval). Both apply.
 */
export const bootstrapIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => envMax('BOOTSTRAP_RATE_LIMIT_PER_IP', 300),
  keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip ?? '')}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: bootstrapRefusal('Too many bootstrap requests from this network. Retry later.'),
});
export const bootstrapImeiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => envMax('BOOTSTRAP_RATE_LIMIT_PER_IMEI', 20),
  keyGenerator: (req) => `imei:${String(req.body?.imei ?? '').replace(/\D/g, '').slice(0, 20) || 'none'}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: bootstrapRefusal('Too many bootstrap requests for this IMEI. Retry later.'),
});

/** Bulk CSV import (fleet commissioning): 60 batches of ≤ 1000 rows per hour per user. */
export const bulkImportLimiter = controllerLimiter(
  60 * 60 * 1000, 60, 'bulk_import', 'Too many bulk import requests. Try again later.'
);

/** 4G controller credential rotation: 5 per hour per user. */
export const controllerCredentialLimiter = controllerLimiter(
  60 * 60 * 1000, 5, 'rotate_credentials', 'Too many credential rotation requests. Try again later.'
);

/** 4G controller output commands: 20 per minute per user. */
export const controllerCommandLimiter = controllerLimiter(
  60 * 1000, 20, 'command', 'Too many controller commands. Wait before sending more.'
);

/**
 * Request budget per IP per 15 minutes (security Phase 1, M3).
 *   AUTH_RATE_LIMIT_MAX     login, register, Google sign-in, OTP and 2FA endpoints
 *                           default: 15 in production, 100 otherwise
 *   REFRESH_RATE_LIMIT_MAX  POST /api/auth/refresh (called automatically by every open tab,
 *                           so it gets its own, larger budget) — default 60 in production, 300 otherwise
 *   REGISTER_RATE_LIMIT_MAX POST /api/devices/register, per IP per 10 minutes — default 5. Raise it
 *                           only for a bulk onboarding of many ESP32s behind one NAT address.
 * Invalid / non-positive values fall back to the default.
 */
export function rateLimitMax(env: NodeJS.ProcessEnv, key: 'AUTH_RATE_LIMIT_MAX' | 'REFRESH_RATE_LIMIT_MAX' | 'REGISTER_RATE_LIMIT_MAX'): number {
  const raw = env[key];
  const n = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (Number.isInteger(n) && n > 0) return n;
  const production = env.NODE_ENV === 'production';
  if (key === 'AUTH_RATE_LIMIT_MAX') return production ? 15 : 100;
  if (key === 'REGISTER_RATE_LIMIT_MAX') return 5;
  return production ? 60 : 300;
}

/**
 * Rate limiter for authentication endpoints
 * Prevents brute force attacks on login/register
 */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: rateLimitMax(process.env, 'AUTH_RATE_LIMIT_MAX'),
  message: {
    error: 'Too many attempts',
    message: 'Too many authentication attempts. Please try again after 15 minutes.',
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  // Skip successful requests
  skipSuccessfulRequests: false,
});

/** Token refresh: separate budget so many open tabs behind one NAT are not locked out. */
export const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: rateLimitMax(process.env, 'REFRESH_RATE_LIMIT_MAX'),
  message: {
    error: 'Too many attempts',
    message: 'Too many session refresh requests. Please try again after 15 minutes.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Logout: public (an expired session must still be able to revoke its refresh token), so it gets
 * its own counter with the refresh budget instead of sharing the refresh or login counters.
 */
export const logoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: rateLimitMax(process.env, 'REFRESH_RATE_LIMIT_MAX'),
  message: {
    error: 'Too many attempts',
    message: 'Too many logout requests. Please try again after 15 minutes.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Stricter rate limiter for password-related endpoints
 * Prevents password reset abuse (per IP; forgot / reset password are public)
 */
export const strictAuthLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3, // Limit each IP to 3 requests per hour
  message: {
    error: 'Too many attempts',
    message: 'Too many password reset attempts. Please try again after 1 hour.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * Signed-in account changes (audit M3): PUT /api/auth/password, POST /api/auth/verify-2fa and
 * /disable-2fa. Per user (IP fallback); run after `auth`. Only FAILED attempts count
 * (skipSuccessfulRequests), so a stolen 15-minute access token cannot be used to guess the current
 * password or a TOTP code, while a user changing their own settings is never locked out.
 * STRICT_USER_AUTH_RATE_LIMIT_MAX failures per hour (default 10).
 */
export function createStrictUserAuthLimiter(opts: { windowMs?: number; max?: number } = {}) {
  return rateLimit({
    windowMs: opts.windowMs ?? 60 * 60 * 1000,
    max: opts.max ?? positiveInt(process.env.STRICT_USER_AUTH_RATE_LIMIT_MAX, 10),
    keyGenerator: perUserKey,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      if (req.user) void logActivity(req.user, 'AUTH_RATE_LIMITED', 'auth', undefined, undefined, { path: req.path });
      res.status(429).json({
        error: 'Too many attempts',
        message: 'Too many failed attempts. Please try again after 1 hour.',
        code: 'RATE_LIMITED',
      });
    },
  });
}
export const strictUserAuthLimiter = createStrictUserAuthLimiter();

/**
 * Who a request is, for the global API budget: the user id from a VALID access token (verified
 * signature, so a forged token cannot spend someone else's budget), otherwise the client IP. Runs
 * before the per-router `auth`, which still authenticates every request.
 */
export function apiClientKey(req: Request): string {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    try {
      return `user:${verifyAccessToken(header.slice(7)).userId}`;
    } catch {
      /* invalid / expired: counted per IP */
    }
  }
  return `ip:${ipKeyGenerator(req.ip ?? '')}`;
}

/** POST /api/valves/:id/command with OFF. Switching a valve OFF is never rate limited (N-15). */
export const isValveOffCommand = (req: Request): boolean =>
  req.method === 'POST' && /^\/(api\/)?valves\/[^/]+\/command\/?$/.test(req.path) && req.body?.action === 'OFF';

/**
 * Global API budget (audit M4), mounted once in server.ts on /api after the device-facing routes
 * (register, TTN webhooks, bootstrap, health), which keep their own limiters. Per user with an IP
 * fallback; /api/auth/* is skipped (login, refresh and logout have their own limiters).
 * API_RATE_LIMIT_MAX requests per minute (default 600: a SCADA screen with several live panels and
 * a few open tabs stays well below it). API_RATE_LIMIT_DISABLED=true turns it off (load tests only).
 */
export function createApiLimiter(opts: { windowMs?: number; max?: number } = {}) {
  return rateLimit({
    windowMs: opts.windowMs ?? 60 * 1000,
    max: opts.max ?? positiveInt(process.env.API_RATE_LIMIT_MAX, 600),
    keyGenerator: apiClientKey,
    skip: (req) => req.method === 'OPTIONS'
      || isValveOffCommand(req)
      || /^\/(api\/)?auth(\/|$)/.test(req.path)
      || (opts.max === undefined && process.env.API_RATE_LIMIT_DISABLED === 'true'),
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many requests',
      message: 'Too many requests. Please slow down and try again in a minute.',
      code: 'RATE_LIMITED',
    },
  });
}
export const apiLimiter = createApiLimiter();

/**
 * Device registration rate limiter
 * Prevents abuse of the public /api/devices/register endpoint (mounted once, in server.ts).
 * An ESP32 registers only while it has no stored device ID / API key, so 5 per IP per 10 minutes
 * (REGISTER_RATE_LIMIT_MAX) does not affect normal reboots.
 */
export const registerLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: rateLimitMax(process.env, 'REGISTER_RATE_LIMIT_MAX'),
  message: {
    error: 'Too many registration attempts',
    message: 'Too many device registration attempts. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Valve command rate limiter
 * Prevents rapid valve commands that could damage relay hardware
 * Critical for industrial manifold systems to prevent relay burnout
 * OFF is neither counted nor refused (N-15): a valve must always be stoppable.
 */
export const valveCommandLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // Limit each IP to 10 valve commands per minute
  message: {
    error: 'Too many valve commands',
    message: 'Too many valve commands. Please wait before sending more commands to prevent hardware damage.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.body?.action === 'OFF',
  // Skip failed requests (only count successful commands)
  skipFailedRequests: true,
});

/**
 * Groundwater report PREVIEW pages (GET /api/reports/ground-monitoring/telemetry?format=json):
 * 600 per hour per user, counted apart from reportLimiter so paging through a long period does
 * not use up the file exports. Defined last so the store prefixes of the limiters above keep
 * their numbers.
 */
export const reportPreviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 600,
  keyGenerator: perUserKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    if (req.user) void logActivity(req.user, 'REPORT_RATE_LIMITED', 'reports', undefined, undefined, { path: req.path, preview: true });
    res.status(429).json({ error: 'Too many requests', message: 'Too many report preview requests. Try again later.', code: 'RATE_LIMITED' });
  },
});

/**
 * Manifold settings read by the controller itself (no user session), per source IP and 15 minutes.
 * The firmware polls once a minute (15 calls per window), so 600 covers 40 units behind one router.
 */
export const manifoldDeviceConfigLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => envMax('MANIFOLD_CONFIG_RATE_LIMIT_PER_IP', 600),
  keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip ?? '')}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({ error: 'Too many requests', message: 'Too many settings requests from this network. Retry later.', code: 'RATE_LIMITED' });
  },
});
