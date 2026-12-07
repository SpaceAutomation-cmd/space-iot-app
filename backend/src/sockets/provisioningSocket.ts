/**
 * Socket.io: Plug & Approve inbox notifications for engineering users.
 *
 * `joinProvisioningInbox` joins PENDING_INBOX_ROOM only after verifying that the authenticated
 * user exists, is active, has a verified email (where required), holds an engineering role
 * (super_admin / admin / engineer) and may use the Fleet Provisioning module. The room only ever
 * receives "the inbox changed" signals with no device data; clients then refetch
 * GET /api/controllers/pending, which applies the caller's scope.
 */
import mongoose from 'mongoose';
import { User, requiresEmailVerification } from '../models/User';
import { ENGINEERING_ROLES } from '../middleware/authorize';
import { userHasModule } from '../middleware/modulePermission';
import { PENDING_INBOX_ROOM } from '../services/provisioning';
import type { ControllerSocketLike } from './controllerSocket';

type Ack = (response: { ok: true } | { ok: false; error: string }) => void;

/** Authorize and join. Exported for tests. */
export async function joinProvisioningInbox(socket: ControllerSocketLike): Promise<{ ok: true } | { ok: false; error: string }> {
  const userId = socket.data.userId;
  if (!userId || !mongoose.isValidObjectId(userId)) return { ok: false, error: 'unauthorized' };
  const user: any = await User.findById(userId);
  if (!user || user.isActive === false || requiresEmailVerification(user)) return { ok: false, error: 'unauthorized' };
  if (!ENGINEERING_ROLES.includes(user.role)) return { ok: false, error: 'forbidden' };
  if (!(await userHasModule(user, 'scada.provisioning'))) return { ok: false, error: 'forbidden' };
  await socket.join(PENDING_INBOX_ROOM);
  return { ok: true };
}

export function registerProvisioningSocketHandlers(socket: ControllerSocketLike): void {
  socket.on('joinProvisioningInbox', (ack?: Ack) => {
    const reply: Ack = typeof ack === 'function' ? ack : () => undefined;
    joinProvisioningInbox(socket).then(reply).catch(() => reply({ ok: false, error: 'server_error' }));
  });
  socket.on('leaveProvisioningInbox', () => { void socket.leave(PENDING_INBOX_ROOM); });
}
