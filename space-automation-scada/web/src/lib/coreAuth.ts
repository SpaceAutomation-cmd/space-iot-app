// Optional sign-in through SpaceIoT Core (POST /api/auth/login, /api/auth/login-2fa).
// Only the short-lived access token is kept (memory + sessionStorage). The refresh cookie is not
// requested (credentials: 'omit'): when the access token expires, sign in again.
import { CORE_URL } from './config';

export type LoginResult =
  | { kind: 'token'; token: string }
  | { kind: '2fa'; tempToken: string };

export class CoreAuthError extends Error {}

async function post(path: string, body: unknown, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  if (!CORE_URL) throw new CoreAuthError('SpaceIoT Core sign-in is not configured (VITE_SPACEIOT_CORE_URL)');
  let res: Response;
  try {
    res = await fetchImpl(`${CORE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch {
    throw new CoreAuthError('SpaceIoT Core is not reachable (check VITE_SPACEIOT_CORE_URL and Core CORS_ORIGIN)');
  }
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) throw new CoreAuthError(typeof data.message === 'string' ? data.message : `Sign-in failed (HTTP ${res.status})`);
  return data;
}

export async function login(email: string, password: string, fetchImpl: typeof fetch = (...a) => fetch(...a)): Promise<LoginResult> {
  const data = await post('/api/auth/login', { email, password }, fetchImpl);
  if (data.require2FA && typeof data.tempToken === 'string') return { kind: '2fa', tempToken: data.tempToken };
  if (typeof data.token === 'string') return { kind: 'token', token: data.token };
  throw new CoreAuthError('Unexpected sign-in response');
}

export async function login2fa(tempToken: string, code: string, fetchImpl: typeof fetch = (...a) => fetch(...a)): Promise<string> {
  const data = await post('/api/auth/login-2fa', { tempToken, code }, fetchImpl);
  if (typeof data.token === 'string') return data.token;
  throw new CoreAuthError('Unexpected 2FA response');
}
