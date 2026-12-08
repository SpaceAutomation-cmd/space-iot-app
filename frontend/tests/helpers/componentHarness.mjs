// Test-only loader for ONE client component (.tsx) without a DOM or a React renderer:
//  - the file is transpiled with the project's TypeScript (JSX → react/jsx-runtime calls);
//  - `react`, `react/jsx-runtime` and `react-redux` become ./hookRuntime.mjs (real hook semantics,
//    real Redux store);
//  - specifiers listed in `real` load the real src/ module (e.g. a Redux slice), `fakes` maps a
//    specifier to a test module URL (e.g. a recording socket), every other import is inert.
// Import ./tsResolve.mjs first so the real src/ modules can resolve `@/` imports.
import ts from 'typescript';
import { registerHooks } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = new URL('../../src/', import.meta.url);

// Real src/*.ts modules are compiled with TypeScript (not Node's type stripping), which elides
// imports used only as types (e.g. `import { ActivityItem } from '@/lib/dashboard'`), as Next does.
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith(SRC.href) && url.endsWith('.ts')) {
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const RUNTIME = new URL('./hookRuntime.mjs', import.meta.url).href;
const RUNTIME_SPECIFIERS = new Set(['react', 'react/jsx-runtime', 'react-redux']);
const dirs = [];

/** `@/store/slices/x` → file URL of src/store/slices/x.ts */
const srcUrl = (specifier) => new URL(`${specifier.slice(2)}.ts`, SRC).href;

function importedNames(clause) {
  const names = { default: false, named: [] };
  const braces = clause.match(/\{([^}]*)\}/);
  if (braces) {
    for (const part of braces[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      names.named.push(part.split(/\s+as\s+/)[0].trim());
    }
  }
  const head = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim();
  if (head && !head.startsWith('*')) names.default = true;
  return names;
}

/**
 * `transform(source)` may rewrite the component source first (e.g. to re-create a pre-fix version
 * and prove a test would catch it).
 */
export async function loadComponent(relFromSrc, { real = [], fakes = {}, transform } = {}) {
  const file = new URL(relFromSrc, SRC);
  const original = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const source = transform ? transform(original) : original;
  if (transform && source === original) throw new Error('transform did not change the source');
  const { outputText } = ts.transpileModule(source, {
    fileName: file.pathname,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });

  const dir = mkdtempSync(join(tmpdir(), 'spaceiot-harness-'));
  dirs.push(dir);
  let stubCount = 0;
  const rewritten = outputText
    .replace(/^import\s+['"][^'"]+['"];?\s*$/gm, '')   // side-effect imports (CSS)
    .replace(/^import\s+(.+?)\s+from\s+['"]([^'"]+)['"];?\s*$/gm, (_m, clause, specifier) => {
      let target;
      if (RUNTIME_SPECIFIERS.has(specifier)) target = RUNTIME;
      else if (fakes[specifier]) target = fakes[specifier];
      else if (real.includes(specifier)) target = srcUrl(specifier);
      else {
        const { default: hasDefault, named } = importedNames(clause);
        const stub = join(dir, `stub${stubCount++}.mjs`);
        writeFileSync(stub, [
          `import { inert } from ${JSON.stringify(RUNTIME)};`,
          hasDefault ? 'export default inert();' : '',
          ...named.map((n) => `export const ${n} = inert();`),
        ].join('\n'));
        target = pathToFileURL(stub).href;
      }
      return `import ${clause} from ${JSON.stringify(target)};`;
    });

  const out = join(dir, 'component.mjs');
  writeFileSync(out, rewritten);
  return import(pathToFileURL(out).href);
}

/** Removes the transpiled temp files (modules already loaded stay usable). */
export function cleanupComponents() {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
