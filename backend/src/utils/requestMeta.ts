import type { Request } from 'express';

/**
 * Sign-in metadata from an Express request: client IP, a short browser / OS summary and a coarse
 * location from trusted proxy geo headers (Vercel, Cloudflare). Pure: no external lookups.
 *
 * These values come from request headers. Behind Vercel / Cloudflare the proxy sets them; a client
 * that reaches the API directly can send its own. Treat them as audit hints, never as access checks.
 */

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;     // concise summary, e.g. "Chrome 126 on Windows"
  userAgentRaw: string | null;  // raw header, truncated
  location: string | null;      // e.g. "Raipur, IN"
}

type MetaRequest = Pick<Request, 'headers'> & { ip?: string; socket?: { remoteAddress?: string } };

const MAX_UA = 300;
const MAX_PART = 60;

const header = (req: Pick<Request, 'headers'>, name: string): string | null => {
  const v = req.headers?.[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim() : null;
};

/** Plain IPv4 / IPv6 text only (hex digits, '.', ':'), so a forged header cannot inject markup. */
const IP_TEXT = /^[0-9a-fA-F.:]{2,45}$/;

export function cleanIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let ip = String(raw).trim();
  // "[2001:db8::1]:443" / "203.0.113.5:51234" → address only
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracket) ip = bracket[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(':'));
  if (ip.toLowerCase().startsWith('::ffff:') && ip.includes('.')) ip = ip.slice(7);
  return IP_TEXT.test(ip) ? ip : null;
}

/** First x-forwarded-for entry (the client, as the edge proxy saw it), else req.ip / socket address. */
export function clientIpOf(req: MetaRequest): string | null {
  const xff = header(req, 'x-forwarded-for');
  const first = xff ? cleanIp(xff.split(',')[0]) : null;
  return first ?? cleanIp(req.ip) ?? cleanIp(req.socket?.remoteAddress);
}

const BROWSERS: [RegExp, string][] = [
  [/Edg(?:e|A|iOS)?\/(\d+)/, 'Edge'],
  [/OPR\/(\d+)/, 'Opera'],
  [/SamsungBrowser\/(\d+)/, 'Samsung Internet'],
  [/Firefox\/(\d+)|FxiOS\/(\d+)/, 'Firefox'],
  [/CriOS\/(\d+)/, 'Chrome'],
  [/Chrome\/(\d+)/, 'Chrome'],
  [/Version\/(\d+)[\d.]* (?:Mobile\/\S+ )?Safari\//, 'Safari'],
];

const OSES: [RegExp, string][] = [
  [/Windows NT/, 'Windows'],
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/CrOS/, 'ChromeOS'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Linux/, 'Linux'],
];

/** "Chrome 126 on Windows", "Safari 17 on iOS", or a trimmed fallback for non-browser clients. */
export function summarizeUserAgent(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const s = String(ua);
  let browser: string | null = null;
  for (const [re, name] of BROWSERS) {
    const m = re.exec(s);
    if (m) { const v = m[1] ?? m[2]; browser = v ? `${name} ${v}` : name; break; }
  }
  const os = OSES.find(([re]) => re.test(s))?.[1] ?? null;
  if (browser && os) return `${browser} on ${os}`;
  if (browser) return browser;
  if (os) return os;
  // curl/8.4.0, PostmanRuntime/7.36 … → first product token
  const token = /^([A-Za-z][\w.-]{0,40})(?:\/([\w.]{1,20}))?/.exec(s.trim());
  return token ? (token[2] ? `${token[1]} ${token[2]}` : token[1]) : null;
}

/** Header text for display: URL-decoded (Vercel encodes city names), printable, short. */
function geoPart(raw: string | null): string | null {
  if (!raw) return null;
  let v = raw;
  try { v = decodeURIComponent(raw); } catch { /* keep the raw text */ }
  v = v.replace(/[^\p{L}\p{N} .,'()-]/gu, '').trim().slice(0, MAX_PART);
  return v && v.toUpperCase() !== 'XX' ? v : null;
}

/** "City, CC" (or "Region, CC" / "CC") from Vercel or Cloudflare geo headers; null when absent. */
export function locationOf(req: Pick<Request, 'headers'>): string | null {
  const country = geoPart(header(req, 'x-vercel-ip-country')) ?? geoPart(header(req, 'cf-ipcountry'));
  const place = geoPart(header(req, 'x-vercel-ip-city'))
    ?? geoPart(header(req, 'cf-ipcity'))
    ?? geoPart(header(req, 'x-vercel-ip-country-region'));
  if (place && country) return `${place}, ${country}`;
  return place ?? country ?? null;
}

export function requestMeta(req: MetaRequest): RequestMeta {
  const raw = header(req, 'user-agent');
  return {
    ip: clientIpOf(req),
    userAgent: summarizeUserAgent(raw),
    userAgentRaw: raw ? raw.slice(0, MAX_UA) : null,
    location: locationOf(req),
  };
}
