/**
 * Registration API calls (D3.1). None of these endpoints returns credentials; the backend
 * enforces authentication, control roles, ownership and project rules.
 */
import { API_ENDPOINTS } from '@/lib/config';
import { describeApiError } from '@/lib/controllerStatus';
import { authHeaders } from '@/store/slices/controllerSlice';
import type { ControllerModelOption } from '@/lib/controllerRegistry';

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number | null; message: string; code?: string };

async function request<T>(url: string, init: RequestInit = {}): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: authHeaders(), cache: 'no-store' });
  } catch {
    return { ok: false, status: null, message: describeApiError(null) };
  }
  let body: any = null;
  try { body = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) {
    const message = typeof body?.message === 'string' ? body.message : typeof body?.error === 'string' ? body.error : describeApiError(res.status);
    return { ok: false, status: res.status, message, code: typeof body?.code === 'string' ? body.code : undefined };
  }
  return { ok: true, data: body as T };
}

export const fetchControllerCatalog = () =>
  request<{ models: ControllerModelOption[] }>(API_ENDPOINTS.CONTROLLER_CATALOG);

export const fetchAssignableProjects = () =>
  request<{ projects: string[]; scope: 'all' | 'own' }>(API_ENDPOINTS.CONTROLLER_PROJECTS);

export const registerControllerApi = (payload: Record<string, unknown>) =>
  request<{ controller: { _id: string; name: string } }>(API_ENDPOINTS.CONTROLLERS, { method: 'POST', body: JSON.stringify(payload) });

export const updateControllerApi = (id: string, payload: Record<string, unknown>) =>
  request<{ controller: { _id: string; name: string } }>(API_ENDPOINTS.CONTROLLER_DETAIL(id), { method: 'PATCH', body: JSON.stringify(payload) });

export interface IssuedCredentials {
  credentials: { username: string; clientId: string; password: string };
  firstIssue: boolean;
  note: string;
  broker: { mode: string; enforcement?: string; note?: string; permissions?: Array<{ topic: string; allow: string }> };
}

/**
 * Issue (first call) or rotate MQTT credentials. The response holds a ONE-TIME password: callers
 * must keep it in component state only (never Redux, storage, URLs or logs) and drop it on close.
 */
export const issueCredentialsApi = (id: string) =>
  request<IssuedCredentials>(API_ENDPOINTS.CONTROLLER_CREDENTIALS(id), { method: 'POST', body: '{}' });

/** Unregister = the existing owner-scoped, control-role DELETE (also cancels open commands). */
export const unregisterControllerApi = (id: string) =>
  request<unknown>(API_ENDPOINTS.NETWORK_DEVICE_DETAIL(id), { method: 'DELETE' });
