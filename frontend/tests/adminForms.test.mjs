// Admin Panel forms keep focus while typing (Create / Edit Role, Teams, user search, System, ...).
//
// Regression: every keystroke in Admin › Roles › Create New Role blurred the Role Name input. The tabs
// were components declared INSIDE AdminPage (`const RolesTab = () => (...)`, rendered as <RolesTab />):
// each render created a new component type, so React unmounted and remounted the whole tab, and the
// focused <input>, on every state change (setRoleFormData per keystroke). They are now plain render
// functions called as renderRolesTab(), which keeps every element's identity across renders.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const raw = readFileSync(new URL('../src/app/admin/page.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
/** Source without comments, so explanations of the rule do not trip the checks. */
const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const pageStart = code.indexOf('export default function AdminPage()');
const pageReturn = code.lastIndexOf('\n  return (\n');
const TABS = ['Overview', 'Users', 'Roles', 'Teams', 'System', 'Infrastructure'];

describe('no component is declared inside a component (remount on every render)', () => {
  test('no nested component definitions anywhere in the admin page', () => {
    const nestedConst = [...code.matchAll(/^[ \t]+(?:const|let|var)\s+([A-Z]\w*)\s*=\s*(?:\(|async\b|function\b|React\.memo|memo\(|forwardRef\(|useCallback\()/gm)].map((m) => m[1]);
    assert.deepEqual(nestedConst, [], `components declared inside a function: ${nestedConst.join(', ')}`);
    const nestedFn = [...code.matchAll(/^[ \t]+function\s+([A-Z]\w*)\s*\(/gm)].map((m) => m[1]);
    assert.deepEqual(nestedFn, [], `function components declared inside a function: ${nestedFn.join(', ')}`);
  });

  test('tabs are render functions called inline, never mounted as <XTab />', () => {
    assert.ok(pageStart > 0 && pageReturn > pageStart);
    for (const name of TABS) {
      assert.doesNotMatch(code, new RegExp(`\\b${name}Tab\\b`), `${name}Tab must not exist as a component`);
      assert.match(code, new RegExp(`\\n  const render${name}Tab = \\(\\) => [({]`), `render${name}Tab defined in AdminPage`);
      assert.match(code.slice(pageReturn), new RegExp(`&& render${name}Tab\\(\\)\\}`), `render${name}Tab() called in the page`);
    }
  });

  test('tab render functions call no hooks (they run conditionally)', () => {
    const renderers = code.slice(code.indexOf('  const renderOverviewTab'), pageReturn);
    assert.ok(renderers.length > 10000, 'found the tab renderers');
    const hooks = [...renderers.matchAll(/\b(use[A-Z]\w*)\s*\(/g)].map((m) => m[1]);
    assert.deepEqual(hooks, [], `hooks inside tab renderers: ${hooks.join(', ')}`);
  });

  test('stateful dialogs are top-level components mounted at the page root', () => {
    for (const name of ['CreateUserModal', 'EditUserDrawer', 'CategorizedPermissionGrid']) {
      assert.match(code, new RegExp(`^function ${name}\\(`, 'm'), `${name} is top-level`);
    }
    assert.ok(code.indexOf('<CreateUserModal') > pageReturn, 'Create User modal mounted in the page return');
    assert.ok(code.indexOf('<EditUserDrawer') > pageReturn, 'Edit User drawer mounted in the page return');
  });
});

describe('inputs keep their identity and their value while typing', () => {
  test('no keys on inputs / forms, and no random or value-derived keys', () => {
    assert.doesNotMatch(code, /<(input|textarea|select|form)\b[^>]*\bkey=/, 'inputs carry no key');
    assert.doesNotMatch(code, /key=\{[^}]*(Math\.random|Date\.now|roleFormData|teamFormData|form\.)/, 'no unstable keys');
    assert.match(code, /<motion\.div\s+key=\{activeTab\}/, 'tab container is keyed by the tab only');
  });

  test('Create / Edit Role and Team inputs are controlled by AdminPage state with functional updates', () => {
    assert.match(code, /value=\{roleFormData\.name\} onChange=\{e => setRoleFormData\(f => \(\{ \.\.\.f, name: e\.target\.value \}\)\)\}/);
    assert.match(code, /value=\{roleFormData\.description\} onChange=\{e => setRoleFormData\(f => \(\{ \.\.\.f, description: e\.target\.value \}\)\)\}/);
    assert.match(code, /value=\{teamFormData\.name\}/);
  });

  test('background data loading never resets or remounts an open form', () => {
    assert.doesNotMatch(code, /setInterval\(/, 'no polling in the admin page');
    const fetchData = code.match(/const fetchData = useCallback\(async \(\) => \{([\s\S]*?)\n  \}, \[([^\]]*)\]\);/);
    assert.ok(fetchData, 'fetchData found');
    const deps = fetchData[2].split(',').map((d) => d.trim()).filter(Boolean);
    // The token is no longer a dependency: apiFetch reads the current token per request (audit P1-1).
    assert.deepEqual(deps.sort(), ['showToast'], 'loads once on mount, never per keystroke');
    assert.doesNotMatch(fetchData[1], /setRoleFormData|setIsRoleFormOpen|setEditingRole|setTeamFormData|setIsTeamFormOpen|setEditingTeam|setSearch/, 'loading data leaves form state alone');
    assert.match(code, /useEffect\(\(\) => \{ fetchData\(\); \}, \[fetchData\]\);/);
  });
});
