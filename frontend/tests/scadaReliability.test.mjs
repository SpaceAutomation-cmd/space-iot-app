// SCADA reliability (Bug 2 — freezes / leaks): every Socket.IO listener on the SCADA, Ground Monitoring
// and overview (SLD / map) screens is removed with the same function reference it was added with;
// high-frequency telemetry is coalesced; batch timers are cleared on unmount. Source-level checks
// (the hooks need a browser socket; their runtime paths are covered by the component tests).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** [event, handler identifier] pairs of `socket.on(...)` / `socket.off(...)` calls. */
function pairs(code, method) {
  return [...code.matchAll(new RegExp(`socket\\.${method}\\('([A-Za-z]+)',\\s*([A-Za-z_$][\\w$]*)\\)`, 'g'))].map((m) => `${m[1]}:${m[2]}`).sort();
}

describe('Socket.IO listener cleanup', () => {
  for (const file of [
    '../src/app/scada/ground-monitoring/page.tsx',
    '../src/app/scada/page.tsx',
    '../src/hooks/useGroundOverview.ts',
    '../src/hooks/useControllerListSocket.ts',
  ]) {
    test(`${file.split('/src/')[1]}: every socket.on has a socket.off with the same named handler`, () => {
      const code = src(file);
      assert.doesNotMatch(code, /socket\.on\('[A-Za-z]+',\s*(\(|async\s|function)/, 'no inline (unremovable) handlers');
      const on = pairs(code, 'on');
      assert.ok(on.length >= 2, 'listeners found');
      assert.deepEqual(pairs(code, 'off'), on);
      assert.match(code, /socket\.disconnect\(\)/);
    });
  }
});

describe('coalesced live updates', () => {
  test('controller telemetry: latest per controller, flushed every TELEMETRY_FLUSH_MS, timer cleared on unmount', () => {
    const code = src('../src/hooks/useControllerListSocket.ts');
    assert.match(code, /export const TELEMETRY_FLUSH_MS = 300;/);
    assert.match(code, /queued\.set\(payload\.deviceId/);
    assert.match(code, /if \(flushTimer\) clearTimeout\(flushTimer\);/);
    assert.match(code, /const onCommandUpdate = \(payload: unknown\) => \{\n\s+if [^\n]+\n\s+dispatch\(controllerCommandUpdated/, 'command updates are dispatched at once');
  });

  test('ground overview: events batched (bounded queue), timer cleared on unmount', () => {
    const code = src('../src/hooks/useGroundOverview.ts');
    assert.match(code, /export const GROUND_OVERVIEW_FLUSH_MS = 300;/);
    assert.match(code, /if \(queue\.length >= 1000\) queue\.shift\(\);/);
    assert.match(code, /if \(flushTimer\) clearTimeout\(flushTimer\);/);
  });

  test('SLD cards re-render only when what they draw changes', () => {
    const code = src('../src/components/sld/SldCanvas.tsx');
    assert.match(code, /const ControllerCard = memo\(ControllerCardView, sameCard\);/);
    assert.match(code, /const WellCard = memo\(WellCardView, sameCard\);/);
  });

  test('Ground Monitoring dashboard: capped buffers, coalesced telemetry render, bounded bridge queue', () => {
    const html = src('../public/ground-monitoring/index.html');
    assert.match(html, /const LOG_MAX=150;/);
    assert.match(html, /TREND_MAX_POINTS=300/);
    assert.match(html, /\.slice\(-TREND_MAX_POINTS\)/);
    assert.match(html, /RENDER_MIN_MS=250/);
    assert.match(html, /GM_MAX_PENDING=32/);
    assert.match(html, /gmBridge\.pending\.size>=GM_MAX_PENDING/);
    assert.match(html, /if\(airRun&&!airRun\.done\)airFinish\(false,'Site changed/, 'the Air Calibration timer stops on a site switch');
  });
});
