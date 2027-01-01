/**
 * Socket.io handlers for legacy resource rooms (devices, network devices, TTN apps).
 *
 * Every join and every status read is OWNERSHIP-CHECKED, following the controller-room pattern
 * (sockets/controllerSocket.ts): the authenticated user must exist, be active, have a verified
 * e-mail where required, and own the resource. Unauthorized or unknown requests are silently
 * ignored — no error is emitted, so the existence of other users' resources is never revealed.
 *
 * Room names and event payloads are unchanged:
 *   device_{deviceId} · netdev-{networkDeviceId} · ttn-{applicationId}
 */
import mongoose from 'mongoose';
import { User, requiresEmailVerification } from '../models/User';
import { Device } from '../models/Device';
import { NetworkDevice } from '../models/NetworkDevice';
import { TTNApplication } from '../models/TTNApplication';

export interface ResourceSocketLike {
  data: { userId?: string };
  join: (room: string) => void | Promise<void>;
  leave: (room: string) => void | Promise<void>;
  emit: (event: string, data: unknown) => unknown;
  on: (event: string, handler: (...args: any[]) => void) => void;
}

const MAX_REF_LENGTH = 64;
const isRef = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_REF_LENGTH;

/** The socket's user if it may receive owned-resource data, else null. */
async function authorizedUserId(socket: ResourceSocketLike): Promise<string | null> {
  const userId = socket.data?.userId;
  if (!userId || !mongoose.isValidObjectId(userId)) return null;
  const user = await User.findById(userId);
  if (!user || user.isActive === false || requiresEmailVerification(user)) return null;
  return String(user._id);
}

/** device_{id}: legacy ESP32 Device owned by the user. */
export async function authorizeDeviceRoom(socket: ResourceSocketLike, deviceId: unknown): Promise<string | null> {
  if (!isRef(deviceId) || !mongoose.isValidObjectId(deviceId)) return null;
  const owner = await authorizedUserId(socket);
  if (!owner) return null;
  const device = await Device.findOne({ _id: deviceId, owner });
  return device ? `device_${deviceId}` : null;
}

/** netdev-{id}: NetworkDevice owned by the user. */
export async function authorizeNetworkDeviceRoom(socket: ResourceSocketLike, id: unknown): Promise<string | null> {
  if (!isRef(id) || !mongoose.isValidObjectId(id)) return null;
  const owner = await authorizedUserId(socket);
  if (!owner) return null;
  const device = await NetworkDevice.findOne({ _id: id, owner });
  return device ? `netdev-${id}` : null;
}

/** ttn-{applicationId}: TTN application (globally unique id) owned by the user. */
export async function authorizeTTNApplicationRoom(socket: ResourceSocketLike, applicationId: unknown): Promise<string | null> {
  if (!isRef(applicationId)) return null;
  const owner = await authorizedUserId(socket);
  if (!owner) return null;
  const app = await TTNApplication.findOne({ applicationId, owner });
  return app ? `ttn-${applicationId}` : null;
}

const joinIfAuthorized = (socket: ResourceSocketLike, authorize: (s: ResourceSocketLike, ref: unknown) => Promise<string | null>) =>
  (ref: unknown) => {
    authorize(socket, ref)
      .then((room) => { if (room) return socket.join(room); })
      .catch(() => undefined); // invalid input / lookup error: ignore, never join
  };

const leave = (socket: ResourceSocketLike, prefix: string) => (ref: unknown) => {
  if (isRef(ref)) void socket.leave(`${prefix}${ref}`);
};

/**
 * Status of a legacy ESP32 Device owned by the socket's (active, verified) user; null otherwise.
 * Security Phase 1, M1: replaces the former unchecked `requestDeviceStatus` handler in server.ts.
 */
export async function ownedDeviceStatus(socket: ResourceSocketLike, deviceId: unknown): Promise<{ deviceId: string; status: string } | null> {
  if (!isRef(deviceId) || !mongoose.isValidObjectId(deviceId)) return null;
  const owner = await authorizedUserId(socket);
  if (!owner) return null;
  const device = await Device.findOne({ _id: deviceId, owner });
  return device ? { deviceId: String(device._id), status: String((device as any).status) } : null;
}

export function registerResourceSocketHandlers(socket: ResourceSocketLike): void {
  socket.on('joinDevice', joinIfAuthorized(socket, authorizeDeviceRoom));
  socket.on('leaveDevice', leave(socket, 'device_'));
  socket.on('joinNetworkDevice', joinIfAuthorized(socket, authorizeNetworkDeviceRoom));
  socket.on('leaveNetworkDevice', leave(socket, 'netdev-'));
  socket.on('joinTTNApplication', joinIfAuthorized(socket, authorizeTTNApplicationRoom));
  socket.on('leaveTTNApplication', leave(socket, 'ttn-'));
  socket.on('requestDeviceStatus', (deviceId: unknown) => {
    ownedDeviceStatus(socket, deviceId)
      .then((status) => { if (status) socket.emit('deviceStatus', status); })
      .catch(() => undefined);
  });
}
