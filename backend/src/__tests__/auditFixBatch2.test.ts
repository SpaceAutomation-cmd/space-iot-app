/**
 * Audit Fix Batch 2: dependency upgrades and the blocking CI audit gate.
 *  - C3: mongoose 9 / mongodb driver >= 7.8 (SRV advisory); middleware is promise-based (no next);
 *  - H6: aedes >= 1.1.1 (ESM, Aedes.createBroker) and nodemailer >= 10.1.4 (own typings);
 *  - C2: next 15.5.29 and every postcss >= 8.5.23 (override of Next's pinned copy);
 *  - H4: npm audit --omit=dev --audit-level=high is blocking in CI;
 *  - carryover: GLT500T Wi-Fi BGL = wire - (depth - correction) like firmware v2.0.1, and no
 *    AUTH_GOOGLE_SECRET / TWILIO_* in the production env template.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import net from 'net';
import path from 'path';
import { readFileSync, readdirSync } from 'fs';

process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');

import nodemailer from 'nodemailer';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { User } from '../models/User';

const REPO = path.resolve(__dirname, '..', '..', '..');
const readRepo = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8');
const lock = (rel: string) => JSON.parse(readRepo(rel)).packages as Record<string, { version?: string }>;

/** a >= b for x.y.z versions (pre-release tags ignored). */
function gte(a: string, b: string): boolean {
  const pa = a.split('-')[0].split('.').map(Number);
  const pb = b.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return true;
}

/** Every installed copy of a package in a lockfile (top level and nested). */
function installed(packages: Record<string, { version?: string }>, name: string): string[] {
  return Object.entries(packages)
    .filter(([p]) => p === `node_modules/${name}` || p.endsWith(`/node_modules/${name}`))
    .map(([, v]) => String(v.version));
}

describe('C3 / H6 / C2: patched dependency floors (lockfiles)', () => {
  test('backend: mongoose >= 9.11.5, mongodb >= 7.8.0, aedes >= 1.1.1, nodemailer >= 10.1.4', () => {
    const pk = lock('backend/package-lock.json');
    const floors: Array<[string, string]> = [['mongoose', '9.11.5'], ['mongodb', '7.8.0'], ['aedes', '1.1.1'], ['nodemailer', '10.1.4']];
    for (const [name, floor] of floors) {
      const versions = installed(pk, name);
      assert.ok(versions.length > 0, `${name} is installed`);
      for (const v of versions) assert.ok(gte(v, floor), `${name}@${v} must be >= ${floor}`);
    }
    // The stale @types packages are gone (both libraries ship their own types).
    assert.equal(installed(pk, '@types/mongoose').length, 0);
    assert.equal(installed(pk, '@types/nodemailer').length, 0);
  });

  test('backend engines match the require(esm) / mongoose 9 floor', () => {
    const pkg = JSON.parse(readRepo('backend/package.json'));
    assert.equal(pkg.engines.node, '^20.19.0 || ^22.12.0');
    assert.equal(JSON.parse(readRepo('backend/tsconfig.json')).compilerOptions.module, 'nodenext');
  });

  test('frontend: next >= 15.5.29 and every postcss copy >= 8.5.23', () => {
    const pk = lock('frontend/package-lock.json');
    for (const v of installed(pk, 'next')) assert.ok(gte(v, '15.5.29'), `next@${v}`);
    const postcss = installed(pk, 'postcss');
    assert.ok(postcss.length > 0);
    for (const v of postcss) assert.ok(gte(v, '8.5.23'), `postcss@${v}`);
    const pkg = JSON.parse(readRepo('frontend/package.json'));
    assert.equal(pkg.dependencies.next, '15.5.29');
    assert.equal(pkg.devDependencies['eslint-config-next'], '15.5.29');
    assert.equal(pkg.overrides.postcss, '$postcss');
  });
});

describe('C3: Mongoose 9 promise-based middleware', () => {
  test('no model hook takes a next callback any more', () => {
    const dir = path.join(REPO, 'backend', 'src', 'models');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(path.join(dir, f), 'utf8');
      assert.doesNotMatch(src, /\.(pre|post)\([^)]*function\s*\(\s*next\s*\)/, `${f}: a next-style hook would never run under Mongoose 9`);
      assert.doesNotMatch(src, /\bnext\(\s*(error|err)/, `${f}: errors are thrown, not passed to next()`);
    }
  });

  test('User pre-save still hashes a new password and applies the signup role (real hook, no DB)', async () => {
    const u: any = new User({ name: 'Batch Two', email: 'batch2@example.com', password: 'plain-pass-123' });
    await (User.schema as any).s.hooks.execPre('save', u, [{}]);
    assert.match(String(u.password), /^\$2[aby]\$/);
    assert.notEqual(u.role, 'admin');
    assert.equal(u.subpagePermissionsExplicit, true);
    const hashed = u.password;
    await (User.schema as any).s.hooks.execPre('save', u, [{}]);
    assert.equal(u.password, hashed, 'an existing hash is never hashed twice');
  });
});

describe('H6: aedes 1.x and nodemailer 10', () => {
  test('server.ts uses Aedes.createBroker (the removed default export would throw)', () => {
    const server = readRepo('backend/src/server.ts');
    assert.match(server, /import \{ Aedes \} from 'aedes';/);
    assert.match(server, /aedes = await Aedes\.createBroker\(\);/);
    assert.doesNotMatch(server, /new Aedes\(/);
  });

  test('a real aedes 1.x broker accepts a connection and routes a publish', async () => {
    const broker = await Aedes.createBroker();
    const server = net.createServer(broker.handle as any);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const seen: string[] = [];
    broker.on('publish', (packet, client) => { if (client) seen.push(packet.topic); });
    const client = mqtt.connect(`mqtt://127.0.0.1:${port}`, { clientId: 'batch2-probe', reconnectPeriod: 0 });
    try {
      await new Promise<void>((resolve, reject) => { client.once('connect', () => resolve()); client.once('error', reject); });
      await new Promise<void>((resolve, reject) => client.publish('probe/topic', 'x', { qos: 1 }, (e) => (e ? reject(e) : resolve())));
      assert.deepEqual(seen, ['probe/topic']);
    } finally {
      client.end(true);
      await new Promise<void>((r) => broker.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('nodemailer 10 loads through require(esm) interop and sends without network (jsonTransport)', async () => {
    const t = nodemailer.createTransport({ jsonTransport: true });
    const info: any = await t.sendMail({ from: 'a@example.com', to: 'b@example.com', subject: 'probe', text: 'hello' });
    assert.equal(JSON.parse(info.message).subject, 'probe');
    const email = readRepo('backend/src/services/emailService.ts');
    assert.match(email, /import nodemailer, \{ type Transporter \} from 'nodemailer';/);
  });
});

describe('H4: blocking CI audit gate', () => {
  test('both jobs run npm audit --omit=dev --audit-level=high without continue-on-error', () => {
    const ci = readRepo('.github/workflows/ci.yml');
    assert.equal(ci.match(/npm audit --omit=dev --audit-level=high/g)?.length, 2);
    assert.doesNotMatch(ci, /continue-on-error/);
    assert.doesNotMatch(ci, /TODO\(audit batch 2\)/);
  });
});

describe('Frontend security headers survive the Next 15 upgrade', () => {
  test('next.config.js and vercel.json keep the strict Ground Monitoring CSP and sandbox', () => {
    const cfg = readRepo('frontend/next.config.js');
    // The served values (comments may mention allow-same-origin to forbid it).
    const block = /const GROUND_MONITORING_CSP = \[([\s\S]*?)\]\.join/.exec(cfg)?.[1] ?? '';
    const nextCsp = [...block.matchAll(/^\s*(['"])(.*)\1,?\s*$/gm)].map((m) => m[2]).join('; ');
    const vercel = JSON.parse(readRepo('frontend/vercel.json'));
    const vercelCsp = vercel.headers.find((h: any) => h.source === '/ground-monitoring/(.*)')
      .headers.find((h: any) => h.key === 'Content-Security-Policy').value as string;
    assert.equal(nextCsp, vercelCsp, 'next.config.js and vercel.json serve the same Ground Monitoring CSP');
    assert.match(nextCsp, /^sandbox allow-scripts allow-forms allow-modals allow-downloads; /);
    assert.match(nextCsp, /connect-src 'none'/);
    assert.doesNotMatch(nextCsp, /allow-same-origin/);
    assert.match(cfg, /'frame-ancestors': \["'none'"\]/);
    assert.match(cfg, /outputFileTracingRoot: __dirname/);
    const page = readRepo('frontend/src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads'/);
  });
});

describe('Batch 1 carryover', () => {
  test('GLT500T Wi-Fi sketch: BGL = (wire - casing) - water depth + correction, from the shared header', () => {
    const ino = readRepo('firmware/groundwater_glt500t/glt500t_wifi/glt500t_wifi.ino');
    assert.match(ino, /addNum\("water_level_bgl_m", r\.bglM, 3\)/);
    assert.match(ino, /water_level_bgl_m = \(wire_length_m - casing_height_m\) - water_depth_m \+ correction_m/);
    assert.doesNotMatch(ino, /wireLengthM - \(r\.headM - correctionM\)|wireLengthM - r\.headM - correctionM/);
    const h = readRepo('firmware/groundwater_glt500t/glt500t_calibration.h');
    assert.match(h, /return \(c\.wireLengthM - waterDepthM\) - c\.casingHeightM \+ c\.correctionM;/, 'DTW − casing + correction: the same value, written as the v2.2 formula');
    const readme = readRepo('firmware/groundwater_glt500t/README.md');
    assert.match(readme, /dtw_m\s+= wire_length_m − head_m/);
    assert.match(readme, /bgl_raw_m\s+= dtw_m − casing_height_m/);
    assert.match(readme, /water_level_bgl_m = bgl_raw_m \+ correction_m/);
  });

  test('production env template: no AUTH_GOOGLE_SECRET or TWILIO_*', () => {
    const env = readRepo('backend/.env.production.example');
    assert.doesNotMatch(env, /AUTH_GOOGLE_SECRET/);
    assert.doesNotMatch(env, /TWILIO_/);
    assert.match(env, /^GOOGLE_CLIENT_ID=/m);
  });
});
