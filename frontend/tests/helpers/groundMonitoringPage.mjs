// Test-only runner for public/ground-monitoring/index.html. The page's own inline <script> runs in a
// node:vm context with:
//  - a small fake DOM built from the page's markup (ids, classes, values, plain text); an id that is
//    not in the markup returns null, as in a browser;
//  - a recording fake of the Paho MQTT client (no socket; tests play the broker's side);
//  - fake localStorage / sessionStorage, a manual clock (Date + timers) and Math.random() = 0.5.
// Nothing reaches the network: there is no WebSocket in the context, and fetch() (Google Sheets,
// Open-Meteo) is a recording fake that tests answer with page.requests[i].respond(...).
// `location` defaults to the production host without query (control commands locked, GM-01).
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const HTML_URL = new URL('../../public/ground-monitoring/index.html', import.meta.url);
export const dashboardHtml = () => readFileSync(HTML_URL, 'utf8');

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

/** Fake Paho: records clients; tests drive the broker's side (accept, refuse, deliver, drop). */
function makePaho() {
  const clients = [];
  class Client {
    constructor(host, port, path, clientId) {
      Object.assign(this, { host, port, path, clientId, connected: false, connectOptions: null, subscriptions: [], sent: [], disconnects: 0 });
      clients.push(this);
    }
    isConnected() { return this.connected; }
    connect(options) {
      if (this.connectOptions) throw new Error('AMQJS0011E Invalid state already connected.');
      this.connectOptions = options;
    }
    subscribe(filter, options) {
      if (!this.connected) throw new Error('AMQJS0011E Invalid state not connected.');
      this.subscriptions.push({ filter, options });
    }
    send(message) {
      if (!this.connected) throw new Error('AMQJS0011E Invalid state not connected.');
      this.sent.push({ topic: message.destinationName, payload: message.payloadString });
    }
    // Like Paho 1.1: disconnect() throws unless connected, then reports the closed session through
    // onConnectionLost (errorCode 0).
    disconnect() {
      if (!this.connected) throw new Error('AMQJS0011E Invalid state not connected.');
      this.connected = false;
      this.disconnects++;
      this.onConnectionLost?.({ errorCode: 0, errorMessage: 'AMQJS0000I OK.' });
    }
    // ---- the broker's side ----
    acceptConnection() { this.connected = true; this.connectOptions.onSuccess({}); }
    refuseConnection(errorMessage = 'AMQJS0007E Socket error:undefined.') {
      this.connectOptions.onFailure({ errorCode: 7, errorMessage });
    }
    acceptSubscription() { this.subscriptions.at(-1).options.onSuccess({ grantedQos: [0] }); }
    refuseSubscription() { this.subscriptions.at(-1).options.onFailure({ errorCode: 128, errorMessage: 'Not authorized' }); }
    deliver(topic, payload, { retained = false } = {}) {
      if (!this.connected) throw new Error('deliver() on a client that is not connected');
      this.onMessageArrived({
        destinationName: topic,
        payloadString: typeof payload === 'string' ? payload : JSON.stringify(payload),
        retained,
      });
    }
    drop(errorMessage = 'AMQJS0008I Socket closed.') {
      this.connected = false;
      this.onConnectionLost({ errorCode: 8, errorMessage });
    }
  }
  class Message {
    constructor(payload) { this.payloadString = payload; this.destinationName = ''; this.qos = 0; }
  }
  return { Paho: { Client, Message }, clients };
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
 * `localStorage` / `sessionStorage` are string maps (values as the page stores them, i.e. JSON for
 * localStorage). `paho: false` simulates the MQTT library failing to load from the CDN. `html`
 * replaces the page source (e.g. an older version, to prove a test catches a regression).
 */
export function loadDashboard({
  localStorage = {}, sessionStorage = {}, start = START, paho = true, html = dashboardHtml(),
  location = { hostname: 'iot.spaceautotech.com', search: '' },
} = {}) {
  const net = makeFetch();
  const elements = parseElements(html);
  const clock = makeClock(start);
  const fake = makePaho();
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
  if (paho) sandbox.Paho = fake.Paho;
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(inlineScript(html), context, { filename: 'public/ground-monitoring/index.html' });

  const page = {
    context,
    clients: fake.clients,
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
    fireWindow: (type) => { for (const fn of windowListeners[type] ?? []) fn({}); },
    get client() { return fake.clients.at(-1); },
    /** Header pill: the device state when the broker is connected, else the broker state. */
    get header() { return page.$('conn').textContent; },
    /** Accepts the latest client's connection and its root/# subscription. */
    brokerAccepts() {
      const c = page.client;
      c.acceptConnection();
      c.acceptSubscription();
      return c;
    },
  };
  return page;
}

/** localStorage entries for saved site profiles (stored as JSON, as the page's `store` does). */
export function siteProfiles(sites, activeSite = 0) {
  return { 'gwm.sites': JSON.stringify(sites), 'gwm.activeSite': JSON.stringify(activeSite) };
}
