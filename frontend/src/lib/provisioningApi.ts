/**
 * Fleet commissioning API calls. The backend enforces roles (engineer / admin / super_admin for
 * writes), scope, pin rules and every provisioning rule; messages are shown as returned.
 * Secrets (provisioning token, MQTT password) are returned once and must stay in component state.
 */
import { API_ENDPOINTS } from '@/lib/config';
import { request } from '@/lib/controllerRegistryApi';
import type { BoardPins } from '@/lib/boardProfiles';
import type { McuId, ModemId } from '@/lib/hardwareCatalog';
import type { BulkRow, BatchRowResult } from '@/lib/csvImport';
import type { ApprovePayload } from '@/lib/pendingInbox';

export const listBoardProfilesApi = () => request<{ profiles: unknown[] }>(API_ENDPOINTS.BOARD_PROFILES);
export const createBoardProfileApi = (body: { code: string; hardwareRevision: string; name: string; mcu?: McuId; modem?: ModemId; description?: string; isDefault?: boolean; pins: BoardPins }) =>
  request<{ profile: unknown }>(API_ENDPOINTS.BOARD_PROFILES, { method: 'POST', body: JSON.stringify(body) });
export const updateBoardProfileApi = (id: string, body: Record<string, unknown>) =>
  request<{ profile: unknown }>(API_ENDPOINTS.BOARD_PROFILE(id), { method: 'PATCH', body: JSON.stringify(body) });
export const cloneBoardProfileApi = (id: string, body: { hardwareRevision: string; name?: string; mcu?: McuId; modem?: ModemId; pins?: BoardPins }) =>
  request<{ profile: unknown }>(API_ENDPOINTS.BOARD_PROFILE_CLONE(id), { method: 'POST', body: JSON.stringify(body) });
export const deleteBoardProfileApi = (id: string) => request<{ id: string }>(API_ENDPOINTS.BOARD_PROFILE(id), { method: 'DELETE' });

export interface TokenView {
  id: string; name: string; tokenPrefix: string; state: 'active' | 'revoked' | 'expired' | 'exhausted';
  expiresAt: string; maxUses: number; usedCount: number; revokedAt: string | null; lastUsedAt: string | null;
  scope: { projectId: string | null; plantId: string | null; siteId: string | null; boardProfileId: string | null; names: { project: string | null; plant: string | null; site: string | null; boardProfile: string | null } };
  createdAt: string | null;
}
export const listTokensApi = () => request<{ tokens: TokenView[] }>(API_ENDPOINTS.PROVISIONING_TOKENS);
export const createTokenApi = (body: Record<string, unknown>) =>
  request<{ token: TokenView; secret: string }>(API_ENDPOINTS.PROVISIONING_TOKENS, { method: 'POST', body: JSON.stringify(body) });
export const revokeTokenApi = (id: string) => request<{ token: TokenView }>(API_ENDPOINTS.PROVISIONING_TOKEN_REVOKE(id), { method: 'POST', body: '{}' });

export const armProvisioningApi = (id: string, minutes: number) =>
  request<{ provisioningStatus: string; provisioningArmedUntil: string }>(API_ENDPOINTS.CONTROLLER_ARM(id), { method: 'POST', body: JSON.stringify({ minutes }) });
export const resetProvisioningApi = (id: string, body: { reason: string; macAddress?: string; imei?: string; simIccid?: string; armMinutes?: number }) =>
  request<{ provisioningStatus: string; provisioningArmedUntil: string; sessionClosed: boolean }>(API_ENDPOINTS.CONTROLLER_RESET_PROVISIONING(id), { method: 'POST', body: JSON.stringify(body) });
export const revokeProvisioningApi = (id: string, reason: string) =>
  request<{ provisioningStatus: string; sessionClosed: boolean }>(API_ENDPOINTS.CONTROLLER_REVOKE_PROVISIONING(id), { method: 'POST', body: JSON.stringify({ reason }) });

// Plug & Approve inbox (engineer / admin / super_admin; scoped and audited by the backend).
export interface PendingListResult {
  pending: unknown[]; count: number;
  limits?: { perToken: number; perOwner: number; ttlDays: number; defaultArmMinutes: number };
}
export const listPendingApi = () => request<PendingListResult>(API_ENDPOINTS.CONTROLLER_PENDING);
export const approvePendingApi = (id: string, body: ApprovePayload) =>
  request<{ controller: { _id: string; name: string; controller?: { assetId?: string; provisioningArmedUntil?: string } }; pending: unknown; message?: string }>(
    API_ENDPOINTS.CONTROLLER_PENDING_APPROVE(id), { method: 'POST', body: JSON.stringify(body) },
  );
export const rejectPendingApi = (id: string, body: { reason?: string }) =>
  request<{ pending: unknown }>(API_ENDPOINTS.CONTROLLER_PENDING_REJECT(id), { method: 'POST', body: JSON.stringify(body) });

export interface BulkImportResult { dryRun: boolean; total: number; valid: number; invalid: number; created: number; rows: BatchRowResult[] }
export const bulkImportApi = (rows: BulkRow[], dryRun: boolean) =>
  request<BulkImportResult>(API_ENDPOINTS.CONTROLLER_BULK_IMPORT, { method: 'POST', body: JSON.stringify({ rows, dryRun }) });
