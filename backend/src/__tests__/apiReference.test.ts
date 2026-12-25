/**
 * docs/api-reference.md stays in step with the routers (audit L-14).
 * Regenerate with: cd backend && node scripts/apiRoutes.cjs --write
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const apiRoutes = require('../../scripts/apiRoutes.cjs') as {
  listApiRoutes: (dir?: string) => Array<{ method: string; path: string; file: string; guards: string[] }>;
  markdownTable: (routes: unknown[]) => string;
  readRoutesBlock: (doc: string) => string | null;
};

const backendDir = path.join(__dirname, '..', '..');
const docPath = path.join(backendDir, '..', 'docs', 'api-reference.md');
const doc = fs.readFileSync(docPath, 'utf8');
const routes = apiRoutes.listApiRoutes(backendDir);

describe('API reference', () => {
  test('the route extractor finds the mounted routers', () => {
    assert.ok(routes.length > 150, `only ${routes.length} routes found`);
    const keys = new Set(routes.map((r) => `${r.method} ${r.path}`));
    for (const k of ['POST /api/auth/login', 'POST /api/auth/refresh', 'GET /api/devices', 'POST /api/devices/:id/control']) {
      assert.ok(keys.has(k), `${k} not extracted`);
    }
  });

  test('the generated endpoint table matches the routers', () => {
    const block = apiRoutes.readRoutesBlock(doc);
    assert.ok(block, 'docs/api-reference.md has no api-routes block');
    assert.equal(block, apiRoutes.markdownTable(routes).trim(),
      'docs/api-reference.md is stale: run `node scripts/apiRoutes.cjs --write` in backend/');
  });

  test('the doc names the production API host and the refresh cookie', () => {
    assert.match(doc, /https:\/\/api\.spaceautotech\.com\/api/);
    assert.match(doc, /spaceiot_rt/);
    assert.match(doc, /X-Total-Count/);
    assert.doesNotMatch(doc, /iot-space\.com/);
  });
});
