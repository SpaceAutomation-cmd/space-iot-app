import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, EngineApi } from '../src/lib/api';
import { createDemoPumpHouse, tagPatch } from '../src/lib/demoProject';
import { DEMO_DEVICE, DEMO_PROJECT_NAME, DEMO_TAGS } from '../src/lib/pumpHouse';
import { clearToken, decodeToken, getToken, looksLikeJwt, setToken } from '../src/lib/session';
import type { PlcTag } from '../src/lib/types';
import { DEVICE, PROJECT } from './fixtures';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function fakeEngine(opts: { projectExists?: boolean } = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const tags = new Map<string, PlcTag>();
  let synced = false;
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const path = u.pathname.replace('/api/v1/scada', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const project = { id: PROJECT, name: DEMO_PROJECT_NAME, description: null, schemaVersion: 1, createdAt: 'x', updatedAt: 'x' };
    if (method === 'POST' && path === '/projects') {
      return opts.projectExists ? json({ detail: { code: 'PROJECT_NAME_TAKEN', message: 'taken' } }, 409) : json(project, 201);
    }
    if (method === 'GET' && path === '/projects') return json([project]);
    if (method === 'GET' && path.endsWith('/plc-devices')) return json(synced ? [{ id: DEVICE, name: DEMO_DEVICE.name, tagPrefix: 'PH01' }] : []);
    if (method === 'POST' && path.endsWith('/plc-devices')) return json({ id: DEVICE, ...body }, 201);
    if (method === 'POST' && path.endsWith('/sync-tags')) {
      synced = true;
      for (const area of ['di', 'do', 'ai'] as const) {
        for (let a = 0; a < DEMO_DEVICE[area].count; a++) {
          const tagId = `modbus:${DEVICE}:${area}:${a}`;
          if (!tags.has(tagId)) tags.set(tagId, { tagId, alias: `PH01_${area.toUpperCase()}${a}`, deviceId: DEVICE, area, address: a,
            dataType: area === 'ai' ? 'number' : 'bool', access: 'read', description: null, engineeringUnit: null,
            ...(area === 'ai' ? { scaling: { rawMin: 0, rawMax: 65535, euMin: 0, euMax: 65535 }, diagnostics: { kind: 'none', wireBreakBelowMa: 3.6, overRangeAboveMa: 21 }, historyDeadband: null } : {}) });
        }
      }
      return json({ created: tags.size, kept: 0, tagCount: tags.size, orphaned: [] });
    }
    if (method === 'GET' && path.endsWith('/plc-tags')) return json([...tags.values()]);
    if (method === 'PUT' && path.includes('/plc-tags/')) {
      const id = decodeURIComponent(path.split('/plc-tags/')[1]);
      const t = { ...tags.get(id)!, ...body };
      tags.set(id, t);
      return json(t);
    }
    return json({ detail: { code: 'NOT_MOCKED', message: `${method} ${path}` } }, 404);
  });
  return { api: new EngineApi(() => 'a.b.c', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch), calls, tags };
}

describe('Create Demo Pump House', () => {
  it('creates project, Modbus TCP PLC, syncs tags and applies aliases, scaling and 4-20 mA diagnostics', async () => {
    const { api, calls, tags } = fakeEngine();
    const steps: string[] = [];
    const project = await createDemoPumpHouse(api, (s) => steps.push(s));
    expect(project.name).toBe('PH-01 Main Pumping Station');
    const device = calls.find((c) => c.method === 'POST' && c.path.endsWith('/plc-devices'))!;
    expect(device.body).toMatchObject({ protocol: 'modbus_tcp', port: 502, tagPrefix: 'PH01', di: { start: 0, count: 10 }, do: { start: 0, count: 5 }, ai: { start: 0, count: 6 } });
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(DEMO_TAGS.length);
    const level = tags.get(`modbus:${DEVICE}:ai:0`)!;
    expect(level).toMatchObject({ alias: 'PH01.Sump.Level', engineeringUnit: 'm', scaling: { rawMin: 4000, rawMax: 20000, euMin: 0, euMax: 6 }, diagnostics: { kind: '4-20mA' } });
    expect(tags.get(`modbus:${DEVICE}:di:1`)!.alias).toBe('PH01.P01.Fault');
    expect(steps.at(-1)).toBe('Done');
  });

  it('is idempotent: a second run reuses the project and device and sends no tag edits', async () => {
    const engine = fakeEngine();
    await createDemoPumpHouse(engine.api);
    engine.calls.length = 0;
    await createDemoPumpHouse(engine.api);
    expect(engine.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(engine.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/plc-devices'))).toHaveLength(0);
  });

  it('resolves an existing project name (409 PROJECT_NAME_TAKEN) through the project list', async () => {
    const { api, calls } = fakeEngine({ projectExists: true });
    const p = await createDemoPumpHouse(api);
    expect(p.id).toBe(PROJECT);
    expect(calls.some((c) => c.method === 'GET' && c.path === '/projects')).toBe(true);
  });

  it('tagPatch only sends differing fields', () => {
    const spec = DEMO_TAGS.find((s) => s.alias === 'PH01.P01.Run')!;
    const tag: PlcTag = { tagId: 't', alias: spec.alias, deviceId: DEVICE, area: 'di', address: 0, dataType: 'bool', access: 'read', description: spec.description, engineeringUnit: null };
    expect(tagPatch(tag, spec)).toBeNull();
    expect(tagPatch({ ...tag, alias: 'PH01_DI0' }, spec)).toEqual({ alias: 'PH01.P01.Run' });
  });
});

describe('Engine API errors', () => {
  it('maps {"detail":{code,message}} to ApiError', async () => {
    const api = new EngineApi(() => null, 'http://e', (async () => json({ detail: { code: 'TOKEN_EXPIRED', message: 'expired' } }, 401)) as unknown as typeof fetch);
    await expect(api.listProjects()).rejects.toMatchObject({ status: 401, code: 'TOKEN_EXPIRED' });
    await expect(api.listProjects()).rejects.toBeInstanceOf(ApiError);
  });
});

afterEach(() => { clearToken(); sessionStorage.clear(); localStorage.clear(); });

describe('session token storage', () => {
  it('keeps the token in sessionStorage only, never localStorage', () => {
    setToken('x.y.z');
    expect(getToken()).toBe('x.y.z');
    expect(sessionStorage.length).toBe(1);
    expect(localStorage.length).toBe(0);
    clearToken();
    expect(getToken()).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('decodes (without verifying) a JWT payload', () => {
    const payload = btoa(JSON.stringify({ _id: 'u1', type: 'access', exp: 1900000000 })).replace(/=+$/, '');
    expect(decodeToken(`h.${payload}.s`)).toEqual({ sub: 'u1', exp: 1900000000, type: 'access' });
    expect(decodeToken('garbage')).toBeNull();
    expect(looksLikeJwt('a.b.c')).toBe(true);
    expect(looksLikeJwt('a b.c')).toBe(false);
  });
});
