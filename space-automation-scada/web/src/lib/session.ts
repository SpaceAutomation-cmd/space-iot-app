// Access-token storage: memory + sessionStorage only (cleared when the tab closes).
// Never localStorage, never cookies, never logged.

const KEY = 'spaceiot.scada.accessToken';
let memoryToken: string | null = null;

function storage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function getToken(): string | null {
  if (memoryToken) return memoryToken;
  memoryToken = storage()?.getItem(KEY) ?? null;
  return memoryToken;
}

export function setToken(token: string): void {
  memoryToken = token;
  storage()?.setItem(KEY, token);
}

export function clearToken(): void {
  memoryToken = null;
  storage()?.removeItem(KEY);
}

export interface TokenInfo {
  sub: string | null;
  exp: number | null;
  type: string | null;
}

/** Reads (does NOT verify) the JWT payload to show expiry in the UI. The engine verifies the token. */
export function decodeToken(token: string): TokenInfo | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    return {
      sub: typeof json._id === 'string' ? json._id : typeof json.sub === 'string' ? json.sub : null,
      exp: typeof json.exp === 'number' ? json.exp : null,
      type: typeof json.type === 'string' ? json.type : null,
    };
  } catch {
    return null;
  }
}

export function looksLikeJwt(token: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token.trim());
}
