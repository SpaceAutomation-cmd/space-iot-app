// Security Phase 1 frontend checks: role-gated equipment controls (Phase 0 follow-up), valve
// automation flag (H3) and hydration-safe auth-token detection (M5).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import {
  canControlEquipment, EQUIPMENT_CONTROL_ROLES, VALVE_AUTOMATION_ENABLED, AUTOMATION_DISABLED_NOTICE,
} from '../src/lib/equipmentControl.ts';
import { CONTROLLER_CONTROL_ROLES } from '../src/lib/controllerRegistry.ts';
import { useHasStoredToken } from '../src/hooks/useHasStoredToken.ts';

describe('role-gated equipment controls', () => {
  test('only control roles may operate valves, relays and downlinks', () => {
    for (const r of ['super_admin', 'admin', 'engineer', 'supervisor', 'ews', 'ows']) assert.equal(canControlEquipment(r), true, r);
    for (const r of ['operator', 'viewer', 'wua', 'survey', 'quality_assurance', 'executive_mechanic', 'executive_electrical', 'executive_civil', '', null, undefined]) {
      assert.equal(canControlEquipment(r), false, String(r));
    }
  });

  test('same role list as the backend CONTROL_ROLES and the 4G controller UI', () => {
    const backend = readFileSync(new URL('../../backend/src/models/User.ts', import.meta.url), 'utf8');
    const m = backend.match(/export const CONTROL_ROLES: UserRole\[\] = \[([^\]]+)\]/);
    assert.ok(m, 'backend CONTROL_ROLES found');
    const backendRoles = m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean).sort();
    assert.deepEqual([...EQUIPMENT_CONTROL_ROLES].sort(), backendRoles);
    assert.deepEqual([...EQUIPMENT_CONTROL_ROLES].sort(), [...CONTROLLER_CONTROL_ROLES].sort());
  });

  test('valve automation stays disabled in the UI while the backend refuses it', () => {
    const backend = readFileSync(new URL('../../backend/src/controllers/valveController.ts', import.meta.url), 'utf8');
    assert.match(backend, /export const VALVE_AUTOMATION_ENABLED = false;/);
    assert.equal(VALVE_AUTOMATION_ENABLED, false);
    assert.match(AUTOMATION_DISABLED_NOTICE, /not enabled/);
  });
});

describe('M5 — hydration-safe token detection', () => {
  test('server render never reads localStorage: logged-out markup even when a token is stored', () => {
    const reads = [];
    globalThis.window = globalThis;
    globalThis.localStorage = { getItem: (k) => { reads.push(k); return 'a-stored-token'; } };
    try {
      const Probe = () => createElement('span', null, useHasStoredToken() ? 'logged-in' : 'logged-out');
      const html = renderToString(createElement(Probe));
      assert.match(html, /logged-out/);
      assert.deepEqual(reads, [], 'localStorage must not be read during render');
    } finally {
      delete globalThis.localStorage;
      delete globalThis.window;
    }
  });

  test('the home page no longer reads localStorage during render', () => {
    const src = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
    assert.ok(!/localStorage/.test(src.replace(/\/\/.*$/gm, '')), 'app/page.tsx must not touch localStorage directly');
    assert.match(src, /useHasStoredToken\(\)/);
  });
});

describe('M6 — documents page is honest', () => {
  test('no sample documents and no fake upload', () => {
    const src = readFileSync(new URL('../src/app/documents/page.tsx', import.meta.url), 'utf8');
    for (const banned of ['SAMPLE_DOCS', 'UploadModal', 'Ahmed Khan', '.pdf']) assert.ok(!src.includes(banned), banned);
    assert.match(src, /not available yet/);
  });
});
