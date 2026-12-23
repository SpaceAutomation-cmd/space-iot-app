// Installable SpaceIoT app (PWA): manifest and icons, the service worker's bypass rules (run in node:vm
// with fake caches / fetch), the offline page, the /sw.js headers in next.config.js and vercel.json
// with the Ground Monitoring sandbox untouched, the layout metadata, and the PwaManager helpers.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import zlib from 'node:zlib';
import './helpers/tsResolve.mjs';

const require = createRequire(import.meta.url);
const file = (rel) => new URL(`../${rel}`, import.meta.url);
const text = (rel) => readFileSync(file(rel), 'utf8').replace(/\r\n/g, '\n');
const manifest = JSON.parse(text('public/manifest.webmanifest'));

// CRC-32 (PNG chunks); zlib.crc32 needs Node >= 20.15 / 22.2 and package.json allows any Node 20.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** Decodes a PNG enough to prove it is real: signature, IHDR CRC, IDAT inflates to the right size. */
function readPng(rel) {
  const buf = readFileSync(file(rel));
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${rel}: PNG signature`);
  assert.equal(buf.toString('ascii', 12, 16), 'IHDR', `${rel}: IHDR first`);
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20), depth = buf[24], colorType = buf[25];
  assert.equal(crc32(buf.subarray(12, 29)), buf.readUInt32BE(29), `${rel}: IHDR CRC`);
  const idat = [];
  let end = false;
  for (let o = 8; o < buf.length;) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8);
    if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len));
    if (type === 'IEND') end = true;
    o += 12 + len;
  }
  assert.ok(end, `${rel}: IEND`);
  const channels = { 2: 3, 6: 4 }[colorType];
  assert.ok(depth === 8 && channels, `${rel}: 8-bit RGB(A)`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (width * channels + 1), `${rel}: pixel data matches ${width}x${height}`);
  const alphaAt = (x, y) => (channels === 4 && raw[y * (width * 4 + 1)] === 0 ? raw[y * (width * 4 + 1) + 1 + x * 4 + 3] : 255);
  return { width, height, alphaAt };
}

describe('web app manifest and icons', () => {
  test('required fields', () => {
    assert.equal(manifest.name, 'SpaceIoT — Industrial SCADA & Groundwater');
    assert.equal(manifest.short_name, 'SpaceIoT');
    assert.equal(manifest.start_url, '/dashboard');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.orientation, 'portrait-primary');
    assert.equal(manifest.background_color, '#0f172a');
    assert.equal(manifest.theme_color, '#0f172a');
  });

  test('192 / 512 "any" and 512 "maskable" icons exist as real PNGs of the declared size', () => {
    const want = [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']];
    assert.deepEqual(manifest.icons.map((i) => [i.sizes, i.purpose]), want);
    for (const icon of manifest.icons) {
      assert.equal(icon.type, 'image/png');
      assert.match(icon.src, /^\/icons\/[\w-]+\.png$/);
      const png = readPng(`public${icon.src}`);
      assert.equal(`${png.width}x${png.height}`, icon.sizes, icon.src);
    }
  });

  test('maskable and Apple touch icons are opaque edge to edge; the "any" icon has rounded corners', () => {
    const maskable = readPng('public/icons/icon-maskable-512.png');
    for (const [x, y] of [[0, 0], [511, 0], [0, 511], [511, 511]]) assert.equal(maskable.alphaAt(x, y), 255);
    const apple = readPng('public/icons/apple-touch-icon.png');
    assert.equal(`${apple.width}x${apple.height}`, '180x180');
    assert.equal(apple.alphaAt(0, 0), 255);
    const any = readPng('public/icons/icon-512.png');
    assert.equal(any.alphaAt(0, 0), 0);
    assert.equal(any.alphaAt(256, 256), 255);
  });
});

// ─── service worker, run against fake browser APIs ───────────────────────────

const ORIGIN = 'https://iot.spaceautotech.com';

function loadServiceWorker({ online = true } = {}) {
  const listeners = {};
  const stores = new Map([['spaceiot-pwa-v0', new Map()], ['someone-elses-cache', new Map()]]);
  const log = { skipWaiting: 0, claim: 0, network: [], deleted: [] };
  class Response {
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; }
    static error() { return new Response(null, { status: 0 }); }
  }
  class Request {
    constructor(url, init = {}) { this.url = new URL(url, ORIGIN).href; this.method = init.method ?? 'GET'; this.mode = init.mode ?? 'cors'; this.cache = init.cache; }
  }
  const caches = {
    open: async (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return { addAll: async (reqs) => { for (const r of reqs) store.set(new URL(r.url).pathname, new Response(`cached ${new URL(r.url).pathname}`)); } };
    },
    keys: async () => [...stores.keys()],
    delete: async (name) => { log.deleted.push(name); return stores.delete(name); },
    match: async (req, { cacheName } = {}) => {
      const path = new URL(typeof req === 'string' ? req : req.url, ORIGIN).pathname;
      return stores.get(cacheName)?.get(path);
    },
  };
  const sandbox = {
    self: {
      location: new URL(`${ORIGIN}/sw.js`),
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: async () => { log.skipWaiting += 1; },
      clients: { claim: async () => { log.claim += 1; } },
    },
    caches, Request, Response, URL, Promise,
    fetch: async (req) => {
      log.network.push(req.url);
      if (!online) throw new TypeError('Failed to fetch');
      return new Response(`network ${new URL(req.url).pathname}`);
    },
  };
  vm.runInNewContext(text('public/sw.js'), sandbox, { filename: 'sw.js' });

  const lifecycle = async (type) => {
    let waited;
    listeners[type]({ waitUntil: (p) => { waited = p; } });
    await waited;
  };
  /** Dispatches a fetch event; resolves to the response the worker chose, or 'network' when it let it pass. */
  const dispatch = async (url, init = {}) => {
    let responded = null;
    listeners.fetch({ request: new Request(url, init), respondWith: (p) => { responded = p; } });
    return responded ? (await responded) : 'network';
  };
  return { lifecycle, dispatch, log, stores };
}

describe('service worker (public/sw.js)', () => {
  test('the source names every bypassed path', () => {
    const sw = text('public/sw.js');
    for (const path of ["'/api/'", "'/socket.io/'", "'/ground-monitoring/'"]) assert.ok(sw.includes(path), path);
    assert.match(sw, /request\.method !== 'GET'/);
    assert.match(sw, /url\.origin !== self\.location\.origin/);
    assert.match(sw, /request\.mode === 'navigate'/);
  });

  test('install pre-caches only the offline page, manifest and icons, then skips waiting', async () => {
    const sw = loadServiceWorker();
    await sw.lifecycle('install');
    assert.deepEqual([...sw.stores.get('spaceiot-pwa-v1').keys()].sort(), [
      '/icons/apple-touch-icon.png', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png',
      '/manifest.webmanifest', '/offline.html',
    ]);
    assert.equal(sw.log.skipWaiting, 1);
  });

  test('activate deletes old SpaceIoT caches only, then claims the open pages', async () => {
    const sw = loadServiceWorker();
    await sw.lifecycle('install');
    await sw.lifecycle('activate');
    assert.deepEqual(sw.log.deleted, ['spaceiot-pwa-v0']);
    assert.ok(sw.stores.has('someone-elses-cache'));
    assert.equal(sw.log.claim, 1);
  });

  test('never intercepts the API, Socket.IO, Ground Monitoring, non-GET or cross-origin requests', async () => {
    const sw = loadServiceWorker({ online: false }); // even offline: these must fail as real network errors
    await sw.lifecycle('install');
    const passThrough = [
      ['/api/ground-monitoring/status'],
      ['/api/auth/refresh', { method: 'POST' }],
      ['/api', { mode: 'navigate' }],
      ['/api/reports/ground-monitoring/export?format=pdf', { mode: 'navigate' }],
      ['/socket.io/?EIO=4&transport=polling'],
      ['/ground-monitoring/index.html', { mode: 'navigate' }],
      ['/ground-monitoring/index.html'],
      ['/dashboard', { method: 'POST', mode: 'navigate' }],
      ['/api/ground-monitoring/command', { method: 'POST' }],
      ['https://api.spaceautotech.com/api/ground-monitoring/status'],
      ['https://api.spaceautotech.com/socket.io/?EIO=4', { mode: 'navigate' }],
      ['https://accounts.google.com/gsi/client'],
      ['/_next/static/chunks/main.js'],
      ['/icons/icon-192.png?v=2'],
    ];
    for (const [url, init] of passThrough) assert.equal(await sw.dispatch(url, init), 'network', url);
  });

  test('navigations: network first, never cached; the offline page only when the network fails', async () => {
    const online = loadServiceWorker();
    await online.lifecycle('install');
    assert.equal((await online.dispatch('/scada/ground-monitoring', { mode: 'navigate' })).body, 'network /scada/ground-monitoring');
    assert.equal((await online.dispatch('/reports', { mode: 'navigate' })).body, 'network /reports');
    assert.equal(online.stores.get('spaceiot-pwa-v1').has('/reports'), false, 'pages are not cached');

    const offline = loadServiceWorker({ online: false });
    await offline.lifecycle('install');
    const page = await offline.dispatch('/dashboard', { mode: 'navigate' });
    assert.equal(page.body, 'cached /offline.html');
    assert.deepEqual(offline.log.network.slice(-1), [`${ORIGIN}/dashboard`], 'the network was tried first');
  });

  test('pre-cached icons come from the cache', async () => {
    const sw = loadServiceWorker({ online: false });
    await sw.lifecycle('install');
    assert.equal((await sw.dispatch('/icons/icon-192.png')).body, 'cached /icons/icon-192.png');
  });
});

describe('offline page', () => {
  test('dark SpaceIoT page with a Retry button and no external resources', () => {
    assert.ok(existsSync(file('public/offline.html')));
    const html = text('public/offline.html');
    assert.match(html, /No Internet Connection/);
    assert.match(html, /Live telemetry paused/);
    assert.match(html, /<button type="button" id="retry">Retry<\/button>/);
    assert.match(html, /background: radial-gradient\(circle at 50% 0%, #1e293b 0%, #0f172a 60%\)/);
    assert.match(html, /SpaceIoT · Space Automation/);
    assert.doesNotMatch(html, /(src|href)="https?:/, 'works with no network at all');
  });
});

// ─── headers: /sw.js served fresh, Ground Monitoring sandbox untouched ────────

describe('next.config.js and vercel.json', () => {
  const configFn = require('../next.config.js');
  const vercel = JSON.parse(text('vercel.json'));
  const nextValue = (rules, source, key) => rules.find((r) => r.source === source)?.headers.find((h) => h.key === key)?.value;
  const vercelValue = (source, key) => vercel.headers.find((r) => r.source === source)?.headers.find((h) => h.key === key)?.value;

  test('/sw.js: no-cache, no-store, must-revalidate and Service-Worker-Allowed: / (both configs)', async () => {
    for (const phase of ['phase-development-server', 'phase-production-server']) {
      const rules = await configFn(phase).headers();
      assert.equal(nextValue(rules, '/sw.js', 'Cache-Control'), 'no-cache, no-store, must-revalidate');
      assert.equal(nextValue(rules, '/sw.js', 'Service-Worker-Allowed'), '/');
    }
    assert.equal(vercelValue('/sw.js', 'Cache-Control'), 'no-cache, no-store, must-revalidate');
    assert.equal(vercelValue('/sw.js', 'Service-Worker-Allowed'), '/');
  });

  test('Ground Monitoring keeps its sandbox (no allow-same-origin) and connect-src \'none\' in both configs', async () => {
    const rules = await configFn('phase-development-server').headers();
    const gm = nextValue(rules, '/ground-monitoring/:path*', 'Content-Security-Policy');
    assert.equal(gm, configFn.GROUND_MONITORING_CSP);
    assert.equal(vercelValue('/ground-monitoring/(.*)', 'Content-Security-Policy'), gm);
    assert.match(gm, /^sandbox allow-scripts allow-forms allow-modals allow-downloads; /);
    assert.match(gm, /(^|; )connect-src 'none'(;|$)/);
    assert.doesNotMatch(gm, /allow-same-origin/);
    const page = text('src/app/scada/ground-monitoring/page.tsx');
    assert.match(page, /const GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';/);
    assert.doesNotMatch(page.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /allow-same-origin/);
  });

  test('app CSP: manifest and service worker only from this origin', () => {
    const csp = Object.fromEntries(configFn.buildContentSecurityPolicy({ apiUrl: 'https://api.spaceautotech.com' })
      .split('; ').map((d) => { const [k, ...v] = d.split(' '); return [k, v]; }));
    assert.deepEqual(csp['manifest-src'], ["'self'"]);
    assert.deepEqual(csp['worker-src'], ["'self'"]);
  });
});

describe('layout metadata and registration', () => {
  test('layout.tsx links the manifest, Apple web-app settings, icons and viewport-fit=cover', () => {
    const layout = text('src/app/layout.tsx');
    assert.match(layout, /manifest: '\/manifest\.webmanifest'/);
    assert.match(layout, /appleWebApp: \{\s*capable: true,\s*title: 'SpaceIoT',\s*statusBarStyle: 'black-translucent',\s*\}/);
    assert.match(layout, /apple: \[\{ url: '\/icons\/apple-touch-icon\.png'/);
    assert.match(layout, /export const viewport: Viewport = \{[\s\S]*viewportFit: 'cover'/);
    assert.doesNotMatch(layout, /<meta name="viewport"/, 'one viewport tag, from the export');
  });

  test('PwaManager is mounted once, in Providers', () => {
    assert.match(text('src/components/Providers.tsx'), /<\/AuthGuard>\s*<PwaManager \/>/);
    const manager = text('src/components/PwaManager.tsx');
    assert.match(manager, /register\(SERVICE_WORKER_URL, \{ scope: '\/', updateViaCache: 'none' \}\)/);
    assert.match(manager, /beforeinstallprompt/);
    assert.match(manager, /Install SpaceIoT App/);
    assert.match(manager, /tap Share → Add to Home Screen/);
  });

  test('no PWA npm package was added', () => {
    const pkg = JSON.parse(text('package.json'));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    assert.deepEqual(deps.filter((d) => /pwa|workbox|serwist/i.test(d)), []);
  });
});

describe('PwaManager helpers (lib/pwa.ts)', async () => {
  const pwa = await import('../src/lib/pwa.ts');

  test('service worker only on HTTPS or localhost', () => {
    assert.equal(pwa.canRegisterServiceWorker({ protocol: 'https:', hostname: 'iot.spaceautotech.com' }, true), true);
    assert.equal(pwa.canRegisterServiceWorker({ protocol: 'http:', hostname: 'localhost' }, true), true);
    assert.equal(pwa.canRegisterServiceWorker({ protocol: 'http:', hostname: '127.0.0.1' }, true), true);
    assert.equal(pwa.canRegisterServiceWorker({ protocol: 'http:', hostname: '192.168.1.20' }, true), false);
    assert.equal(pwa.canRegisterServiceWorker({ protocol: 'https:', hostname: 'iot.spaceautotech.com' }, false), false);
  });

  test('iOS Safari detection (iPhone, iPadOS desktop UA) excludes other iOS browsers and desktop Safari', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15';
    assert.equal(pwa.isIosSafari(iphone, 'iPhone', 5), true);
    assert.equal(pwa.isIosSafari(mac, 'MacIntel', 5), true, 'iPadOS');
    assert.equal(pwa.isIosSafari(mac, 'MacIntel', 0), false, 'desktop Safari');
    assert.equal(pwa.isIosSafari(iphone.replace('Version/18.2', 'CriOS/131.0'), 'iPhone', 5), false, 'Chrome on iOS');
    assert.equal(pwa.isIosSafari(`${iphone} [FBAN/FBIOS]`, 'iPhone', 5), false, 'in-app browser');
    assert.equal(pwa.isIosSafari('Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36', 'Linux armv8l', 5), false);
  });

  test('banner choice: never when installed or dismissed', () => {
    const base = { standalone: false, dismissed: false, canPrompt: false, iosSafari: false };
    assert.equal(pwa.installBanner({ ...base, canPrompt: true }), 'install');
    assert.equal(pwa.installBanner({ ...base, iosSafari: true }), 'ios-hint');
    assert.equal(pwa.installBanner(base), 'none');
    assert.equal(pwa.installBanner({ ...base, canPrompt: true, standalone: true }), 'none');
    assert.equal(pwa.installBanner({ ...base, iosSafari: true, dismissed: true }), 'none');
    assert.equal(pwa.isStandaloneDisplay(false, true), true);
    assert.equal(pwa.isStandaloneDisplay(true, undefined), true);
    assert.equal(pwa.isStandaloneDisplay(false, undefined), false);
  });

  test('dismissal is remembered in localStorage and survives blocked storage', () => {
    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v); } };
    assert.equal(pwa.wasInstallDismissed(storage), false);
    pwa.rememberInstallDismissed(storage);
    assert.equal(mem.get(pwa.INSTALL_DISMISSED_KEY), '1');
    assert.equal(pwa.wasInstallDismissed(storage), true);
    const blocked = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('SecurityError'); } };
    assert.equal(pwa.wasInstallDismissed(blocked), false);
    assert.doesNotThrow(() => pwa.rememberInstallDismissed(blocked));
  });
});
