// A <button> may not contain another <button> (invalid HTML, React hydration error). Cards that are
// clickable AND hold their own buttons use a focusable container (role + tabIndex + Enter/Space),
// as the console dashboard card and the TTN application chips do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const walk = (d) => readdirSync(d, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.tsx') ? [join(d, e.name)] : []));
const read = (rel) => readFileSync(join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');

/** Lines where a <button> / <motion.button> opens inside another one (source-level, JSX only). */
export function nestedButtons(source) {
  // Arrow functions and comparisons inside attributes would end a tag early: neutralise them first.
  // Comments (which may mention <button>) are blanked line-for-line, so reported line numbers stay right.
  const blank = (c) => c.replace(/[^\n]/g, ' ');
  const s = source
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/^(\s*)\/\/.*$/gm, (_m, lead) => lead)
    .replace(/=>/g, '=~').replace(/>=/g, '~=');
  const re = /<(\/?)(motion\.button|button)\b([^<>]*?)(\/?)>/g;
  const hits = [];
  let depth = 0;
  for (let m; (m = re.exec(s));) {
    if (m[4] === '/') continue;                       // <button … />
    if (m[1]) { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) hits.push(s.slice(0, m.index).split('\n').length);
    depth++;
  }
  return hits;
}

test('the detector finds a nested button and accepts siblings and comments', () => {
  assert.deepEqual(nestedButtons('// a <button> may not hold a <button>\n/* <button> */\n<button>a</button>'), []);
  assert.deepEqual(nestedButtons('<motion.button onClick={() => go()}>\n  <button onClick={(e) => { e.stopPropagation(); }}>x</button>\n</motion.button>'), [2]);
  assert.deepEqual(nestedButtons('<div>\n<button>a</button>\n<button type="button" />\n<button>b</button>\n</div>'), []);
});

test('no component nests a <button> inside a <button>', () => {
  const found = [];
  for (const f of walk(SRC)) {
    for (const line of nestedButtons(readFileSync(f, 'utf8'))) found.push(`${f.slice(SRC.length)}:${line}`);
  }
  assert.deepEqual(found, []);
});

test('console dashboard card: a focusable link container; Duplicate stays its own button', () => {
  const page = read('app/console/page.tsx');
  const card = page.slice(page.indexOf('function DashboardCard'), page.indexOf('export default function ConsolePage'));
  assert.match(card, /<motion\.div\n\s+role="link"\n\s+tabIndex=\{0\}/);
  assert.match(card, /if \(e\.target !== e\.currentTarget\) return;\n\s+if \(e\.key === 'Enter' \|\| e\.key === ' '\) \{ e\.preventDefault\(\); open\(\); \}/);
  assert.match(card, /type="button"\n\s+onClick=\{e => \{ e\.stopPropagation\(\); dispatch\(duplicateDashboard\(dashboard\._id\)\); \}\}/);
  assert.doesNotMatch(card, /motion\.button/);
});

test('TTN application chips: role="button" containers; the delete X stops propagation', () => {
  const page = read('app/ttn/page.tsx');
  assert.match(page, /<motion\.div\n\s+key=\{app\._id\}\n\s+role="button"\n\s+tabIndex=\{0\}\n\s+aria-pressed=/);
  assert.match(page, /aria-label=\{`Delete application \$\{app\.name\}`\}/);
});
