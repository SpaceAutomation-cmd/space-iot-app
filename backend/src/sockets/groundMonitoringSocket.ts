/**
 * Socket.io handlers for Ground Monitoring rooms (services/groundMonitoringMqttService.ts).
 *
 * `joinGroundSite(siteTopic, ack)` joins ground:{siteTopic} (and the broker-state room) ONLY after
 * the backend verifies that the authenticated user exists, is active, has a verified email (where
 * required), has the SCADA page and the Ground Monitoring module, AND may see the site: admin /
 * super_admin every site, everyone else only the sites they own or were granted (allowedUsers) in
 * the GroundSite registry (services/groundSiteAccess.ts). Telemetry, status and calibration ACKs are emitted only to the
 * site's room, so a customer never receives another customer's data. A site the user may not see
 * answers 'not_found' (indistinguishable from an unknown site). When the registry allowlist is on
 * (GROUND_REQUIRE_REGISTERED_SITES) an unregistered site is 'not_found' for admins too.
 * The ack carries the cached snapshot and the broker state; joining never sends a command.
 *
 * `joinGroundOverview(ack)` (SLD / GIS map, read-only) joins the rooms of every REGISTERED, enabled
 * site the user may see (admins: all; others: owned or granted), at most MAX_OVERVIEW_SITES, after the
 * same user / page / module checks. The ack carries one snapshot per site. `leaveGroundOverview`
 * leaves them. The overview and the single-site watch are tracked separately: leaving one never
 * drops a room the other still needs.
 *
 * `enforceGroundSiteAccess(userIds)` re-checks every connected socket of those users after an
 * administrator changes site visibility, and leaves each room the user may no longer see, so a
 * revoked user stops receiving live data at once (not only on the next join).
 */
import mongoose from 'mongoose';
import { User, requiresEmailVerification } from '../models/User';
import { userHasModule } from '../middleware/modulePermission';
import { userHasPage, API_PAGE_ACCESS } from '../middleware/pagePermission';
import { canAccessGroundSite, groundSiteViewerFilter, seesAllGroundSites } from '../services/groundSiteAccess';
import { GroundSite } from '../models/GroundSite';
import {
  GROUND_BROKER_ROOM, groundMonitoringService, groundSiteRoom, normalizeSiteTopic, GroundMonitoringService,
} from '../services/groundMonitoringMqttService';

export interface GroundSocketLike {
  data: { userId?: string; groundSite?: string; groundOverview?: string[] };
  join: (room: string) => void | Promise<void>;
  leave: (room: string) => void | Promise<void>;
  on: (event: string, handler: (...args: any[]) => void) => void;
}

/** Sockets with the Ground Monitoring handlers, for enforceGroundSiteAccess. */
const groundSockets = new Set<GroundSocketLike>();

/**
 * Re-check the Ground Monitoring rooms of every connected socket of the given users and leave
 * the rooms of sites they may no longer see. Returns how many site rooms were left. Never throws.
 */
export async function enforceGroundSiteAccess(userIds: Iterable<string>): Promise<number> {
  const targets = new Set([...userIds].map(String));
  let left = 0;
  try {
    for (const socket of groundSockets) {
      const userId = socket.data.userId;
      if (!userId || !targets.has(userId)) continue;
      const user = mongoose.isValidObjectId(userId) ? await User.findById(userId) : null;
      const allowed = async (t: string) => !!user && user.isActive !== false && canAccessGroundSite(user, t);
      const overview = socket.data.groundOverview ?? [];
      const keepOverview: string[] = [];
      for (const t of overview) if (await allowed(t)) keepOverview.push(t);
      const watched = socket.data.groundSite;
      const keepWatched = watched ? await allowed(watched) : false;
      for (const t of new Set([...overview, ...(watched ? [watched] : [])])) {
        const stillNeeded = keepOverview.includes(t) || (keepWatched && t === watched);
        if (!stillNeeded) { await socket.leave(groundSiteRoom(t)); left++; }
      }
      if (socket.data.groundOverview) socket.data.groundOverview = keepOverview;
      if (watched && !keepWatched) socket.data.groundSite = undefined;
    }
  } catch (err) {
    console.error('[Ground sites] Access enforcement failed:', (err as Error)?.message ?? err);
  }
  return left;
}

export type GroundJoinResult =
  | { ok: true; siteTopic: string; snapshot: unknown; broker: unknown }
  | { ok: false; error: string };

const MAX_JOINS_PER_MINUTE = 30;
/** Most sites one overview subscription joins. */
export const MAX_OVERVIEW_SITES = 200;

export type GroundOverviewResult =
  | { ok: true; sites: Array<{ siteTopic: string; snapshot: unknown }>; broker: unknown; truncated: boolean }
  | { ok: false; error: string };

const inOverview = (socket: GroundSocketLike, siteTopic: string) => !!socket.data.groundOverview?.includes(siteTopic);

async function authorizedUser(socket: GroundSocketLike) {
  const userId = socket.data.userId;
  if (!userId || !mongoose.isValidObjectId(userId)) return { error: 'unauthorized' as const };
  const user = await User.findById(userId);
  if (!user || user.isActive === false || requiresEmailVerification(user)) return { error: 'unauthorized' as const };
  if (!(await userHasPage(user, ...API_PAGE_ACCESS.groundMonitoring))) return { error: 'forbidden' as const };
  if (!(await userHasModule(user, 'scada.ground_monitoring'))) return { error: 'forbidden' as const };
  return { user };
}

/** Join every registered, enabled site the user may see (read-only live overview). Exported for tests. */
export async function joinGroundOverview(socket: GroundSocketLike, service: GroundMonitoringService = groundMonitoringService): Promise<GroundOverviewResult> {
  const auth = await authorizedUser(socket);
  if ('error' in auth) return { ok: false, error: auth.error as string };
  const user = auth.user;
  const filter: Record<string, unknown> = { enabled: { $ne: false }, ...(seesAllGroundSites(user.role) ? {} : groundSiteViewerFilter(user._id)) };
  const docs = await GroundSite.find(filter).select({ siteTopic: 1 }).sort({ siteTopic: 1 }).limit(MAX_OVERVIEW_SITES + 1)
    .lean<Array<{ siteTopic: string }>>();
  const truncated = docs.length > MAX_OVERVIEW_SITES;
  const topics = docs.slice(0, MAX_OVERVIEW_SITES).map((d) => d.siteTopic).filter((t) => service.accepts(t));
  const next = new Set(topics);
  for (const old of socket.data.groundOverview ?? []) {
    if (!next.has(old) && old !== socket.data.groundSite) await socket.leave(groundSiteRoom(old));
  }
  for (const t of topics) await socket.join(groundSiteRoom(t));
  await socket.join(GROUND_BROKER_ROOM);
  socket.data.groundOverview = topics;
  return { ok: true, sites: topics.map((siteTopic) => ({ siteTopic, snapshot: service.snapshot(siteTopic) })), broker: service.brokerInfo(), truncated };
}

export async function leaveGroundOverview(socket: GroundSocketLike): Promise<void> {
  for (const t of socket.data.groundOverview ?? []) {
    if (t !== socket.data.groundSite) await socket.leave(groundSiteRoom(t));
  }
  socket.data.groundOverview = undefined;
}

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
  if (!service.accepts(site.siteTopic) || !(await canAccessGroundSite(user, site.siteTopic))) return { ok: false, error: 'not_found' };

  const previous = socket.data.groundSite;
  if (previous && previous !== site.siteTopic && !inOverview(socket, previous)) await socket.leave(groundSiteRoom(previous));
  await socket.join(groundSiteRoom(site.siteTopic));
  await socket.join(GROUND_BROKER_ROOM);
  socket.data.groundSite = site.siteTopic;
  return { ok: true, siteTopic: site.siteTopic, snapshot: service.snapshot(site.siteTopic), broker: service.brokerInfo() };
}

export function registerGroundMonitoringSocketHandlers(socket: GroundSocketLike, service: GroundMonitoringService = groundMonitoringService): void {
  let windowStart = Date.now();
  let joins = 0;
  groundSockets.add(socket);
  socket.on('disconnect', () => { groundSockets.delete(socket); });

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
    if (current && !inOverview(socket, current)) void socket.leave(groundSiteRoom(current));
    socket.data.groundSite = undefined;
  });

  socket.on('joinGroundOverview', (ack?: (r: GroundOverviewResult) => void) => {
    const reply = typeof ack === 'function' ? ack : () => undefined;
    const now = Date.now();
    if (now - windowStart > 60_000) { windowStart = now; joins = 0; }
    if (++joins > MAX_JOINS_PER_MINUTE) return reply({ ok: false, error: 'rate_limited' });
    joinGroundOverview(socket, service)
      .then(reply)
      .catch(() => reply({ ok: false, error: 'server_error' }));
  });

  socket.on('leaveGroundOverview', () => { void leaveGroundOverview(socket); });
}
