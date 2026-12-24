/**
 * Post-build check (audit M-02, run by CI after `next build`): the prerendered HTML of the app has
 * no inline event-handler attributes (onload=, onerror=, ...) and no javascript: URLs. The app CSP
 * sets script-src-attr 'none' (next.config.js), so such an attribute would silently not work.
 *
 *   node scripts/checkBuiltHtml.mjs [buildDir]     # default .next
 * Exits 1 with the offending files, or when no prerendered HTML was found at all.
 * Pure helpers are exported for tests/phase2Hardening.test.mjs.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Offending attributes in one HTML document. <script>/<style> bodies are not markup and are skipped. */
export function findInlineHandlers(html) {
  const markup = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => m.slice(0, m.indexOf('>') + 1))
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style>');
  const hits = [];
  for (const tag of markup.match(/<[a-zA-Z][^>]*>/g) ?? []) {
    const handler = tag.match(/\son[a-z]+\s*=/i);
    if (handler) hits.push(`${handler[0].trim()} in ${tag.slice(0, 80)}`);
    const js = tag.match(/\s(?:href|src|action|formaction)\s*=\s*["']?\s*javascript:/i);
    if (js) hits.push(`javascript: URL in ${tag.slice(0, 80)}`);
  }
  return hits;
}

function htmlFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...htmlFiles(p));
    else if (name.endsWith('.html')) out.push(p);
  }
  return out;
}

function main() {
  const buildDir = process.argv[2] ?? '.next';
  const appDir = join(buildDir, 'server', 'app');
  let files;
  try { files = htmlFiles(appDir); } catch { files = []; }
  if (files.length === 0) {
    console.error(`checkBuiltHtml: no prerendered HTML under ${appDir}; run \`next build\` first`);
    process.exit(1);
  }
  let bad = 0;
  for (const f of files) {
    for (const hit of findInlineHandlers(readFileSync(f, 'utf8'))) {
      bad += 1;
      console.error(`${relative(process.cwd(), f)}: ${hit}`);
    }
  }
  if (bad) {
    console.error(`checkBuiltHtml: ${bad} inline handler / javascript: URL(s); CSP script-src-attr 'none' blocks them`);
    process.exit(1);
  }
  console.log(`checkBuiltHtml: ${files.length} prerendered page(s), no inline event handlers or javascript: URLs`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
