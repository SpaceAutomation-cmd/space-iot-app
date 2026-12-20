import { useCallback, useEffect, useMemo, useState } from 'react';
import { EquipmentPopup } from './components/EquipmentPopup';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LiveTagTable } from './components/LiveTagTable';
import { PumpHouseMimic } from './components/PumpHouseMimic';
import { SessionBar } from './components/SessionBar';
import { useLive } from './hooks/useLive';
import { ApiError, EngineApi } from './lib/api';
import { createDemoPumpHouse } from './lib/demoProject';
import { simulationActive } from './lib/liveStore';
import { DEMO_PROJECT_NAME, equipmentById } from './lib/pumpHouse';
import { clearToken, getToken, setToken } from './lib/session';
import type { EngineHealth, Me, PlcTag, Project } from './lib/types';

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
  const [view, setView] = useState<'mimic' | 'tags'>('mimic');
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);

  const { live, streamState, streamDetail, loadError, setSimulatorRunning } = useLive(api, projectId, getToken, tokenVersion);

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
      setNotice({ tone: 'info', text: `${DEMO_PROJECT_NAME} is ready. Start the simulator to see live values.` });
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
      handle(e);
    } finally {
      setBusy(null);
    }
  }

  const equipment = selected ? equipmentById(selected) : undefined;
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

      {token && (
        <div className="project-bar">
          <label className="muted small" htmlFor="project">Project</label>
          <select id="project" value={projectId ?? ''} onChange={(e) => setProjectId(e.target.value || null)} data-testid="project-select">
            {projects.length === 0 && <option value="">No projects yet</option>}
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button className="btn" onClick={() => refreshProjects().catch(handle)}>↻</button>
          <button className="btn btn-primary" onClick={createDemo} disabled={Boolean(busy)} data-testid="create-demo">Create Demo Pump House</button>
          <button className={live.simulatorRunning ? 'btn btn-warn' : 'btn'} onClick={toggleSimulator} disabled={!projectId || Boolean(busy)} data-testid="sim-toggle">
            {live.simulatorRunning ? '■ Stop Simulator' : '▶ Start Simulator'}
          </button>
          <div className="grow" />
          <nav className="tabs">
            <button className={view === 'mimic' ? 'tab active' : 'tab'} onClick={() => setView('mimic')}>Process Mimic</button>
            <button className={view === 'tags' ? 'tab active' : 'tab'} onClick={() => setView('tags')} data-testid="view-tags">Live Tags</button>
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

      <main className="main">
        {!token ? (
          <div className="empty">
            <h1>Pump House HMI</h1>
            <p className="muted">Sign in with your SpaceIoT account (or paste an access token for local development) to supervise your SCADA projects.</p>
          </div>
        ) : !projectId ? (
          <div className="empty">
            <h1>No SCADA project yet</h1>
            <p className="muted">Create the demo Pump House to get a ready-to-run Modbus TCP PLC profile with scaled, diagnosed tags.</p>
          </div>
        ) : (
          <ErrorBoundary area={view === 'mimic' ? 'Process mimic' : 'Live Tags'} resetKey={`${projectId}:${view}`}>
            {view === 'mimic'
              ? <PumpHouseMimic live={live} registry={registry} onSelect={setSelected} />
              : <LiveTagTable live={live} registry={registry} />}
          </ErrorBoundary>
        )}
      </main>

      {equipment && projectId && (
        <ErrorBoundary area={`${equipment.id} details`} resetKey={equipment.id}>
          <EquipmentPopup equipment={equipment} live={live} registry={registry} api={api} projectId={projectId} onClose={() => setSelected(null)} />
        </ErrorBoundary>
      )}
      <footer className="footer muted small">SpaceIoT · Space Automation SCADA · read-only supervision · no PLC writes</footer>
    </div>
  );
}
