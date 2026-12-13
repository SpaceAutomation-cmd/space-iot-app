/**
 * Socket.io handlers for Ground Monitoring rooms (services/groundMonitoringMqttService.ts).
 *
 * `joinGroundSite(siteTopic, ack)` joins ground:{siteTopic} (and the broker-state room) ONLY after
 * the backend verifies that the authenticated user exists, is active, has a verified email (where
 * required), has the SCADA page and the Ground Monitoring module. Every such user may watch every
 * site on the private Ground Monitoring broker (there is no per-site ownership on that broker).
 * The ack carries the cached snapshot and the broker state; joining never sends a command.
 */
import mongoose from 'mongoose';
import { User, requiresEmailVerification } from '../models/User';
import { userHasModule } from '../middleware/modulePermission';
import { userHasPage, API_PAGE_ACCESS } from '../middleware/pagePermission';
import {
  GROUND_BROKER_ROOM, groundMonitoringService, groundSiteRoom, normalizeSiteTopic, GroundMonitoringService,
} from '../services/groundMonitoringMqttService';

export interface GroundSocketLike {
  data: { userId?: string; groundSite?: string };
  join: (room: string) => void | Promise<void>;
  leave: (room: string) => void | Promise<void>;
  on: (event: string, handler: (...args: any[]) => void) => void;
}

export type GroundJoinResult =
  | { ok: true; siteTopic: string; snapshot: unknown; broker: unknown }
  | { ok: false; error: string };

const MAX_JOINS_PER_MINUTE = 30;

/** Authorize and join; a socket watches one site at a time. Exported for tests. */
export async function joinGroundSite(
  socket: GroundSocketLike, rawTopic: unknown, service: GroundMonitoringService = groundMonitoringService,
): Promise<GroundJoinResult> {
  const site = normalizeSiteTopic(rawTopic, service.prefix);
  if (!site) return { ok: false, error: 'invalid_topic' };
  const userId = socket.data.userId;
  if (!userId || !mongoose.isValidObjectId(userId)) return { ok: false, error: 'unauthorized' };

  const user = await User.findById(userId);
  if (!user || user.isActive === false || requiresEmailVerification(user)) return { ok: false, error: 'unauthorized' };
  if (!(await userHasPage(user, ...API_PAGE_ACCESS.groundMonitoring))) return { ok: false, error: 'forbidden' };
  if (!(await userHasModule(user, 'scada.ground_monitoring'))) return { ok: false, error: 'forbidden' };

  const previous = socket.data.groundSite;
  if (previous && previous !== site.siteTopic) await socket.leave(groundSiteRoom(previous));
  await socket.join(groundSiteRoom(site.siteTopic));
  await socket.join(GROUND_BROKER_ROOM);
  socket.data.groundSite = site.siteTopic;
  return { ok: true, siteTopic: site.siteTopic, snapshot: service.snapshot(site.siteTopic), broker: service.brokerInfo() };
}

export function registerGroundMonitoringSocketHandlers(socket: GroundSocketLike, service: GroundMonitoringService = groundMonitoringService): void {
  let windowStart = Date.now();
  let joins = 0;

  socket.on('joinGroundSite', (siteTopic: unknown, ack?: (r: GroundJoinResult) => void) => {
    const reply = typeof ack === 'function' ? ack : () => undefined;
    const now = Date.now();
    if (now - windowStart > 60_000) { windowStart = now; joins = 0; }
    if (++joins > MAX_JOINS_PER_MINUTE) return reply({ ok: false, error: 'rate_limited' });
    joinGroundSite(socket, siteTopic, service)
      .then(reply)
      .catch(() => reply({ ok: false, error: 'server_error' }));
  });

  socket.on('leaveGroundSite', () => {
    const current = socket.data.groundSite;
    if (current) void socket.leave(groundSiteRoom(current));
    socket.data.groundSite = undefined;
  });
}
