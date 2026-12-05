/**
 * GET /api/controllers/activity (Dashboard 2.0 activity feed) through the REAL router over
 * HTTP on 127.0.0.1. Ownership isolation, field whitelisting, limit cap. In-memory models.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import express from 'express';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');

import controllerRoutes from '../routes/controllerRoutes';
import { User } from '../models/User';
import { NetworkDevice } from '../models/NetworkDevice';
import { ActivityLog } from '../models/ActivityLog';
import { signAccessToken } from '../utils/tokens';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const devices = memoryCollection([['controller.controllerId']]);
const logs = memoryCollection();
const restores: Array<() => void> = [];
let server: http.Server;
let base = '';
let owner: any, other: any, empty: any, mine: any, theirs: any;

const mkUser = (name: string) => seed(users, { name, email: `${name}-${crypto.randomBytes(3).toString('hex')}@example.com`, role: 'engineer', isActive: true, authProvider: 'google' });
const get = async (path: string, user?: any) => {
  const res = await fetch(`${base}${path}`, { headers: user ? { Authorization: `Bearer ${signAccessToken(String(user._id))}` } : {} });
  return { status: res.status, json: await res.json().catch(() => null) };
};

before(async () => {
  restores.push(installStubs(User, users), installStubs(NetworkDevice, devices), installStubs(ActivityLog, logs));
  owner = await mkUser('owner'); other = await mkUser('other'); empty = await mkUser('empty');
  const ctrl = (o: any, id: string, name: string) => seed(devices, {
    owner: o._id, name, protocol: 'gsm', status: 'online', tags: [],
    controller: { controllerId: id, model: 'io-4di4do-2ai2ao', rejectedTelemetryCount: 0 },
  });
  mine = await ctrl(owner, 'c4g-aaaaaaaaaaaa0001', 'Pump House');
  theirs = await ctrl(other, 'c4g-bbbbbbbbbbbb0002', 'Other Site');
  const log = (target: any, action: string, details: Record<string, unknown>, extra: Record<string, unknown> = {}, minsAgo = 1) => seed(logs, {
    user: owner._id, userName: 'Owner Person', userEmail: 'owner-private@example.com', userRole: 'engineer',
    action, module: 'controllers', target: target.name, targetId: String(target._id), details,
    timestamp: new Date(Date.now() - minsAgo * 60_000), ...extra,
  });
  await log(mine, 'CONTROLLER_COMMAND_ISSUED', { commandId: 'secret-ish-id', channel: 'DO1', requestedValue: 1, status: 'SENT', password: 'never-leak-me' }, {}, 3);
  await log(mine, 'CONTROLLER_MQTT_DISCONNECTED', { controllerId: 'c4g-aaaaaaaaaaaa0001', disconnectReason: 'keepalive_timeout', counts: { disconnected: 1, bad: -1 } },
    { userName: 'System (MQTT broker)', userEmail: 'system', userRole: 'system' }, 2);
  await log(theirs, 'CONTROLLER_MQTT_CONNECTED', {}, { user: other._id }, 1);
  await seed(logs, { user: owner._id, userName: 'x', userEmail: 'x@example.com', userRole: 'admin', action: 'UPDATE_ROLE', module: 'users', targetId: String(mine._id), timestamp: new Date() });
  for (let i = 0; i < 60; i++) await log(mine, 'CONTROLLER_MQTT_CONNECTED', {}, { userRole: 'system' }, 10 + i);

  const app = express();
  app.use(express.json());
  app.use('/api/controllers', controllerRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
});

describe('GET /api/controllers/activity', () => {
  test('requires authentication', async () => {
    assert.equal((await get('/api/controllers/activity')).status, 401);
  });

  test('returns only events for the caller\'s own controllers, newest first, controllers module only', async () => {
    const r = await get('/api/controllers/activity?limit=5', owner);
    assert.equal(r.status, 200);
    assert.equal(r.json.activity.length, 5);
    assert.ok(r.json.activity.every((a: any) => a.deviceId === String(mine._id)));
    assert.ok(!r.json.activity.some((a: any) => a.action === 'UPDATE_ROLE'));
    assert.equal(r.json.activity[0].action, 'CONTROLLER_MQTT_DISCONNECTED');
    assert.equal(r.json.activity[0].controllerName, 'Pump House');
    const t = r.json.activity.map((a: any) => Date.parse(a.timestamp));
    assert.deepEqual(t, [...t].sort((a, b) => b - a));
  });

  test('another user sees only their own controller; a user without controllers sees nothing', async () => {
    const r = await get('/api/controllers/activity', other);
    assert.deepEqual(r.json.activity.map((a: any) => a.deviceId), [String(theirs._id)]);
    assert.deepEqual((await get('/api/controllers/activity', empty)).json.activity, []);
  });

  test('payload never contains user identity or non-whitelisted details', async () => {
    const r = await get('/api/controllers/activity?limit=50', owner);
    const raw = JSON.stringify(r.json);
    for (const s of ['owner-private@example.com', 'Owner Person', String(owner._id), 'never-leak-me', 'secret-ish-id', 'userEmail', 'userName']) {
      assert.ok(!raw.includes(s), s);
    }
    const cmd = r.json.activity.find((a: any) => a.action === 'CONTROLLER_COMMAND_ISSUED');
    assert.deepEqual(cmd.details, { channel: 'DO1', requestedValue: 1 });
    assert.equal(cmd.actor, 'user');
    const disc = r.json.activity.find((a: any) => a.action === 'CONTROLLER_MQTT_DISCONNECTED');
    assert.deepEqual(disc.details, { disconnectReason: 'keepalive_timeout', counts: { disconnected: 1 } });
    assert.equal(disc.actor, 'system');
  });

  test('limit is capped at 50 and defaults to 30', async () => {
    assert.equal((await get('/api/controllers/activity?limit=500', owner)).json.activity.length, 50);
    assert.equal((await get('/api/controllers/activity', owner)).json.activity.length, 30);
    assert.equal((await get('/api/controllers/activity?limit=abc', owner)).json.activity.length, 30);
  });

  test('the route does not shadow /:id handling of real ids', async () => {
    assert.equal((await get(`/api/controllers/${theirs._id}`, owner)).status, 404, 'other user\'s controller still 404');
  });
});
