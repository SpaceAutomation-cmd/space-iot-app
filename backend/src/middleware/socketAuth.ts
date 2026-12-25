import { verifyAccessToken } from '../utils/tokens';
import { User } from '../models/User';

/** Minimal shape of a Socket.io socket used by this middleware (keeps it unit-testable). */
export interface SocketLike {
  handshake: { auth?: { token?: unknown } };
  data: { userId?: string };
  join?: (room: string) => unknown;
}

/** Per-user room every authenticated socket joins, so all of a user's sockets can be closed at once. */
export const userSocketRoom = (userId: string): string => `user-sockets:${userId}`;

/** The Socket.io surface disconnectUserSockets needs (io, or a fake in tests). */
export interface SocketServerLike {
  in(room: string): { disconnectSockets(close?: boolean): void };
}

/**
 * Close every live socket of a user (audit L-02): called when an admin disables or deletes the
 * account, so live data stops at once instead of when the access token expires. With the Redis
 * adapter this reaches sockets on every backend instance. Never throws.
 */
export function disconnectUserSockets(io: SocketServerLike | undefined | null, userId: string): void {
  if (!io) return;
  try {
    io.in(userSocketRoom(userId)).disconnectSockets(true);
  } catch (err) {
    console.error('[socketAuth] disconnectUserSockets failed:', (err as Error).message);
  }
}

/**
 * Socket.io authentication middleware.
 * Only ACCESS tokens may open a socket (refresh and TOTP-challenge tokens are rejected), and only
 * for a user that still exists and is active (L-02). The socket joins userSocketRoom(userId).
 */
export async function socketAuth(socket: SocketLike, next: (err?: Error) => void): Promise<void> {
  const token = socket.handshake.auth?.token;
  if (typeof token !== 'string' || token.length === 0) {
    return next(new Error('Authentication required'));
  }
  let userId: string;
  try {
    userId = verifyAccessToken(token).userId;
  } catch {
    return next(new Error('Invalid token'));
  }
  try {
    const user = await User.findOne({ _id: userId }).select('isActive').lean<{ isActive?: boolean } | null>();
    if (!user) return next(new Error('Invalid token'));
    if (user.isActive === false) return next(new Error('Account disabled'));
  } catch {
    return next(new Error('Authentication unavailable'));
  }
  socket.data.userId = userId;
  try { socket.join?.(userSocketRoom(userId)); } catch { /* room join is best effort */ }
  next();
}
