/**
 * Hierarchy write calls (Phase 2B). The backend enforces roles (super_admin / admin / engineer),
 * scope and the "not empty → 409" rule; error messages from the server are shown as-is.
 */
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { describeApiError } from '@/lib/controllerStatus';
import { jsonHeaders } from '@/store/slices/controllerSlice';
import type { NodeKind } from '@/lib/hierarchy';

export type HierarchyResult = { ok: true; data: Record<string, unknown> } | { ok: false; status: number | null; message: string; code?: string };

async function send(url: string, method: 'POST' | 'PATCH' | 'DELETE', body?: unknown): Promise<HierarchyResult> {
  let res: Response;
  try {
    res = await apiFetch(url, { method, headers: jsonHeaders(), cache: 'no-store', body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    return { ok: false, status: null, message: describeApiError(null) };
  }
  let json: any = null;
  try { json = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const message = typeof json?.message === 'string' ? json.message : typeof json?.error === 'string' ? json.error : describeApiError(res.status);
    return { ok: false, status: res.status, message, code: typeof json?.code === 'string' ? json.code : undefined };
  }
  return { ok: true, data: json ?? {} };
}

export const createNodeApi = (kind: NodeKind, payload: Record<string, unknown>) => send(API_ENDPOINTS.HIERARCHY_COLLECTION(kind), 'POST', payload);
export const updateNodeApi = (kind: NodeKind, id: string, payload: Record<string, unknown>) => send(API_ENDPOINTS.HIERARCHY_ITEM(kind, id), 'PATCH', payload);
export const deleteNodeApi = (kind: NodeKind, id: string) => send(API_ENDPOINTS.HIERARCHY_ITEM(kind, id), 'DELETE');
