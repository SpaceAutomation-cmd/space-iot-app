// Phase 2A Batch 2: UNCERTAIN 4-20 mA quality (amber, never green), Project Members panel, and
// project-role-aware Ack / Rule controls.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AlarmsView } from '../src/components/AlarmsView';
import { ProjectMembers } from '../src/components/ProjectMembers';
import { PumpHouseMimic } from '../src/components/PumpHouseMimic';
import { QualityBadge } from '../src/components/QualityBadge';
import { emptyAlarms, projectPermissions } from '../src/lib/alarms';
import { EngineApi } from '../src/lib/api';
import { A, wireBreakStatus } from '../src/lib/pumpHouse';
import { clearToken, setToken } from '../src/lib/session';
import type { Alarm, AlarmRule, Project, ProjectMember } from '../src/lib/types';
import { DEVICE, FakeSocket, PROJECT, liveTag, registryOf, stateOf } from './fixtures';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const exp = Math.floor(Date.now() / 1000) + 900;
const TOKEN = `h.${btoa(JSON.stringify({ _id: 'u1', type: 'access', exp })).replace(/=+$/, '')}.s`;

afterEach(() => { cleanup(); clearToken(); vi.unstubAllGlobals(); });

// ─── UNCERTAIN quality ───────────────────────────────────────────────────────

describe('UNCERTAIN quality (4-20 mA under / over range)', () => {
  it('badge is amber with the raw reason, never green', () => {
    const { unmount } = render(<QualityBadge quality="UNCERTAIN" reason="under_range" />);
    let b = screen.getByTestId('quality-badge');
    expect(b.dataset.quality).toBe('UNCERTAIN');
    expect(b.className).toContain('badge-uncertain');
    expect(b.className).not.toContain('badge-good');
    expect(b.textContent).toBe('UNCERTAIN · under_range');
    unmount();
    render(<QualityBadge quality="UNCERTAIN" reason="over_range" />);
    b = screen.getByTestId('quality-badge');
    expect(b.textContent).toBe('UNCERTAIN · over_range');
    expect(b.className).not.toContain('badge-good');
  });

  it('mimic plate and sump fill show UNCERTAIN distinctly', () => {
    const live = stateOf([
      liveTag(A.pressure, { value: 0, quality: 'UNCERTAIN', qualityReason: 'under_range', unclampedValue: -0.1 }),
      liveTag(A.sumpLevel, { value: 6, quality: 'UNCERTAIN', qualityReason: 'over_range', unclampedValue: 6.2 }),
    ]);
    render(<PumpHouseMimic live={live} registry={registryOf()} onSelect={() => {}} />);
    expect(screen.getByTestId('quality-PT-101').textContent).toBe('UNCERTAIN · under_range');
    expect(screen.getByTestId('quality-LT-101').textContent).toBe('UNCERTAIN · over_range');
    const plate = screen.getByTestId('quality-PT-101').closest('g')!;
    expect(plate.getAttribute('data-quality')).toBe('UNCERTAIN');
    expect(plate.querySelector('rect.plate')!.getAttribute('class')).toContain('plate-uncertain');
    expect(screen.getByTestId('sump-fill').getAttribute('class')).toContain('water-uncertain');
  });

  it('loop diagnostics label under / over range as uncertain', () => {
    const diag = registryOf()[A.pressure].diagnostics;
    expect(wireBreakStatus(liveTag(A.pressure, { quality: 'UNCERTAIN', qualityReason: 'under_range' }), diag).tone).toBe('uncertain');
    expect(wireBreakStatus(liveTag(A.pressure, { quality: 'UNCERTAIN', qualityReason: 'over_range' }), diag).label).toContain('OVER RANGE');
    expect(wireBreakStatus(liveTag(A.pressure, { quality: 'BAD', qualityReason: 'out_of_range' }), diag).tone).toBe('bad');
  });
});

// ─── Project role → permissions ─────────────────────────────────────────────

const project = (patch: Partial<Project> = {}): Project => ({
  id: PROJECT, name: 'PH-01 Main Pumping Station', description: null, schemaVersion: 1, createdAt: 'x', updatedAt: 'x', ...patch,
});

describe('projectPermissions', () => {
  it('follows the project role matrix', () => {
    expect(projectPermissions(project({ role: 'viewer' }), 'admin')).toMatchObject({ ack: false, manageRules: false, configure: false, manageMembers: false });
    expect(projectPermissions(project({ role: 'operator' }), 'operator')).toMatchObject({ ack: true, manageRules: false, configure: false, manageMembers: false });
    expect(projectPermissions(project({ role: 'engineer' }), 'operator')).toMatchObject({ ack: true, manageRules: true, configure: true, manageMembers: false });
    expect(projectPermissions(project({ role: 'owner' }), 'operator')).toMatchObject({ ack: true, manageRules: true, configure: true, manageMembers: true });
  });

  it('falls back to the Core role for engines without project roles', () => {
    expect(projectPermissions(project(), 'viewer')).toMatchObject({ role: null, ack: false, manageRules: false });
    expect(projectPermissions(project(), 'engineer')).toMatchObject({ role: null, ack: true, manageRules: true });
  });
});

// ─── Role-aware Ack / Rule controls ──────────────────────────────────────────

const RULE: AlarmRule = {
  id: 'r1'.padEnd(24, '0'), projectId: PROJECT, ruleKey: null, type: 'HI', tagId: `modbus:${DEVICE}:ai:0`, alias: A.sumpLevel,
  deviceId: DEVICE, threshold: 4.3, deadband: 0, delaySeconds: 0, severity: 'HIGH', enabled: true, message: 'Sump HI', createdAt: null, updatedAt: null,
};
const ALARM: Alarm = {
  id: 'a1'.padEnd(24, '0'), projectId: PROJECT, ruleId: RULE.id, ruleKey: null, type: 'HI', severity: 'HIGH', state: 'ACTIVE_UNACK',
  message: 'Sump HI', tagId: RULE.tagId, alias: A.sumpLevel, deviceId: DEVICE, value: 4.4, engineeringUnit: 'm', qualityReason: null,
  threshold: 4.3, simulation: false, raisedAt: '2026-12-20T08:00:00Z', clearedAt: null, ackedAt: null, ackedBy: null, ackNote: null,
  raiseCount: 1, updatedAt: null,
};
const withAlarm = { byId: { [ALARM.id]: ALARM }, counts: { total: 1, unacked: 1, bySeverity: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0 } }, loaded: true } as typeof emptyAlarms;

function rulesApi() {
  const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname.replace(`/api/v1/scada/projects/${PROJECT}`, '');
    if (path === '/alarm-rules') return json([RULE]);
    return json({ detail: { code: 'NOT_MOCKED', message: path } }, 404);
  });
  return new EngineApi(() => 'tok', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch);
}

function alarmsView(perms: { ack: boolean; manageRules: boolean }, role: string, sub: 'active' | 'rules') {
  render(<AlarmsView api={rulesApi()} projectId={PROJECT} role={role} permissions={perms} alarms={withAlarm} registry={registryOf()}
                     simulatorRunning={false} onAck={vi.fn(async () => {})} onAckAll={vi.fn(async () => {})} onError={vi.fn()} initialSubView={sub} />);
}

describe('AlarmsView with project permissions', () => {
  it('a viewer member cannot acknowledge, even with an admin Core role', () => {
    alarmsView({ ack: false, manageRules: false }, 'admin', 'active');
    expect((screen.getByTestId('ack-all') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId(`ack-${ALARM.id}`) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a shared operator can acknowledge, even with a viewer Core role', () => {
    alarmsView({ ack: true, manageRules: false }, 'viewer', 'active');
    expect((screen.getByTestId('ack-all') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId(`ack-${ALARM.id}`) as HTMLButtonElement).disabled).toBe(false);
  });

  it('rule editing is hidden below engineer and shown for an engineer member', async () => {
    alarmsView({ ack: true, manageRules: false }, 'admin', 'rules');
    await screen.findByTestId(`rule-row-${RULE.id}`);
    expect(screen.queryByTestId(`rule-edit-${RULE.id}`)).toBeNull();
    expect(screen.queryByTestId('rule-add')).toBeNull();
    cleanup();
    alarmsView({ ack: true, manageRules: true }, 'operator', 'rules');
    await screen.findByTestId(`rule-row-${RULE.id}`);
    expect(screen.getByTestId(`rule-edit-${RULE.id}`)).toBeTruthy();
  });
});

// ─── Project Members panel ───────────────────────────────────────────────────

function membersApi(initial: ProjectMember[]) {
  const members = [...initial];
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace(`/api/v1/scada/projects/${PROJECT}`, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/members') return json({ projectId: PROJECT, ownerId: 'u1', members });
    if (method === 'POST' && path === '/members') {
      if (body.email === 'nobody@example.invalid') return json({ detail: { code: 'USER_NOT_FOUND', message: 'No active SpaceIoT user' } }, 404);
      const m: ProjectMember = { userId: 'u3', role: body.role, email: body.email, name: 'New Member', addedBy: 'u1', addedAt: '2026-12-20T08:00:00Z', canAccessScada: true };
      members.push(m);
      return json({ projectId: PROJECT, member: m }, 201);
    }
    if (method === 'DELETE' && path.startsWith('/members/')) {
      members.splice(members.findIndex((m) => m.userId === path.split('/')[2]), 1);
      return json({ removed: true });
    }
    return json({ detail: { code: 'NOT_MOCKED', message: `${method} ${path}` } }, 404);
  });
  return { api: new EngineApi(() => 'tok', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch), calls };
}

const OP: ProjectMember = { userId: 'u2', role: 'operator', email: 'op@example.invalid', name: 'Op One', addedBy: 'u1', addedAt: '2026-12-19T08:00:00Z' };

describe('ProjectMembers', () => {
  it('lists, adds by email + role, and removes members', async () => {
    const { api, calls } = membersApi([OP]);
    const onChanged = vi.fn();
    render(<ProjectMembers api={api} projectId={PROJECT} projectName="PH-01" onClose={() => {}} onChanged={onChanged} />);
    expect((await screen.findByTestId('member-u2')).textContent).toContain('op@example.invalid');

    fireEvent.change(screen.getByTestId('member-email'), { target: { value: 'eng@example.invalid' } });
    fireEvent.change(screen.getByTestId('member-role'), { target: { value: 'engineer' } });
    await act(async () => { fireEvent.click(screen.getByTestId('member-add')); });
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({ path: '/members', body: { email: 'eng@example.invalid', role: 'engineer' } });
    await screen.findByTestId('member-u3');
    expect(screen.getByTestId('members-info').textContent).toContain('engineer');

    await act(async () => { fireEvent.click(screen.getByTestId('member-remove-u2')); });
    await waitFor(() => expect(screen.queryByTestId('member-u2')).toBeNull());
    expect(calls.find((c) => c.method === 'DELETE')?.path).toBe('/members/u2');
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('shows engine errors (unknown user) and rejects a malformed email locally', async () => {
    const { api, calls } = membersApi([]);
    render(<ProjectMembers api={api} projectId={PROJECT} projectName="PH-01" onClose={() => {}} />);
    await screen.findByTestId('no-members');
    fireEvent.change(screen.getByTestId('member-email'), { target: { value: 'not-an-email' } });
    fireEvent.submit(screen.getByTestId('member-add-form'));
    expect(screen.getByTestId('members-error').textContent).toContain('email');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    fireEvent.change(screen.getByTestId('member-email'), { target: { value: 'nobody@example.invalid' } });
    await act(async () => { fireEvent.click(screen.getByTestId('member-add')); });
    expect((await screen.findByTestId('members-error')).textContent).toContain('USER_NOT_FOUND');
  });
});

// ─── App: role chip, Members button, simulator gate ──────────────────────────

function appFetch(p: Project) {
  return vi.fn(async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/health')) return json({ status: 'ok', dependencies: { mongodb: { status: 'ok' } } });
    if (path.endsWith('/me')) return json({ id: 'u1', name: 'User', role: 'admin', canAccessScada: true });
    if (path.endsWith('/projects')) return json([p]);
    if (path.endsWith('/plc-tags')) return json([]);
    if (path.endsWith('/members')) return json({ projectId: PROJECT, ownerId: 'u1', members: [OP] });
    if (path.endsWith('/live')) return json({ projectId: PROJECT, serverTime: 'now', staleAfterSeconds: 90, simulator: { running: false }, tags: [], byAlias: {} });
    return json({ detail: { code: 'NOT_MOCKED', message: path } }, 404);
  });
}

describe('App project role', () => {
  beforeEach(() => { FakeSocket.instances = []; vi.stubGlobal('WebSocket', FakeSocket); });

  it('a shared viewer sees the role chip, no Members button, and cannot start the simulator', async () => {
    vi.stubGlobal('fetch', appFetch(project({ role: 'viewer', shared: true })));
    setToken(TOKEN);
    render(<App />);
    expect((await screen.findByTestId('project-role')).textContent).toBe('shared · viewer');
    expect(screen.queryByTestId('open-members')).toBeNull();
    expect((screen.getByTestId('sim-toggle') as HTMLButtonElement).disabled).toBe(true);
  });

  it('the owner can open the Members panel', async () => {
    vi.stubGlobal('fetch', appFetch(project({ role: 'owner', shared: false, memberCount: 1 })));
    setToken(TOKEN);
    render(<App />);
    const open = await screen.findByTestId('open-members');
    expect(open.textContent).toBe('Members (1)');
    await waitFor(() => expect((screen.getByTestId('sim-toggle') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(open);
    expect(await screen.findByTestId('members-panel')).toBeTruthy();
    expect((await screen.findByTestId('member-u2')).textContent).toContain('Op One');
  });
});
