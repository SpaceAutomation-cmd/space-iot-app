// Runtime endpoints. Only public origins live here: no secrets are ever compiled into the bundle.

function origin(value: string | undefined, fallback: string): string {
  const v = (value ?? '').trim() || fallback;
  return v.replace(/\/+$/, '');
}

export const ENGINE_URL = origin(import.meta.env.VITE_SCADA_ENGINE_URL, 'http://127.0.0.1:8001');
/** Empty string = Core sign-in is not configured (paste-token mode only). */
export const CORE_URL = (import.meta.env.VITE_SPACEIOT_CORE_URL ?? '').trim().replace(/\/+$/, '');

export const API_PREFIX = '/api/v1/scada';

/** http(s)://host → ws(s)://host + path. The access token is NEVER part of this URL. */
export function streamUrl(engineUrl: string, projectId: string): string {
  const base = engineUrl.replace(/^http/i, 'ws').replace(/\/+$/, '');
  return `${base}${API_PREFIX}/projects/${encodeURIComponent(projectId)}/stream`;
}
