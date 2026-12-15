/**
 * Audit Fix Batch 3: commercial scale and multi-customer hardening.
 *  - H2 / M7  per-customer Ground Monitoring site registry: CRUD (roles, audit), isolation, the
 *             GROUND_REQUIRE_REGISTERED_SITES allowlist, and the cache-eviction fix;
 *  - M2 / M1  refresh-token families: httpOnly cookie, atomic rotation, reuse detection revokes the
 *             family (security ActivityLog), logout by cookie;
 *  - H5       optional Redis: memory fallback without REDIS_URL, leader lock, pairing codes;
 *  - M9       TTL retention for ActivityLog / ControllerCommand / Alarm / GroundTelemetry;
 *  - H3       broker credential provisioning interface;
 *  - env templates document every new variable.
 * Models are in-memory; no database, Redis or broker is contacted.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { readFileSync } from 'fs';
import express from 'express';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');

import groundMonitoringRoutes from '../routes/groundMonitoringRoutes';
import authRoutes from '../routes/authRoutes';
import { setGroundMonitoringService } from '../controllers/groundMonitoringController';
import { DEFAULT_GROUND_TOPIC_PREFIX, GroundMonitoringService, MAX_UNREGISTERED_SITES } from '../services/groundMonitoringMqttService';
import { requireRegisteredGroundSites, syncGroundSiteRegistry } from '../services/groundSiteAccess';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { GroundSite } from '../models/GroundSite';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { ControllerCommand } from '../models/ControllerCommand';
import { Alarm } from '../models/Alarm';
import { GroundTelemetry } from '../models/GroundTelemetry';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../utils/tokens';
import { REFRESH_COOKIE, refreshCookieHeader, refreshCookieOptions, rotateRefreshToken, hashRefreshToken } from '../utils/refreshSession';
import { LeaderLock, RateLimitStore, initRedis, setRedisClientForTests, type LockBackend } from '../services/redis';
import { consumePairCode, issuePairCode, lookupPairCode, pairCodes } from '../controllers/deviceController';
import { RETENTION, declareTtlIndex, retentionDays, syncTtlIndex, ttlSeconds } from '../utils/retention';
import { EmqxProvisioner, ManualProvisioner, controllerAclRules, createBrokerProvisioner } from '../services/brokerProvisioning';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const P = DEFAULT_GROUND_TOPIC_PREFIX;
const REPO = path.resolve(__dirname, '..', '..', '..');
const readRepo = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8');

const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const groundSites = memoryCollection([['siteTopic']]);
const projects = memoryCollection();
const plants = memoryCollection();
const sites = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';

const mkUser = (role: string, extra: Record<string, unknown> = {}) =>
  seed(users, {
    name: `${role} ${crypto.randomBytes(2).toString('hex')}`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`,
    role, isActive: true, authProvider: 'google', permissions: ['dashboard', 'scada'], subpagePermissions: [], refreshTokens: [], usedRefreshTokens: [], ...extra,
  });

async function call(method: string, url: string, user?: any, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${REFRESH_COOKIE}=`)) ?? null;
  return { status: res.status, json: text ? JSON.parse(text) : undefined, cookie };
}
const cookieValue = (setCookie: string | null) => (setCookie ? decodeURIComponent(setCookie.split(';')[0].slice(REFRESH_COOKIE.length + 1)) : null);
const actions = () => logs.docs.map((l) => l.action);
const flush = () => new Promise((r) => setImmediate(r));

function service(env: Record<string, string> = {}) {
  const emits: any[] = [];
  const saved: any[] = [];
  let now = Date.UTC(2026, 11, 15, 6, 0, 0);
  const svc = new GroundMonitoringService(env as NodeJS.ProcessEnv, (() => { throw new Error('no broker'); }) as any);
  svc.start({ emit: (room, event, data) => emits.push([room, event, data]), persist: async (d) => { saved.push(d); }, now: () => now });
  return { svc, emits, saved, tick: (ms: number) => { now += ms; } };
}

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(
    installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs), installStubs(GroundSite, groundSites),
    installStubs(Project, projects), installStubs(Plant, plants), installStubs(Site, sites),
  );
  const app = express();
  app.use(express.json());
  app.use('/api/ground-monitoring', groundMonitoringRoutes);
  app.use('/api/auth', authRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.reverse().forEach((r) => r());
  Object.assign(console, savedConsole);
  setRedisClientForTests(null);
});

// ─── H2 / M7: site registry ──────────────────────────────────────────────────

describe('H2 — Ground site registry CRUD', () => {
  let engineer: any, engineer2: any, admin: any, operator: any;
  const live = service();

  before(async () => {
    engineer = await mkUser('engineer');
    engineer2 = await mkUser('engineer');
    admin = await mkUser('admin');
    operator = await mkUser('operator');
    setGroundMonitoringService(live.svc);
  });
  beforeEach(() => { logs.docs.length = 0; });

  test('engineer registers a site for themselves; duplicates 409; bad topics 400; audited; allowlist refreshed', async () => {
    const r = await call('POST', '/api/ground-monitoring/sites', engineer, { siteTopic: `${P}/acme-1`, displayName: 'Acme well 1' });
    assert.equal(r.status, 201);
    assert.equal(r.json.site.siteTopic, `${P}/acme-1`);
    assert.equal(r.json.site.siteId, 'acme-1');
    assert.equal(r.json.site.owner, String(engineer._id));
    assert.equal(r.json.site.enabled, true);
    assert.equal(live.svc.isRegistered(`${P}/acme-1`), true, 'live allowlist updated at once');
    assert.equal((await call('POST', '/api/ground-monitoring/sites', engineer2, { siteTopic: `${P}/acme-1` })).status, 409);
    for (const bad of ['capuf/#', 'elsewhere/x', `${P}/a/b`, '']) {
      const b = await call('POST', '/api/ground-monitoring/sites', engineer, { siteTopic: bad });
      assert.equal(b.status, 400, bad);
    }
    assert.equal((await call('POST', '/api/ground-monitoring/sites', engineer, { siteTopic: `${P}/x`, extra: 1 })).status, 400, 'strict body');
    await flush();
    assert.ok(actions().includes('GROUND_SITE_CREATED'));
    const created = logs.docs.find((l) => l.action === 'GROUND_SITE_CREATED');
    assert.equal(created.target, `${P}/acme-1`);
  });

  test('operators cannot write (403, audited); engineers cannot assign another owner; admins can', async () => {
    const r = await call('POST', '/api/ground-monitoring/sites', operator, { siteTopic: `${P}/op-site` });
    assert.equal(r.status, 403);
    await flush();
    assert.ok(actions().includes('GROUND_SITE_DENIED'));
    const e = await call('POST', '/api/ground-monitoring/sites', engineer, { siteTopic: `${P}/for-op`, owner: String(operator._id) });
    assert.equal(e.status, 403);
    const a = await call('POST', '/api/ground-monitoring/sites', admin, { siteTopic: `${P}/op-well`, owner: String(operator._id) });
    assert.equal(a.status, 201);
    assert.equal(a.json.site.owner, String(operator._id));
    const ghost = await call('POST', '/api/ground-monitoring/sites', admin, { siteTopic: `${P}/ghost`, owner: String(new mongoose.Types.ObjectId()) });
    assert.equal(ghost.status, 400, 'owner must be an existing active user');
  });

  test('GET is scoped: each customer lists only their sites; admins list all (and may filter by owner)', async () => {
    await call('POST', '/api/ground-monitoring/sites', engineer2, { siteTopic: `${P}/beta-1` });
    const mine = await call('GET', '/api/ground-monitoring/sites', engineer);
    assert.deepEqual(mine.json.sites.map((s: any) => s.siteTopic), [`${P}/acme-1`]);
    const theirs = await call('GET', '/api/ground-monitoring/sites', engineer2);
    assert.deepEqual(theirs.json.sites.map((s: any) => s.siteTopic), [`${P}/beta-1`]);
    const op = await call('GET', '/api/ground-monitoring/sites', operator);
    assert.deepEqual(op.json.sites.map((s: any) => s.siteTopic), [`${P}/op-well`], 'operators read their own sites');
    const all = await call('GET', '/api/ground-monitoring/sites', admin);
    assert.ok(all.json.sites.length >= 3);
    const filtered = await call('GET', `/api/ground-monitoring/sites?owner=${engineer2._id}`, admin);
    assert.deepEqual(filtered.json.sites.map((s: any) => s.siteTopic), [`${P}/beta-1`]);
    const ignored = await call('GET', `/api/ground-monitoring/sites?owner=${engineer2._id}`, engineer);
    assert.deepEqual(ignored.json.sites.map((s: any) => s.siteTopic), [`${P}/acme-1`], 'non-admins cannot widen the filter');
  });

  test("PATCH / DELETE: another customer's site is 404; owner edits; disabling removes it from the allowlist", async () => {
    const acme = groundSites.docs.find((d) => d.siteTopic === `${P}/acme-1`);
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${acme._id}`, engineer2, { displayName: 'hijack' })).status, 404);
    assert.equal((await call('DELETE', `/api/ground-monitoring/sites/${acme._id}`, engineer2)).status, 404);
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${acme._id}`, engineer, { owner: String(engineer2._id) })).status, 403, 'only admins transfer');
    const off = await call('PATCH', `/api/ground-monitoring/sites/${acme._id}`, engineer, { enabled: false, displayName: 'Acme 1' });
    assert.equal(off.status, 200);
    assert.equal(off.json.site.enabled, false);
    assert.equal(live.svc.isRegistered(`${P}/acme-1`), false, 'disabled sites leave the allowlist');
    assert.equal((await call('PATCH', `/api/ground-monitoring/sites/${acme._id}`, engineer, { siteTopic: `${P}/moved` })).status, 400, 'siteTopic is immutable');
    const del = await call('DELETE', `/api/ground-monitoring/sites/${acme._id}`, engineer);
    assert.equal(del.status, 200);
    await flush();
    assert.deepEqual(actions().filter((a) => a.startsWith('GROUND_SITE_')), ['GROUND_SITE_UPDATED', 'GROUND_SITE_DELETED']);
  });

  test('GET carries owner name / email; admins also get live and dropped unregistered sites (never non-admins)', async () => {
    const strict = service({ GROUND_REQUIRE_REGISTERED_SITES: 'true' });
    setGroundMonitoringService(strict.svc);
    try {
      strict.svc.setRegisteredSites(groundSites.docs.filter((d) => d.enabled !== false).map((d) => d.siteTopic));
      const TEL = JSON.stringify({ water_level_bgl_m: 10, level_status: 'OK' });
      assert.equal(strict.svc.handleMessage(`${P}/new-well`, TEL), null, 'dropped by the allowlist');
      strict.tick(1_000);
      assert.equal(strict.svc.handleMessage(`${P}/beta-1`, TEL), 'telemetry', 'registered site streams');
      const all = await call('GET', '/api/ground-monitoring/sites', admin);
      assert.equal(all.json.prefix, P, 'topic prefix for the site form');
      assert.equal(all.json.requireRegistered, true);
      const beta = all.json.sites.find((s: any) => s.siteTopic === `${P}/beta-1`);
      assert.equal(beta.ownerName, engineer2.name);
      assert.equal(beta.ownerEmail, engineer2.email);
      assert.deepEqual(all.json.unregistered.map((s: any) => [s.siteTopic, s.siteId, s.dropped]), [[`${P}/new-well`, 'new-well', true]]);
      const mine = await call('GET', '/api/ground-monitoring/sites', engineer2);
      assert.equal(mine.json.unregistered, undefined, 'engineers never see other sites');
      assert.equal(mine.json.sites[0].ownerName, engineer2.name);
      // Registering it removes it from the shortcut list.
      const reg = await call('POST', '/api/ground-monitoring/sites', admin, { siteTopic: `${P}/new-well`, owner: String(operator._id), displayName: 'New well' });
      assert.equal(reg.status, 201);
      const after = await call('GET', '/api/ground-monitoring/sites', admin);
      assert.deepEqual(after.json.unregistered, []);
      assert.equal(after.json.sites.find((s: any) => s.siteTopic === `${P}/new-well`).ownerName, operator.name);
    } finally {
      setGroundMonitoringService(live.svc);
    }
  });

  test('hierarchy link: project / plant / site must exist and belong together', async () => {
    const project = await seed(projects, { name: 'Acme', nameKey: 'acme', code: 'ACME', owner: engineer._id });
    const plant = await seed(plants, { projectId: project._id, name: 'P1', code: 'P1' });
    const hsite = await seed(sites, { projectId: project._id, plantId: plant._id, name: 'S1', code: 'S1' });
    const ok = await call('POST', '/api/ground-monitoring/sites', engineer, {
      siteTopic: `${P}/linked`, projectId: String(project._id), plantId: String(plant._id), hierarchySiteId: String(hsite._id),
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.site.hierarchySiteId, String(hsite._id));
    const orphan = await call('POST', '/api/ground-monitoring/sites', engineer, { siteTopic: `${P}/orphan`, plantId: String(plant._id) });
    assert.equal(orphan.status, 400, 'plantId requires projectId');
    const foreign = await call('POST', '/api/ground-monitoring/sites', engineer2, { siteTopic: `${P}/foreign`, projectId: String(project._id) });
    assert.equal(foreign.status, 400, "another customer's project is not visible");
  });
});

describe('H2 — allowlist (GROUND_REQUIRE_REGISTERED_SITES) and cache bound', () => {
  test('default: on in production, off in development / tests; explicit values win', () => {
    assert.equal(requireRegisteredGroundSites({ NODE_ENV: 'production' }), true);
    assert.equal(requireRegisteredGroundSites({ NODE_ENV: 'development' }), false);
    assert.equal(requireRegisteredGroundSites({}), false);
    assert.equal(requireRegisteredGroundSites({ NODE_ENV: 'production', GROUND_REQUIRE_REGISTERED_SITES: 'false' }), false);
    assert.equal(requireRegisteredGroundSites({ NODE_ENV: 'development', GROUND_REQUIRE_REGISTERED_SITES: 'true' }), true);
  });

  test('when on: unregistered sites are dropped (no cache, no Socket.IO, no historian); registered ones flow', async () => {
    const { svc, emits, saved } = service({ GROUND_REQUIRE_REGISTERED_SITES: 'true' });
    const reading = JSON.stringify({ water_level_bgl_m: 10 });
    assert.equal(svc.handleMessage(`${P}/rogue`, reading), null, 'dropped before the registry is loaded');
    svc.setRegisteredSites([`${P}/good`]);
    assert.equal(svc.handleMessage(`${P}/rogue`, reading), null);
    assert.equal(svc.handleMessage(`${P}/rogue/status`, 'online'), null);
    assert.equal(svc.handleMessage(`${P}/rogue/calibration/ack`, JSON.stringify({ key: 'WIRE', result: 'ok' })), null);
    assert.equal(svc.handleMessage(`${P}/good`, reading), 'telemetry');
    await flush();
    assert.deepEqual(emits.map((e) => e[0]), [`ground:${P}/good`]);
    assert.deepEqual(saved.map((d) => d.siteTopic), [`${P}/good`]);
    assert.deepEqual(svc.knownSites().map((s) => s.siteTopic), [`${P}/good`]);
    assert.equal(svc.droppedUnregistered, 4);
    svc.setRegisteredSites([]);
    assert.deepEqual(svc.knownSites(), [], 'a deregistered site leaves the cache too');
  });

  test('syncGroundSiteRegistry loads only enabled sites', async () => {
    const { svc } = service({ GROUND_REQUIRE_REGISTERED_SITES: 'true' });
    const owner = new mongoose.Types.ObjectId();
    await seed(groundSites, { siteTopic: `${P}/sync-on`, siteId: 'sync-on', owner, enabled: true });
    await seed(groundSites, { siteTopic: `${P}/sync-off`, siteId: 'sync-off', owner, enabled: false });
    await syncGroundSiteRegistry(svc);
    assert.equal(svc.isRegistered(`${P}/sync-on`), true);
    assert.equal(svc.isRegistered(`${P}/sync-off`), false);
  });

  test('eviction fix: a flood of unknown sites never evicts a registered site or resets its historian throttle', async () => {
    const { svc, saved, tick } = service();
    svc.setRegisteredSites([`${P}/registered`]);
    svc.handleMessage(`${P}/registered`, JSON.stringify({ water_level_bgl_m: 10, level_status: 'OK' }));
    for (let i = 0; i < MAX_UNREGISTERED_SITES + 100; i++) { tick(1); svc.handleMessage(`${P}/noise-${i}`, JSON.stringify({ water_level_bgl_m: 1 })); }
    await flush();
    const before = saved.filter((d) => d.siteTopic === `${P}/registered`).length;
    tick(1_000);
    svc.handleMessage(`${P}/registered`, JSON.stringify({ water_level_bgl_m: 10.01, level_status: 'OK' }));
    await flush();
    assert.equal(saved.filter((d) => d.siteTopic === `${P}/registered`).length, before, 'still throttled (not a "first" reading again)');
    assert.ok(svc.snapshot(`${P}/registered`).telemetry, 'live state kept');
    const unregistered = svc.knownSites().filter((s) => s.siteTopic !== `${P}/registered`);
    assert.equal(unregistered.length, MAX_UNREGISTERED_SITES, 'unknown sites stay bounded');
  });
});

// ─── M2 / M1: refresh sessions ───────────────────────────────────────────────

describe('M1 / M2 — refresh-token cookie, families and reuse detection', () => {
  const savedGrace = process.env.REFRESH_REUSE_GRACE_MS;
  before(() => { process.env.REFRESH_REUSE_GRACE_MS = '0'; });
  after(() => { if (savedGrace === undefined) delete process.env.REFRESH_REUSE_GRACE_MS; else process.env.REFRESH_REUSE_GRACE_MS = savedGrace; });
  beforeEach(() => { logs.docs.length = 0; });

  async function signedIn(families = 1) {
    const user: any = await mkUser('operator');
    Object.assign(user, { save: async () => user, toObject: () => ({ ...user }) });
    const raws = Array.from({ length: families }, () => signRefreshToken(String(user._id)));
    user.refreshTokens = raws.map((raw) => ({ token: hashRefreshToken(raw), expiresAt: new Date(Date.now() + 86_400_000), familyId: crypto.randomUUID(), createdAt: new Date() }));
    return { user, raws };
  }
  const withCookie = (raw: string) => ({ Cookie: `other=1; ${REFRESH_COOKIE}=${encodeURIComponent(raw)}` });

  test('cookie attributes: HttpOnly, Path=/api/auth, SameSite=Lax by default; None forces Secure; Secure in production', () => {
    const dev = refreshCookieHeader('abc', 60_000, {});
    assert.match(dev, /^spaceiot_rt=abc; Path=\/api\/auth; Max-Age=60; HttpOnly; SameSite=Lax$/);
    assert.match(refreshCookieHeader('abc', 60_000, { NODE_ENV: 'production' }), /; Secure$/);
    assert.match(refreshCookieHeader('abc', 60_000, { REFRESH_COOKIE_SAMESITE: 'none' }), /SameSite=None; Secure$/);
    assert.deepEqual(refreshCookieOptions({ REFRESH_COOKIE_SAMESITE: 'strict', COOKIE_SECURE: 'false' }), { sameSite: 'strict', secure: false });
    assert.match(refreshCookieHeader('', 0, {}), /Max-Age=0; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970/);
  });

  test('refresh by cookie: rotated in place (same family), new httpOnly cookie, nothing in the body', async () => {
    const { user, raws: [raw] } = await signedIn();
    const family = user.refreshTokens[0].familyId;
    const r = await call('POST', '/api/auth/refresh', undefined, {}, withCookie(raw));
    assert.equal(r.status, 200);
    assert.equal(r.json.refreshToken, undefined);
    assert.ok(r.json.token);
    assert.match(r.cookie!, /HttpOnly/);
    assert.match(r.cookie!, /Path=\/api\/auth/);
    const next = cookieValue(r.cookie)!;
    assert.equal(verifyRefreshToken(next).userId, String(user._id));
    assert.equal(user.refreshTokens.length, 1);
    assert.equal(user.refreshTokens[0].token, hashRefreshToken(next));
    assert.equal(user.refreshTokens[0].familyId, family, 'rotation keeps the family');
    assert.deepEqual(user.usedRefreshTokens.map((u: any) => u.token), [hashRefreshToken(raw)]);
  });

  test('replaying a rotated token revokes the WHOLE family (even its newest token) and logs a security event', async () => {
    const { user, raws: [stolen, otherDevice] } = await signedIn(2);
    const first = await call('POST', '/api/auth/refresh', undefined, {}, withCookie(stolen));
    const legit = cookieValue(first.cookie)!;
    const replay = await call('POST', '/api/auth/refresh', undefined, {}, withCookie(stolen));
    assert.equal(replay.status, 401);
    assert.equal(replay.json.code, 'REFRESH_REUSE_DETECTED');
    assert.match(replay.cookie!, /Max-Age=0/, 'cookie cleared');
    assert.equal((await call('POST', '/api/auth/refresh', undefined, {}, withCookie(legit))).status, 401, 'the newest token of that family is dead too');
    assert.equal((await call('POST', '/api/auth/refresh', undefined, {}, withCookie(otherDevice))).status, 200, 'other sessions (families) are untouched');
    await flush();
    const event = logs.docs.find((l) => l.action === 'REFRESH_TOKEN_REUSE');
    assert.ok(event, 'security ActivityLog entry');
    assert.equal(String(event.user), String(user._id));
    assert.equal(event.details.familyRevoked, true);
    assert.ok(!JSON.stringify(event).includes(stolen) && !JSON.stringify(event).includes(legit), 'tokens never logged');
  });

  test('atomic rotation: two concurrent refreshes with the same token: exactly one succeeds', async () => {
    const { user, raws: [raw] } = await signedIn();
    const results = await Promise.all([
      rotateRefreshToken(user._id, raw, signRefreshToken(String(user._id)), new Date(), { REFRESH_REUSE_GRACE_MS: '10000' }),
      rotateRefreshToken(user._id, raw, signRefreshToken(String(user._id)), new Date(), { REFRESH_REUSE_GRACE_MS: '10000' }),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    const loser = results.find((r) => !r.ok) as any;
    assert.equal(loser.reason, 'superseded', 'inside the grace window: a parallel tab, not theft');
    assert.equal(user.refreshTokens.length, 1, 'the family survives');
  });

  test('legacy body token still refreshes once (migration) and moves to the cookie; logout by cookie revokes the family', async () => {
    const { user, raws: [raw] } = await signedIn();
    const r = await call('POST', '/api/auth/refresh', undefined, { refreshToken: raw });
    assert.equal(r.status, 200);
    const cookie = cookieValue(r.cookie)!;
    const out = await call('POST', '/api/auth/logout', undefined, {}, withCookie(cookie));
    assert.equal(out.status, 200);
    assert.equal(out.json.revoked, true);
    assert.match(out.cookie!, /Max-Age=0/);
    assert.equal(user.refreshTokens.length, 0);
    assert.equal((await call('POST', '/api/auth/refresh', undefined, {}, withCookie(cookie))).status, 401);
  });

  test('frontend never stores the refresh token and sends credentials on refresh / logout', () => {
    const apiFetch = readRepo('frontend/src/lib/apiFetch.ts');
    assert.match(apiFetch, /credentials: 'include'/);
    assert.doesNotMatch(apiFetch, /setItem\(KEYS\.refreshToken/);
    const slice = readRepo('frontend/src/store/slices/authSlice.ts');
    assert.doesNotMatch(slice, /data\.refreshToken/);
  });
});

// ─── H5: optional Redis ──────────────────────────────────────────────────────

describe('H5 — optional Redis', () => {
  test('no REDIS_URL: initRedis returns null with an info log; rate limits count in memory', async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      assert.equal(await initRedis({}), null);
    } finally { console.log = log; }
    assert.ok(lines.some((l) => /REDIS_URL not set/.test(l)));
    const store = new RateLimitStore('rl:test:', () => null);
    store.init({ windowMs: 60_000 } as any);
    assert.equal((await store.increment('k')).totalHits, 1);
    assert.equal((await store.increment('k')).totalHits, 2);
    await store.decrement('k');
    assert.equal((await store.get('k'))?.totalHits, 1);
    await store.resetKey('k');
    assert.equal((await store.increment('k')).totalHits, 1);
  });

  function fakeLockBackend(clock: { now: number }) {
    const keys = new Map<string, { value: string; until: number }>();
    const live = (k: string) => { const e = keys.get(k); return e && e.until > clock.now ? e : undefined; };
    const backend: LockBackend = {
      setNx: async (k, v, ttl) => { if (live(k)) return false; keys.set(k, { value: v, until: clock.now + ttl }); return true; },
      renew: async (k, v, ttl) => { const e = live(k); if (!e || e.value !== v) return false; e.until = clock.now + ttl; return true; },
      release: async (k, v) => { if (live(k)?.value === v) keys.delete(k); },
    };
    return backend;
  }

  test('leader lock: one holder (SET NX PX), renewals keep it, release / expiry hands over', async () => {
    const clock = { now: 0 };
    const backend = fakeLockBackend(clock);
    const a = new LeaderLock('sweeps', 60_000, () => backend);
    const b = new LeaderLock('sweeps', 60_000, () => backend);
    assert.equal(await a.check(), true);
    assert.equal(await b.check(), false);
    clock.now += 50_000;
    assert.equal(await a.check(), true, 'renewed');
    clock.now += 50_000;
    assert.equal(await b.check(), false, 'renewal extended the TTL');
    await a.release();
    assert.equal(await b.check(), true, 'handed over after release');
    clock.now += 61_000;   // b stopped renewing (crashed)
    assert.equal(await a.check(), true, 'taken over after expiry');
  });

  test('leader lock without Redis: every process leads; a Redis error keeps the current state', async () => {
    const solo = new LeaderLock('sweeps', 60_000, () => null);
    assert.equal(await solo.check(), true);
    assert.equal(solo.isHeld, true);
    const broken: LockBackend = { setNx: async () => { throw new Error('down'); }, renew: async () => { throw new Error('down'); }, release: async () => undefined };
    const follower = new LeaderLock('sweeps', 60_000, () => broken);
    assert.equal(await follower.check(), false, 'a non-holder waits');
  });

  test('pairing codes: memory without Redis; Redis SET NX PX with a TTL when connected', async () => {
    setRedisClientForTests(null);
    const code = await issuePairCode('user-1');
    assert.equal(pairCodes.get(code)?.userId, 'user-1');
    assert.equal((await lookupPairCode(code.toLowerCase()))?.userId, 'user-1');
    await consumePairCode(code);
    assert.equal(await lookupPairCode(code), null);

    const kv = new Map<string, string>();
    const calls: any[] = [];
    const fake: any = {
      set: async (k: string, v: string, opts: any) => { calls.push(['set', k, opts]); if (opts?.NX && kv.has(k)) return null; kv.set(k, v); return 'OK'; },
      get: async (k: string) => kv.get(k) ?? null,
      del: async (k: string) => { kv.delete(k); return 1; },
    };
    setRedisClientForTests(fake);
    try {
      const rc = await issuePairCode('user-2');
      assert.equal(pairCodes.has(rc), false, 'not kept in process memory');
      assert.deepEqual(calls[0], ['set', `spaceiot:pair:${rc}`, { NX: true, PX: 600_000 }]);
      assert.equal((await lookupPairCode(rc))?.userId, 'user-2');
      await consumePairCode(rc);
      assert.equal(kv.size, 0);
      assert.equal(await lookupPairCode(rc), null);
    } finally {
      setRedisClientForTests(null);
    }
  });

  test('packages and wiring: redis, rate-limit-redis and @socket.io/redis-adapter; closed on shutdown', () => {
    const pkg = JSON.parse(readRepo('backend/package.json'));
    for (const dep of ['redis', 'rate-limit-redis', '@socket.io/redis-adapter']) assert.ok(pkg.dependencies[dep], dep);
    const srv = readRepo('backend/src/server.ts');
    assert.match(srv, /io\.adapter\(createAdapter\(pub, sub\)\)/);
    assert.match(srv, /await closeRedis\(\)/);
    assert.match(srv, /if \(!sweepLeader\.isHeld\) return;/);
    assert.match(readRepo('backend/src/middleware/rateLimiter.ts'), /new RateLimitStore\(/);
  });
});

// ─── M9: retention ───────────────────────────────────────────────────────────

describe('M9 — TTL retention', () => {
  test('defaults: ActivityLog 365, ControllerCommand 180, Alarm 365, GroundTelemetry 0 (permanent); invalid → default', () => {
    assert.equal(retentionDays(RETENTION.activityLog, {}), 365);
    assert.equal(retentionDays(RETENTION.controllerCommand, {}), 180);
    assert.equal(retentionDays(RETENTION.alarm, {}), 365);
    assert.equal(retentionDays(RETENTION.groundTelemetry, {}), 0);
    assert.equal(ttlSeconds(RETENTION.groundTelemetry, {}), null);
    assert.equal(ttlSeconds(RETENTION.activityLog, { ACTIVITY_LOG_RETENTION_DAYS: '30' }), 30 * 86_400);
    assert.equal(ttlSeconds(RETENTION.alarm, { ALARM_RETENTION_DAYS: '0' }), null);
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const bad of ['-1', 'abc', '1.5', '4000']) assert.equal(retentionDays(RETENTION.controllerCommand, { CONTROLLER_COMMAND_RETENTION_DAYS: bad }), 180, bad);
    } finally { console.warn = warn; }
  });

  test('the models declare the TTL indexes (open alarms never expire; the historian is permanent)', () => {
    const ttl = (model: any, name: string) => model.schema.indexes().find(([, o]: any) => o?.name === name);
    const a = ttl(ActivityLog, 'activityLog_timestamp_ttl');
    assert.deepEqual(a?.[0], { timestamp: 1 });
    assert.equal(a?.[1].expireAfterSeconds, 365 * 86_400);
    assert.equal(ttl(ControllerCommand, 'controllerCommand_createdAt_ttl')?.[1].expireAfterSeconds, 180 * 86_400);
    const alarm = ttl(Alarm, 'alarm_closedAt_ttl');
    assert.deepEqual(alarm?.[0], { closedAt: 1 }, 'counted from closedAt (null while open)');
    assert.equal(ttl(GroundTelemetry, 'groundTelemetry_timestamp_ttl'), undefined, 'no TTL by default');
    const schema = new mongoose.Schema({ timestamp: Date });
    assert.equal(declareTtlIndex(schema, RETENTION.groundTelemetry, { GROUND_TELEMETRY_RETENTION_DAYS: '730' }), 730 * 86_400);
    assert.equal(schema.indexes()[0][1].expireAfterSeconds, 730 * 86_400);
  });

  test('syncTtlIndex: collMod on a changed value; unchanged / missing / disabled / conflict reported', async () => {
    const quiet = { log: console.log, warn: console.warn };
    console.log = () => {}; console.warn = () => {};
    try {
      const cmds: any[] = [];
      const db = { command: async (c: any) => { cmds.push(c); return {}; } };
      const col = (indexes: any[]) => ({ collectionName: 'activitylogs', indexes: async () => indexes });
      const spec = RETENTION.activityLog;
      assert.equal(await syncTtlIndex(col([{ name: spec.indexName, expireAfterSeconds: 365 * 86_400 }]), db, spec, {}), 'unchanged');
      assert.equal(await syncTtlIndex(col([{ name: spec.indexName, expireAfterSeconds: 365 * 86_400 }]), db, spec, { ACTIVITY_LOG_RETENTION_DAYS: '90' }), 'updated');
      assert.deepEqual(cmds[0], { collMod: 'activitylogs', index: { name: spec.indexName, expireAfterSeconds: 90 * 86_400 } });
      assert.equal(await syncTtlIndex(col([]), db, spec, {}), 'missing');
      assert.equal(await syncTtlIndex(col([{ name: spec.indexName, expireAfterSeconds: 1 }]), db, spec, { ACTIVITY_LOG_RETENTION_DAYS: '0' }), 'disabled_index_present');
      assert.equal(await syncTtlIndex(col([]), db, RETENTION.groundTelemetry, {}), 'disabled');
      assert.equal(await syncTtlIndex(col([{ name: 'timestamp_1', key: { timestamp: 1 } }]), db, RETENTION.groundTelemetry, { GROUND_TELEMETRY_RETENTION_DAYS: '365' }), 'conflict');
      assert.equal(cmds.length, 1, 'never drops or rebuilds anything');
    } finally { Object.assign(console, quiet); }
  });
});

// ─── H3: broker provisioning ─────────────────────────────────────────────────

describe('H3 — broker credential provisioning', () => {
  const id = 'c4g-0123456789abcdef';

  test('controller ACL: own state / ack publish, own cmd subscribe, deny everything else', () => {
    assert.deepEqual(controllerAclRules(id), [
      { topic: `controllers/${id}/state`, action: 'publish', permission: 'allow' },
      { topic: `controllers/${id}/ack`, action: 'publish', permission: 'allow' },
      { topic: `controllers/${id}/cmd`, action: 'subscribe', permission: 'allow' },
      { topic: '#', action: 'all', permission: 'deny' },
    ]);
    assert.throws(() => controllerAclRules('c4g-+/#'));
  });

  test('manual (default): no network, lists the steps, never includes the password', async () => {
    const p = createBrokerProvisioner({});
    assert.ok(p instanceof ManualProvisioner);
    const r = await p.provision({ username: id, password: 'S3cret-pass', rules: controllerAclRules(id) });
    assert.equal(r.applied, false);
    assert.ok(r.manualSteps!.some((s) => s.includes(`controllers/${id}/cmd`)));
    assert.ok(!JSON.stringify(r).includes('S3cret-pass'));
    await assert.rejects(p.provision({ username: 'bad user', password: 'x', rules: [] }));
  });

  test('emqx: user + ACL through the EMQX 5 REST API (409 → update), revoke deletes both; https only', async () => {
    const calls: Array<[string, string, any]> = [];
    const fetcher = async (url: string, init: any) => {
      calls.push([init.method, url, init.body ? JSON.parse(init.body) : undefined]);
      const status = init.method === 'POST' && url.endsWith('/users') ? 409 : 200;
      return { ok: status < 300, status, text: async () => '' };
    };
    const quiet = console.warn; console.warn = () => {};
    let p;
    try {
      p = createBrokerProvisioner({ BROKER_PROVISIONER: 'emqx', EMQX_API_URL: 'https://emqx.example.com:18083/', EMQX_API_KEY: 'k', EMQX_API_SECRET: 's' }, fetcher);
      assert.ok(createBrokerProvisioner({ BROKER_PROVISIONER: 'emqx' }) instanceof ManualProvisioner, 'incomplete config falls back to manual');
    } finally { console.warn = quiet; }
    assert.ok(p instanceof EmqxProvisioner);
    assert.equal((await p.provision({ username: id, password: 'pw', rules: controllerAclRules(id) })).applied, true);
    assert.deepEqual(calls.map(([m, u]) => `${m} ${u.replace('https://emqx.example.com:18083', '')}`), [
      'POST /api/v5/authentication/password_based:built_in_database/users',
      `PUT /api/v5/authentication/password_based:built_in_database/users/${id}`,
      'POST /api/v5/authorization/sources/built_in_database/rules/users',
      `PUT /api/v5/authorization/sources/built_in_database/rules/users/${id}`,
    ]);
    calls.length = 0;
    await p.revoke(id);
    assert.deepEqual(calls.map(([m]) => m), ['DELETE', 'DELETE']);
    assert.throws(() => new EmqxProvisioner({ apiUrl: 'http://emqx.example.com', apiKey: 'k', apiSecret: 's' }), /https/);
  });
});

// ─── Env templates ───────────────────────────────────────────────────────────

describe('Batch 3 — environment templates', () => {
  const vars = [
    'GROUND_REQUIRE_REGISTERED_SITES', 'REFRESH_COOKIE_SAMESITE', 'COOKIE_SECURE', 'REFRESH_REUSE_GRACE_MS', 'REDIS_URL',
    'ACTIVITY_LOG_RETENTION_DAYS', 'CONTROLLER_COMMAND_RETENTION_DAYS', 'ALARM_RETENTION_DAYS', 'GROUND_TELEMETRY_RETENTION_DAYS',
    'BROKER_PROVISIONER', 'EMQX_API_URL',
  ];
  test('every new variable is documented in both backend templates and the retention doc', () => {
    for (const file of ['backend/.env.example', 'backend/.env.production.example']) {
      const text = readRepo(file);
      for (const v of vars) assert.match(text, new RegExp(`^#? ?${v}=`, 'm'), `${file}: ${v}`);
    }
    assert.match(readRepo('backend/.env.production.example'), /^GROUND_REQUIRE_REGISTERED_SITES=true$/m);
    const doc = readRepo('docs/device-data-retention.md');
    for (const v of vars.filter((x) => x.endsWith('_RETENTION_DAYS'))) assert.ok(doc.includes(v), v);
    assert.match(readRepo('docs/ground-monitoring-broker-migration.md'), /Per-device HiveMQ credentials and ACLs/);
    assert.match(readRepo('docs/controllers-4g.md'), /BrokerCredentialProvisioner/);
  });
});
