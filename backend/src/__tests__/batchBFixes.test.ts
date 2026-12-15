/**
 * Audit Fix Batch B (backend):
 *  - SEC-01  access tokens default to 15 minutes (JWT_EXPIRE override, validated); an expired access
 *            token answers 401 TOKEN_EXPIRED and POST /api/auth/refresh issues a fresh 15-minute one,
 *            so the frontend's single-flight refresh keeps the session alive.
 *  - DEP-01  `xlsx` replaced by ExcelJS: report and TTN device exports keep their sheets, columns,
 *            typed cells and download headers; `xlsx` is gone from package.json.
 * Real auth routes over HTTP; in-memory models; no database or network.
 */
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { readFileSync } from 'fs';
import express from 'express';
import jwt from 'jsonwebtoken';
import ExcelJS from 'exceljs';

process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
delete process.env.JWT_REFRESH_SECRET;
delete process.env.JWT_EXPIRE;

import authRoutes from '../routes/authRoutes';
import { User } from '../models/User';
import { ActivityLog } from '../models/ActivityLog';
import { SystemConfig } from '../models/SystemConfig';
import { TTNApplication } from '../models/TTNApplication';
import { TTNDevice } from '../models/TTNDevice';
import { signAccessToken, signRefreshToken, accessTokenTtl, DEFAULT_ACCESS_TOKEN_TTL } from '../utils/tokens';
import { toXlsx, objectsToXlsx, sheetSafe, ReportTable } from '../services/reports/reportTable';
import { exportDevices } from '../controllers/ttnController';
import { memoryCollection, installStubs, seed } from './helpers/memoryModel';

const users = memoryCollection();
const logs = memoryCollection();
const sysConfigs = memoryCollection();
const restores: Array<() => void> = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server: http.Server;
let base = '';
const hash = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex');
const lifetime = (token: string) => { const p = jwt.decode(token) as jwt.JwtPayload; return (p.exp as number) - (p.iat as number); };

before(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = () => {};
  restores.push(installStubs(User, users), installStubs(ActivityLog, logs), installStubs(SystemConfig, sysConfigs));
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restores.forEach((r) => r());
  Object.assign(console, savedConsole);
  delete process.env.JWT_EXPIRE;
});

afterEach(() => { delete process.env.JWT_EXPIRE; });

// ─── SEC-01 ───────────────────────────────────────────────────────────────────

describe('SEC-01 — 15-minute access tokens', () => {
  test('signAccessToken defaults to 15 minutes; refresh tokens keep 30 days', () => {
    assert.equal(DEFAULT_ACCESS_TOKEN_TTL, '15m');
    assert.equal(lifetime(signAccessToken('507f1f77bcf86cd799439011')), 15 * 60);
    assert.equal(lifetime(signRefreshToken('507f1f77bcf86cd799439011')), 30 * 24 * 3600);
  });

  test('JWT_EXPIRE overrides it; malformed, too short or longer than 7 days falls back to 15m', () => {
    process.env.JWT_EXPIRE = '1h';
    assert.equal(lifetime(signAccessToken('507f1f77bcf86cd799439011')), 3600);
    const cases: Array<[string, string]> = [
      ['30m', '30m'], ['900s', '900s'], ['7d', '7d'], ['', '15m'], ['15', '15m'], ['8d', '15m'],
      ['30s', '15m'], ['-5m', '15m'], ['1h30m', '15m'], ['abc', '15m'], [' 2h ', '2h'],
    ];
    for (const [value, expected] of cases) assert.equal(accessTokenTtl({ JWT_EXPIRE: value } as NodeJS.ProcessEnv), expected, JSON.stringify(value));
    assert.equal(accessTokenTtl({} as NodeJS.ProcessEnv), '15m');
  });

  test('expired access token → 401 TOKEN_EXPIRED; refresh issues a new 15-minute token that works', async () => {
    const user: any = await seed(users, {
      name: 'Short Token', email: `short-${crypto.randomBytes(3).toString('hex')}@example.com`, role: 'operator',
      isActive: true, authProvider: 'google', permissions: ['dashboard'], subpagePermissions: [], refreshTokens: [],
    });
    Object.assign(user, { save: async () => user, toObject: () => ({ ...user }) });
    const refresh = signRefreshToken(String(user._id));
    user.refreshTokens = [{ token: hash(refresh), expiresAt: new Date(Date.now() + 30 * 86_400_000) }];

    // An access token issued 16 minutes ago with the default lifetime has expired.
    const now = Math.floor(Date.now() / 1000);
    const stale = jwt.sign(
      { _id: String(user._id), type: 'access', iat: now - 16 * 60 },
      process.env.JWT_SECRET as string,
      { algorithm: 'HS256', issuer: 'spaceiot-api', audience: 'spaceiot:access', expiresIn: '15m', jwtid: crypto.randomUUID() },
    );
    const me1 = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${stale}` } });
    assert.equal(me1.status, 401);
    assert.equal(((await me1.json()) as any).code, 'TOKEN_EXPIRED', 'the code apiFetch treats as "refresh and retry"');

    const r = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: refresh }),
    });
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.equal(lifetime(body.token), 15 * 60, 'renewed access token is short-lived too');
    const rotated = r.headers.getSetCookie().find((c) => c.startsWith('spaceiot_rt='));
    assert.ok(rotated && !rotated.includes(encodeURIComponent(refresh)) && body.refreshToken === undefined, 'refresh token rotated (httpOnly cookie only)');

    const me2 = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${body.token}` } });
    assert.equal(me2.status, 200);
  });
});

// ─── DEP-01 ───────────────────────────────────────────────────────────────────

async function readWorkbook(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  return wb;
}
const rowsOf = (ws: ExcelJS.Worksheet) => {
  const out: any[][] = [];
  ws.eachRow({ includeEmpty: true }, (row) => { out.push((row.values as any[]).slice(1)); });
  return out;
};

describe('DEP-01 — ExcelJS exports', () => {
  test('xlsx is no longer a backend dependency; exceljs is', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies.xlsx, undefined);
    assert.ok(pkg.dependencies.exceljs);
    for (const f of ['services/reports/reportTable.ts', 'controllers/ttnController.ts']) {
      assert.doesNotMatch(readFileSync(path.join(__dirname, '..', f), 'utf8'), /from 'xlsx'/, f);
    }
  });

  const table: ReportTable = {
    title: 'Alarm History Report',
    filename: 'alarm-history_20261213_0900',
    meta: [['Controller', 'Pump House (PH-01)'], ['Time zone', 'UTC+05:30']],
    columns: [{ label: 'Time' }, { label: 'Value', kind: 'number' }, { label: 'Note' }],
    rows: [
      ['2026-12-13 09:00:00', 12.5, '=SUM(A1:A2)'],
      ['2026-12-13 09:05:00', null, '@cmd'],
      ['2026-12-13 09:10:00', Number.NaN, 'plain'],
    ],
    notes: ['Showing the first 3 rows'],
  };

  test('report workbook: data sheet + Info sheet, typed values, no formulas, widths and autofilter', async () => {
    const buf = await toXlsx(table);
    assert.ok(Buffer.isBuffer(buf));
    assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK', 'zip container');
    const wb = await readWorkbook(buf);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Alarm History Report', 'Info']);
    assert.equal(wb.creator, 'SpaceIoT');

    const ws = wb.worksheets[0];
    assert.deepEqual(rowsOf(ws)[0], ['Time', 'Value', 'Note']);
    assert.equal(ws.getCell('B2').type, ExcelJS.ValueType.Number);
    assert.equal(ws.getCell('B2').value, 12.5);
    assert.equal(ws.getCell('B3').value, null, 'null stays empty');
    assert.equal(ws.getCell('B4').value, null, 'NaN is not written');
    for (const ref of ['C2', 'C3']) {
      assert.equal(ws.getCell(ref).type, ExcelJS.ValueType.String, ref);
      assert.equal(ws.getCell(ref).formula, undefined, `${ref} is never a formula`);
    }
    assert.equal(ws.getCell('C2').value, '=SUM(A1:A2)');
    assert.equal(ws.rowCount, 4);
    assert.ok(ws.getColumn(1).width! >= '2026-12-13 09:00:00'.length);
    assert.ok(ws.getColumn(2).width! >= 8);
    assert.ok(ws.autoFilter, 'autofilter on the header row');

    const info = rowsOf(wb.getWorksheet('Info')!);
    assert.deepEqual(info[0], ['Report', 'Alarm History Report']);
    assert.ok(info.some((r) => r[0] === 'Controller' && r[1] === 'Pump House (PH-01)'));
    assert.ok(info.some((r) => r[0] === 'Notes'));
    assert.ok(info.some((r) => r[0] === 'Showing the first 3 rows'));
  });

  test('an empty report still has its header row and Info sheet', async () => {
    const wb = await readWorkbook(await toXlsx({ ...table, rows: [], notes: [] }));
    assert.equal(wb.worksheets[0].rowCount, 1);
    assert.ok(!rowsOf(wb.getWorksheet('Info')!).some((r) => r[0] === 'Notes'));
  });

  test('sheet names are made valid for Excel', () => {
    assert.equal(sheetSafe('Controller Telemetry & Historian Report'), 'Controller Telemetry & Historia', 'cut at 31 characters, as before');
    assert.equal(sheetSafe('a/b?c*d[e]f:g\\h'), 'a b c d e f g h');
    assert.equal(sheetSafe("'quoted'"), 'quoted');
    for (const reserved of ['', 'History', 'info', '   ']) assert.equal(sheetSafe(reserved), 'Report', JSON.stringify(reserved));
  });

  test('TTN device export: sheet "ttn-devices", TTN column order, xlsx download headers', async () => {
    const apps = memoryCollection();
    const devs = memoryCollection();
    const r1 = installStubs(TTNApplication, apps);
    const r2 = installStubs(TTNDevice, devs);
    try {
      const owner = (await seed(users, { name: 'TTN', email: 'ttn@example.com', role: 'engineer', isActive: true }))._id;
      await seed(apps, { applicationId: 'app-x', ttnRegion: 'eu1', owner });
      await seed(devs, { deviceId: 'node-1', applicationId: 'app-x', owner, devEui: '0011223344556677', name: 'Node 1', attributes: { brand: 'acme' } });
      await seed(devs, { deviceId: 'node-2', applicationId: 'app-x', owner, devEui: '8899AABBCCDDEEFF', joinEui: '70B3D57ED0000000', name: '=cmd' });

      const headers: Record<string, string> = {};
      let sent: Buffer | null = null;
      const res: any = {
        statusCode: 200,
        status(c: number) { this.statusCode = c; return this; },
        setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
        send(b: Buffer) { sent = b; return this; },
        json(b: unknown) { sent = Buffer.from(JSON.stringify(b)); return this; },
      };
      await exportDevices({ params: { applicationId: 'app-x' }, query: { format: 'xlsx' }, user: { _id: owner } } as any, res);

      assert.equal(res.statusCode, 200);
      assert.equal(headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      assert.match(headers['content-disposition'], /^attachment; filename="ttn-devices-app-x-\d+\.xlsx"$/);
      const wb = await readWorkbook(sent!);
      assert.deepEqual(wb.worksheets.map((w) => w.name), ['ttn-devices']);
      const rows = rowsOf(wb.worksheets[0]);
      assert.deepEqual(rows[0], [
        'id', 'dev_eui', 'join_eui', 'name', 'frequency_plan_id', 'lorawan_version', 'lorawan_phy_version',
        'app_key', 'brand_id', 'model_id', 'hardware_version', 'firmware_version', 'band_id',
      ]);
      assert.equal(rows.length, 3);
      const byId = (id: string) => rows.findIndex((r) => r[0] === id);
      const n1 = rows[byId('node-1')];
      assert.deepEqual(n1.slice(0, 5), ['node-1', '0011223344556677', '', 'Node 1', 'EU_863_870_TTN']);
      assert.equal(n1[8], 'acme', 'brand from attributes');
      assert.equal(rows[byId('node-2')][3], '=cmd');
      assert.equal(wb.worksheets[0].getCell(`D${byId('node-2') + 1}`).formula, undefined, 'device names are never formulas');
    } finally { r1(); r2(); }
  });
});
