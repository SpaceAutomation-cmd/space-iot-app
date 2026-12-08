// Test-only replacement for src/lib/socket.ts: records every socket a component creates, its
// listeners and its emits. `fire(event, payload)` plays a server event ('connect' marks it connected).
export const sockets = [];

export function createAuthenticatedSocket() {
  const handlers = new Map();
  const socket = {
    connected: false,
    disconnected: false,
    emits: [],
    handlers,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return socket;
    },
    off(event, fn) {
      handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== fn));
      return socket;
    },
    emit(event, ...args) {
      socket.emits.push([event, ...args]);
      return socket;
    },
    disconnect() {
      socket.connected = false;
      socket.disconnected = true;
      return socket;
    },
    fire(event, ...args) {
      if (event === 'connect') socket.connected = true;
      for (const fn of handlers.get(event) ?? []) fn(...args);
    },
  };
  sockets.push(socket);
  return socket;
}
