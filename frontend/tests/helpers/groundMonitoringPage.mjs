// Test-only runner for public/ground-monitoring/index.html. The page's own inline <script> runs in a
// node:vm context with:
//  - a small fake DOM built from the page's markup (ids, classes, values, plain text, attributes); an id
//    that is not in the markup returns null, as in a browser;
//  - fake localStorage / sessionStorage, a manual clock (Date + timers) and Math.random() = 0.5;
//  - a fake parent window (fakeParent) playing the SpaceIoT app's side of the postMessage bridge.
// The page has no network access of its own: there is no WebSocket in the context, and fetch() is a
// recording fake (page.requests) so tests can prove it is never called.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const HTML_URL = new URL('../../public/ground-monitoring/index.html', import.meta.url);
const GLT_URL = new URL('../../public/ground-monitoring/glt500t-calibration.js', import.meta.url);
export const dashboardHtml = () => readFileSync(HTML_URL, 'utf8');
export const gltModuleSource = () => readFileSync(GLT_URL, 'utf8');

/** The inline dashboard script (the self-hosted vendor <script src> tags in <head> are not part of it). */
export function inlineScript(html = dashboardHtml()) {
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>', start);
  if (start < 0 || end < 0) throw new Error('inline <script> not found');
  return html.slice(start + '<script>'.length, end);
}

function makeClassList(el) {
  const read = () => new Set(String(el.className).split(/\s+/).filter(Boolean));
  const write = (set) => { el.className = [...set].join(' '); };
  return {
    add: (...names) => { const s = read(); names.forEach((n) => s.add(n)); write(s); },
    remove: (...names) => { const s = read(); names.forEach((n) => s.delete(n)); write(s); },
    toggle: (name, force) => {
      const s = read();
      const on = force === undefined ? !s.has(name) : Boolean(force);
      if (on) s.add(name); else s.delete(name);
      write(s);
      return on;
    },
    contains: (name) => read().has(name),
  };
}

class FakeElement {
  constructor(tagName, props = {}) {
    Object.assign(this, {
      tagName, id: '', textContent: '', innerHTML: '', className: '', value: '', checked: false,
      disabled: false, title: '', dataset: {}, style: {}, files: [], children: [], parent: null,
      listeners: {}, attributes: {},
    }, props);
    this.classList = makeClassList(this);
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  dispatch(type, event = {}) {
    for (const fn of this.listeners[type] ?? []) fn(event);
    if (typeof this[`on${type}`] === 'function') this[`on${type}`](event);
  }
  click() { this.dispatch('click'); }
  prepend(child) { child.parent = this; this.children.unshift(child); }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  get lastChild() { return this.children[this.children.length - 1] ?? null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  querySelectorAll() { return []; }
  getContext() { return null; }
}

const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source']);

/** One FakeElement per id="…" in the page markup, with its initial class, value, checked state,
 *  data-* attributes and (for text-only elements) text. */
function parseElements(html) {
  const markup = html.slice(0, html.indexOf('<script>'));
  const elements = new Map();
  const tagRe = /<([a-zA-Z][\w-]*)(\s[^>]*?)?\sid="([^"]+)"([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(markup))) {
    const [whole, tag, before = '', id, after] = m;
    const attrs = `${before} ${after}`;
    const attr = (name) => (attrs.match(new RegExp(`\\s${name}="([^"]*)"`)) || [])[1];
    const el = new FakeElement(tag.toUpperCase(), { id, className: attr('class') ?? '' });
    for (const [, key, val] of attrs.matchAll(/\sdata-([\w-]+)="([^"]*)"/g)) {
      el.dataset[key.replace(/-(\w)/g, (_s, c) => c.toUpperCase())] = val;
    }
    el.checked = /\schecked(\s|$|>)/.test(attrs);
    const rest = markup.slice(m.index + whole.length);
    if (tag === 'select') {
      const body = rest.slice(0, rest.indexOf('</select>'));
      const selected = body.match(/<option value="([^"]*)"[^>]*\sselected/) || body.match(/<option value="([^"]*)"/);
      el.value = selected ? selected[1] : '';
    } else if (VOID.has(tag)) {
      el.value = attr('value') ?? '';
    } else {
      const text = rest.match(new RegExp(`^([^<]*)</${tag}>`));
      el.textContent = text ? text[1] : '';
    }
    elements.set(id, el);
  }
  return elements;
}

function makeClock(start) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const add = (fn, ms, repeat) => {
    const id = ++seq;
    const delay = Math.max(0, Number(ms) || 0);
    timers.set(id, { fn, at: now + delay, every: repeat ? Math.max(1, delay) : 0 });
    return id;
  };
  return {
    now: () => now,
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clear: (id) => { timers.delete(id); },
    /** Runs every timer due within `ms`, in time order, moving the clock to each one. */
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let nextId = null;
        let next = null;
        for (const [id, t] of timers) {
          if (t.at <= end && (!next || t.at < next.at)) { nextId = id; next = t; }
        }
        if (!next) break;
        now = next.at;
        if (next.every) next.at += next.every; else timers.delete(nextId);
        next.fn();
      }
      now = end;
    },
  };
}

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map),
  };
}

export const START = Date.UTC(2026, 11, 8, 4, 30, 0);

/** Recording fetch: each call waits until the test answers it. */
function makeFetch() {
  const requests = [];
  const fetch = (url, init = {}) => new Promise((resolve, reject) => {
    const req = {
      url: String(url), init,
      respond(body, { status = 200 } = {}) {
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        resolve({ ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) });
      },
      fail(err = new TypeError('Failed to fetch')) { reject(err); },
    };
    requests.push(req);
  });
  return { fetch, requests };
}

/**
 * Loads the dashboard the way a browser would on page load / refresh / new tab.
 * `parent` (optional) stands in for the SpaceIoT app window around the iframe: an object with
 * postMessage(message, targetOrigin) — see fakeParent(). Without it the page is top-level (new tab).
 * `glt500t: false` simulates glt500t-calibration.js failing to load.
 * `html` replaces the page source (e.g. an older version, to prove a test catches a regression).
 */
export function loadDashboard({
  localStorage = {}, sessionStorage = {}, start = START, html = dashboardHtml(),
  location = { hostname: 'iot.spaceautotech.com', search: '' },
  parent = undefined, glt500t = true,
} = {}) {
  const net = makeFetch();
  const elements = parseElements(html);
  const clock = makeClock(start);
  const local = makeStorage(localStorage);
  const session = makeStorage(sessionStorage);
  const alerts = [];
  const windowListeners = {};
  const body = new FakeElement('BODY');
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(clock.now()); }
    static now() { return clock.now(); }
  }
  const math = Object.create(Math);
  math.random = () => 0.5;
  const sandbox = {
    document: {
      getElementById: (id) => elements.get(id) ?? null,
      querySelectorAll: () => [],
      createElement: (tag) => new FakeElement(String(tag).toUpperCase()),
      addEventListener() {},
      body,
    },
    localStorage: local,
    sessionStorage: session,
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearTimeout: clock.clear,
    clearInterval: clock.clear,
    Date: FakeDate,
    Math: math,
    alert: (msg) => { alerts.push(String(msg)); },
    confirm: () => true,
    print() {},
    addEventListener: (type, fn) => { (windowListeners[type] ??= []).push(fn); },
    TextEncoder,
    btoa,
    URL,
    URLSearchParams,
    Blob,
    AbortController,
    fetch: net.fetch,
    location,
  };
  sandbox.window = sandbox;
  sandbox.parent = parent ?? sandbox;
  const context = vm.createContext(sandbox);
  if (glt500t) vm.runInContext(gltModuleSource(), context, { filename: 'public/ground-monitoring/glt500t-calibration.js' });
  vm.runInContext(inlineScript(html), context, { filename: 'public/ground-monitoring/index.html' });

  const page = {
    context,
    alerts,
    local,
    session,
    body,
    requests: net.requests,
    $: (id) => {
      const el = elements.get(id);
      if (!el) throw new Error(`no #${id} in the markup`);
      return el;
    },
    now: () => clock.now(),
    advance: (ms) => clock.advance(ms),
    /** Evaluates an expression inside the page (top-level functions and let/const are visible). */
    run: (code) => vm.runInContext(code, context),
    fireWindow: (type, event = {}) => { for (const fn of windowListeners[type] ?? []) fn(event); },
  };
  return page;
}

/**
 * The SpaceIoT app window around the dashboard: records what the page posts to it; `reply(page, data)`
 * delivers a message from it to the page (event.source = this window, event.origin = `origin`).
 */
export function fakeParent(origin = 'https://iot.spaceautotech.com') {
  const parent = {
    origin,
    posted: [],
    postMessage(message, targetOrigin) { parent.posted.push({ message: JSON.parse(JSON.stringify(message)), targetOrigin }); },
    reply(page, data, { from = parent, fromOrigin = origin } = {}) { page.fireWindow('message', { source: from, origin: fromOrigin, data }); },
    get requests() { return parent.posted.filter((p) => p.message.type === 'request'); },
    answered: new Set(),
    /** Oldest unanswered request for `action` (undefined if none). */
    pendingRequest(action) { return parent.requests.find((r) => r.message.action === action && !parent.answered.has(r.message.requestId)); },
    /** Answers the oldest unanswered `action` request as the app would. */
    answer(page, action, data, { ok = true, status = ok ? 200 : 400 } = {}) {
      const req = parent.pendingRequest(action);
      if (!req) throw new Error(`no pending ${action} request`);
      parent.answered.add(req.message.requestId);
      parent.reply(page, { channel: 'spaceiot.gm.calibration', v: 1, type: 'response', requestId: req.message.requestId, action, ok, status, data });
      return req;
    },
    /** A Socket.IO event forwarded by the app. */
    live(page, event, data) { parent.reply(page, { channel: 'spaceiot.gm.calibration', v: 1, type: 'live', event, data }); },
  };
  return parent;
}

export const PREFIX = 'capuf/glt500t';
export const BROKER_UP = { configured: true, connected: true, state: 'connected', prefix: PREFIX };
const flushOnce = () => new Promise((resolve) => setImmediate(resolve));
export async function flush(n = 3) { for (let i = 0; i < n; i++) await flushOnce(); }

/**
 * Plays the app's side of the start-up handshake: hello → status (broker + sites) → watch (snapshot of
 * the first site) → GLT500T calibration load (factory defaults unless `calibration` is given).
 */
export async function connectApp(page, parent, {
  canEdit = true, canCommand = true, broker = BROKER_UP, sites = [{ siteTopic: `${PREFIX}/bw3`, siteId: 'bw3', status: 'online', telemetryAt: null }],
  snapshot = {}, calibration = undefined, persisted = false, link = true,
} = {}) {
  parent.reply(page, { channel: 'spaceiot.gm.calibration', v: 1, type: 'hello', canEdit, canCommand });
  if (link !== null) parent.live(page, 'link', { connected: link });
  await flush();
  parent.answer(page, 'status', { broker, sites });
  await flush();
  if (!sites.length) return;
  const siteTopic = sites[0].siteTopic;
  parent.answer(page, 'watch', { siteTopic, broker, snapshot: { telemetry: null, telemetryAt: null, status: null, statusAt: null, ...snapshot } });
  await flush();
  if (calibration !== null && parent.pendingRequest('load')) {
    const cal = calibration ?? page.run('GLT500T.factoryDefaults()');
    parent.answer(page, 'load', { siteKey: siteTopic, persisted, calibration: cal, history: [], canEdit });
    await flush();
  }
}


