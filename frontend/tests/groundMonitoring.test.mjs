// SCADA › Ground Monitoring: the static Groundwater Monitor V2 dashboard in
// public/ground-monitoring/, the authenticated iframe wrapper page, navigation / breadcrumb, and
// the frame headers (only /ground-monitoring/* may be framed, and only by this origin).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const require = createRequire(import.meta.url);

describe('Ground Monitoring', () => {
  test('the dashboard is served from its own public folder', () => {
    const file = new URL('../public/ground-monitoring/index.html', import.meta.url);
    assert.ok(existsSync(file), 'public/ground-monitoring/index.html exists');
    const html = readFileSync(file, 'utf8');
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<title>[^<]+<\/title>/);
  });

  test('authenticated wrapper page: Ground Monitoring module, titled iframe, open-in-new-tab action', () => {
    const page = src('../src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /const GROUND_MONITORING_SRC = '\/ground-monitoring\/index\.html'/);
    assert.match(page, /<RoleGuard permission="scada" subpage="ground_monitoring" showDenied>/);
    assert.match(page, /<iframe\s+src=\{GROUND_MONITORING_SRC\}\s+title="Ground Monitoring"/);
    assert.match(page, /href=\{GROUND_MONITORING_SRC\}\s+target="_blank"\s+rel="noopener noreferrer"/);
    assert.match(page, /Open Fullscreen \/ New Tab/);
  });

  test('sidebar item under SCADA and SCADA › Ground Monitoring breadcrumb', () => {
    const sidebar = src('../src/components/AppSidebar.tsx');
    assert.match(sidebar, /\{ label: 'Ground Monitoring', href: '\/scada\/ground-monitoring', icon: Droplets, permission: 'scada', module: 'scada\.ground_monitoring' \}/);
    const topbar = src('../src/components/AppTopBar.tsx');
    const entry = topbar.indexOf("{ prefix: '/scada/ground-monitoring', label: 'Ground Monitoring', icon: Droplets, parent: { label: 'SCADA', href: '/scada' } }");
    assert.ok(entry > 0, 'route meta entry');
    assert.ok(entry < topbar.indexOf("{ prefix: '/scada',"), "must come before the generic '/scada' entry (first match wins)");
  });

  test('next.config.js: everything stays DENY except /ground-monitoring/*, which only this origin may frame', async () => {
    // next.config.js exports the function form (phase-aware API URL check); dev phase = plain config.
    const config = require('../next.config.js')('phase-development-server');
    const rules = await config.headers();
    const valueFor = (source, key) => rules.find((r) => r.source === source)?.headers.find((h) => h.key === key)?.value;
    assert.equal(valueFor('/:path((?!ground-monitoring/).*)', 'X-Frame-Options'), 'DENY');
    assert.equal(valueFor('/ground-monitoring/:path*', 'X-Frame-Options'), 'SAMEORIGIN');
    assert.equal(valueFor('/ground-monitoring/:path*', 'Content-Security-Policy'), "frame-ancestors 'self'");
    const frameRules = rules.filter((r) => r.headers.some((h) => h.key === 'X-Frame-Options'));
    assert.equal(frameRules.length, 2, 'no other X-Frame-Options rule');
    assert.ok(valueFor('/:path*', 'X-Content-Type-Options'), 'nosniff still applies everywhere');
  });

  test('vercel.json mirrors the same frame rules', () => {
    const vercel = JSON.parse(src('../vercel.json'));
    const valueFor = (source, key) => vercel.headers.find((r) => r.source === source)?.headers.find((h) => h.key === key)?.value;
    assert.equal(valueFor('/((?!ground-monitoring/).*)', 'X-Frame-Options'), 'DENY');
    assert.equal(valueFor('/ground-monitoring/(.*)', 'X-Frame-Options'), 'SAMEORIGIN');
    assert.equal(valueFor('/ground-monitoring/(.*)', 'Content-Security-Policy'), "frame-ancestors 'self'");
    assert.equal(vercel.headers.filter((r) => r.headers.some((h) => h.key === 'X-Frame-Options')).length, 2);
    // Same path semantics as path-to-regexp's compiled form.
    const deny = /^\/((?!ground-monitoring\/).*)$/;
    for (const p of ['/', '/scada', '/scada/ground-monitoring', '/login', '/ground-monitoringX']) assert.ok(deny.test(p), p);
    assert.equal(deny.test('/ground-monitoring/index.html'), false);
  });
});
