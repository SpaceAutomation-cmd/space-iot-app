import { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';

/** Attributes (names lower-cased) of a Set-Cookie value; the leading `name=value` pair is skipped. */
function cookieAttributes(cookie: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const part of cookie.split(';').slice(1)) {
    const [rawName, ...rest] = part.split('=');
    const name = rawName.trim().toLowerCase();
    if (name) attrs.set(name, rest.join('=').trim().toLowerCase());
  }
  return attrs;
}

/** COOKIE_SECURE explicitly turned off ('false' / '0' / 'no'), read as in utils/refreshSession.ts. */
function secureDisabled(env: NodeJS.ProcessEnv): boolean {
  return ['false', '0', 'no'].includes(String(env.COOKIE_SECURE ?? '').trim().toLowerCase());
}

/**
 * Adds only the attributes a cookie lacks. An explicit SameSite (e.g. SameSite=None on a
 * cross-site refresh cookie) is never overridden or duplicated, and COOKIE_SECURE=false is
 * honoured. Attribute names are matched exactly, so a cookie *value* containing "secure" or
 * "samesite" does not count. Exported for tests.
 */
export function hardenCookie(cookie: string, isProduction: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const attrs = cookieAttributes(cookie);
  const add: string[] = [];
  if (!attrs.has('httponly')) add.push('HttpOnly');
  if (!attrs.has('samesite')) add.push('SameSite=Lax');
  // Browsers reject SameSite=None without Secure, so None always gets it.
  const wantsSecure = attrs.get('samesite') === 'none' || (isProduction && !secureDisabled(env));
  if (wantsSecure && !attrs.has('secure')) add.push('Secure');
  return add.length ? `${cookie}; ${add.join('; ')}` : cookie;
}

export function securityHeaders(isProduction: boolean) {
  return helmet({
    // Disable COEP to avoid breaking MQTT/WebSocket integrations.
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        connectSrc: isProduction
          ? ["'self'", 'https:', 'wss:']
          : ["'self'", 'https:', 'http:', 'wss:', 'ws:'],
      },
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    hsts: isProduction
      ? {
          maxAge: 60 * 60 * 24 * 180, // 180 days
          includeSubDomains: true,
          preload: true,
        }
      : false,
  });
}

export function forceHttps(enabled: boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!enabled) return next();
    const forwardedProto = req.header('x-forwarded-proto');
    if (forwardedProto && forwardedProto !== 'https') {
      return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
    }
    return next();
  };
}

/**
 * If cookies are ever set, enforce secure defaults centrally, without overriding what the
 * cookie already states:
 * - HttpOnly (if missing)
 * - SameSite=Lax (only if no SameSite attribute at all)
 * - Secure (production unless COOKIE_SECURE=false; always for SameSite=None)
 */
export function secureCookieFlags(isProduction: boolean, env: NodeJS.ProcessEnv = process.env) {
  return (req: Request, res: Response, next: NextFunction) => {
    const originalSetHeader = res.setHeader.bind(res);

    res.setHeader = ((name: string, value: number | string | string[] | ReadonlyArray<string>) => {
      if (name.toLowerCase() !== 'set-cookie') {
        return originalSetHeader(name, value);
      }

      const cookies = Array.isArray(value) ? value : [String(value)];
      const hardenedCookies = cookies.map((cookie) => hardenCookie(String(cookie), isProduction, env));
      return originalSetHeader(name, hardenedCookies);
    }) as typeof res.setHeader;

    next();
  };
}
