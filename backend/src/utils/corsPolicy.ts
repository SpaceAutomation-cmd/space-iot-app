/**
 * CORS allowlist (security Phase 1, H4). Only EXPLICITLY configured origins are allowed — there is
 * no wildcard (the former `https://*.vercel.app` rule let any Vercel-hosted site call the API with
 * the user's credentials).
 *
 *   FRONTEND_URL   the main frontend origin (also used by Socket.IO)
 *   CORS_ORIGIN    extra allowed origins, comma-separated, exact match
 *                  (e.g. a specific Vercel preview: https://space-iot-git-feature-x.vercel.app)
 *
 * Production always allows https://iot.spaceautotech.com (+ www). Development additionally allows
 * http://localhost:4000, http://127.0.0.1:4000 and private-LAN hosts on port 4000.
 */
const PRODUCTION_ORIGINS = ['https://iot.spaceautotech.com', 'https://www.iot.spaceautotech.com', 'https://api.spaceautotech.com'];
const DEVELOPMENT_ORIGINS = ['http://localhost:4000', 'http://127.0.0.1:4000'];
const DEV_LAN_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}):4000$/;

/** Canonical origin (scheme://host[:port], lower-case, no trailing slash) or null if not an http(s) origin. */
export function normalizeOrigin(raw: string): string | null {
  const t = raw.trim().replace(/\/+$/, '');
  if (!t || t.includes('*')) return null;   // wildcards are never accepted
  try {
    const u = new URL(t);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function corsAllowlist(env: NodeJS.ProcessEnv, isProduction: boolean): string[] {
  const configured = [env.FRONTEND_URL ?? '', ...(env.CORS_ORIGIN ?? '').split(',')]
    .map(normalizeOrigin).filter((o): o is string => !!o);
  const base = isProduction ? PRODUCTION_ORIGINS : [...PRODUCTION_ORIGINS, ...DEVELOPMENT_ORIGINS];
  return Array.from(new Set([...base, ...configured]));
}

export type CorsOriginCallback = (err: Error | null, allow?: boolean) => void;

/**
 * Socket.IO `cors` options: the same origin check as the Express API, so an origin the API accepts
 * (www, a configured preview) is never refused by the long-polling transport, and vice versa.
 */
export function socketCorsOptions(env: NodeJS.ProcessEnv, isProduction: boolean) {
  return {
    origin: createCorsOriginCheck(env, isProduction),
    methods: ['GET', 'POST'],
    credentials: true,
  };
}

/** Origin check for the `cors` middleware. */
export function createCorsOriginCheck(env: NodeJS.ProcessEnv, isProduction: boolean) {
  const allowed = new Set(corsAllowlist(env, isProduction));
  return (origin: string | undefined, callback: CorsOriginCallback) => {
    // No Origin header: allowed in development (curl, Postman). Production requires one.
    if (!origin) {
      return isProduction ? callback(new Error('CORS: origin header required in production')) : callback(null, true);
    }
    const o = normalizeOrigin(origin);
    if (o && allowed.has(o)) return callback(null, true);
    if (!isProduction && DEV_LAN_ORIGIN.test(origin)) return callback(null, true);
    console.warn(`CORS blocked origin: ${String(origin).slice(0, 200)}`);
    return callback(new Error('Not allowed by CORS'));
  };
}
