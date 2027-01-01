// The valve manifold feature is removed from the website: /scada is a landing page for the remaining
// SCADA screens, old links redirect, and no screen calls the removed API.
import './helpers/tsResolve.mjs';
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { configureStore } from '@reduxjs/toolkit';
import { loadComponent, cleanupComponents } from './helpers/componentHarness.mjs';
import { mount, findAll, textOf } from './helpers/hookRuntime.mjs';

const require = createRequire(import.meta.url);
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const read = (rel) => readFileSync(SRC + rel, 'utf8').replace(/\r\n/g, '\n');
const P = await import('../src/lib/modulePermissions.ts');
after(cleanupComponents);

describe('/scada landing page', async () => {
  const { ScadaHub, SCADA_SCREENS } = await loadComponent('components/scada/ScadaHub.tsx', {
    fakes: { '@/hooks/useRole': 'data:text/javascript,export const useRole = () => ({ canAccessModule: (k) => globalThis.__modules.includes(k) });' },
  });
  const render = async (modules) => {
    globalThis.__modules = modules;
    const h = mount(ScadaHub, configureStore({ reducer: (s = {}) => s }));
    const tree = await h.settle();
    const out = { hrefs: findAll(tree, (n) => n.props?.href).map((n) => n.props.href), text: textOf(tree) };
    h.unmount();
    return out;
  };

  test('every screen exists, and every SCADA module screen is listed', () => {
    for (const s of SCADA_SCREENS) assert.ok(existsSync(`${SRC}app${s.href}/page.tsx`), s.href);
    for (const r of P.SCADA_MODULE_ROUTES) assert.ok(SCADA_SCREENS.some((s) => s.href === r.href && s.modules.includes(r.module)), r.href);
  });

  test('only screens of the modules the user has', async () => {
    assert.deepEqual((await render(['scada.ground_monitoring'])).hrefs, ['/scada/ground-monitoring', '/sld', '/command-area-map']);
    assert.deepEqual((await render(['scada.hierarchy'])).hrefs, ['/scada/hierarchy']);
    const none = await render([]);
    assert.deepEqual(none.hrefs, []);
    assert.match(none.text, /No SCADA screens are enabled/);
  });

  test('the page needs the SCADA page permission', () => {
    assert.match(read('app/scada/page.tsx'), /<RoleGuard permission="scada" showDenied>/);
  });
});

describe('nothing leads to the removed screens or calls the removed API', () => {
  test('old links redirect', async () => {
    const make = require('../next.config.js');
    const config = typeof make === 'function' ? make('phase-development-server', { defaultConfig: {} }) : make;
    const redirects = await config.redirects();
    assert.deepEqual(redirects.map((r) => [r.source, r.destination, r.permanent]), [['/manifolds/:path*', '/scada', false], ['/oms/:path*', '/dashboard', false]]);
  });

  test('source files', () => {
    for (const f of readdirSync(SRC, { recursive: true }).map(String).filter((n) => /\.tsx?$/.test(n))) {
      assert.doesNotMatch(read(f), /\/manifolds|\/api\/(valves|components)|['"`]\/oms|manifoldSlice|joinManifold|manifoldStatus/, f);
    }
  });

  test('the Admin Panel does not offer the retired permission keys, which stay valid', () => {
    for (const k of P.RETIRED_PERMISSIONS) assert.ok(P.ALL_PAGES.includes(k) || P.ALL_SUBPAGES.includes(k), k);
    const form = read('components/admin/AdminUserForms.tsx');
    assert.match(form, /inScope\(p\) && !RETIRED_PERMISSIONS\.includes\(p\)/);
    assert.match(form, /\.filter\(k => !RETIRED_PERMISSIONS\.includes\(k\)\)/);
  });
});
