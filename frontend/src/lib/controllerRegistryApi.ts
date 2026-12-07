/**
 * Registration API calls (D3.1). None of these endpoints returns credentials; the backend
 * enforces authentication, control roles, ownership and project rules.
 */
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { describeApiError } from '@/lib/controllerStatus';
import { jsonHeaders } from '@/store/slices/controllerSlice';
import type { ControllerModelOption } from '@/lib/controllerRegistry';

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number | null; message: string; code?: string; body?: unknown };

export async function request<T>(url: string, init: RequestInit = {}): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await apiFetch(url, { ...init, headers: jsonHeaders(), cache: 'no-store' });
  } catch {
    return { ok: false, status: null, message: describeApiError(null) };
  }
  let body: any = null;
  try { body = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) {
    const message = typeof body?.message === 'string' ? body.message : typeof body?.error === 'string' ? body.error : describeApiError(res.status);
    return { ok: false, status: res.status, message, code: typeof body?.code === 'string' ? body.code : undefined, body };
  }
  return { ok: true, data: body as T };
}

export interface CatalogHints {
  broker?: { host: string | null; port: number | null; mode: string };
  bootstrap?: { path: string; available: boolean };
}
export const fetchControllerCatalog = () =>
  request<{ models: ControllerModelOption[] } & CatalogHints>(API_ENDPOINTS.CONTROLLER_CATALOG);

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

/** Replace the channel display configuration (control roles, owner only). */
export const updateControllerChannelsApi = (id: string, payload: Record<string, unknown>) =>
  request<{ controller: unknown }>(API_ENDPOINTS.CONTROLLER_CHANNELS(id), { method: 'PUT', body: JSON.stringify(payload) });

/** Acknowledge (or, for a cleared alarm, acknowledge & close) a process alarm. Control roles only. */
export const acknowledgeControllerAlarmApi = (alarmId: string, note?: string) =>
  request<{ alarm: unknown; effect: string }>(API_ENDPOINTS.CONTROLLER_ALARM_ACK(alarmId), { method: 'POST', body: JSON.stringify(note ? { note } : {}) });

/** Replace the DO interlock & permissive rules (engineer / admin / super_admin, owner only). */
export const updateControllerInterlocksApi = (id: string, interlocks: Array<Record<string, unknown>>) =>
  request<{ controller: unknown }>(API_ENDPOINTS.CONTROLLER_INTERLOCKS(id), { method: 'PUT', body: JSON.stringify({ interlocks }) });

/**
 * Issue one output command. A 202 means only "handed to the broker"; success is shown when later
 * telemetry confirms it (controllerCommandUpdate). clientRequestId makes a retry idempotent.
 */
export const issueControllerCommandApi = (id: string, channel: string, value: number, clientRequestId: string) =>
  request<{ command: unknown; duplicate: boolean; message: string }>(
    API_ENDPOINTS.CONTROLLER_COMMANDS(id), { method: 'POST', body: JSON.stringify({ channel, value, clientRequestId }) },
  );

export interface ControllerDeleted {
  deviceId: string;
  controllerId: string;
  sessionClosed: boolean;
  mqttMode: string;
  /** Revocation result (local broker) or the manual step still needed on an external broker. */
  brokerNote: string;
}

/**
 * DELETE /api/controllers/:id — admin / super_admin only. Revokes MQTT access (credential deleted,
 * live local-broker session closed), cancels open commands and audits the deletion.
 */
export const deleteControllerApi = (id: string) =>
  request<ControllerDeleted>(API_ENDPOINTS.CONTROLLER_DETAIL(id), { method: 'DELETE' });
