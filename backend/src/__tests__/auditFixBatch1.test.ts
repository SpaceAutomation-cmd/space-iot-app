/**
 * Audit Fix Batch 1:
 *  - M3: per-user limiter on PUT /api/auth/password, POST /verify-2fa and /disable-2fa (failed
 *    attempts only, user id with IP fallback);
 *  - M4: one global per-user API budget mounted in server.ts (verified token → user, else IP;
 *    /api/auth and OPTIONS skipped), no longer only on the console dashboards router;
 *  - M5: GSM payload validation before anything is stored or broadcast;
 *  - M6: GSM bridge TLS-only, random client id, dead stub handlers gone;
 *  - M8: ground report summary by aggregation, projected + streamed rows (no full-document load);
 *  - L1: per-message MQTT logs gated by DEBUG_MQTT_LOGS; L2: EADDRINUSE fails closed;
 *  - M10/L6: backend/.env.example; H4: CI workflow, railway.json, frontend engines.
 * In-memory models; no database, broker or network beyond local HTTP servers.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { readFileSync, existsSync } from 'fs';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import authRoutes from '../routes/authRoutes';
import consoleDashboardRoutes from '../routes/consoleDashboardRoutes';
import { apiClientKey, createApiLimiter, createStrictUserAuthLimiter, strictUserAuthLimiter } from '../middleware/rateLimiter';
import { GSM_MAX_DATA_FIELDS, GSM_MAX_PAYLOAD_BYTES, parseGsmMessage } from '../services/gsmPayload';
import { gsmClientId, gsmMqttConfig } from '../services/gsmMqttService';
import { handleMqttListenError } from '../services/mqttListenError';
import {
  GROUND_ROW_PROJECTION, aggregateGroundSummary, buildGroundReport, downsample, streamDownsample, summarizeGround,
} from '../services/reports/groundReports';
import { GroundTelemetry } from '../models/GroundTelemetry';
import { TELEMETRY_NUMBER_FIELDS, TELEMETRY_TEXT_FIELDS } from '../services/groundMonitoringMqttService';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const REPO = path.resolve(__dirname, '..', '..', '..');
const readRepo = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8');
const savedConsole = { log: console.log, warn: console.warn, error: console.error };

before(() => { for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {}; });
after(() => { Object.assign(console, savedConsole); });

async function withServer(app: express.Express, fn: (base: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    await fn(`http://127.0.0.1:${(server.address() as any).port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

// ─── M3 ───────────────────────────────────────────────────────────────────────

describe('M3: per-user limiter on password change and 2FA', () => {
  test('PUT /password, POST /verify-2fa and /disable-2fa run strictUserAuthLimiter after auth', () => {
    const stack = (authRoutes as any).stack as any[];
    for (const [method, p] of [['put', '/password'], ['post', '/verify-2fa'], ['post', '/disable-2fa']] as const) {
      const layer = stack.find((l) => l.route?.path === p && l.route.methods[method]);
      assert.ok(layer, `${method.toUpperCase()} ${p} exists`);
      const handles = layer.route.stack.map((s: any) => s.handle);
      const names = layer.route.stack.map((s: any) => s.name);
      const limiterAt = handles.indexOf(strictUserAuthLimiter);
      assert.ok(limiterAt > 0, `${p}: strictUserAuthLimiter is mounted`);
      assert.equal(names[0], 'auth', `${p}: auth runs first, so the limiter can key by user`);
      assert.ok(limiterAt < handles.length - 1, `${p}: the limiter runs before the handler`);
    }
  });

  test('failed attempts are counted per user (IP fallback); successes never count', async () => {
    const limiter = createStrictUserAuthLimiter({ max: 3 });
    const app = express();
    app.use((req: any, _res, next) => {
      const uid = req.headers['x-user'];
      if (uid) req.user = { _id: uid };
      next();
    });
    app.post('/x', limiter, (req, res) => {
      res.status(req.headers['x-ok'] === '1' ? 200 : 401).json({});
    });
    await withServer(app, async (base) => {
      const call = (user: string | null, ok = false) => fetch(`${base}/x`, {
        method: 'POST',
        headers: { ...(user ? { 'x-user': user } : {}), ...(ok ? { 'x-ok': '1' } : {}) },
      });
      // Successes do not consume the budget.
      for (let i = 0; i < 5; i++) assert.equal((await call('alice', true)).status, 200);
      for (let i = 0; i < 3; i++) assert.equal((await call('alice')).status, 401);
      const blocked = await call('alice');
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).code, 'RATE_LIMITED');
      // Another user (same IP) is unaffected, and so is an anonymous caller (IP key).
      assert.equal((await call('bob')).status, 401);
      assert.equal((await call(null)).status, 401);
    });
  });
});

// ─── M4 ───────────────────────────────────────────────────────────────────────

describe('M4: global per-user API limiter', () => {
  const uidA = '507f1f77bcf86cd799439011';
  const uidB = '507f1f77bcf86cd799439012';

  test('apiClientKey: verified token → user id; forged / missing token → IP', () => {
    const req = (authorization?: string) => ({ headers: authorization ? { authorization } : {}, ip: '203.0.113.9' }) as any;
    assert.equal(apiClientKey(req(`Bearer ${signAccessToken(uidA)}`)), `user:${uidA}`);
    assert.match(apiClientKey(req('Bearer not-a-token')), /^ip:/);
    assert.match(apiClientKey(req()), /^ip:/);
    const forged = signAccessToken(uidA).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    assert.match(apiClientKey(req(`Bearer ${forged}`)), /^ip:/, 'a bad signature never borrows a user budget');
  });

  test('budget per user; /api/auth and OPTIONS are not counted', async () => {
    const app = express();
    app.use('/api', createApiLimiter({ max: 3 }));
    app.all('/api/auth/login', (_req, res) => { res.json({ ok: true }); });
    app.all('/api/things', (_req, res) => { res.json({ ok: true }); });
    await withServer(app, async (base) => {
      const get = (uid?: string, url = '/api/things', method = 'GET') => fetch(`${base}${url}`, {
        method, headers: uid ? { authorization: `Bearer ${signAccessToken(uid)}` } : {},
      });
      for (let i = 0; i < 3; i++) assert.equal((await get(uidA)).status, 200);
      const blocked = await get(uidA);
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).code, 'RATE_LIMITED');
      assert.equal((await get(uidB)).status, 200, 'another user on the same IP keeps their own budget');
      assert.equal((await get(undefined)).status, 200, 'anonymous: IP budget');
      for (let i = 0; i < 5; i++) assert.equal((await get(uidA, '/api/auth/login', 'POST')).status, 200, '/api/auth has its own limiters');
      assert.notEqual((await get(uidA, '/api/things', 'OPTIONS')).status, 429, 'CORS preflights are not counted');
    });
  });

  test('server.ts mounts apiLimiter once on /api before the routers; console routes no longer double-count', () => {
    const server = readRepo('backend/src/server.ts');
    const mount = server.indexOf("app.use('/api', apiLimiter);");
    assert.ok(mount > 0, 'global mount present');
    assert.ok(mount > server.indexOf('app.use(express.json());'), 'after body parsing / CORS');
    assert.ok(mount < server.indexOf("app.use('/api/auth', authRoutes);"), 'before the API routers');
    assert.ok(mount > server.indexOf("app.use('/api/controllers/bootstrap', bootstrapRoutes);"), 'device bootstrap keeps its own limiter');
    const consoleRoutes = readRepo('backend/src/routes/consoleDashboardRoutes.ts');
    assert.doesNotMatch(consoleRoutes, /router\.use\(apiLimiter\)/);
    assert.ok((consoleDashboardRoutes as any).stack.length > 0);
  });
});

// ─── M6 ───────────────────────────────────────────────────────────────────────

describe('M6: GSM MQTT bridge', () => {
  const creds = { GSM_MQTT_USERNAME: 'u', GSM_MQTT_PASSWORD: 'p' };

  test('plaintext mqtt:// and ws:// are refused; mqtts:// and wss:// are accepted with certificate checks', () => {
    for (const url of ['mqtt://broker.example.com:1883', 'ws://broker.example.com:8000/mqtt', 'tcp://broker.example.com', 'not a url']) {
      const cfg = gsmMqttConfig({ ...creds, GSM_MQTT_URL: url });
      assert.equal(cfg.ok, false, url);
    }
    for (const url of ['mqtts://broker.example.com:8883', 'wss://broker.example.com:8884/mqtt']) {
      const cfg = gsmMqttConfig({ ...creds, GSM_MQTT_URL: url });
      assert.ok(cfg.ok, url);
      if (cfg.ok) assert.equal(cfg.options.rejectUnauthorized, true);
    }
    assert.equal(gsmMqttConfig({ GSM_MQTT_URL: 'mqtts://b:8883' }).ok, false, 'credentials required');
  });

  test('client id is spaceiot-backend-gsm-<random>, different per process start', () => {
    const a = gsmClientId(undefined);
    const b = gsmClientId(undefined);
    assert.match(a, /^spaceiot-backend-gsm-[0-9a-f]{12}$/);
    assert.notEqual(a, b);
    const cfg = gsmMqttConfig({ ...creds, GSM_MQTT_URL: 'mqtts://b:8883' });
    assert.ok(cfg.ok && /^spaceiot-backend-gsm-[0-9a-f]{12}$/.test(String(cfg.options.clientId)));
    assert.match(gsmClientId('site-a/../#'), /^site-a-[0-9a-f]{12}$/, 'a configured prefix is sanitised');
  });

  test('dead TODO stub handlers are gone; per-message logs are DEBUG_MQTT_LOGS-gated', () => {
    const src = readRepo('backend/src/services/gsmMqttService.ts');
    assert.doesNotMatch(src, /handleGsmTelemetry|handleGsmOnlineStatus|handleGsmLocation|TODO/);
    assert.match(src, /if \(debugMqttLogs\(\)\) console\.log\("\[GSM MQTT\] Message received:"/);
    const server = readRepo('backend/src/server.ts');
    assert.doesNotMatch(server, /^\s*console\.log\(`MQTT message received/m);
    assert.doesNotMatch(server, /^\s*console\.log\(`MQTT Publish from/m);
    assert.match(server, /DEBUG_MQTT_LOGS === 'true'/);
  });
});

// ─── M5 ───────────────────────────────────────────────────────────────────────

describe('M5: GSM payload validation', () => {
  test('valid data, location and online messages', () => {
    const d = parseGsmMessage('gsm/dev-1/data', Buffer.from(JSON.stringify({ signal: 70, flow: 12.5, pump: true, mode: 'AUTO' })));
    assert.ok(d.ok && d.kind === 'data');
    if (d.ok && d.kind === 'data') {
      assert.deepEqual(d.data, { signal: 70, flow: 12.5, pump: true, mode: 'AUTO' });
      assert.equal(d.signal, 70);
    }
    const l = parseGsmMessage('gsm/dev-1/location', JSON.stringify({ lat: 18.5, lng: 73.8, altitude: 560, injected: '$where' }));
    assert.ok(l.ok && l.kind === 'location');
    if (l.ok && l.kind === 'location') assert.deepEqual(l.location, { lat: 18.5, lng: 73.8, altitude: 560 }, 'unknown keys dropped');
    for (const [raw, want] of [['true', true], ['0', false], ['offline', false], ['ONLINE', true]] as const) {
      const o = parseGsmMessage('gsm/dev-1/online', raw);
      assert.ok(o.ok && o.kind === 'online' && o.online === want, raw);
    }
  });

  test('malformed, oversized and off-whitelist payloads are rejected', () => {
    const bad: Array<[string, string | Buffer]> = [
      ['gsm/dev-1/data', '{not json'],
      ['gsm/dev-1/data', '[1,2,3]'],
      ['gsm/dev-1/data', 'null'],
      ['gsm/dev-1/data', '{}'],
      ['gsm/dev-1/data', JSON.stringify({ nested: { a: 1 } })],
      ['gsm/dev-1/data', JSON.stringify({ list: [1, 2] })],
      ['gsm/dev-1/data', JSON.stringify({ $where: 1 })],
      ['gsm/dev-1/data', '{"__proto__": 1}'],
      ['gsm/dev-1/data', JSON.stringify({ 'a.b': 1 })],
      ['gsm/dev-1/data', JSON.stringify({ signal: 150 })],
      ['gsm/dev-1/data', JSON.stringify({ signal: '70' })],
      ['gsm/dev-1/data', JSON.stringify({ note: 'x'.repeat(65) })],
      ['gsm/dev-1/data', JSON.stringify({ note: '<script>' })],
      ['gsm/dev-1/data', JSON.stringify({ note: 'a\u0000b' })],
      ['gsm/dev-1/data', JSON.stringify(Object.fromEntries(Array.from({ length: GSM_MAX_DATA_FIELDS + 1 }, (_, i) => [`f${i}`, i])))],
      ['gsm/dev-1/data', Buffer.alloc(GSM_MAX_PAYLOAD_BYTES + 1, 0x20)],
      ['gsm/dev-1/data', ''],
      ['gsm/dev-1/location', JSON.stringify({ lat: 91, lng: 0 })],
      ['gsm/dev-1/location', JSON.stringify({ lat: '18', lng: 73 })],
      ['gsm/dev-1/location', JSON.stringify({ lat: 18 })],
      ['gsm/dev-1/location', JSON.stringify({ lat: 18, lng: 73, altitude: 'high' })],
      ['gsm/dev-1/online', 'maybe'],
      ['gsm/+/data', '{"a":1}'],
      ['gsm/dev 1/data', '{"a":1}'],
      ['gsm/dev-1/data/extra', '{"a":1}'],
      ['gsm/dev-1/command', '{"a":1}'],
    ];
    for (const [topic, payload] of bad) {
      const r = parseGsmMessage(topic, payload);
      assert.equal(r.ok, false, `${topic} ${String(payload).slice(0, 40)}`);
    }
  });

  test('server.ts validates GSM messages before the database write and the broadcast', () => {
    const server = readRepo('backend/src/server.ts');
    const branch = server.slice(server.indexOf("} else if (prefix === 'gsm') {"), server.indexOf("console.error('Error processing MQTT message:'"));
    const parseAt = branch.indexOf('parseGsmMessage(topic, message)');
    assert.ok(parseAt > 0);
    assert.ok(parseAt < branch.indexOf('findOneAndUpdate'), 'validated before the DB write');
    assert.ok(parseAt < branch.indexOf('.emit('), 'validated before the broadcast');
    assert.doesNotMatch(branch, /JSON\.parse/, 'no raw JSON.parse left in the GSM branch');
    assert.match(branch, /data: gsm\.data/);
    assert.match(branch, /location: gsm\.location/);
  });
});

// ─── M8 ───────────────────────────────────────────────────────────────────────

describe('M8: ground report aggregation and projected rows', () => {
  const history = memoryCollection();
  let restore: () => void;
  const SITE = 'spaceautotech/groundwater/agg';
  const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  const filter = { siteTopic: SITE, timestamp: { $gte: new Date(T0 - 1), $lte: new Date(T0 + 86_400_000) } };

  before(async () => {
    restore = installStubs(GroundTelemetry, history);
    const statuses = ['OK', ' ok ', 'OPEN', 'valid', 'SHORT', '', 'Normal', 'good'];
    for (let i = 0; i < 40; i++) {
      await seed(history, {
        siteTopic: SITE, siteId: 'agg', timestamp: new Date(T0 + i * 60_000),
        waterLevelBglM: 10 + (i % 7) * 0.123, temperatureC: i % 5 === 0 ? undefined : 20 + (i % 3) * 1.37,
        signalCsq: 15 + (i % 4), levelStatus: statuses[i % statuses.length], temperatureStatus: i === 3 ? 'FAULT' : 'OK',
        depthM: 30, fw: '2.0.1', calCount: 4, rawPayload: { big: 'x'.repeat(100) },
      });
    }
    await seed(history, { siteTopic: `${SITE}-other`, siteId: 'other', timestamp: new Date(T0), waterLevelBglM: 99, levelStatus: 'FAULT' });
  });
  after(() => restore());

  test('the aggregation summary equals the in-memory summary of every reading', async () => {
    const all = history.docs.filter((d) => d.siteTopic === SITE);
    const want = summarizeGround(all);
    const got = await aggregateGroundSummary(filter);
    assert.deepEqual(got, want);
    assert.ok(got.faultCount > 0 && got.faultCount < 40);
  });

  test('an empty period gives an empty summary without a fault count query', async () => {
    const got = await aggregateGroundSummary({ siteTopic: 'nope/none', timestamp: { $gte: new Date(0), $lte: new Date(1) } });
    assert.equal(got.count, 0);
    assert.equal(got.minBglM, null);
    assert.equal(got.firstTimestamp, null);
  });

  test('rows are read with a projection + lean, never as full documents', async () => {
    const real = GroundTelemetry.find;
    const projections: unknown[] = [];
    let leanCalls = 0;
    (GroundTelemetry as any).find = (...args: any[]) => {
      const q = (real as any).apply(GroundTelemetry, args);
      const select = q.select.bind(q);
      const lean = q.lean.bind(q);
      q.select = (spec: unknown) => { projections.push(spec); return select(spec); };
      q.lean = () => { leanCalls++; return lean(); };
      return q;
    };
    try {
      for (const format of ['json', 'csv', 'pdf'] as const) {
        const report = await buildGroundReport({
          siteTopic: SITE, siteId: 'agg', from: filter.timestamp.$gte, to: filter.timestamp.$lte, tz: 'UTC', format,
        });
        assert.equal(report.summary.count, 40);
        assert.equal(report.table.rows.length, 40);
      }
    } finally {
      (GroundTelemetry as any).find = real;
    }
    assert.equal(projections.length, 3);
    for (const p of projections) assert.deepEqual(p, GROUND_ROW_PROJECTION);
    assert.equal(leanCalls, 3);
    assert.ok(!('rawPayload' in GROUND_ROW_PROJECTION) && !('calCount' in GROUND_ROW_PROJECTION));
    assert.equal((GROUND_ROW_PROJECTION as any)._id, 0);
  });

  test('streamDownsample keeps exactly what downsample keeps, holding at most `limit` rows', async () => {
    async function* gen(n: number) { for (let i = 0; i < n; i++) yield i; }
    for (const [n, limit] of [[0, 5], [1, 5], [5, 5], [6, 5], [10, 3], [2500, 2000], [2501, 1250], [999, 100], [1000, 100]]) {
      const items = Array.from({ length: n }, (_, i) => i);
      const want = downsample(items, limit);
      const got = await streamDownsample(gen(n), n, limit);
      assert.deepEqual(got, want, `n=${n} limit=${limit}`);
      assert.ok(got.items.length <= limit);
    }
  });

  test('a downsampled file export streams through a cursor (no full-period array)', async () => {
    const src = readRepo('backend/src/services/reports/groundReports.ts');
    const body = src.slice(src.indexOf('export async function buildGroundReport'));
    assert.match(body, /\.cursor\(\{ batchSize: 1000 \}\)/);
    assert.match(body, /aggregateGroundSummary\(filter\)/);
    assert.doesNotMatch(body, /limit\(GROUND_MAX_SCAN\)/);
    assert.doesNotMatch(body, /summarizeGround\(/);
  });
});

// ─── L2 ───────────────────────────────────────────────────────────────────────

describe('L2: embedded broker fails closed on EADDRINUSE', () => {
  test('EADDRINUSE disables the broker and presence, and never connects anywhere', () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const outcome = handleMqttListenError(Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }), {
      port: 1883,
      setPresenceSupported: (v) => calls.push(`presence:${v}`),
      disableBroker: () => calls.push('disabled'),
      log: (m) => logs.push(m),
    });
    assert.equal(outcome, 'disabled-port-in-use');
    assert.deepEqual(calls, ['presence:false', 'disabled']);
    assert.match(logs.join('\n'), /1883 is already in use[\s\S]*DISABLED[\s\S]*fail closed/);
  });

  test('other listener errors are logged only', () => {
    const calls: string[] = [];
    const outcome = handleMqttListenError(Object.assign(new Error('boom'), { code: 'EACCES' }), {
      port: 1883, setPresenceSupported: () => calls.push('presence'), disableBroker: () => calls.push('disabled'), log: () => {},
    });
    assert.equal(outcome, 'error');
    assert.deepEqual(calls, []);
  });

  test('server.ts: no anonymous plaintext fallback client; the internal publisher waits for a bound broker', () => {
    const server = readRepo('backend/src/server.ts');
    assert.doesNotMatch(server, /backend-fallback-/);
    assert.doesNotMatch(server, /mqtt\.connect\(`mqtt:\/\/localhost:\$\{config\.mqttPort\}`/);
    assert.match(server, /handleMqttListenError\(err,/);
    const publisher = server.slice(server.indexOf('// Create MQTT client for PUBLISHING only'));
    assert.match(publisher.slice(0, 400), /if \(embeddedBrokerDisabled\) return;/);
  });
});

// ─── Config, env docs, CI ─────────────────────────────────────────────────────

describe('M10/L6 + H4: env docs, CI and deploy', () => {
  test('backend/.env.example documents the MQTT TLS, JWT, debug and limiter settings; no frontend-only or unused secrets', () => {
    const env = readRepo('backend/.env.example');
    for (const key of ['MQTT_TLS_PORT', 'MQTT_TLS_CERT_PATH', 'MQTT_TLS_KEY_PATH', 'JWT_EXPIRE', 'DEBUG_MQTT_LOGS', 'API_RATE_LIMIT_MAX', 'STRICT_USER_AUTH_RATE_LIMIT_MAX']) {
      assert.match(env, new RegExp(`^#?\\s*${key}=`, 'm'), key);
    }
    assert.doesNotMatch(env, /AUTH_GOOGLE_SECRET/);
    assert.doesNotMatch(env, /TWILIO_/);
  });

  test('CI workflow: backend + frontend jobs on Node 22 with typecheck, lint, tests and audit', () => {
    const ciPath = path.join(REPO, '.github', 'workflows', 'ci.yml');
    assert.ok(existsSync(ciPath));
    const ci = readFileSync(ciPath, 'utf8');
    assert.match(ci, /branches:\s*\[\s*main\s*\]/);
    assert.match(ci, /node-version:\s*'?22/);
    for (const step of ['npm ci', 'npx tsc --noEmit', 'npm run lint', 'npm test', 'npm audit --omit=dev']) assert.ok(ci.includes(step), step);
    // Batch 2: the audit gate is blocking (see auditFixBatch2.test.ts).
    assert.doesNotMatch(ci, /continue-on-error:\s*true/);
    assert.match(ci, /working-directory:\s*backend/);
    assert.match(ci, /working-directory:\s*frontend/);
  });

  test('railway.json: npm ci build and a restart policy; frontend engines pinned', () => {
    const railway = JSON.parse(readRepo('backend/railway.json'));
    assert.equal(railway.build.buildCommand, 'npm ci && npm run build');
    assert.equal(railway.deploy.restartPolicyType, 'ON_FAILURE');
    assert.ok(railway.deploy.restartPolicyMaxRetries > 0);
    assert.equal(railway.deploy.healthcheckPath, '/api/health');
    const fe = JSON.parse(readRepo('frontend/package.json'));
    assert.equal(fe.engines?.node, '>=20 <23');
  });
});

// ─── H7 ───────────────────────────────────────────────────────────────────────

describe('H7: GLT500T Wi-Fi reference sketch', () => {
  const ino = readRepo('firmware/groundwater_glt500t/glt500t_wifi/glt500t_wifi.ino');

  test('its copy of glt500t_calibration.h (Arduino IDE needs it in the sketch folder) is identical to the shared one', () => {
    assert.equal(readRepo('firmware/groundwater_glt500t/glt500t_wifi/glt500t_calibration.h'), readRepo('firmware/groundwater_glt500t/glt500t_calibration.h'));
  });

  test('credentials are placeholders guarded by static_assert; TLS 8883 with a CA, never insecure', () => {
    for (const name of ['WIFI_SSID', 'WIFI_PASSWORD', 'MQTT_HOST', 'MQTT_USERNAME', 'MQTT_PASSWORD', 'SITE_ID']) {
      assert.match(ino, new RegExp(`#define ${name}\\s+"REPLACE_WITH_[A-Z_]+"`), name);
      assert.match(ino, new RegExp(`static_assert\\(!hasPlaceholder\\(${name}\\)`), `${name} guarded`);
    }
    assert.match(ino, /MQTT_ROOT_CA\[\] = "REPLACE_WITH_BROKER_ROOT_CA_PEM"/);
    // The 7 placeholder guards are skipped only by the editor's IntelliSense, never by a real build.
    assert.match(ino, /#ifndef __INTELLISENSE__\r?\n(static_assert\(!hasPlaceholder\(\w+\), "[^"]+"\);\r?\n){7}#endif/);
    assert.equal((ino.match(/__INTELLISENSE__/g) ?? []).length, 2, 'no other IntelliSense-only code');
    assert.match(ino, /#define MQTT_PORT\s+8883/);
    assert.match(ino, /setCACert\(MQTT_ROOT_CA\)/);
    const code = ino.replace(/\/\/.*$/gm, '');   // comments may mention it
    assert.doesNotMatch(code, /setInsecure\s*\(/);
    assert.doesNotMatch(ino, /[0-9a-f]{32}\.s\d\.[a-z]{2}\.hivemq\.cloud/i);
  });

  test('PubSubClient 1024-byte buffer, ADS1X15, temperature option, NVS calibration via the header, LWT', () => {
    assert.match(ino, /#include <PubSubClient\.h>/);
    assert.match(ino, /setBufferSize\(1024\)/);
    assert.match(ino, /#include <Adafruit_ADS1X15\.h>/);
    assert.match(ino, /TEMP_SOURCE_GPIO34/);
    assert.match(ino, /analogReadMilliVolts\(34\)/);
    assert.match(ino, /readADC_SingleEnded\(1\)/);
    assert.match(ino, /#include <Preferences\.h>/);
    assert.match(ino, /glt500t::load\(cal, &st\)/);
    assert.match(ino, /glt500t::save\(cal\)/);
    assert.match(ino, /mqtt\.connect\(clientId, MQTT_USERNAME, MQTT_PASSWORD, TOPIC_STATUS, 1, true, "offline", true\)/);
    assert.match(ino, /mqtt\.publish\(TOPIC_STATUS, "online", true\)/);
    assert.match(ino, /#include "glt500t_calibration\.h"/);
    // AIR_CAL / WIRE / CASING / CORRECTION are applied (with the API's limits) and stored by the shared header.
    assert.match(ino, /glt500t::applyCommand\(msg, cal, liveV, /);
    assert.doesNotMatch(ino, /saveSetting\(|WIRE_MAX_M|CORRECTION_MAX_M/, 'no second copy of the limits in the sketch');
    const h = readRepo('firmware/groundwater_glt500t/glt500t_calibration.h');
    assert.match(h, /GLT500T_MAX_WIRE_LENGTH_M = 1000\.0f/);
    assert.match(h, /GLT500T_MAX_ABS_CORRECTION_M = 60\.0f/);
  });

  test('every telemetry key it publishes is one the backend reads', () => {
    const known = new Set<string>([...TELEMETRY_NUMBER_FIELDS, ...TELEMETRY_TEXT_FIELDS]);
    const keys = new Set<string>();
    for (const m of ino.matchAll(/add(?:Num|Str)\("([a-z_]+)"/g)) keys.add(m[1]);
    for (const m of ino.matchAll(/json \+= "\\"([a-z_]+)\\":/g)) keys.add(m[1]);
    for (const m of ino.matchAll(/\\"(fw)\\":/g)) keys.add(m[1]);
    assert.ok(keys.size >= 10, [...keys].join(','));
    for (const k of keys) assert.ok(known.has(k), `unknown telemetry key ${k}`);
  });
});
