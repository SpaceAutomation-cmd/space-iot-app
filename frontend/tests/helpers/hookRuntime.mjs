// Test-only stand-in for `react`, `react/jsx-runtime` and `react-redux` (see componentHarness.mjs).
// Runs ONE component function with real hook semantics that matter for request / socket loops:
// state updates re-render, effects run after render only when their deps changed (cleanups first),
// and useSelector reads a real Redux store whose changes re-render the component. JSX produces
// plain element objects; child components are never called.

let current = null;

const depsChanged = (prev, next) =>
  !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

function slot(init) {
  const inst = current;
  if (!inst) throw new Error('hook called outside a harness render');
  const i = inst.index++;
  if (!(i in inst.hooks)) inst.hooks[i] = init();
  return inst.hooks[i];
}

export function useState(initial) {
  const inst = current;
  const s = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
  s.set ??= (v) => {
    const next = typeof v === 'function' ? v(s.value) : v;
    if (!Object.is(next, s.value)) { s.value = next; inst.dirty = true; }
  };
  return [s.value, s.set];
}
export const useReducer = (reducer, initial) => {
  const [v, set] = useState(initial);
  return [v, (a) => set((prev) => reducer(prev, a))];
};
export const useRef = (initial) => slot(() => ({ current: initial }));
export function useMemo(fn, deps) {
  const s = slot(() => ({ deps: undefined, value: undefined, init: false }));
  if (!s.init || depsChanged(s.deps, deps)) { s.value = fn(); s.deps = deps; s.init = true; }
  return s.value;
}
export const useCallback = (fn, deps) => useMemo(() => fn, deps);
export function useEffect(fn, deps) {
  const inst = current;
  const s = slot(() => ({ deps: undefined, cleanup: undefined, ran: false }));
  if (!s.ran || depsChanged(s.deps, deps)) { inst.pending.push({ s, fn }); s.deps = deps; s.ran = true; }
}
export const useLayoutEffect = useEffect;
export const useId = () => { slot(() => ({})); return ':harness:'; };
export const useContext = () => undefined;

// react-redux
export const useSelector = (selector) => selector(current.store.getState());
export const useDispatch = () => current.store.dispatch;
export const useStore = () => current.store;

// jsx runtime
export const Fragment = Symbol.for('harness.fragment');
export const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
export const jsxs = jsx;
export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, key: props?.key });

const React = { useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useId, useContext, Fragment, createElement };
export default React;

/**
 * An inert value for every import the test does not care about (icons, layout components, motion,
 * other hooks): callable, any property is another inert value, never thenable or iterable.
 */
export function inert() {
  const fn = function () { return inert(); };
  return new Proxy(fn, {
    get(target, prop) {
      if (prop === 'then' || prop === Symbol.iterator || prop === Symbol.asyncIterator) return undefined;
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'toString' || prop === 'valueOf') return () => '';
      return inert();
    },
    apply() { return inert(); },
  });
}

const tick = () => new Promise((r) => setImmediate(r));
// Long enough for a stubbed fetch + Response.json() + thunk settlement to land in the store.
const quiet = () => new Promise((r) => setTimeout(r, 20));

/**
 * Mounts `Component` against `store`. `settle()` renders and runs effects until nothing changes
 * (awaiting I/O between rounds); it throws if the component keeps re-rendering (a render loop).
 */
export function mount(Component, store, props = {}) {
  const inst = { hooks: [], index: 0, pending: [], dirty: true, store, tree: null, renders: 0, unmounted: false };
  const unsubscribe = store.subscribe(() => { inst.dirty = true; });

  function renderOnce() {
    inst.dirty = false;
    inst.index = 0;
    inst.pending = [];
    current = inst;
    try { inst.tree = Component(props); } finally { current = null; }
    inst.renders++;
    const effects = inst.pending;
    inst.pending = [];
    for (const { s } of effects) { if (typeof s.cleanup === 'function') s.cleanup(); s.cleanup = undefined; }
    for (const e of effects) { const c = e.fn(); e.s.cleanup = c; }
  }

  async function settle({ maxRounds = 40 } = {}) {
    for (let round = 0; round < maxRounds; round++) {
      if (!inst.dirty) {
        await quiet();
        if (!inst.dirty) return inst.tree;
      }
      renderOnce();
      await tick();
    }
    throw new Error(`component still re-rendering after ${maxRounds} rounds (render / request loop)`);
  }

  function unmount() {
    unsubscribe();
    inst.unmounted = true;
    for (const s of inst.hooks) { if (s && typeof s.cleanup === 'function') { s.cleanup(); s.cleanup = undefined; } }
  }

  return { settle, unmount, get tree() { return inst.tree; }, get renders() { return inst.renders; } };
}

// ─── Element-tree queries ────────────────────────────────────────────────────

const isElement = (n) => n && typeof n === 'object' && 'type' in n && 'props' in n;

export function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out; }
  if (!isElement(node)) return out;
  if (pred(node)) out.push(node);
  findAll(node.props.children, pred, out);
  return out;
}

export function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isElement(node)) return textOf(node.props.children);
  return '';
}
