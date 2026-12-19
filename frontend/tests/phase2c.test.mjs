// Phase 2C frontend: interlock preview / display (same rules as the backend, fail-safe), interlock
// editor form, role gating, 409 INTERLOCK_BLOCKED parsing, and report filter / export helpers.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';

const il = await import('../src/lib/controllerInterlocks.ts');
const rep = await import('../src/lib/reportExport.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const LEVEL = { tag: 'Tank Level', unit: '%', inMin: 0, inMax: 3, outMin: 0, outMax: 100, decimals: 1 };
const channels = { ai: [LEVEL, {}], di: [{}, {}, { tag: 'Valve Open' }, {}], do: [{}, {}, {}, {}] };
const raw = [
  { id: 'dry-run-1', target: 'DO1', action: 'ON', type: 'INTERLOCK', condition: { source: 'AI', channel: 'AI1', operator: '<', value: 15 }, reason: 'Dry-run protection: tank level below 15%', enabled: true },
  { id: 'valve-2', target: 'DO2', action: 'ON', type: 'PERMISSIVE', condition: { source: 'DI', channel: 'DI3', state: 'HIGH' }, reason: 'Discharge valve must be open', enabled: true },
  { id: 'crit-3', target: 'DO1', action: 'BOTH', condition: { source: 'CRITICAL_ALARM' }, reason: 'Hold on critical alarm', enabled: false },
  { id: 'bad', target: 'DO17', action: 'ON', condition: { source: 'AI', channel: 'AI1', operator: '<', value: 1 }, reason: 'x' },
  { id: 'bad2', target: 'DO1', action: 'ON', condition: { source: 'AI', channel: 'AI1', operator: '==', value: 1 }, reason: 'x' },
];
const rules = il.pickInterlocks(raw);
const live = (aiV, di, critical = false) => ({ state: { aiV, di }, channels, hasActiveCriticalAlarm: critical });

describe('interlock preview (mirrors the backend)', () => {
  test('API rules are sanitised; malformed ones dropped', () => {
    assert.deepEqual(rules.map((r) => r.id), ['dry-run-1', 'valve-2', 'crit-3']);
    assert.equal(rules[2].type, 'INTERLOCK', 'type defaults to INTERLOCK');
    assert.equal(rules[2].enabled, false);
    assert.deepEqual(il.pickInterlocks('nope'), []);
  });

  test('interlock on a scaled AI value; ON only; disabled rules ignored', () => {
    const hits = il.evaluateInterlocks(rules, 'DO1', true, live([0.3, 0], [false, false, false, false]));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].reason, 'Dry-run protection: tank level below 15%');
    assert.equal(hits[0].condition, 'AI1 Tank Level < 15 %');
    assert.equal(hits[0].observed, '10 %');
    assert.equal(il.evaluateInterlocks(rules, 'DO1', false, live([0.3, 0], [])).length, 0, 'OFF allowed (crit rule disabled)');
    assert.equal(il.evaluateInterlocks(rules, 'DO1', true, live([1.5, 0], [])).length, 0, '50 % allowed');
  });

  test('permissive blocks until its condition is true', () => {
    assert.equal(il.evaluateInterlocks(rules, 'DO2', true, live([1, 1], [false, false, false, false])).length, 1);
    assert.equal(il.evaluateInterlocks(rules, 'DO2', true, live([1, 1], [false, false, true, false])).length, 0);
    assert.equal(il.describeRule(rules[1], channels), 'Allow DO2 ON only while DI3 Valve Open is HIGH');
    assert.equal(il.describeRule(rules[0], channels), 'Block DO1 ON while AI1 Tank Level < 15 %');
  });

  test('fail-safe: no live telemetry or unknown alarm state shows as blocked', () => {
    const noLive = il.evaluateInterlocks(rules, 'DO1', true, { state: null, channels, hasActiveCriticalAlarm: false });
    assert.equal(noLive.length, 1);
    assert.equal(noLive[0].failSafe, true);
    assert.equal(noLive[0].observed, 'no live telemetry');
    const crit = il.pickInterlocks([{ ...raw[2], enabled: true }]);
    assert.equal(il.evaluateInterlocks(crit, 'DO1', false, live([1, 1], [], null))[0].failSafe, true);
    assert.equal(il.evaluateInterlocks(crit, 'DO1', false, live([1, 1], [], true)).length, 1);
    assert.equal(il.evaluateInterlocks(crit, 'DO1', false, live([1, 1], [], false)).length, 0);
  });

  test('409 INTERLOCK_BLOCKED bodies are parsed defensively', () => {
    const hits = il.hitsFromError({ code: 'INTERLOCK_BLOCKED', interlocks: [{ id: 'a', reason: 'Dry run', condition: 'AI1 < 15 %', observed: '10 %', failSafe: false }, null, 'x'] });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].reason, 'Dry run');
    assert.deepEqual(il.hitsFromError({}), []);
  });

  test('the DO panel and command dialog show and enforce the preview; the server message is rendered', () => {
    const panel = src('../src/components/controllers/detail/DigitalIoPanel.tsx');
    assert.match(panel, /disabled=\{!!control\.blockedReason \|\| !known \|\| blockingNext\.length > 0\}/);
    assert.match(panel, /blocked by interlock/);
    assert.match(panel, /blocked for safety/);
    const dialog = src('../src/components/controllers/detail/OutputCommandDialog.tsx');
    assert.match(dialog, /r\.code === 'INTERLOCK_BLOCKED'/);
    assert.match(dialog, /hitsFromError\(r\.body\)/);
    assert.match(dialog, /Not sent — blocked by/);
    const page = src('../src/app/scada/controllers/[id]/page.tsx');
    assert.match(page, /state: link === 'live' && state \? state : null/, 'fail-safe preview without live data');
    assert.match(page, /interlocks=\{interlockViews\}/);
  });
});

describe('interlock editor and roles', () => {
  const io = { di: 4, do: 4, ai: 2 };
  test('form validation and payload', () => {
    const f = { ...il.newRuleForm(), value: '15', reason: 'Dry-run protection' };
    assert.deepEqual(il.validateRuleForm(f, io), {});
    assert.deepEqual(il.formToRule(f), { target: 'DO1', action: 'ON', type: 'INTERLOCK', condition: { source: 'AI', channel: 'AI1', operator: '<', value: 15 }, reason: 'Dry-run protection', enabled: true });
    assert.ok(il.validateRuleForm({ ...f, value: 'abc' }, io).value);
    assert.ok(il.validateRuleForm({ ...f, reason: '  ' }, io).reason);
    assert.ok(il.validateRuleForm({ ...f, channel: 'AI3' }, io).channel);
    assert.ok(il.validateRuleForm({ ...f, target: 'DO5' }, io).target);
    const dif = { ...f, source: 'DI', channel: 'DI3', state: 'LOW' };
    assert.deepEqual(il.formToRule(dif).condition, { source: 'DI', channel: 'DI3', state: 'LOW' });
    assert.deepEqual(il.formToRule({ ...f, source: 'CRITICAL_ALARM', channel: '' }).condition, { source: 'CRITICAL_ALARM' });
    const back = il.ruleToForm(rules[0]);
    assert.equal(back.id, 'dry-run-1');
    assert.equal(il.formToRule(back).id, 'dry-run-1', 'edits keep the rule id');
  });

  test('only engineer / admin / super_admin may edit (same list as the backend)', () => {
    const backend = src('../../backend/src/controllers/controllerDeviceController.ts');
    const m = backend.match(/export const INTERLOCK_CONFIG_ROLES: readonly string\[\] = \[([^\]]+)\]/);
    assert.ok(m);
    assert.deepEqual([...il.INTERLOCK_CONFIG_ROLES].sort(), m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean).sort());
    for (const r of ['engineer', 'admin', 'super_admin']) assert.equal(il.canConfigureInterlocks(r), true, r);
    for (const r of ['supervisor', 'ews', 'ows', 'operator', 'viewer', null]) assert.equal(il.canConfigureInterlocks(r), false, String(r));
    const page = src('../src/app/scada/controllers/[id]/page.tsx');
    assert.match(page, /\{canEditInterlocks && sections\.do && \(\s*<button/);
    assert.match(page, /\{interlocksOpen && canEditInterlocks && \(/);
  });
});

describe('report filters and export helpers', () => {
  const scope = { projectId: 'p'.repeat(24), plantId: 'q'.repeat(24), siteId: '' };
  const base = { type: 'telemetry', format: 'csv', scope, from: new Date('2026-12-05T00:00:00Z'), to: new Date('2026-12-05T12:00:00Z'), utcOffset: 330 };

  test('query: most specific hierarchy level, controller, ISO range and offset', () => {
    const q = new URLSearchParams(rep.reportQuery(base));
    assert.equal(q.get('format'), 'csv');
    assert.equal(q.get('plantId'), 'q'.repeat(24));
    assert.equal(q.get('projectId'), null, 'plant implies its project');
    assert.equal(q.get('from'), '2026-12-05T00:00:00.000Z');
    assert.equal(q.get('utcOffset'), '330');
    const q2 = new URLSearchParams(rep.reportQuery({ ...base, scope: { projectId: 'none', plantId: '', siteId: '' }, controllerId: 'a'.repeat(24), format: 'pdf' }));
    assert.equal(q2.get('projectId'), 'none');
    assert.equal(q2.get('controllerId'), 'a'.repeat(24));
    assert.equal(q2.get('format'), 'pdf');
    assert.equal(new URLSearchParams(rep.reportQuery({ ...base, scope: { projectId: '', plantId: '', siteId: '' } })).get('siteId'), null);
  });

  test('range validation mirrors the backend limits', () => {
    const now = new Date('2026-12-05T12:00:00Z');
    const back = (days) => new Date(now.getTime() - days * 86_400_000);
    assert.equal(rep.validateReportRange('telemetry', back(30), now), null);
    assert.match(rep.validateReportRange('telemetry', back(32), now), /31 days/);
    assert.equal(rep.validateReportRange('alarms', back(300), now), null);
    assert.match(rep.validateReportRange('health', back(400), now), /366 days/);
    assert.match(rep.validateReportRange('alarms', now, back(1)), /before/);
    assert.match(rep.validateReportRange('alarms', null, now), /Choose/);
    const backend = src('../../backend/src/services/reports/controllerReports.ts');
    assert.match(backend, /alarms: \{ defaultMs: 30 \* 86_400_000, maxMs: 366 \* 86_400_000 \}/);
    assert.match(backend, /telemetry: \{ defaultMs: 24 \* 3_600_000, maxMs: \(HISTORY_RETENTION_DAYS \+ 1\) \* 86_400_000 \}/);
  });

  test('presets, local date inputs, file names', () => {
    const now = new Date('2026-12-05T12:00:00Z');
    const r = rep.presetRange('7d', now);
    assert.equal(now.getTime() - r.from.getTime(), 7 * 86_400_000);
    const d = new Date(2026, 11, 5, 9, 7);
    assert.equal(rep.toLocalInput(d), '2026-12-05T09:07');
    assert.equal(rep.fromLocalInput('2026-12-05T09:07').getTime(), d.getTime());
    assert.equal(rep.fromLocalInput('yesterday'), null);
    assert.equal(rep.filenameFromDisposition('attachment; filename="controller-alarms_20261205_1330.xlsx"', 'x.xlsx'), 'controller-alarms_20261205_1330.xlsx');
    assert.equal(rep.filenameFromDisposition('attachment; filename="../../evil.exe"', 'fallback.csv'), 'fallback.csv');
    assert.equal(rep.filenameFromDisposition(null, 'fallback.pdf'), 'fallback.pdf');
  });

  test('the Reports page offers the real controller exports, with a subpage permission kept in sync', () => {
    const page = src('../src/app/reports/page.tsx');
    assert.match(page, /\{ id: 'controllers', label: '4G Controllers'/);
    assert.match(page, /<ControllerReportsPanel \/>/);
    const panel = src('../src/components/reports/ControllerReportsPanel.tsx');
    assert.match(panel, /<HierarchyScopeFilter \/>/);
    assert.match(panel, /REPORT_FORMATS\.map/);
    assert.ok(!/SAMPLE|mock/i.test(panel), 'no mock data');
    // The module catalogue lives in the shared permission files (User.ts / useRole.ts re-export it).
    for (const f of ['../../backend/src/models/modulePermissions.ts', '../src/lib/modulePermissions.ts']) {
      assert.match(src(f), /reports: \['reports\.controllers', 'reports\.ground_monitoring', 'reports\.pump', 'reports\.electrical', 'reports\.oms', 'reports\.rssi'\]/, f);
    }
  });
});
