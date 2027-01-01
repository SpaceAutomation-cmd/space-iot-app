// Batch 3 — realtime, UI stability and deploy config.
// Components run for real under tests/helpers/hookRuntime.mjs (hook semantics + a real Redux store,
// stubbed fetch, recording socket): HierarchyScopeFilter must not loop on an empty or
// failing API. Every "pre-fix" check re-creates the
// old code with `transform` to prove the harness would have caught the bug.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import ts from 'typescript';
import './helpers/tsResolve.mjs';

// ─── Browser globals (before the modules load) ─────────────────────────────────
const mem = new Map();
globalThis.window = globalThis;
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
};

const { loadComponent, cleanupComponents } = await import('./helpers/componentHarness.mjs');
const { mount, findAll, textOf } = await import('./helpers/hookRuntime.mjs');
const fakeSocket = await import('./helpers/fakeSocket.mjs');
const { configureStore } = await import('@reduxjs/toolkit');
const hierarchySlice = await import('../src/store/slices/hierarchySlice.ts');
const controllerSlice = await import('../src/store/slices/controllerSlice.ts');
const consoleSlice = await import('../src/store/slices/consoleSlice.ts');
const flagsLib = await import('../src/lib/controllerFeatureFlags.ts');
const { reportRowCount, downloadReport } = await import('../src/lib/reportDownload.ts');
const { describeFailedLoads } = await import('../src/lib/failedLoads.ts');

const FAKE_SOCKET = new URL('./helpers/fakeSocket.mjs', import.meta.url).href;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const require = createRequire(import.meta.url);

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/**
 * Installs a fetch stub; returns the list of requested URLs. Answers after a short delay, like a
 * network: the component renders its "loading" state before the response lands (as in a browser).
 */
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    await new Promise((r) => setTimeout(r, 3));
    return handler(url, init);
  };
  return calls;
}
const count = (calls, re) => calls.filter((u) => re.test(u)).length;

after(() => cleanupComponents());

describe('P2-4 — Socket.IO event names line up', () => {
  const files = (dir, exts) => {
    const out = [];
    const walk = (d) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== '__tests__') walk(p); }
        else if (exts.some((e) => name.endsWith(e))) out.push(p);
      }
    };
    walk(dir);
    return out;
  };
  const collect = (paths, regexes) => {
    const names = new Set();
    for (const p of paths) {
      const code = readFileSync(p, 'utf8');
      for (const re of regexes) for (const m of code.matchAll(re)) names.add(m[1]);
    }
    return names;
  };
  const backendEmits = collect(files(join(ROOT, 'backend/src'), ['.ts']), [
    /\.emit\(\s*'([A-Za-z]+)'/g,                           // io.to(room).emit('x', …)
    /\bemit(?:To)?\([^'\n]*?,\s*'([A-Za-z]+)'/g,           // emitTo(deviceId, 'x', …) / deps.emit(room, 'x', …)
    /_EVENT\s*=\s*'([A-Za-z]+)'/g,                         // PENDING_INBOX_EVENT = 'x'
  ]);
  const NOT_SOCKET = new Set(['connect', 'disconnect', 'connect_error', 'change', 'scroll', 'error']);
  const frontendListens = [...collect(files(join(ROOT, 'frontend/src'), ['.ts', '.tsx']), [/\.on\(\s*'([A-Za-z_]+)'/g])]
    .filter((n) => !NOT_SOCKET.has(n));

  test('every event a screen listens to is emitted by the backend', () => {
    const missing = frontendListens.filter((n) => !backendEmits.has(n));
    assert.deepEqual(missing, [], `listeners without an emitter: ${missing.join(', ')}`);
  });

  test('the audited events are both emitted and listened to; deviceUplink is gone', () => {
    for (const ev of ['deviceTelemetry', 'networkDeviceStatus', 'controlAck', 'deviceData']) {
      assert.ok(backendEmits.has(ev), `backend emits ${ev}`);
      assert.ok(frontendListens.includes(ev), `a screen listens to ${ev}`);
    }
    assert.equal(frontendListens.includes('deviceUplink'), false);
    assert.equal(backendEmits.has('deviceUplink'), false);
  });

  test('device screens read the single deviceData event and controlAck', () => {
    const card = read('frontend/src/components/ModernDeviceCard.tsx');
    assert.match(card, /socket\.on\('controlAck'/);
    const devicePage = read('frontend/src/app/devices/[id]/page.tsx');
    assert.match(devicePage, /socket\.on\('controlAck'/);
    const gsm = read('frontend/src/components/network-devices/GSMCard.tsx');
    assert.match(gsm, /socket\.on\('networkDeviceStatus'/);
    assert.match(gsm, /status=\{live\.status \?\? device\.status\}/);
  });
});

describe('P2-4 — console widgets receive the aligned payloads', () => {
  const widget = (widgetId, path) => ({ widgetId, type: 'value', label: widgetId, color: '#fff', dataSource: { path }, layout: { x: 0, y: 0, w: 1, h: 1 } });
  let useConsoleSocket;
  before(async () => {
    ({ useConsoleSocket } = await loadComponent('hooks/useConsoleSocket.ts', { real: ['@/store/slices/consoleSlice'], fakes: { '@/lib/socket': FAKE_SOCKET } }));
  });
  const run = async (dashboard) => {
    fakeSocket.sockets.length = 0;
    const store = configureStore({ reducer: { console: consoleSlice.default } });
    const h = mount(() => { useConsoleSocket(dashboard); return null; }, store);
    await h.settle();
    const socket = fakeSocket.sockets[0];
    const value = (id) => store.getState().console.widgetValues[id]?.displayValue;
    return { h, socket, value };
  };

  test('deviceTelemetry: flat and nested payloads reach the widgets', async () => {
    const { h, socket, value } = await run({ _id: 'd1', name: 'M', deviceRef: { deviceType: 'mqtt', deviceId: 'dev-1' }, widgets: [widget('pt1', 'pt1')], isPublic: false });
    assert.deepEqual(socket.emits[0], ['joinDevice', 'dev-1']);
    socket.fire('deviceTelemetry', { deviceId: 'dev-1', receivedAt: 'x', pt1: 3.5, pt2: null, tamper: false });
    assert.equal(value('pt1'), 3.5, 'flat payload (no nested data)');
    socket.fire('deviceTelemetry', { deviceId: 'dev-1', data: { pt1: 4 } });
    assert.equal(value('pt1'), 4, 'legacy nested payload still accepted');
    h.unmount();
  });

  test('a dashboard saved for a removed manifold still opens: no room to join, no error', async () => {
    const { h, socket, value } = await run({ _id: 'd0', name: 'Old', deviceRef: { deviceType: 'manifold', manifoldId: 'MF-01' }, widgets: [widget('pt1', 'pt1')], isPublic: false });
    assert.deepEqual(socket.emits, []);
    assert.equal(value('pt1'), undefined);
    h.unmount();
  });

  test('wifi dashboard: networkDeviceStatus for this device only; mqtt dashboard: flat deviceData fields', async () => {
    let { h, socket, value } = await run({ _id: 'd2', name: 'W', deviceRef: { deviceType: 'wifi', deviceId: 'n1' }, widgets: [widget('status', 'status')], isPublic: false });
    socket.fire('networkDeviceStatus', { deviceId: 'other', status: 'offline' });
    assert.equal(value('status'), undefined, 'another device is ignored');
    socket.fire('networkDeviceStatus', { deviceId: 'n1', status: 'online' });
    assert.equal(value('status'), 'online');
    h.unmount();

    ({ h, socket, value } = await run({ _id: 'd3', name: 'Q', deviceRef: { deviceType: 'mqtt', deviceId: 'dev-9' }, widgets: [widget('pressure', 'pressure'), widget('temp', 'temperature')], isPublic: false }));
    socket.fire('deviceData', { deviceId: 'dev-9', pressure: 1.25, temperature: 20, timestamp: 'x', data: { temperature: 21, humidity: 40, value: 1, timestamp: 'x' } });
    assert.equal(value('pressure'), 1.25, 'flat SCADA field');
    assert.equal(value('temp'), 21, 'nested data wins for the legacy fields');
    h.unmount();
  });
});

// ─── P2-5: HierarchyScopeFilter ────────────────────────────────────────────────

describe('P2-5 — HierarchyScopeFilter: no tight retry loop', () => {
  const TREE = /\/api\/hierarchy\/tree$/;
  const loadFilter = (transform) => loadComponent('components/hierarchy/HierarchyScopeFilter.tsx', {
    real: ['@/store/slices/hierarchySlice', '@/lib/hierarchy'],
    transform,
  });
  const newStore = () => configureStore({ reducer: { hierarchy: hierarchySlice.default } });
  let Filter;
  before(async () => { ({ HierarchyScopeFilter: Filter } = await loadFilter()); });

  for (const [label, handler] of [
    ['500', () => json(500, { error: 'boom' })],
    ['429', () => json(429, { error: 'Too many requests' }, { 'Retry-After': '60' })],
    ['network error', () => { throw new TypeError('Failed to fetch'); }],
  ]) {
    test(`${label}: one request, the error with a Retry button, one more per Retry`, async () => {
      const calls = stubFetch(handler);
      const store = newStore();
      const h = mount(Filter, store);
      let tree = await h.settle();
      assert.equal(count(calls, TREE), 1, 'no automatic retry');
      assert.ok(store.getState().hierarchy.error, 'error recorded');
      assert.match(textOf(tree), /Project filter unavailable/);
      const retry = findAll(tree, (n) => n.type === 'button' && /Retry/.test(textOf(n)));
      assert.equal(retry.length, 1);
      retry[0].props.onClick();
      tree = await h.settle();
      assert.equal(count(calls, TREE), 2);
      h.unmount();
    });
  }

  test('a second filter on the page (shared store) does not refetch a failed tree in a loop', async () => {
    const calls = stubFetch(() => json(500, {}));
    const store = newStore();
    const a = mount(Filter, store);
    const b = mount(Filter, store);
    await a.settle();
    await b.settle();
    assert.ok(count(calls, TREE) <= 2, `one attempt per mounted filter at most (got ${count(calls, TREE)})`);
    a.unmount(); b.unmount();
  });

  test('success: loaded once, renders the selects', async () => {
    const calls = stubFetch(() => json(200, { projects: [{ id: 'p1', name: 'Alpha', status: 'active', plants: [] }] }));
    const h = mount(Filter, newStore());
    const tree = await h.settle();
    assert.equal(count(calls, TREE), 1);
    assert.equal(findAll(tree, (n) => n.type === 'select').length, 3);
    h.unmount();
  });

  test('harness sanity: the pre-fix effect DOES loop on a 500', async () => {
    const { HierarchyScopeFilter: Old } = await loadFilter((src) => src.replace(
      /const attempted = useRef\(false\);\n  useEffect\(\(\) => \{\n[\s\S]*?\}, \[loaded, loading, dispatch\]\);/,
      'useEffect(() => { if (!loaded && !loading) dispatch(fetchHierarchyTree()); }, [loaded, loading, dispatch]);',
    ));
    const calls = stubFetch(() => json(500, {}));
    const h = mount(Old, newStore());
    await h.settle({ maxRounds: 12 }).catch(() => undefined);
    h.unmount();
    assert.ok(count(calls, TREE) >= 3, `old code requested ${count(calls, TREE)} times`);
  });
});

// ─── P1-7: controller switches ─────────────────────────────────────────────────

describe('P1-7 — controller switches: slice, warnings, banner', () => {
  test('pickFeatureFlags copies booleans only and keeps previous values otherwise', () => {
    const prev = { controllerMqttSubscribe: null, controllerCommandsEnabled: null };
    assert.deepEqual(controllerSlice.pickFeatureFlags({ controllerMqttSubscribe: false, controllerCommandsEnabled: true }, prev), { controllerMqttSubscribe: false, controllerCommandsEnabled: true });
    assert.deepEqual(controllerSlice.pickFeatureFlags({ controllerMqttSubscribe: 'false', controllerCommandsEnabled: 1 }, prev), prev);
    assert.deepEqual(controllerSlice.pickFeatureFlags(null, { controllerMqttSubscribe: true, controllerCommandsEnabled: false }), { controllerMqttSubscribe: true, controllerCommandsEnabled: false });
  });

  test('fetchControllers stores the flags from GET /api/controllers', async () => {
    stubFetch(() => json(200, { controllers: [], thresholds: {}, controllerMqttSubscribe: false, controllerCommandsEnabled: false }));
    const store = configureStore({ reducer: { controllers: controllerSlice.default } });
    assert.deepEqual(store.getState().controllers.featureFlags, { controllerMqttSubscribe: null, controllerCommandsEnabled: null });
    await store.dispatch(controllerSlice.fetchControllers());
    assert.deepEqual(store.getState().controllers.featureFlags, { controllerMqttSubscribe: false, controllerCommandsEnabled: false });
  });

  test('warnings: one per switch that is off; none while unknown or on', () => {
    const w = flagsLib.controllerConfigWarnings;
    assert.deepEqual(w({ controllerMqttSubscribe: null, controllerCommandsEnabled: null }), []);
    assert.deepEqual(w({ controllerMqttSubscribe: true, controllerCommandsEnabled: true }), []);
    const both = w({ controllerMqttSubscribe: false, controllerCommandsEnabled: false });
    assert.deepEqual(both.map((x) => x.key), ['subscribe', 'commands']);
    assert.match(both[0].text, /shown as offline/);
    assert.match(both[0].text, /CONTROLLER_MQTT_SUBSCRIBE/);
    assert.match(both[1].text, /CONTROLLER_COMMANDS_ENABLED/);
    assert.match(both[1].text, /refused/);
  });

  test('ControllerConfigBanner: non-blocking status notice on both controller screens', async () => {
    const { ControllerConfigBanner } = await loadComponent('components/controllers/ControllerConfigBanner.tsx', { real: ['@/lib/controllerFeatureFlags'] });
    const store = configureStore({ reducer: { controllers: controllerSlice.default } });
    let h = mount(() => ControllerConfigBanner({}), store);
    assert.equal(await h.settle(), null, 'nothing until the flags are known');
    h.unmount();
    stubFetch(() => json(200, { controllers: [], controllerMqttSubscribe: false, controllerCommandsEnabled: false }));
    await store.dispatch(controllerSlice.fetchControllers());
    h = mount(() => ControllerConfigBanner({}), store);
    const tree = await h.settle();
    assert.equal(tree.props.role, 'status');
    assert.equal(findAll(tree, (n) => n.type === 'button').length, 0, 'informational only, nothing to dismiss or block');
    assert.match(textOf(tree), /Controller telemetry is not reaching this server/);
    assert.match(textOf(tree), /Output commands are disabled on this server/);
    h.unmount();
    for (const page of ['frontend/src/app/scada/controllers/page.tsx', 'frontend/src/app/scada/controllers/[id]/page.tsx']) {
      assert.match(read(page), /<ControllerConfigBanner \/>/, page);
    }
  });
});

// ─── P2-6 / P3: components defined at module level ─────────────────────────────

describe('P2-6 / P3 — no component defined inside another component', () => {
  /** Capitalised functions declared inside another function = a new component type per render. */
  const nestedComponents = (rel) => {
    const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found = [];
    const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);
    const visit = (node, inside) => {
      if (inside) {
        if (ts.isFunctionDeclaration(node) && node.name && /^[A-Z]/.test(node.name.text)) found.push(node.name.text);
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /^[A-Z]/.test(node.name.text)
          && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) found.push(node.name.text);
      }
      ts.forEachChild(node, (c) => visit(c, inside || isFn(node)));
    };
    visit(sf, false);
    const topLevel = sf.statements.filter(ts.isFunctionDeclaration).map((f) => f.name?.text);
    return { found, topLevel };
  };

  test('AppSidebar: SidebarInner is a module-level component', () => {
    const { found, topLevel } = nestedComponents('frontend/src/components/AppSidebar.tsx');
    assert.deepEqual(found, []);
    assert.ok(topLevel.includes('SidebarInner'));
  });

  test('CredentialsDialog: CopyButton is a module-level component', () => {
    const rel = 'frontend/src/components/controllers/CredentialsDialog.tsx';
    const { found, topLevel } = nestedComponents(rel);
    assert.deepEqual(found, []);
    assert.ok(topLevel.includes('CopyButton'));
    assert.match(read(rel), /<CopyButton label="username" value=\{result\.credentials\.username\} copied=\{copied === 'username'\} onCopy=\{copy\} \/>/);
  });

  test('AppSidebar keeps the same SidebarInner component type across re-renders', async () => {
    const { AppSidebar } = await loadComponent('components/AppSidebar.tsx');
    const store = configureStore({ reducer: { auth: (s = { user: { name: 'Ada Op', email: 'a@example.com', role: 'operator' } }) => s } });
    const h = mount(AppSidebar, store);
    let tree = await h.settle();
    const innerType = () => findAll(h.tree, (n) => n.type?.name === 'SidebarInner').map((n) => n.type);
    const before = innerType();
    assert.equal(before.length, 1, 'desktop sidebar rendered');
    const toggle = findAll(tree, (n) => n.props['aria-label'] === 'Collapse sidebar')[0];
    toggle.props.onClick();   // state change → AppSidebar re-renders
    tree = await h.settle();
    assert.ok(findAll(tree, (n) => n.props['aria-label'] === 'Expand sidebar').length, 're-rendered collapsed');
    assert.equal(innerType()[0], before[0], 'same component type: React keeps the subtree mounted');
    h.unmount();
  });
});

// ─── P2-10: deploy config ──────────────────────────────────────────────────────

describe('P2-10 — vercel.json and the production API URL', () => {
  test('vercel.json sends no wildcard CORS headers (and never ACAO * with credentials)', () => {
    const vercel = JSON.parse(read('frontend/vercel.json'));
    const keys = vercel.headers.flatMap((r) => r.headers.map((h) => h.key.toLowerCase()));
    for (const k of ['access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-methods', 'access-control-allow-headers']) {
      assert.equal(keys.includes(k), false, `${k} is not set by vercel.json`);
    }
    assert.ok(vercel.headers.some((r) => r.headers.some((h) => h.key === 'X-Frame-Options')), 'security headers kept');
  });

  test('assertProductionApiUrl: missing URL fails a production build unless explicitly allowed', () => {
    const { assertProductionApiUrl } = require('../next.config.js');
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      assert.throws(() => assertProductionApiUrl({ NODE_ENV: 'production' }), /NEXT_PUBLIC_API_URL is not set/);
      assert.throws(() => assertProductionApiUrl({}), /NEXT_PUBLIC_API_URL is not set/, 'next build defaults NODE_ENV to production');
      assert.throws(() => assertProductionApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: '   ' }), /not set/);
      assert.throws(() => assertProductionApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'api.spaceautotech.com' }), /absolute http\(s\) URL/);
      assert.throws(() => assertProductionApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'ftp://api.example.com' }), /absolute http\(s\) URL/);
      assert.deepEqual(assertProductionApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'https://api.spaceautotech.com' }), { apiUrl: 'https://api.spaceautotech.com', fallback: false });
      assert.deepEqual(assertProductionApiUrl({ NODE_ENV: 'production', ALLOW_LOCALHOST_API_FALLBACK: 'true' }), { apiUrl: 'http://localhost:5000', fallback: true });
      assert.throws(() => assertProductionApiUrl({ NODE_ENV: 'production', ALLOW_LOCALHOST_API_FALLBACK: '1' }), /not set/, 'only the exact flag');
      assert.deepEqual(assertProductionApiUrl({ NODE_ENV: 'test' }), { apiUrl: 'http://localhost:5000', fallback: true });
    } finally {
      console.warn = warn;
    }
  });

  test('only `next build` runs the check; dev / start get the plain config', () => {
    const configFn = require('../next.config.js');
    const saved = { url: process.env.NEXT_PUBLIC_API_URL, allow: process.env.ALLOW_LOCALHOST_API_FALLBACK, env: process.env.NODE_ENV };
    delete process.env.NEXT_PUBLIC_API_URL;
    delete process.env.ALLOW_LOCALHOST_API_FALLBACK;
    process.env.NODE_ENV = 'production';
    try {
      assert.throws(() => configFn('phase-production-build'), /NEXT_PUBLIC_API_URL is not set/);
      for (const phase of ['phase-development-server', 'phase-production-server', 'phase-test']) {
        assert.equal(configFn(phase).reactStrictMode, true, phase);
      }
    } finally {
      for (const [k, v] of [['NEXT_PUBLIC_API_URL', saved.url], ['ALLOW_LOCALHOST_API_FALLBACK', saved.allow], ['NODE_ENV', saved.env]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  test('the localhost fallback lives only in lib/config.ts', () => {
    const offenders = [];
    const walk = (d) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name) && readFileSync(p, 'utf8').includes("'http://localhost:5000'")) offenders.push(p.slice(ROOT.length));
      }
    };
    walk(join(ROOT, 'frontend/src'));
    assert.deepEqual(offenders.map((p) => p.replace(/\\/g, '/')), ['frontend/src/lib/config.ts']);
  });
});

// ─── P3 cleanups ───────────────────────────────────────────────────────────────

describe('P3 — cleanups', () => {
  test('reportRowCount: a missing or malformed X-Report-Rows is "unknown" (null), never 0', () => {
    assert.equal(reportRowCount(null), null);
    assert.equal(reportRowCount(''), null);
    assert.equal(reportRowCount('   '), null);
    for (const bad of ['abc', '-1', '1.5', '1e3', '0x10', 'Infinity', '99999999999999999999']) assert.equal(reportRowCount(bad), null, bad);
    assert.equal(reportRowCount('0'), 0, 'a real zero stays zero');
    assert.equal(reportRowCount('42'), 42);
    assert.equal(reportRowCount(' 7 '), 7);
  });

  test('downloadReport: no X-Report-Rows header → rows null; header present → its value', async () => {
    const realTimeout = globalThis.setTimeout;
    const realDocument = globalThis.document;
    globalThis.setTimeout = (fn, ms, ...a) => (ms >= 10_000 ? 0 : realTimeout(fn, ms, ...a));   // skip the 10 s URL revoke
    globalThis.document = { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } };
    try {
      const req = { type: 'telemetry', format: 'csv', scope: {}, from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-01-02T00:00:00Z'), utcOffset: 0 };
      stubFetch(() => new Response('a,b\n1,2\n', { status: 200, headers: { 'Content-Disposition': 'attachment; filename="r.csv"' } }));
      let r = await downloadReport(req);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.data.rows, null);
      stubFetch(() => new Response('a,b\n1,2\n', { status: 200, headers: { 'X-Report-Rows': '1' } }));
      r = await downloadReport(req);
      assert.equal(r.data.rows, 1);
    } finally {
      globalThis.setTimeout = realTimeout;
      globalThis.document = realDocument;
    }
  });

  test('admin loads report non-OK responses instead of leaving lists silently empty', () => {
    assert.equal(describeFailedLoads([['users', { ok: true, status: 200 }], ['stats', { ok: true, status: 200 }]]), '');
    assert.equal(describeFailedLoads([['users', { ok: false, status: 500 }], ['stats', { ok: true, status: 200 }], ['roles', { ok: false, status: 403 }]]), 'users (500), roles (403)');
    const admin = read('frontend/src/app/admin/page.tsx');
    const fetchData = admin.slice(admin.indexOf('const fetchData = useCallback'), admin.indexOf('const fetchLogs = useCallback'));
    // Users and custom role names always; stats only for the standard Overview (teams are no longer loaded).
    assert.match(fetchData, /describeFailedLoads\(\[\['users', usersRes\], \['roles', rolesRes\], \.\.\.\(statsRes \? \[\['stats', statsRes\] as \[string, Response\]\] : \[\]\)\]\)/);
    assert.match(fetchData, /if \(failed\) showToast\(`Could not load \$\{failed\}`, 'error'\);/);
  });

  test('AuthGuard has no unused admin route list; MainLayout lists only routes that exist', () => {
    const guard = read('frontend/src/components/AuthGuard.tsx');
    assert.doesNotMatch(guard, /adminOnlyRoutes|isAdminRoute/);
    const layout = read('frontend/src/components/MainLayout.tsx');
    const block = layout.slice(layout.indexOf('const APP_ROUTE_PREFIXES = ['), layout.indexOf('];', layout.indexOf('const APP_ROUTE_PREFIXES = [')));
    const prefixes = [...block.matchAll(/'(\/[^']+)'/g)].map((m) => m[1]);
    assert.ok(prefixes.length > 10);
    assert.equal(prefixes.includes('/webscada'), false);
    for (const p of prefixes) assert.ok(existsSync(join(ROOT, 'frontend/src/app', p)), `route ${p} exists`);
  });
});
