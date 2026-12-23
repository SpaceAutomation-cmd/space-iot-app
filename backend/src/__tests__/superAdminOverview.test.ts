/**
 * Super Admin Overview (GET /api/admin/super-overview) and login audit enrichment:
 *   - 200 with accounts / recentLogins / mongoStorage / controllers / scadaAlerts for super_admin;
 *     403 for admin, engineer, operator and viewer; 401 without a token;
 *   - utils/requestMeta.ts: client IP (x-forwarded-for first entry, ::ffff: stripped), User-Agent
 *     summary and proxy geo headers, with no network access;
 *   - storage math with normal and missing dbStats; per-collection failures are skipped;
 *   - a password login stamps lastLogin* on the user and ip / location / userAgent / method on the
 *     LOGIN_SUCCESS entry; toJSON never exposes the sign-in metadata.
 * In-memory models; no database.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import authRoutes from '../routes/authRoutes';
import adminRoutes from '../routes/adminRoutes';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { NetworkDevice } from '../models/NetworkDevice';
import { Device } from '../models/Device';
import { GroundSite } from '../models/GroundSite';
import { Alarm } from '../models/Alarm';
import { SystemConfig } from '../models/SystemConfig';
import { signAccessToken } from '../utils/tokens';
import { cleanIp, clientIpOf, locationOf, requestMeta, summarizeUserAgent } from '../utils/requestMeta';
import {
  buildSuperAdminOverview, normalizeSeverity, severityCounts, sortAlerts, storageLimitMb, storageSummary,
  type OverviewAlert, type OverviewDb,
} from '../services/superAdminOverviewService';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const logs = memoryCollection();
const netDevices = memoryCollection();
const devices = memoryCollection();
const sites = memoryCollection();
const alarms = memoryCollection();
const sysConfigs = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';

const withDocMethods = (doc: any) => Object.assign(doc, { save: async () => doc, toObject: () => ({ ...doc }) });
const mkUser = async (role: string, extra: Record<string, unknown> = {}) => withDocMethods(await seed(users, {
  name: `${role} user`, email: `${role}-${crypto.randomBytes(3).toString('hex')}@example.com`, role, isActive: true,
  authProvider: 'google', permissions: ['dashboard'], subpagePermissions: [], refreshTokens: [], ...extra,
}));

async function call(method: string, p: string, user?: any, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (user) h.Authorization = `Bearer ${signAccessToken(String(user._id))}`;
  const res = await fetch(`${base}${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, json, headers: res.headers };
}

/** A fake driver Db: dbStats, listCollections, $collStats (one collection fails) and scada_alarms. */
function fakeDb(opts: { dbStatsFails?: boolean; withScada?: boolean } = {}): OverviewDb {
  const sizes: Record<string, { count: number; size: number; storageSize: number; totalIndexSize: number } | 'fail'> = {
    users: { count: 40, size: 80_000, storageSize: 40_000, totalIndexSize: 20_000 },
    activitylogs: { count: 9000, size: 9 * 1024 * 1024, storageSize: 3 * 1024 * 1024, totalIndexSize: 1024 * 1024 },
    groundtelemetries: { count: 50_000, size: 30 * 1024 * 1024, storageSize: 10 * 1024 * 1024, totalIndexSize: 2 * 1024 * 1024 },
    broken: 'fail',
    ...(opts.withScada ? { scada_alarms: { count: 3, size: 3000, storageSize: 4096, totalIndexSize: 4096 } } : {}),
  };
  const scadaRows = [
    { severity: 'CRITICAL', message: 'Sump level HIHI', alias: 'VIDC.Sump.Level', state: 'ACTIVE_UNACK', raisedAt: new Date('2026-12-23T04:00:00Z') },
    { severity: 'MEDIUM', message: 'PF low', alias: 'VIDC.HT.PowerFactor', state: 'ACTIVE_ACK', raisedAt: new Date('2026-12-23T03:00:00Z') },
  ];
  const cursor = (rows: any[]) => ({ sort() { return this; }, limit() { return this; }, toArray: async () => rows });
  return {
    async command(cmd) {
      if ('dbStats' in cmd) {
        if (opts.dbStatsFails) throw new Error('not authorized on admin to execute command');
        return { db: 'iot-space', collections: Object.keys(sizes).length, objects: 59_043, dataSize: 39 * 1024 * 1024, storageSize: 13 * 1024 * 1024, indexSize: 3 * 1024 * 1024 };
      }
      throw new Error('collStats refused');
    },
    listCollections(filter = {}) {
      const names = Object.keys(sizes).concat(['system.views']);
      return { toArray: async () => names.filter((n) => !filter.name || n === filter.name).map((name) => ({ name, type: 'collection' })) };
    },
    collection(name) {
      return {
        aggregate() {
          return { toArray: async () => { const s = sizes[name]; if (!s || s === 'fail') throw new Error('$collStats refused'); return [{ storageStats: s }]; } };
        },
        find(filter: any) {
          return cursor(name === 'scada_alarms' ? scadaRows.filter((r) => filter.state.$in.includes(r.state)) : []);
        },
      };
    },
  };
}

const ground = {
  snapshot(topic: string) {
    if (topic.endsWith('/GW-ONLINE')) return { status: 'online' as const, telemetry: { level_status: 'OK', temperature_status: 'ok' }, lastSeenAt: '2026-12-23T04:59:00.000Z', telemetryAt: '2026-12-23T04:59:00.000Z' };
    if (topic.endsWith('/GW-FAULT')) return { status: 'online' as const, telemetry: { level_status: 'OPEN_CIRCUIT', temperature_status: 'ok' }, lastSeenAt: '2026-12-23T04:58:00.000Z', telemetryAt: '2026-12-23T04:58:00.000Z' };
    return { status: 'offline' as const, telemetry: null, lastSeenAt: '2026-12-22T10:00:00.000Z', telemetryAt: null };
  },
};

let superAdmin: any;
const others: Record<string, any> = {};

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => { if (process.env.DEBUG_SAO && k === 'error') savedConsole.error(...a); };
  restores.push(
    installStubs(User, users), installStubs(ActivityLog, logs), installStubs(NetworkDevice, netDevices), installStubs(Device, devices),
    installStubs(GroundSite, sites), installStubs(Alarm, alarms), installStubs(SystemConfig, sysConfigs),
  );
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  superAdmin = await mkUser('super_admin', { createdAt: new Date('2026-01-01T00:00:00Z') });
  for (const role of ['admin', 'engineer', 'operator', 'viewer']) others[role] = await mkUser(role);
  await mkUser('operator', { isActive: false });

  // 4G controllers: one online, two disconnected; one plain network device (not a controller).
  await seed(netDevices, { name: 'PH-ALPHA', status: 'online', protocol: 'gsm', controller: { controllerId: 'c4g-a', assetId: 'PH-ALPHA-01' }, lastSeen: new Date() });
  await seed(netDevices, { name: 'PH-BETA', status: 'offline', protocol: 'gsm', controller: { controllerId: 'c4g-b', assetId: 'PH-BETA-01' }, lastSeen: new Date('2026-12-22T09:00:00Z') });
  await seed(netDevices, { name: 'PH-GAMMA', status: 'error', protocol: 'gsm', controller: { controllerId: 'c4g-c' }, lastSeen: new Date('2026-12-21T09:00:00Z') });
  await seed(netDevices, { name: 'LoRa node', status: 'online', protocol: 'lorawan' });
  // Legacy IoT devices
  await seed(devices, { name: 'ESP-1', status: 'online' });
  await seed(devices, { name: 'ESP-2', status: 'offline' });
  // Groundwater sites: online OK, online with a level fault, offline; a disabled one is ignored.
  await seed(sites, { siteTopic: 'capuf/glt500t/GW-ONLINE', siteId: 'GW-ONLINE', displayName: 'Raipur Well 1', enabled: true });
  await seed(sites, { siteTopic: 'capuf/glt500t/GW-FAULT', siteId: 'GW-FAULT', enabled: true });
  await seed(sites, { siteTopic: 'capuf/glt500t/GW-DOWN', siteId: 'GW-DOWN', displayName: 'Durg Well', enabled: true });
  await seed(sites, { siteTopic: 'capuf/glt500t/GW-OFF', siteId: 'GW-OFF', enabled: false });
  // 4G controller alarms: two open, one closed.
  await seed(alarms, { severity: 'CRITICAL', message: 'Motor trip', sourceName: 'PH-ALPHA', status: 'ACTIVE_UNACK', raisedAt: new Date('2026-12-23T02:00:00Z') });
  await seed(alarms, { severity: 'WARNING', message: 'AI1 high', sourceName: 'PH-BETA', status: 'ACTIVE_ACK', raisedAt: new Date('2026-12-23T01:00:00Z') });
  await seed(alarms, { severity: 'HIGH', message: 'Old', sourceName: 'PH-BETA', status: 'CLOSED', raisedAt: new Date('2026-12-20T01:00:00Z') });
  // Sign-in audit entries
  await seed(logs, { user: superAdmin._id, userName: 'Super', userEmail: superAdmin.email, userRole: 'super_admin', action: 'LOGIN_SUCCESS', module: 'auth',
    details: { method: 'google', ip: '203.0.113.7', location: 'Raipur, IN', userAgent: 'Chrome 126 on Windows' }, timestamp: new Date('2026-12-23T03:30:00Z') });
  await seed(logs, { user: others.admin._id, userName: 'Admin', userEmail: others.admin.email, userRole: 'admin', action: 'LOGIN_FAILED', module: 'auth',
    details: { reason: 'bad_password' }, timestamp: new Date('2026-12-23T03:40:00Z') });
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
  console.log = savedConsole.log;
  console.warn = savedConsole.warn;
  console.error = savedConsole.error;
});

// ─── Access control ──────────────────────────────────────────────────────────

describe('GET /api/admin/super-overview access', () => {
  test('401 without a token', async () => {
    const r = await call('GET', '/api/admin/super-overview');
    assert.equal(r.status, 401);
  });

  for (const role of ['admin', 'engineer', 'operator', 'viewer']) {
    test(`403 for ${role}`, async () => {
      const r = await call('GET', '/api/admin/super-overview', others[role]);
      assert.equal(r.status, 403, `${role} must be refused`);
      assert.equal(r.json?.accounts, undefined);
    });
  }

  test('200 for super_admin with all five sections (live route, no-store)', async () => {
    const r = await call('GET', '/api/admin/super-overview', superAdmin);
    assert.equal(r.status, 200);
    for (const k of ['accounts', 'recentLogins', 'mongoStorage', 'controllers', 'scadaAlerts']) assert.ok(k in r.json, `missing ${k}`);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    // The test app has no MongoDB connection: storage degrades cleanly, nothing else breaks.
    assert.equal(r.json.mongoStorage.available, false);
    assert.equal(r.json.mongoStorage.percentUsed, null);
    assert.ok(r.json.warnings.some((w: string) => w.startsWith('mongoStorage')));
  });
});

// ─── Overview content ────────────────────────────────────────────────────────

describe('buildSuperAdminOverview', () => {
  test('accounts, recent logins, controllers and alerts', async () => {
    const o = await buildSuperAdminOverview({ db: fakeDb({ withScada: true }), ground, env: {}, now: () => new Date('2026-12-23T05:00:00Z') });
    assert.equal(o.generatedAt, '2026-12-23T05:00:00.000Z');

    assert.equal(o.accounts.total, 6);
    assert.equal(o.accounts.active, 5);
    assert.equal(o.accounts.inactive, 1);
    assert.equal(o.accounts.byRole.operator, 2);
    assert.equal(o.accounts.byRole.super_admin, 1);
    assert.ok(o.accounts.recentSignups.length <= 10);
    assert.ok(o.accounts.recentSignups.every((u: any) => !('password' in u) && !('refreshTokens' in u)));

    assert.equal(o.recentLogins.length, 1, 'only successful logins');
    assert.deepEqual(
      { ip: o.recentLogins[0].ip, location: o.recentLogins[0].location, userAgent: o.recentLogins[0].userAgent, method: o.recentLogins[0].method, role: o.recentLogins[0].role },
      { ip: '203.0.113.7', location: 'Raipur, IN', userAgent: 'Chrome 126 on Windows', method: 'google', role: 'super_admin' },
    );

    const c = o.controllers;
    assert.deepEqual({ t: c.fourG.total, on: c.fourG.online, off: c.fourG.offline }, { t: 3, on: 1, off: 2 });
    assert.deepEqual(c.fourG.disconnected.map((d: any) => d.deviceId).sort(), ['PH-BETA-01', 'c4g-c']);
    assert.deepEqual({ t: c.iot.total, on: c.iot.online, off: c.iot.offline }, { t: 2, on: 1, off: 1 });
    assert.deepEqual({ t: c.groundwater.total, on: c.groundwater.online, off: c.groundwater.offline }, { t: 3, on: 2, off: 1 });
    assert.deepEqual({ r: c.totalRegistered, on: c.totalOnline, off: c.totalDisconnected }, { r: 8, on: 4, off: 4 });

    const a = o.scadaAlerts;
    assert.equal(a.controllerAlarms.length, 2, 'CLOSED alarms are excluded');
    assert.equal(a.scadaEngineAlarms.length, 2);
    assert.deepEqual(a.groundwaterAlerts.map((g: OverviewAlert) => [g.name, g.status]).sort(), [['Durg Well', 'OFFLINE'], ['GW-FAULT', 'FAULT']]);
    assert.equal(a.all.length, 6);
    assert.equal(a.all[0].severity, 'CRITICAL');
    assert.deepEqual(a.summary, { totalActive: 6, critical: 2, high: 1, medium: 3, low: 0 });

    assert.equal(o.mongoStorage.available, true);
    assert.equal(o.mongoStorage.dbName, 'iot-space');
    assert.deepEqual(o.mongoStorage.topCollections.map((t) => t.name), ['groundtelemetries', 'activitylogs', 'users', 'scada_alarms'],
      'sorted by data + index size; the failing collection and system.* are skipped');
    assert.deepEqual(o.warnings, []);
  });

  test('scada_alarms missing → empty list; dbStats refused → storage unavailable, rest intact', async () => {
    const o = await buildSuperAdminOverview({ db: fakeDb({ dbStatsFails: true }), ground, env: { MONGODB_STORAGE_LIMIT_MB: '1024' } });
    assert.deepEqual(o.scadaAlerts.scadaEngineAlarms, []);
    assert.equal(o.mongoStorage.available, false);
    assert.equal(o.mongoStorage.limitMb, 1024);
    assert.equal(o.mongoStorage.percentUsed, null);
    assert.ok(o.mongoStorage.topCollections.length > 0, 'per-collection stats still listed');
    assert.ok(o.warnings.some((w) => w.includes('dbStats failed')));
    assert.equal(o.accounts.total, 6);
  });

  test('a failing section degrades to empty with a warning', async () => {
    const orig = (Alarm as any).find;
    (Alarm as any).find = () => { throw new Error('boom'); };
    try {
      const o = await buildSuperAdminOverview({ db: null, ground, env: {} });
      assert.deepEqual(o.scadaAlerts.controllerAlarms, []);
      assert.ok(o.warnings.some((w) => w.startsWith('scadaAlerts.controllers')));
      assert.equal(o.controllers.fourG.total, 3);
    } finally {
      (Alarm as any).find = orig;
    }
  });
});

// ─── Pure helpers ────────────────────────────────────────────────────────────

describe('storage math', () => {
  test('normal stats', () => {
    const MB = 1024 * 1024;
    const s = storageSummary({ db: 'x', collections: 12, objects: 100, dataSize: 300 * MB, storageSize: 120 * MB, indexSize: 84 * MB }, 512);
    assert.equal(s.totalUsedBytes, 384 * MB);
    assert.equal(s.totalOnDiskBytes, 204 * MB);
    assert.equal(s.percentUsed, 75);
    assert.equal(s.available, true);
  });

  test('missing / partial stats and limits', () => {
    const none = storageSummary(null, 512);
    assert.equal(none.available, false);
    assert.equal(none.percentUsed, null);
    assert.equal(none.totalUsedBytes, 0);
    const partial = storageSummary({ dataSize: NaN as unknown as number, indexSize: -5 }, 512);
    assert.equal(partial.totalUsedBytes, 0);
    assert.equal(partial.percentUsed, 0);
    assert.equal(storageSummary({ dataSize: 10_000 * 1024 * 1024 }, 1).percentUsed, 999.9, 'capped');
    assert.equal(storageLimitMb({}), 512);
    assert.equal(storageLimitMb({ MONGODB_STORAGE_LIMIT_MB: '2048' }), 2048);
    assert.equal(storageLimitMb({ MONGODB_STORAGE_LIMIT_MB: 'lots' }), 512);
    assert.equal(storageLimitMb({ MONGODB_STORAGE_LIMIT_MB: '-1' }), 512);
  });

  test('severity normalisation, counts and ordering', () => {
    assert.equal(normalizeSeverity('critical'), 'CRITICAL');
    assert.equal(normalizeSeverity('WARNING'), 'MEDIUM');
    assert.equal(normalizeSeverity('INFO'), 'LOW');
    assert.equal(normalizeSeverity(undefined), 'LOW');
    const list: OverviewAlert[] = [
      { source: 'Groundwater', severity: 'LOW', name: 'a', message: '', status: 'FAULT', createdAt: '2026-12-23T05:00:00Z' },
      { source: '4G Controller', severity: 'CRITICAL', name: 'b', message: '', status: 'ACTIVE_UNACK', createdAt: '2026-12-22T05:00:00Z' },
      { source: 'SCADA Engine', severity: 'CRITICAL', name: 'c', message: '', status: 'ACTIVE_UNACK', createdAt: '2026-12-23T05:00:00Z' },
    ];
    assert.deepEqual(sortAlerts(list).map((x) => x.name), ['c', 'b', 'a']);
    assert.deepEqual(severityCounts(list), { totalActive: 3, critical: 2, high: 0, medium: 0, low: 1 });
  });
});

describe('utils/requestMeta (no external calls)', () => {
  const req = (headers: Record<string, string>, ip?: string) => ({ headers, ip, socket: { remoteAddress: '::ffff:10.0.0.9' } }) as any;

  test('client IP: x-forwarded-for first entry, ::ffff: stripped, ports removed, junk refused', () => {
    assert.equal(clientIpOf(req({ 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }, '10.0.0.1')), '203.0.113.5');
    assert.equal(clientIpOf(req({}, '::ffff:198.51.100.4')), '198.51.100.4');
    assert.equal(clientIpOf(req({})), '10.0.0.9');
    assert.equal(clientIpOf(req({ 'x-forwarded-for': '<script>' }, '192.0.2.1')), '192.0.2.1');
    assert.equal(cleanIp('203.0.113.5:51234'), '203.0.113.5');
    assert.equal(cleanIp('[2001:db8::1]:443'), '2001:db8::1');
    assert.equal(cleanIp('2001:db8::1'), '2001:db8::1');
    assert.equal(cleanIp(''), null);
  });

  test('User-Agent summary', () => {
    assert.equal(summarizeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'), 'Chrome 126 on Windows');
    assert.equal(summarizeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.2592.68'), 'Edge 126 on Windows');
    assert.equal(summarizeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'), 'Safari 17 on iOS');
    assert.equal(summarizeUserAgent('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36'), 'Chrome 125 on Android');
    assert.equal(summarizeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:127.0) Gecko/20100101 Firefox/127.0'), 'Firefox 127 on macOS');
    assert.equal(summarizeUserAgent('curl/8.4.0'), 'curl 8.4.0');
    assert.equal(summarizeUserAgent(undefined), null);
  });

  test('location from Vercel / Cloudflare geo headers, else null', () => {
    assert.equal(locationOf(req({ 'x-vercel-ip-city': 'Raipur', 'x-vercel-ip-country': 'IN' })), 'Raipur, IN');
    assert.equal(locationOf(req({ 'x-vercel-ip-city': 'S%C3%A3o%20Paulo', 'x-vercel-ip-country': 'BR' })), 'São Paulo, BR');
    assert.equal(locationOf(req({ 'x-vercel-ip-country-region': 'CT', 'x-vercel-ip-country': 'IN' })), 'CT, IN');
    assert.equal(locationOf(req({ 'cf-ipcity': 'Bhilai', 'cf-ipcountry': 'IN' })), 'Bhilai, IN');
    assert.equal(locationOf(req({ 'cf-ipcountry': 'XX' })), null);
    assert.equal(locationOf(req({ 'x-vercel-ip-city': '<img src=x>', 'x-vercel-ip-country': 'IN' })), 'img srcx, IN');
    assert.equal(locationOf(req({})), null);
    const m = requestMeta(req({ 'user-agent': 'x'.repeat(1000) }, '192.0.2.8'));
    assert.equal(m.userAgentRaw!.length, 300);
    assert.equal(m.ip, '192.0.2.8');
    assert.equal(m.location, null);
  });
});

// ─── Login enrichment ────────────────────────────────────────────────────────

describe('login stamps sign-in metadata', () => {
  test('password login → lastLogin* on the user and ip / location / userAgent / method in LOGIN_SUCCESS', async () => {
    const local = await mkUser('operator', { authProvider: 'local', isEmailVerified: true, email: 'local-sao@example.com', loginAttempts: 0 });
    local.comparePassword = async (p: string) => p === 'Correct-Horse-9';
    local.isLocked = () => false;
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const r = await call('POST', '/api/auth/login', undefined, { email: local.email, password: 'Correct-Horse-9' }, {
      'User-Agent': ua, 'X-Forwarded-For': '203.0.113.50', 'X-Vercel-IP-City': 'Raipur', 'X-Vercel-IP-Country': 'IN',
    });
    assert.equal(r.status, 200);
    assert.ok(local.lastLoginAt instanceof Date);
    assert.equal(local.lastLoginIp, '203.0.113.50');
    assert.equal(local.lastLoginLocation, 'Raipur, IN');
    assert.equal(local.lastLoginUserAgent, ua);
    const entry = logs.docs.filter((l) => l.action === 'LOGIN_SUCCESS').find((l) => String(l.user) === String(local._id));
    assert.ok(entry);
    assert.deepEqual(
      { ip: entry.details.ip, location: entry.details.location, userAgent: entry.details.userAgent, method: entry.details.method },
      { ip: '203.0.113.50', location: 'Raipur, IN', userAgent: 'Chrome 126 on Windows', method: 'password' },
    );
    assert.equal(r.json.user.lastLoginIp, undefined, 'login response never carries sign-in metadata');
  });

  test('User.toJSON hides lastLoginIp / Location / UserAgent but keeps lastLoginAt', () => {
    const u = new User({ name: 'x', email: 'tojson@example.com', role: 'operator', lastLoginAt: new Date(), lastLoginIp: '203.0.113.1', lastLoginLocation: 'Raipur, IN', lastLoginUserAgent: 'ua' });
    const json = u.toJSON();
    assert.ok(json.lastLoginAt);
    assert.equal(json.lastLoginIp, undefined);
    assert.equal(json.lastLoginLocation, undefined);
    assert.equal(json.lastLoginUserAgent, undefined);
  });
});
