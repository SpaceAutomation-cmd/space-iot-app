// Test-only module hook: lets node's TypeScript type stripping load src/ modules that use
// extensionless relative imports (`./controllerChannels`) or the `@/` path alias
// (`@/lib/apiFetch` → src/lib/apiFetch.ts, as tsconfig "paths" maps it), as Next's bundler
// resolution allows. Import this file, then load the modules under test with dynamic import().
import { registerHooks } from 'node:module';

const SRC = new URL('../../src/', import.meta.url);
const hasExtension = (s) => /\.[cm]?[jt]sx?$/.test(s);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromSrc = context.parentURL?.includes('/src/');
    if (fromSrc && specifier.startsWith('@/')) {
      const target = new URL(specifier.slice(2), SRC).href;
      const candidates = hasExtension(specifier) ? [target] : [`${target}.ts`, `${target}.tsx`, `${target}/index.ts`];
      for (const candidate of candidates) {
        try { return nextResolve(candidate, context); } catch { /* try the next one */ }
      }
    }
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    if (relative && !hasExtension(specifier) && fromSrc) {
      try { return nextResolve(`${specifier}.ts`, context); } catch { /* fall through */ }
    }
    return nextResolve(specifier, context);
  },
});
