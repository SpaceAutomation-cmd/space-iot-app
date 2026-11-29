import { verifyAccessToken } from '../utils/tokens';

/** Minimal shape of a Socket.io socket used by this middleware (keeps it unit-testable). */
export interface SocketLike {
  handshake: { auth?: { token?: unknown } };
  data: { userId?: string };
}

/**
 * Socket.io authentication middleware.
 * Only ACCESS tokens may open a socket — refresh and TOTP-challenge tokens are rejected.
 */
export function socketAuth(socket: SocketLike, next: (err?: Error) => void): void {
  const token = socket.handshake.auth?.token;
  if (typeof token !== 'string' || token.length === 0) {
    return next(new Error('Authentication required'));
  }
  try {
    socket.data.userId = verifyAccessToken(token).userId;
    next();
  } catch {
    next(new Error('Invalid token'));
  }
}
