/**
 * Socket.io handlers for 4G controller rooms.
 *
 * A socket joins room controller:{deviceId} ONLY after the backend verifies that the
 * authenticated user exists, is active, has a verified email (where required), may use the
 * 4G Controllers module (Admin Panel permissions) and OWNS the controller. Telemetry, status and
 * command updates are emitted only to that room.
 * Joining never sends or replays any command.
 */
import mongoose from 'mongoose';
import { NetworkDevice } from '../models/NetworkDevice';
import { User, requiresEmailVerification } from '../models/User';
import { userHasModule } from '../middleware/modulePermission';
import { controllerRoom } from '../services/controllerProtocol';
import { controllerService } from '../services/controllerService';

export interface ControllerSocketLike {
  data: { userId?: string };
  join: (room: string) => void | Promise<void>;
  leave: (room: string) => void | Promise<void>;
  on: (event: string, handler: (...args: any[]) => void) => void;
}

type Ack = (response: { ok: true; snapshot: unknown } | { ok: false; error: string }) => void;

const MAX_JOINS_PER_MINUTE = 30;

/** Authorize and join. Exported for tests. */
export async function joinControllerRoom(socket: ControllerSocketLike, deviceId: unknown): Promise<{ ok: true; snapshot: unknown } | { ok: false; error: string }> {
  if (typeof deviceId !== 'string' || !mongoose.isValidObjectId(deviceId)) return { ok: false, error: 'not_found' };
  const userId = socket.data.userId;
  if (!userId || !mongoose.isValidObjectId(userId)) return { ok: false, error: 'unauthorized' };

  const user = await User.findById(userId);
  if (!user || user.isActive === false || requiresEmailVerification(user)) return { ok: false, error: 'unauthorized' };
  if (!(await userHasModule(user, 'scada.controllers'))) return { ok: false, error: 'forbidden' };

  const device = await NetworkDevice.findOne({ _id: deviceId, owner: userId, 'controller.controllerId': { $exists: true } });
  if (!device) return { ok: false, error: 'not_found' };

  await socket.join(controllerRoom(deviceId));
  return { ok: true, snapshot: controllerService.snapshot(device) };
}

export function registerControllerSocketHandlers(socket: ControllerSocketLike): void {
  let windowStart = Date.now();
  let joins = 0;

  socket.on('joinController', (deviceId: unknown, ack?: Ack) => {
    const reply: Ack = typeof ack === 'function' ? ack : () => undefined;
    const now = Date.now();
    if (now - windowStart > 60_000) { windowStart = now; joins = 0; }
    if (++joins > MAX_JOINS_PER_MINUTE) return reply({ ok: false, error: 'rate_limited' });

    joinControllerRoom(socket, deviceId)
      .then(reply)
      .catch(() => reply({ ok: false, error: 'server_error' }));
  });

  socket.on('leaveController', (deviceId: unknown) => {
    if (typeof deviceId === 'string' && mongoose.isValidObjectId(deviceId)) {
      void socket.leave(controllerRoom(deviceId));
    }
  });
}
