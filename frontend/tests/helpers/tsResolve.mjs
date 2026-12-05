// Test-only module hook: lets node's TypeScript type stripping load src/ modules that use
// extensionless relative imports (`./controllerChannels`), as Next's bundler resolution allows.
// Import this file, then load the modules under test with dynamic import().
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    if (relative && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.includes('/src/')) {
      try { return nextResolve(`${specifier}.ts`, context); } catch { /* fall through */ }
    }
    return nextResolve(specifier, context);
  },
});
