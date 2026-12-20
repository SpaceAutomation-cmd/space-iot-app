// Runtime endpoints. Only public origins live here: no secrets are ever compiled into the bundle.

function origin(value: string | undefined, fallback: string): string {
  const v = (value ?? '').trim() || fallback;
  return v.replace(/\/+$/, '');
}

export const ENGINE_URL = origin(import.meta.env.VITE_SCADA_ENGINE_URL, 'http://127.0.0.1:8001');
/** SpaceIoT Core origin for email + password sign-in. Unset = local Core (127.0.0.1:5000);
 *  set to an empty string to turn sign-in off (paste-token mode only). */
export const CORE_URL = coreUrl(import.meta.env.VITE_SPACEIOT_CORE_URL);

export function coreUrl(value: string | undefined): string {
  if (value === undefined) return 'http://127.0.0.1:5000';
  return value.trim().replace(/\/+$/, '');
}

export const API_PREFIX = '/api/v1/scada';

/** http(s)://host → ws(s)://host + path. The access token is NEVER part of this URL. */
export function streamUrl(engineUrl: string, projectId: string): string {
  const base = engineUrl.replace(/^http/i, 'ws').replace(/\/+$/, '');
  return `${base}${API_PREFIX}/projects/${encodeURIComponent(projectId)}/stream`;
}
