// Phase 3 — Live SLD / Process Mimic (/sld) and GIS Command Area Map (/command-area-map):
//  - status derivation: LIVE / STALE / OFFLINE / NO DATA / ALARM for controllers and Groundwater wells;
//  - controller channel badges come only from each controller's configuration ("Unconfigured"
//    otherwise), values only from telemetry ("—" when unavailable or offline);
//  - GIS assets: invalid / missing GPS never plotted (listed as unmapped), filters and KPI counts,
//    India default view, XSS-safe DOM-built popups (textContent only, internal links only);
//  - SLD topology: plant buses → sites → controllers / wells, empty scope, layout geometry;
//  - GroundSite coordinate inputs (Manage Sites) and live overview events;
//  - wiring: Leaflet loaded client-side only, tiles allowed by the existing CSP, sidebar entries.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/tsResolve.mjs';

globalThis.window = globalThis;
const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), clear: () => mem.clear() };

const { cleanupComponents } = await import('./helpers/componentHarness.mjs');
after(() => cleanupComponents());
const ao = await import('../src/lib/assetOverview.ts');
const sl = await import('../src/lib/sldLayout.ts');
const gs = await import('../src/lib/groundSites.ts');
const { liveFromOverview } = await import('../src/hooks/useGroundOverview.ts');
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const NOW_MONO = 1_000_000;
const T = { liveMaxAgeMs: 6_000, offlineAfterMs: 30_000, aoMinV: 0, aoMaxV: 3.3 };
const P = 'capuf/glt500t';

// ─── fixtures ────────────────────────────────────────────────────────────────
const tree = {
  scope: 'all', unassigned: {},
  projects: [{
    id: 'pr1', code: 'PR1', name: 'Canal Project', organization: null, description: null, status: 'active', counts: {},
    plants: [{
      id: 'pl1', projectId: 'pr1', code: 'PL1', name: 'Pump House A', description: null, status: 'active', counts: {},
      sites: [
        { id: 's1', projectId: 'pr1', plantId: 'pl1', code: 'S1', name: 'Head Works', address: null, coordinates: { latitude: 18.52, longitude: 73.85 }, status: 'active', counts: {} },
        { id: 's2', projectId: 'pr1', plantId: 'pl1', code: 'S2', name: 'Tail End', address: null, coordinates: null, status: 'active', counts: {} },
        { id: 's3', projectId: 'pr1', plantId: 'pl1', code: 'S3', name: 'Empty Site', address: null, coordinates: { latitude: 18.6, longitude: 73.9 }, status: 'active', counts: {} },
      ],
    }],
  }],
};

function entry(opts) {
  const { id, name, ageMs = 1000, channels, state, registration = { communicationType: '4G', project: '', siteName: '' } } = opts;
  const io = 'io' in opts ? opts.io : { di: 2, do: 1, ai: 1, ao: 1 };
  return {
    device: { _id: id, name, status: 'online', tags: [], createdAt: '', updatedAt: '', controller: { controllerId: `C-${id}`, model: 'm', io, channels, registration, assetId: `A-${id}` } },
    live: { deviceId: id, controllerId: `C-${id}`, lastTelemetryAt: ageMs === null ? null : '2026-12-15T06:00:00.000Z', state: state ?? null },
    ageAnchor: ageMs === null ? null : { ageMs, anchorMono: NOW_MONO },
  };
}
const STATE = { di: [true, false], do: [true], aiV: [2.5], aoV: [1.234], uptimeS: 5 };
const linked = (siteId) => ({ communicationType: '4G', project: 'Canal Project', siteName: '', projectId: 'pr1', plantId: 'pl1', siteId });

const gSite = (over = {}) => ({
  id: 'g1', siteTopic: `${P}/bw3`, siteId: 'bw3', displayName: 'Village Well 3', enabled: true, owner: 'u1', ownerName: null, ownerEmail: null,
  status: null, telemetryAt: null, coordinates: { latitude: 18.55, longitude: 73.8 }, projectId: 'pr1', plantId: 'pl1', hierarchySiteId: 's1',
  telemetry: null, ...over,
});
const NOW = Date.parse('2026-12-15T06:10:00.000Z');

describe('status derivation', () => {
  test('controllers: LIVE / STALE / OFFLINE / NO DATA from telemetry age; any open alarm wins', () => {
    const views = ao.controllerViews([
      entry({ id: 'a', name: 'Live', ageMs: 1000 }), entry({ id: 'b', name: 'Stale', ageMs: 10_000 }),
      entry({ id: 'c', name: 'Off', ageMs: 60_000 }), entry({ id: 'd', name: 'Never', ageMs: null }),
      entry({ id: 'e', name: 'Alarmed', ageMs: 60_000 }),
    ], [
      { deviceId: 'e', active: true, status: 'ACTIVE' }, { deviceId: 'e', active: true, status: 'ACKNOWLEDGED' },
      { deviceId: 'a', active: false, status: 'CLEARED' },
    ], T, NOW_MONO);
    assert.deepEqual(views.map((v) => [v.name, v.link, v.health, v.activeAlarms]), [
      ['Live', 'live', 'online', 0], ['Stale', 'stale', 'stale', 0], ['Off', 'offline', 'offline', 0],
      ['Never', 'provisioning', 'nodata', 0], ['Alarmed', 'offline', 'alarm', 2],
    ]);
  });

  test('groundwater: LWT offline, freshness windows, faults, disabled sites, never-reported', () => {
    const at = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();
    assert.equal(ao.groundFreshness(at(1), 'online', NOW), 'LIVE');
    assert.equal(ao.groundFreshness(at(16), null, NOW), 'OFFLINE', 'no fresh reading for 16 min');
    assert.equal(ao.groundFreshness(at(61), null, NOW), 'OFFLINE');
    assert.equal(ao.groundFreshness(at(1), 'offline', NOW), 'OFFLINE', 'LWT offline wins');
    assert.equal(ao.groundFreshness(null, 'online', NOW), 'NO DATA');
    assert.equal(ao.groundHealth('LIVE', { level_status: 'OPEN' }), 'alarm');
    assert.equal(ao.groundHealth('STALE', { level_status: 'OK', temperature_status: 'SHORT' }), 'alarm');
    assert.equal(ao.groundHealth('OFFLINE', { level_status: 'OPEN' }), 'offline');
    assert.equal(ao.groundHealth('LIVE', { level_status: 'ok', temperature_status: 'Normal' }), 'online');
    assert.equal(ao.groundHealth('NO DATA', null), 'nodata');
    const live = new Map([[`${P}/bw3`, { telemetry: { water_level_bgl_m: 12.3 }, telemetryAt: at(0.5), status: 'online' }]]);
    const [g, off, none] = ao.groundViews([gSite(), gSite({ id: 'g2', siteTopic: `${P}/x`, enabled: false, telemetryAt: at(1) }), gSite({ id: 'g3', siteTopic: `${P}/y` })], live, NOW);
    assert.equal(g.freshness, 'LIVE');
    assert.equal(g.reading.water_level_bgl_m, 12.3, 'live socket value preferred over the REST snapshot');
    assert.equal(off.freshness, 'OFFLINE', 'a disabled site is never shown live');
    assert.equal(none.health, 'nodata');
    assert.equal(none.reading, null, 'no reading is invented');
  });

  test('groundwater: a powered-off controller never stays LIVE (stale offline, retained online, recovery)', () => {
    const ago = (ms) => new Date(NOW - ms).toISOString();
    assert.equal(ao.GROUND_FRESH_MS, 90_000, 'same default as the backend sweep (GROUND_STALE_TIMEOUT_MS)');
    assert.equal(ao.groundFreshness(ago(89_000), 'online', NOW), 'LIVE');
    assert.equal(ao.groundFreshness(ago(91_000), 'online', NOW), 'OFFLINE', 'status "online" alone is not enough');
    assert.equal(ao.groundFreshness(null, 'online', NOW), 'NO DATA', 'a retained "online" with no fresh reading');
    // Backend stale sweep → status event { status: 'offline', reason: 'stale_timeout' }
    const live = { telemetry: { water_level_bgl_m: 4 }, telemetryAt: ago(1_000), status: 'online' };
    const swept = ao.applyGroundEvent(live, 'status', { siteTopic: `${P}/a`, status: 'offline', reason: 'stale_timeout' }, gs.pickGroundReading);
    assert.equal(ao.groundFreshness(swept.telemetryAt, swept.status, NOW), 'OFFLINE');
    // A retained telemetry replay updates the values but never the freshness or the status.
    const replay = ao.applyGroundEvent(swept, 'telemetry', { siteTopic: `${P}/a`, retained: true, receivedAt: ago(0), telemetry: { water_level_bgl_m: 9 } }, gs.pickGroundReading);
    assert.deepEqual([replay.telemetry.water_level_bgl_m, replay.telemetryAt, replay.status], [9, swept.telemetryAt, 'offline']);
    // Fresh telemetry: back online.
    const back = ao.applyGroundEvent(replay, 'telemetry', { siteTopic: `${P}/a`, receivedAt: ago(0), telemetry: { water_level_bgl_m: 9.1 } }, gs.pickGroundReading);
    assert.equal(ao.groundFreshness(back.telemetryAt, back.status, NOW), 'LIVE');
  });

  test('aggregate health for buses / site nodes', () => {
    assert.equal(ao.aggregateHealth([]), 'nodata');
    assert.equal(ao.aggregateHealth(['online', 'online']), 'online');
    assert.equal(ao.aggregateHealth(['online', 'offline']), 'stale');
    assert.equal(ao.aggregateHealth(['offline', 'nodata']), 'offline');
    assert.equal(ao.aggregateHealth(['nodata']), 'nodata');
    assert.equal(ao.aggregateHealth(['online', 'alarm', 'offline']), 'alarm');
    assert.deepEqual(['online', 'alarm', 'stale', 'offline', 'nodata'].map(ao.healthBucket), ['online', 'alarm', 'offline', 'offline', 'offline']);
  });
});

describe('controller channels: configured tags only, real values only', () => {
  test('tags from configuration, "Unconfigured" otherwise; DI state text; scaled AI; raw AO volts', () => {
    const [v] = ao.controllerViews([entry({
      id: 'a', name: 'C', state: STATE,
      channels: { di: [{ tag: 'Door', onText: 'OPEN', offText: 'SHUT' }, {}], do: [{}], ai: [{ tag: 'Pressure', unit: 'bar', inMin: 0, inMax: 5, outMin: 0, outMax: 10, decimals: 1 }] },
    })], [], T, NOW_MONO);
    assert.deepEqual(v.channels.map((c) => [c.code, c.label, c.configured, c.value, c.tone]), [
      ['DI1', 'Door', true, 'OPEN', 'on'],
      ['DI2', 'Unconfigured', false, 'OFF', 'off'],
      ['DO1', 'Unconfigured', false, 'ON', 'on'],
      ['AI1', 'Pressure', true, '5.0 bar', 'value'],
      ['AO1', 'Unconfigured', false, '1.23 V', 'value'],
    ]);
    const source = src('../src/lib/assetOverview.ts');
    assert.doesNotMatch(source, /\b(Pump|Valve|Motor|Level)\b'?\s*[:=]/, 'no channel meaning is assumed');
  });

  test('no configuration and no telemetry: counts from io, every value "—"; offline values are "—"', () => {
    const [none] = ao.controllerViews([entry({ id: 'a', name: 'C', ageMs: null, channels: undefined, io: { di: 1, do: 1, ai: 1, ao: 0 } })], [], T, NOW_MONO);
    assert.deepEqual(none.channels.map((c) => [c.code, c.label, c.value]), [['DI1', 'Unconfigured', '—'], ['DO1', 'Unconfigured', '—'], ['AI1', 'Unconfigured', '—']]);
    const [off] = ao.controllerViews([entry({ id: 'b', name: 'C', ageMs: 120_000, state: STATE, channels: { di: [{ tag: 'Door' }], do: [], ai: [] } })], [], T, NOW_MONO);
    assert.ok(off.channels.every((c) => c.value === '—'), 'an offline controller shows no stale values as current');
    const [noIo] = ao.controllerViews([entry({ id: 'c', name: 'C', io: undefined, state: STATE })], [], T, NOW_MONO);
    assert.deepEqual(noIo.channels.map((c) => c.code), ['DI1', 'DI2', 'DO1', 'AI1', 'AO1'], 'counts from the last telemetry when io is unknown');
    const [empty] = ao.controllerViews([entry({ id: 'd', name: 'C', io: undefined, state: null })], [], T, NOW_MONO);
    assert.deepEqual(empty.channels, []);
  });
});

describe('GIS map assets', () => {
  const ctrl = ao.controllerViews([
    entry({ id: 'a', name: 'Head 1', registration: linked('s1') }),
    entry({ id: 'b', name: 'Head 2', ageMs: 60_000, registration: linked('s1') }),
    entry({ id: 'c', name: 'Tail 1', registration: linked('s2') }),
    entry({ id: 'd', name: 'Loose', registration: { communicationType: '4G', project: 'Old text label', siteName: 'Farm' } }),
    entry({ id: 'e', name: 'Ghost', registration: linked('s-hidden') }),
  ], [{ deviceId: 'b', active: true, status: 'ACTIVE' }], T, NOW_MONO);
  const grounds = ao.groundViews([
    gSite({ telemetry: { water_level_bgl_m: 12.345, temperature_c: 26.1, signal_csq: 19, level_status: 'OPEN' }, telemetryAt: '2026-12-15T06:09:00.000Z' }),
    gSite({ id: 'g2', siteTopic: `${P}/nogps`, siteId: 'nogps', displayName: '', coordinates: null }),
  ], new Map(), NOW);
  const assets = ao.buildMapAssets(tree, ctrl, grounds);
  const by = Object.fromEntries(assets.map((a) => [a.key, a]));

  test('one marker per site with controllers; unlinked / no-GPS / hidden sites listed as unmapped, never placed', () => {
    assert.deepEqual(Object.keys(by).sort(), ['ctrl:d', 'ground:capuf/glt500t/bw3', 'ground:capuf/glt500t/nogps', 'site:s-hidden', 'site:s1', 'site:s2'].sort());
    assert.deepEqual(by['site:s1'].position, { latitude: 18.52, longitude: 73.85 });
    assert.equal(by['site:s1'].health, 'alarm', 'Head 2 has an active alarm');
    assert.deepEqual(by['site:s1'].stats, [['Controllers online', '1 / 2'], ['Active alarms', '1']]);
    assert.equal(by['site:s1'].hierarchy, 'Canal Project / Pump House A / Head Works');
    assert.deepEqual(by['site:s1'].links.map((l) => l.href), ['/scada/controllers/a', '/scada/controllers/b']);
    assert.equal(by['site:s2'].position, null);
    assert.equal(by['site:s2'].unmappedReason, 'No GPS coordinates configured');
    assert.equal(by['site:s2'].editHref, '/scada/hierarchy');
    assert.equal(by['ctrl:d'].unmappedReason, 'Not linked to a hierarchy site');
    assert.equal(by['ctrl:d'].hierarchy, 'Old text label / — / Farm', 'declared labels kept, nothing invented');
    assert.equal(by['site:s-hidden'].position, null);
    assert.equal(by['ground:capuf/glt500t/nogps'].unmappedReason, 'No GPS coordinates configured');
    assert.equal(by['ground:capuf/glt500t/nogps'].editHref, '/scada/ground-monitoring');
    assert.equal(assets.some((a) => a.key === 'site:s3'), false, 'a site without assets is not invented as a controller site');
  });

  test('groundwater popup stats: real readings, fault shown, "—" when unknown', () => {
    assert.deepEqual(by[`ground:${P}/bw3`].stats, [['Water level', '12.35 m BGL'], ['Temperature', '26.1 °C'], ['Signal', '19 CSQ'], ['Sensor', 'FAULT (OPEN)']]);
    assert.equal(by[`ground:${P}/bw3`].health, 'alarm');
    assert.deepEqual(by[`ground:${P}/nogps`].stats.map((s) => s[1]), ['—', '—', '—', '—']);
    assert.equal(by[`ground:${P}/nogps`].name, 'nogps');
  });

  test('invalid GPS is skipped safely (parsers return null, never 0,0)', () => {
    for (const bad of [null, {}, { latitude: 91, longitude: 0 }, { latitude: 0, longitude: 181 }, { latitude: '18', longitude: 73 }, { latitude: NaN, longitude: 1 }, { latitude: 18 }]) {
      assert.equal(gs.pickGeoPoint(bad), null, JSON.stringify(bad));
    }
    const parsed = gs.parseGroundSiteList({ sites: [{ id: 'x', siteTopic: `${P}/x`, siteId: 'x', coordinates: { latitude: 'NaN', longitude: 5 } }] });
    assert.equal(parsed.sites[0].coordinates, null);
    const views = ao.groundViews(parsed.sites, new Map(), NOW);
    assert.equal(ao.buildMapAssets(null, [], views)[0].position, null);
  });

  test('filters and KPI counts follow the active filter', () => {
    // s1 alarm (mapped), s2 / ctrl:d / s-hidden online (unmapped), bw3 fault (mapped), nogps no data (unmapped).
    assert.deepEqual(ao.mapKpis(assets), { mapped: 2, online: 3, activeAlarms: 2, offline: 1, unmapped: 4 });
    const ctrlOnly = ao.filterAssets(assets, 'controllers', 'all');
    assert.ok(ctrlOnly.every((a) => a.kind === 'controllers'));
    assert.deepEqual(ao.mapKpis(ctrlOnly), { mapped: 1, online: 3, activeAlarms: 1, offline: 0, unmapped: 3 });
    assert.deepEqual(ao.mapKpis(ao.filterAssets(assets, 'all', 'offline')), { mapped: 0, online: 0, activeAlarms: 0, offline: 1, unmapped: 1 });
    assert.deepEqual(ao.filterAssets(assets, 'all', 'alarm').map((a) => a.key).sort(), [`ground:${P}/bw3`, 'site:s1'].sort());
    assert.deepEqual(ao.filterAssets(assets, 'ground', 'online'), []);
    assert.deepEqual(ao.mapKpis([]), { mapped: 0, online: 0, activeAlarms: 0, offline: 0, unmapped: 0 });
  });

  test('view: India by default, one point zoomed in, several fitted', () => {
    assert.deepEqual(ao.mapView([]), { kind: 'default', center: [20.5937, 78.9629], zoom: 5 });
    assert.deepEqual(ao.mapView([{ latitude: 1, longitude: 2 }]), { kind: 'point', center: [1, 2], zoom: 13 });
    assert.deepEqual(ao.mapView([{ latitude: 1, longitude: 5 }, { latitude: -2, longitude: 3 }]), { kind: 'bounds', bounds: [[-2, 3], [1, 5]] });
  });
});

describe('XSS-safe popup', () => {
  // A minimal DOM: records elements; innerHTML is a trap.
  const fakeDocument = () => {
    const created = [];
    return {
      created,
      createElement(tag) {
        const el = {
          tag, className: '', textContent: null, children: [], attrs: {},
          appendChild(c) { this.children.push(c); return c; },
          setAttribute(k, v) { this.attrs[k] = v; },
          set innerHTML(_v) { throw new Error('innerHTML must never be used'); },
        };
        created.push(el);
        return el;
      },
    };
  };
  const evil = '<img src=x onerror=alert(1)>';
  const asset = {
    key: 'k', kind: 'ground', name: evil, hierarchy: `<script>alert(2)</script> / P`, health: 'alarm', freshness: 'LIVE',
    position: { latitude: 18.123456, longitude: 73.654321 }, unmappedReason: null, editHref: '/x', editLabel: 'x', activeAlarms: 1,
    stats: [['Sensor', `FAULT (${evil})`]], lastUpdate: '2026-12-15T06:00:00.000Z',
    links: [
      { label: 'Open', href: '/scada/ground-monitoring' }, { label: 'bad', href: 'javascript:alert(1)' },
      { label: 'bad2', href: '//evil.example/x' }, { label: 'bad3', href: 'https://evil.example' }, { label: 'bad4', href: '/\\evil' },
    ],
  };

  test('database strings only ever land in textContent; unsafe links are dropped', () => {
    const doc = fakeDocument();
    const root = ao.buildPopupNode(doc, asset, () => 'at 11:30');
    assert.equal(root.className, 'spaceiot-popup');
    const texts = doc.created.map((e) => e.textContent).filter((t) => t !== null);
    assert.ok(texts.includes(evil), 'name is text');
    assert.ok(texts.includes('<script>alert(2)</script> / P'));
    assert.ok(texts.includes(`FAULT (${evil})`));
    assert.ok(texts.includes('18.12346, 73.65432'), 'GPS shown');
    assert.ok(texts.includes('LIVE · at 11:30'));
    const links = doc.created.filter((e) => e.tag === 'a');
    assert.deepEqual(links.map((l) => l.attrs.href), ['/scada/ground-monitoring']);
    assert.ok(doc.created.every((e) => Object.keys(e.attrs).every((k) => k === 'href')), 'no event-handler attributes');
  });

  test('isSafeInternalHref', () => {
    for (const ok of ['/scada/controllers/abc', '/scada/ground-monitoring', '/scada/controllers/a%2Fb']) assert.equal(ao.isSafeInternalHref(ok), true, ok);
    for (const bad of ['javascript:alert(1)', '//evil', 'https://x', '/\\x', 'scada', '/a b', '/x"onmouseover=1']) assert.equal(ao.isSafeInternalHref(bad), false, bad);
  });

  test('map component never builds HTML from data', () => {
    const map = src('../src/components/gis/AssetMap.tsx');
    assert.doesNotMatch(map, /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML/);
    assert.match(map, /bindPopup\(\(\) => buildPopupNode\(document, a\)/);
    assert.match(map, /el\.textContent = asset\.kind === 'ground' \? 'W' : '4G'/, 'marker text is a constant');
    assert.doesNotMatch(src('../src/lib/assetOverview.ts'), /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML/);
  });
});

describe('SLD topology and layout', () => {
  const ctrl = ao.controllerViews([
    entry({ id: 'a', name: 'Head 1', registration: linked('s1'), state: STATE, channels: { di: [{ tag: 'Door' }], do: [], ai: [] } }),
    entry({ id: 'b', name: 'Head 2', ageMs: 60_000, registration: linked('s1') }),
    entry({ id: 'd', name: 'Loose', registration: { communicationType: '4G', project: '', siteName: '' } }),
  ], [], T, NOW_MONO);
  const wells = ao.groundViews([gSite(), gSite({ id: 'g2', siteTopic: `${P}/free`, siteId: 'free', displayName: '', projectId: null, plantId: null, hierarchySiteId: null })], new Map(), NOW);

  test('plant bus → sites → controllers and wells; unlinked assets on their own bus', () => {
    const t = ao.buildSldTopology(tree, { projectId: '', plantId: '', siteId: '' }, ctrl, wells);
    assert.equal(t.title, 'All projects');
    assert.deepEqual(t.buses.map((b) => b.label), ['Canal Project / Pump House A', 'Not linked to a plant']);
    const [plant, loose] = t.buses;
    assert.deepEqual(plant.sites.map((s) => [s.label, s.controllers.map((c) => c.name), s.wells.map((w) => w.name)]), [['Head Works', ['Head 1', 'Head 2'], ['Village Well 3']]]);
    assert.equal(plant.health, 'stale', 'one live, one offline controller, one never-reported well');
    assert.deepEqual(loose.sites.map((s) => [s.label, s.controllers.length, s.wells.length]), [['No site', 1, 1]]);
    assert.equal(t.empty, false);
    assert.deepEqual(t.counts, { controllers: 3, wells: 2, online: 2, alarm: 0, stale: 0, offline: 3 });
  });

  test('scoped to a site with no assets: shown honestly as empty; empty scope has no buses', () => {
    const t = ao.buildSldTopology(tree, { projectId: 'pr1', plantId: 'pl1', siteId: 's3' }, [], []);
    assert.equal(t.title, 'Canal Project › Pump House A › Empty Site');
    assert.equal(t.empty, true);
    assert.deepEqual(t.buses[0].sites.map((s) => [s.label, s.health, s.controllers.length]), [['Empty Site', 'nodata', 0]]);
    const none = ao.buildSldTopology(tree, { projectId: '', plantId: '', siteId: '' }, [], []);
    assert.equal(none.empty, true);
    assert.deepEqual(none.buses, []);
    assert.equal(ao.buildSldTopology(null, { projectId: 'none', plantId: '', siteId: '' }, [], []).title, 'Not linked to a project');
  });

  test('scope filters controllers and wells by their hierarchy links', () => {
    const s1 = { projectId: 'pr1', plantId: 'pl1', siteId: 's1' };
    assert.deepEqual(ctrl.filter((c) => ao.controllerInScope(c, s1)).map((c) => c.name), ['Head 1', 'Head 2']);
    assert.deepEqual(wells.filter((w) => ao.groundInScope(w, s1)).map((w) => w.name), ['Village Well 3']);
    const unlinked = { projectId: 'none', plantId: '', siteId: '' };
    assert.deepEqual(ctrl.filter((c) => ao.controllerInScope(c, unlinked)).map((c) => c.name), ['Loose']);
    assert.deepEqual(wells.filter((w) => ao.groundInScope(w, unlinked)).map((w) => w.name), ['free']);
  });

  test('layout: the cards of a site side by side in parallel on a distribution bus, heights from the channel count, no overlap', () => {
    const t = ao.buildSldTopology(tree, { projectId: '', plantId: '', siteId: '' }, ctrl, wells);
    const l = sl.layoutSld(t);
    assert.equal(l.buses.length, 2);
    const site = l.buses[0].sites[0];
    assert.deepEqual(site.cards.map((c) => c.kind), ['controller', 'controller', 'well']);
    assert.equal(new Set(site.cards.map((c) => c.y)).size, 1, 'one row: same top edge');
    assert.equal(new Set(site.cards.map((c) => c.x)).size, 3, 'distinct x: parallel, not stacked');
    for (let i = 1; i < site.cards.length; i++) assert.ok(site.cards[i].x >= site.cards[i - 1].x + site.cards[i - 1].w, 'no horizontal overlap');
    assert.ok(l.buses[1].top >= l.buses[0].bottom, 'buses do not overlap');
    assert.equal(site.cards[0].h, sl.controllerCardHeight(5));
    assert.equal(sl.controllerCardHeight(40) > sl.controllerCardHeight(24), true);
    const many = ao.controllerViews([entry({ id: 'm', name: 'Big', io: { di: 30, do: 10, ai: 0, ao: 0 } })], [], T, NOW_MONO);
    const card = sl.layoutSld(ao.buildSldTopology(null, { projectId: '', plantId: '', siteId: '' }, many, [])).buses[0].sites[0].cards[0];
    assert.equal(card.channels.length, 24);
    assert.equal(card.hiddenChannels, 16);
    assert.equal(sl.clip('abcdefghij', 5), 'abcd…');
    assert.equal('spine' in site, false, 'no series spine through the cards');
    assert.equal(sl.clip('abc', 5), 'abc');
    assert.deepEqual(ao.wellLevelScale(12.3), { scaleM: 20, pct: 38.5, aboveGround: false });
    assert.equal(ao.wellLevelScale(undefined), null, 'no level, no water line');
    assert.equal(ao.wellLevelScale(-0.5).aboveGround, true);
  });

  test('sites on one plant bus never overlap; the plant bus spans them all', () => {
    const t = ao.buildSldTopology(tree, { projectId: '', plantId: '', siteId: '' }, ctrl, wells);
    const bus = sl.layoutSld(t).buses[0];
    for (let i = 1; i < bus.sites.length; i++) assert.ok(bus.sites[i].blockX >= bus.sites[i - 1].blockX + bus.sites[i - 1].blockW, 'site blocks side by side');
    const last = bus.sites.at(-1);
    assert.equal(bus.x2, last.blockX + last.blockW);
  });
});

describe('SLD parallel feeders (never series stacking)', () => {
  const wellsN = (n) => ao.groundViews(
    Array.from({ length: n }, (_, i) => gSite({ id: `g${i}`, siteTopic: `${P}/w${i}`, siteId: i === 1 ? 'replace-with-unique-site-id-for-this-well' : `multai-bw-0${i}`, displayName: '' })),
    new Map(), NOW,
  );
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const seriesBetweenCards = (site) => site.feeders.concat(site.trunk ? [site.trunk] : [], site.rail ? [site.rail] : []).filter((f) =>
    f.x1 === f.x2 && site.cards.some((a) => site.cards.some((b) => a !== b
      && f.x1 > a.x && f.x1 < a.x + a.w && f.x1 > b.x && f.x1 < b.x + b.w
      && Math.min(f.y1, f.y2) <= a.y + a.h && Math.max(f.y1, f.y2) >= b.y && a.y < b.y)));

  test('two unlinked wells: side by side, each with its own feeder from one horizontal distribution bus', () => {
    const l = sl.layoutSld(ao.buildSldTopology(null, { projectId: '', plantId: '', siteId: '' }, [], wellsN(2)));
    const site = l.buses[0].sites[0];
    assert.equal(site.cards.length, 2);
    const [a, b] = site.cards;
    assert.equal(a.y, b.y, 'same row');
    assert.notEqual(a.x, b.x, 'distinct x');
    assert.equal(site.rowBuses.length, 1);
    const bus = site.rowBuses[0];
    assert.equal(bus.y1, bus.y2, 'the distribution bus is horizontal');
    assert.equal(site.feeders.length, 2, 'one feeder per card');
    site.feeders.forEach((f, i) => {
      const c = site.cards[i];
      assert.equal(f.x1, f.x2, 'vertical feeder');
      assert.equal(f.x1, c.x + c.w / 2, 'into the middle of its own card');
      assert.equal(f.y1, bus.y1, 'from the distribution bus');
      assert.equal(f.y2, c.y, 'to the card top edge (never through another card)');
      assert.ok(f.x1 >= bus.x1 && f.x1 <= bus.x2, 'on the bus span');
    });
    assert.deepEqual([site.trunk.x1, site.trunk.y2], [site.x + site.w / 2, bus.y1], 'site node → distribution bus');
    assert.equal(site.rail, null);
    assert.deepEqual(seriesBetweenCards(site), [], 'zero connectors between cards');
    assert.ok(l.width >= b.x + b.w + sl.SLD.MARGIN, 'the viewBox holds every card');
  });

  test('many wells wrap onto further bus rows (MAX_PER_ROW); no card overlaps; zero card-to-card connectors', () => {
    const l = sl.layoutSld(ao.buildSldTopology(null, { projectId: '', plantId: '', siteId: '' }, [], wellsN(9)));
    const site = l.buses[0].sites[0];
    const per = sl.SLD.MAX_PER_ROW;
    assert.equal(site.rowBuses.length, Math.ceil(9 / per));
    assert.deepEqual(site.cards.map((c) => c.row), [0, 0, 0, 0, 1, 1, 1, 1, 2]);
    for (let r = 0; r < site.rowBuses.length; r++) {
      const row = site.cards.filter((c) => c.row === r);
      assert.equal(new Set(row.map((c) => c.x)).size, row.length, `row ${r}: distinct x`);
      assert.equal(new Set(row.map((c) => c.y)).size, 1, `row ${r}: one top edge`);
    }
    for (const a of site.cards) for (const b of site.cards) if (a !== b) assert.equal(overlaps(a, b), false);
    assert.ok(site.rail, 'rows joined by a rail');
    assert.ok(site.rail.x1 < Math.min(...site.cards.map((c) => c.x)), 'the rail runs in the margin left of every card');
    assert.deepEqual(seriesBetweenCards(site), []);
    assert.ok(l.height >= Math.max(...site.cards.map((c) => c.y + c.h)), 'the viewBox holds every row');
  });

  test('the canvas draws feeders and distribution buses (no spine) and full names as tooltips', () => {
    const c = src('../src/components/sld/SldCanvas.tsx');
    assert.match(c, /s\.feeders\.map/);
    assert.match(c, /s\.rowBuses\.map/);
    assert.doesNotMatch(c, /spine/);
    assert.match(c, /<title>\{s\.label\}<\/title>/);
    assert.match(c, /<title>\{w\.name\}<\/title>/);
  });
});

describe('Groundwater coordinates (Manage Sites) and live overview', () => {
  test('latitude / longitude inputs: both or neither, ranges, decimals only', () => {
    assert.deepEqual(gs.parseCoordinateInputs(' 18.5204 ', '73.8567'), { ok: true, value: { latitude: 18.5204, longitude: 73.8567 } });
    assert.deepEqual(gs.parseCoordinateInputs('', ''), { ok: true, value: null });
    assert.deepEqual(gs.parseCoordinateInputs('-90', '180'), { ok: true, value: { latitude: -90, longitude: 180 } });
    for (const [a, b] of [['18.5', ''], ['', '73'], ['91', '0'], ['0', '-180.1'], ['18,5', '73'], ['1e2', '3'], ['abc', '1'], ['Infinity', '1']]) {
      assert.equal(gs.parseCoordinateInputs(a, b).ok, false, `${a} / ${b}`);
    }
  });

  test('create / update bodies send coordinates only when set or changed; clearing sends null', () => {
    const form = { ...gs.emptyGroundSiteForm('bw3'), latitude: '18.5', longitude: '73.8' };
    assert.deepEqual(gs.createGroundSiteBody(form, P, false).body, { siteTopic: `${P}/bw3`, enabled: true, coordinates: { latitude: 18.5, longitude: 73.8 } });
    assert.equal(gs.createGroundSiteBody({ ...form, longitude: '' }, P, false).ok, false);
    const site = gs.parseGroundSiteList({ sites: [{ id: 'x', siteTopic: `${P}/bw3`, siteId: 'bw3', coordinates: { latitude: 18.5, longitude: 73.8 } }] }).sites[0];
    const same = gs.formFromGroundSite(site);
    assert.deepEqual([same.latitude, same.longitude], ['18.5', '73.8']);
    assert.deepEqual(gs.updateGroundSiteBody(same, site, false).body, {});
    assert.deepEqual(gs.updateGroundSiteBody({ ...same, latitude: '19' }, site, false).body, { coordinates: { latitude: 19, longitude: 73.8 } });
    assert.deepEqual(gs.updateGroundSiteBody({ ...same, latitude: '', longitude: '' }, site, false).body, { coordinates: null });
    const dialog = src('../src/components/ground-monitoring/GroundSitesManagerDialog.tsx');
    assert.match(dialog, /name="latitude"/);
    assert.match(dialog, /name="longitude"/);
  });

  test('overview snapshots and live events are sanitised; a bad event changes nothing', () => {
    const m = liveFromOverview([
      { siteTopic: `${P}/a`, snapshot: { telemetry: { water_level_bgl_m: 5, junk: 'x' }, telemetryAt: '2026-12-15T06:00:00.000Z', status: 'online' } },
      { siteTopic: `${P}/b`, snapshot: { telemetry: null, telemetryAt: 'nope', status: 'weird' } },
      null, { snapshot: {} },
    ]);
    assert.deepEqual(m.get(`${P}/a`), { telemetry: { water_level_bgl_m: 5 }, telemetryAt: '2026-12-15T06:00:00.000Z', status: 'online' });
    assert.deepEqual(m.get(`${P}/b`), { telemetry: null, telemetryAt: null, status: null });
    assert.equal(m.size, 2);
    const t = ao.applyGroundEvent(undefined, 'telemetry', { siteTopic: `${P}/a`, receivedAt: '2026-12-15T06:01:00.000Z', telemetry: { temperature_c: 25 } }, gs.pickGroundReading);
    assert.deepEqual(t, { telemetry: { temperature_c: 25 }, telemetryAt: '2026-12-15T06:01:00.000Z', status: 'online' }, 'fresh telemetry = online');
    assert.deepEqual(ao.applyGroundEvent(t, 'status', { status: 'offline' }, gs.pickGroundReading).status, 'offline');
    assert.equal(ao.applyGroundEvent(t, 'telemetry', { receivedAt: 'x', telemetry: {} }, gs.pickGroundReading), null);
    assert.equal(ao.applyGroundEvent(t, 'status', { status: 'maybe' }, gs.pickGroundReading), null);
  });
});

describe('wiring, CSP and navigation', () => {
  test('Leaflet is loaded client-side only, cleaned up, and resized', () => {
    const map = src('../src/components/gis/AssetMap.tsx');
    assert.match(map, /^'use client';/);
    assert.match(map, /import\('leaflet'\)/);
    assert.doesNotMatch(map, /^import L from 'leaflet'|^import \* as L from 'leaflet'/m, 'no top-level runtime Leaflet import');
    assert.match(map, /import type \* as Leaflet from 'leaflet'/);
    assert.match(map, /mapRef\.current\?\.remove\(\)/);
    assert.match(map, /invalidateSize\(\)/);
    assert.match(map, /observer\?\.disconnect\(\)/);
    const page = src('../src/app/command-area-map/page.tsx');
    assert.match(page, /dynamic\(\(\) => import\('@\/components\/gis\/AssetMap'\), \{\s*ssr: false/);
    assert.doesNotMatch(page, /router\.replace/, 'the redirect stub is gone');
    assert.doesNotMatch(src('../src/app/sld/page.tsx'), /router\.replace/);
  });

  test('OpenStreetMap tiles are allowed by the existing CSP (img-src), which is unchanged', () => {
    const map = src('../src/components/gis/AssetMap.tsx');
    const tile = (map.match(/TILE_URL = '([^']+)'/) || [])[1];
    assert.equal(tile, 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png');
    const cfg = src('../next.config.js');
    assert.match(cfg, /'img-src': \[[^\]]*'https:\/\/\*\.tile\.openstreetmap\.org'/);
    for (const s of 'abc') assert.match(`https://${s}.tile.openstreetmap.org/5/1/1.png`, /^https:\/\/[^./]+\.tile\.openstreetmap\.org\//);
    assert.match(cfg, /"connect-src 'none'"/, 'Ground Monitoring sandbox CSP untouched');
    assert.doesNotMatch(src('../src/app/scada/ground-monitoring/page.tsx'), /'allow-scripts[^']*allow-same-origin/);
  });

  test('sidebar exposes both screens to users with the SCADA page and either overview module', () => {
    const sidebar = src('../src/components/AppSidebar.tsx');
    assert.match(sidebar, /OVERVIEW_MODULES = \['scada\.controllers', 'scada\.ground_monitoring'\] as const/);
    assert.match(sidebar, /\{ label: 'Process Mimic \(SLD\)', href: '\/sld', icon: Workflow, permission: 'scada', anyModule: OVERVIEW_MODULES \}/);
    assert.match(sidebar, /\{ label: 'Command Area Map', href: '\/command-area-map', icon: MapPinned, permission: 'scada', anyModule: OVERVIEW_MODULES \}/);
    assert.match(sidebar, /i\.anyModule \? hasPermission\(i\.permission\) && i\.anyModule\.some\(\(m\) => canAccessModule\(m\)\)/);
    for (const page of ['../src/app/sld/page.tsx', '../src/app/command-area-map/page.tsx']) assert.match(src(page), /<RoleGuard permission="scada" showDenied>/, page);
    assert.match(src('../src/components/AuthGuard.tsx'), /'\/sld', '\/command-area-map'/);
    assert.match(src('../src/components/MainLayout.tsx'), /'\/sld', '\/command-area-map'/);
  });

  test('live updates: one overview socket, re-joined on connect, cleaned up; no polling loop', () => {
    const hook = src('../src/hooks/useGroundOverview.ts');
    assert.match(hook, /socket\.emit\('joinGroundOverview'/);
    assert.match(hook, /socket\.on\('connect', onConnect\)/);
    assert.match(hook, /socket\.emit\('leaveGroundOverview'\)/);
    assert.match(hook, /socket\.disconnect\(\)/);
    assert.doesNotMatch(hook, /setInterval/);
    const backend = src('../../backend/src/sockets/groundMonitoringSocket.ts');
    assert.match(backend, /socket\.on\('joinGroundOverview'/);
    assert.match(backend, /socket\.on\('leaveGroundOverview'/);
  });
});

describe('SLD dark theme', () => {
  test('well card labels and the empty well column follow the theme (no hard-coded light fills)', () => {
    const canvas = src('../src/components/sld/SldCanvas.tsx');
    assert.doesNotMatch(canvas, /fill="#(475569|64748b|f8fafc)"/, 'dim / white literals are unreadable on the dark SCADA theme');
    for (const label of ['Level', 'Temperature', 'Signal']) {
      assert.match(canvas, new RegExp(`className="fill-slate-600 dark:fill-slate-300">${label}</text>`), label);
    }
    assert.match(canvas, /className="fill-slate-200 stroke-slate-400 dark:fill-slate-800 dark:stroke-slate-600"[^>]*data-testid="sld-well-casing"/);
  });
});
