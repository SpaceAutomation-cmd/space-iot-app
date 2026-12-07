/**
 * Plug & Approve inbox notifications. Engineering users join PENDING_INBOX_ROOM (role-checked in
 * sockets/provisioningSocket.ts). Events say only THAT the inbox changed — never which device or
 * project — because engineers are project-scoped: clients refetch GET /api/controllers/pending,
 * which applies the caller's scope. Emitted on new / re-opened entries, approvals and rejections,
 * not on every 60 s device retry.
 */
import { PENDING_INBOX_EVENT, PENDING_INBOX_ROOM } from './provisioning';

export type PendingChange = 'detected' | 'approved' | 'rejected';
type Emit = (room: string, event: string, data: unknown) => void;

let emitFn: Emit | null = null;

export const provisioningInbox = {
  init(emit: Emit | null): void { emitFn = emit; },
  notifyChanged(kind: PendingChange): void {
    try { emitFn?.(PENDING_INBOX_ROOM, PENDING_INBOX_EVENT, { kind, at: new Date().toISOString() }); }
    catch (e) { console.error('[Provisioning] inbox notify error:', e); }
  },
};
