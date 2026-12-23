import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlarmBanner } from './components/AlarmBanner';
import { AlarmsView } from './components/AlarmsView';
import { EquipmentPopup } from './components/EquipmentPopup';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LiveTagTable } from './components/LiveTagTable';
import { ProjectMembers } from './components/ProjectMembers';
import { PumpHouseMimic } from './components/PumpHouseMimic';
import { ReportsView } from './components/ReportsView';
import { VidcElectricalView } from './components/VidcElectricalView';
import { SessionBar } from './components/SessionBar';
import { TrendsView } from './components/TrendsView';
import { useLive } from './hooks/useLive';
import { equipmentAlarms, projectPermissions } from './lib/alarms';
import { ApiError, EngineApi } from './lib/api';
import { createDemoPumpHouse } from './lib/demoProject';
import { simulationActive } from './lib/liveStore';
import { DEMO_PROJECT_NAME, equipmentById } from './lib/pumpHouse';
import { clearToken, getToken, setToken } from './lib/session';
import type { EngineHealth, Me, PlcTag, Project } from './lib/types';

type View = 'mimic' | 'tags' | 'alarms' | 'trends' | 'reports' | 'electrical';
const VIEW_AREAS: Record<View, string> = {
  mimic: 'Process mimic', tags: 'Live Tags', alarms: 'Alarms & Events', trends: 'Trends', reports: 'Reports',
  electrical: 'Electrical & Health',
};

const AUTH_CODES = new Set(['NO_TOKEN', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'INVALID_TOKEN_TYPE', 'USER_NOT_FOUND']);

export default function App() {
  const [token, setTokenState] = useState<string | null>(() => getToken());
  const [tokenVersion, setTokenVersion] = useState(0);
  const api = useMemo(() => new EngineApi(getToken), []);
  const [health, setHealth] = useState<EngineHealth | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [registry, setRegistry] = useState<Record<string, PlcTag>>({});
  const [view, setView] = useState<View>('mimic');
  const [ackBusy, setAckBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);

  const { live, linkLost, sessionExpired, streamState, streamDetail, loadError, setSimulatorRunning, alarms, applyAlarms } =
    useLive(api, projectId, getToken, tokenVersion);
  const alarmedEquipment = useMemo(() => equipmentAlarms(alarms), [alarms]);

  const signOut = useCallback((reason?: string) => {
    clearToken();
    setTokenState(null);
    setTokenVersion((v) => v + 1);
    setMe(null);
    setProjects([]);
    setProjectId(null);
    setRegistry({});
    setSelected(null);
    if (reason) setNotice({ tone: 'error', text: reason });
  }, []);

  const handle = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 401 && AUTH_CODES.has(e.code)) {
      signOut(`Session ended (${e.code}). Sign in again.`);
      return;
    }
    setNotice({ tone: 'error', text: e instanceof ApiError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : 'Request failed' });
  }, [signOut]);

  // Engine health (public), every 15 s.
  useEffect(() => {
    let alive = true;
    const poll = () => api.health().then((h) => alive && setHealth(h), () => alive && setHealth(null));
    poll();
    const id = setInterval(poll, 15000);
    return () => { alive = false; clearInterval(id); };
  }, [api]);

  const refreshProjects = useCallback(async () => {
    const list = await api.listProjects();
    setProjects(list);
    return list;
  }, [api]);

  // Session: who am I + my projects.
  useEffect(() => {
    if (!token) return;
    api.me().then(setMe, handle);
    refreshProjects().then((list) => {
      setProjectId((cur) => cur ?? list.find((p) => p.name === DEMO_PROJECT_NAME)?.id ?? list[0]?.id ?? null);
    }, handle);
  }, [api, token, tokenVersion, handle, refreshProjects]);

  const loadRegistry = useCallback(async (pid: string) => {
    const tags = await api.listTags(pid);
    setRegistry(Object.fromEntries(tags.map((t) => [t.alias, t])));
  }, [api]);

  useEffect(() => {
    setRegistry({});
    setSelected(null);
    if (projectId && token) loadRegistry(projectId).catch(handle);
  }, [projectId, token, loadRegistry, handle]);

  function onToken(t: string) {
    setToken(t);
    setTokenState(t);
    setTokenVersion((v) => v + 1);
    setNotice(null);
  }

  async function createDemo() {
    setNotice(null);
    try {
      const project = await createDemoPumpHouse(api, (step) => setBusy(step));
      await refreshProjects();
      if (project.id === projectId) {
        await loadRegistry(project.id);
        setTokenVersion((v) => v + 1); // reconnect stream to pick up new tags
      } else {
        setProjectId(project.id);
      }
      setNotice({ tone: 'info', text: `${DEMO_PROJECT_NAME} is ready${project.alarmRules ? ` (${project.alarmRules})` : ''}. Start the simulator to see live values and alarms.` });
    } catch (e) {
      handle(e);
    } finally {
      setBusy(null);
    }
  }

  async function createVidc() {
    setNotice(null);
    setBusy('Building the VIDC Lift Irrigation Pump House');
    try {
      const r = await api.createVidcDemo();
      await refreshProjects();
      if (r.project.id === projectId) {
        await loadRegistry(r.project.id);
        setTokenVersion((v) => v + 1); // reconnect stream to pick up new tags
      } else {
        setProjectId(r.project.id);
      }
      setView('electrical');
      const tags = r.tags.created ? `${r.tags.created} tags created` : 'all tags present';
      const rules = r.alarmRules.created.length ? `${r.alarmRules.created.length} alarm rules created` : 'alarm rules present';
      setNotice({ tone: 'info', text: `${r.project.name} is ${r.created ? 'ready' : 'up to date'}: ${r.devices.length} PLCs, ${tags}, ${rules}. Start the simulator to see live values.` });
    } catch (e) {
      handle(e);
    } finally {
      setBusy(null);
    }
  }

  async function toggleSimulator() {
    if (!projectId) return;
    setBusy(live.simulatorRunning ? 'Stopping simulator' : 'Starting simulator');
    try {
      const r = live.simulatorRunning ? await api.stopSimulator(projectId) : await api.startSimulator(projectId);
      setSimulatorRunning(r.running);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === 'LIVE_INGEST_ACTIVE') {
        setNotice({ tone: 'error', text: `Simulator not started: this is a LIVE project. ${e.message}` });
        return;
      }
      handle(e);
    } finally {
      setBusy(null);
    }
  }

  const ackAlarm = useCallback(async (alarmId: string, note?: string) => {
    if (!projectId) return;
    setAckBusy(true);
    try {
      applyAlarms([await api.ackAlarm(projectId, alarmId, note)]);
    } catch (e) {
      handle(e);
    } finally {
      setAckBusy(false);
    }
  }, [api, projectId, applyAlarms, handle]);

  const ackAll = useCallback(async (note?: string) => {
    if (!projectId) return;
    setAckBusy(true);
    try {
      applyAlarms((await api.ackAllAlarms(projectId, note)).alarms);
    } catch (e) {
      handle(e);
    } finally {
      setAckBusy(false);
    }
  }, [api, projectId, applyAlarms, handle]);

  const equipment = selected ? equipmentById(selected) : undefined;
  const project = projects.find((p) => p.id === projectId) ?? null;
  const perms = projectPermissions(project, me?.role);
  const sim = simulationActive(live);

  return (
    <div className="app">
      <SessionBar token={token} me={me} health={health} streamState={streamState} streamDetail={streamDetail}
                  onToken={onToken} onSignOut={() => signOut()} />
      {sim && (
        <div className="sim-banner" role="status" data-testid="simulation-banner">
          ⚠ SIMULATION — values on this screen are generated by the SpaceIoT offline simulator, not read from a PLC
        </div>
      )}
      {token && projectId && (
        <AlarmBanner alarms={alarms} canAck={perms.ack} busy={ackBusy} onAck={(id) => ackAlarm(id)} onOpen={() => setView('alarms')} />
      )}

      {token && (
        <div className="project-bar">
          <label className="muted small" htmlFor="project">Project</label>
          <select id="project" value={projectId ?? ''} onChange={(e) => setProjectId(e.target.value || null)} data-testid="project-select">
            {projects.length === 0 && <option value="">No projects yet</option>}
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}{p.shared ? ' (shared)' : ''}</option>)}
          </select>
          <button className="btn" onClick={() => refreshProjects().catch(handle)}>↻</button>
          <button className="btn btn-primary" onClick={createDemo} disabled={Boolean(busy)} data-testid="create-demo">Create Demo Pump House</button>
          <button className="btn btn-primary" onClick={createVidc} disabled={Boolean(busy)} data-testid="create-vidc"
                  title="4 x 6.6 kV HT VT pumps, HT switchgear + APFC, PT100 scanner, 110 V DCDB (read-only Modbus TCP)">Create VIDC Pump House</button>
          <button className={live.simulatorRunning ? 'btn btn-warn' : 'btn'} onClick={toggleSimulator} disabled={!projectId || Boolean(busy) || !perms.configure}
                  title={perms.configure ? undefined : 'Only an engineer or the project owner can start or stop the simulator'} data-testid="sim-toggle">
            {live.simulatorRunning ? '■ Stop Simulator' : '▶ Start Simulator'}
          </button>
          {project && perms.role && (
            <span className={`role-chip role-${perms.role}`} data-testid="project-role"
                  title={project.shared ? 'This project was shared with you' : 'Your role in this project'}>
              {project.shared ? `shared · ${perms.role}` : perms.role}
            </span>
          )}
          {project && perms.manageMembers && (
            <button className="btn" onClick={() => setMembersOpen(true)} data-testid="open-members">
              Members{project.memberCount ? ` (${project.memberCount})` : ''}
            </button>
          )}
          <div className="grow" />
          <nav className="tabs">
            <button className={view === 'mimic' ? 'tab active' : 'tab'} onClick={() => setView('mimic')} data-testid="view-mimic">Pump House Mimic</button>
            <button className={view === 'tags' ? 'tab active' : 'tab'} onClick={() => setView('tags')} data-testid="view-tags">Live Tags</button>
            <button className={view === 'alarms' ? 'tab active' : 'tab'} onClick={() => setView('alarms')} data-testid="view-alarms">
              Alarms &amp; Events
              {alarms.counts.unacked > 0 && <span className="badge badge-alarm" data-testid="alarms-badge">{alarms.counts.unacked}</span>}
            </button>
            <button className={view === 'trends' ? 'tab active' : 'tab'} onClick={() => setView('trends')} data-testid="view-trends">Trends</button>
            <button className={view === 'reports' ? 'tab active' : 'tab'} onClick={() => setView('reports')} data-testid="view-reports">Reports</button>
            <button className={view === 'electrical' ? 'tab active' : 'tab'} onClick={() => setView('electrical')} data-testid="view-electrical">Electrical &amp; Health</button>
          </nav>
        </div>
      )}

      {(busy || notice || loadError || streamDetail) && (
        <div className="notices">
          {busy && <div className="notice notice-info">{busy}…</div>}
          {notice && <div className={`notice notice-${notice.tone}`}>{notice.text} <button className="link" onClick={() => setNotice(null)}>dismiss</button></div>}
          {loadError && <div className="notice notice-error">Live snapshot: {loadError}</div>}
          {streamDetail && streamState !== 'CONNECTED' && <div className="notice notice-warn">Stream: {streamDetail}</div>}
        </div>
      )}

      {token && projectId && linkLost === 'stream_lost' && (
        <div className="link-banner" role="alert" data-testid="link-lost-banner">
          ⚠ NO LIVE LINK — values below are frozen and shown as STALE until the stream reconnects
        </div>
      )}

      <main className={`main${token && projectId && linkLost ? ' link-lost' : ''}`} data-testid="live-area" data-link={linkLost ?? 'live'}>
        {token && projectId && sessionExpired && (
          <div className="session-expired" role="alertdialog" aria-modal="true" aria-labelledby="session-expired-title" data-testid="session-expired">
            <div className="session-expired-box">
              <h2 id="session-expired-title">Session Expired — Please Sign In Again</h2>
              <p>The engine closed the live stream because your session expired or was rejected. The values behind this
                message are frozen and are <b>not</b> live.</p>
              <button className="btn btn-primary" onClick={() => signOut('Session expired. Sign in again to resume live supervision.')}
                      data-testid="session-expired-signin">Sign in again</button>
            </div>
          </div>
        )}
        {!token ? (
          <div className="empty">
            <h1>Pump House HMI</h1>
            <p className="muted">Sign in with your SpaceIoT account (or paste an access token for local development) to supervise your SCADA projects.</p>
          </div>
        ) : !projectId ? (
          <div className="empty">
            <h1>No SCADA project yet</h1>
            <p className="muted">Create the demo Pump House (or the VIDC lift irrigation pump house) to get a ready-to-run Modbus TCP PLC profile with scaled, diagnosed tags.</p>
          </div>
        ) : (
          <ErrorBoundary area={VIEW_AREAS[view]} resetKey={`${projectId}:${view}`}>
            {view === 'mimic' && <PumpHouseMimic live={live} registry={registry} onSelect={setSelected} alarmed={alarmedEquipment} />}
            {view === 'tags' && <LiveTagTable live={live} registry={registry} />}
            {view === 'alarms' && (
              <AlarmsView api={api} projectId={projectId} role={me?.role} permissions={perms} alarms={alarms} registry={registry}
                          simulatorRunning={live.simulatorRunning} onAck={ackAlarm} onAckAll={ackAll} onError={handle} />
            )}
            {view === 'trends' && <TrendsView api={api} projectId={projectId} registry={registry} />}
            {view === 'reports' && <ReportsView api={api} projectId={projectId} />}
            {view === 'electrical' && <VidcElectricalView live={live} registry={registry} />}
          </ErrorBoundary>
        )}
      </main>

      {equipment && projectId && (
        <ErrorBoundary area={`${equipment.id} details`} resetKey={equipment.id}>
          <EquipmentPopup equipment={equipment} live={live} registry={registry} api={api} projectId={projectId} onClose={() => setSelected(null)} />
        </ErrorBoundary>
      )}
      {membersOpen && project && perms.manageMembers && (
        <ProjectMembers api={api} projectId={project.id} projectName={project.name} onClose={() => setMembersOpen(false)}
                        onChanged={() => { refreshProjects().catch(handle); }} />
      )}
      <footer className="footer muted small">SpaceIoT · Space Automation SCADA · read-only supervision · no PLC writes</footer>
    </div>
  );
}
