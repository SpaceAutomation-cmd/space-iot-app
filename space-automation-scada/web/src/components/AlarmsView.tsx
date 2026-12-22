// Alarms & Events tab: Active Alarms (acknowledge / acknowledge all), Alarm History (journal) and
// Alarm Rules (list, enable / disable, add / edit). The engine enforces the roles; the screen only
// disables what the signed-in role cannot do.
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ANALOG_RULES, RULE_TYPES, SEVERITIES, STATE_LABEL, alarmValueText, canAcknowledge, canManageRules, conditionText, sortedAlarms,
  type AlarmsState,
} from '../lib/alarms';
import { ApiError, type EngineApi } from '../lib/api';
import { formatTime } from '../lib/format';
import { A } from '../lib/pumpHouse';
import type { AlarmEvent, AlarmRule, AlarmRuleInput, AlarmRuleType, PlcTag, Severity, SimulatorFaults } from '../lib/types';

export type AlarmsSubView = 'active' | 'history' | 'rules';

interface Props {
  api: EngineApi;
  projectId: string;
  role: string | null | undefined;
  /** The caller's rights in THIS project (Batch 2); when absent the Core role decides, as before. */
  permissions?: { ack: boolean; manageRules: boolean };
  alarms: AlarmsState;
  registry: Record<string, PlcTag>; // by alias
  simulatorRunning: boolean;
  onAck: (alarmId: string, note?: string) => Promise<void>;
  onAckAll: (note?: string) => Promise<void>;
  onError: (e: unknown) => void;
  initialSubView?: AlarmsSubView;
}

export function AlarmsView({ api, projectId, role, permissions, alarms, registry, simulatorRunning, onAck, onAckAll, onError, initialSubView = 'active' }: Props) {
  const [sub, setSub] = useState<AlarmsSubView>(initialSubView);
  const canAck = permissions ? permissions.ack : canAcknowledge(role);
  const canManage = permissions ? permissions.manageRules : canManageRules(role);
  return (
    <div className="panel alarms-view" data-testid="alarms-view">
      <nav className="tabs subtabs">
        <button className={sub === 'active' ? 'tab active' : 'tab'} onClick={() => setSub('active')} data-testid="sub-active">
          Active Alarms{alarms.counts.unacked ? <span className="badge" data-testid="sub-active-badge">{alarms.counts.unacked}</span> : null}
        </button>
        <button className={sub === 'history' ? 'tab active' : 'tab'} onClick={() => setSub('history')} data-testid="sub-history">Alarm History</button>
        <button className={sub === 'rules' ? 'tab active' : 'tab'} onClick={() => setSub('rules')} data-testid="sub-rules">Alarm Rules</button>
      </nav>
      {sub === 'active' && (
        <ActiveAlarms alarms={alarms} canAck={canAck} onAck={onAck} onAckAll={onAckAll}
                      api={api} projectId={projectId} registry={registry} simulatorRunning={simulatorRunning} onError={onError} />
      )}
      {sub === 'history' && <AlarmHistory api={api} projectId={projectId} onError={onError} />}
      {sub === 'rules' && <AlarmRules api={api} projectId={projectId} canManage={canManage} registry={registry} onError={onError} />}
    </div>
  );
}

// ─── Active alarms ───────────────────────────────────────────────────────────

function ActiveAlarms({ alarms, canAck, onAck, onAckAll, api, projectId, registry, simulatorRunning, onError }: {
  alarms: AlarmsState; canAck: boolean; onAck: Props['onAck']; onAckAll: Props['onAckAll'];
  api: EngineApi; projectId: string; registry: Record<string, PlcTag>; simulatorRunning: boolean; onError: (e: unknown) => void;
}) {
  const rows = sortedAlarms(alarms);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [allNote, setAllNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const denied = 'Your role in this project cannot acknowledge alarms (operator, engineer or owner)';

  async function ack(id: string) {
    setBusy(id);
    try {
      await onAck(id, notes[id]?.trim() || undefined);
      setNotes((n) => ({ ...n, [id]: '' }));
    } finally {
      setBusy(null);
    }
  }

  async function ackAll() {
    setBusy('all');
    try {
      await onAckAll(allNote.trim() || undefined);
      setAllNote('');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <div className="row gap wrap alarm-toolbar">
        <span className="muted small" data-testid="active-summary">
          {alarms.counts.total} open · {alarms.counts.unacked} unacknowledged
        </span>
        <div className="grow" />
        <input className="input" placeholder="Note (optional)" value={allNote} onChange={(e) => setAllNote(e.target.value)} maxLength={500}
               aria-label="Acknowledge all note" data-testid="ack-all-note" disabled={!canAck} />
        <button className="btn btn-ack" onClick={ackAll} disabled={!canAck || !alarms.counts.unacked || busy !== null}
                title={canAck ? 'Acknowledge every unacknowledged alarm' : denied} data-testid="ack-all">
          Acknowledge All
        </button>
      </div>
      {rows.length === 0 ? (
        <div className="empty-row" data-testid="no-alarms">No open alarms.</div>
      ) : (
        <div className="table-scroll">
          <table className="data-table alarm-table" data-testid="active-alarms">
            <thead>
              <tr><th>Severity</th><th>State</th><th>Tag / Equipment</th><th>Message</th><th>Value</th><th>Raised At</th><th>Acked By</th><th>Acknowledge</th></tr>
            </thead>
            <tbody>
              {rows.map((a) => {
                const unacked = a.state === 'ACTIVE_UNACK' || a.state === 'CLEARED_UNACK';
                return (
                  <tr key={a.id} className={`alarm-row alarm-row-${a.state.toLowerCase().replace('_', '-')}`} data-testid={`alarm-row-${a.id}`} data-state={a.state}>
                    <td><span className={`sev-chip sev-${a.severity.toLowerCase()}`}>{a.severity}</span></td>
                    <td className="nowrap" data-testid={`alarm-state-${a.id}`}>{STATE_LABEL[a.state]}</td>
                    <td className="mono small">{a.alias ?? (a.type === 'COMM_LOSS' ? `PLC ${a.deviceId?.slice(-6) ?? ''}` : a.tagId ?? '—')}</td>
                    <td>{a.message}{a.simulation && <span className="sev-chip sim-chip">SIM</span>}</td>
                    <td className="nowrap">{alarmValueText(a)}</td>
                    <td className="nowrap small">{formatTime(a.raisedAt)}</td>
                    <td className="small">
                      {a.ackedBy ? <span title={a.ackedBy.email ?? ''}>{a.ackedBy.name ?? a.ackedBy.email ?? a.ackedBy.id}<br /><span className="muted">{formatTime(a.ackedAt)}</span></span> : '—'}
                      {a.ackNote && <div className="muted">“{a.ackNote}”</div>}
                    </td>
                    <td>
                      {unacked ? (
                        <div className="row gap">
                          <input className="input input-sm" placeholder="Note" value={notes[a.id] ?? ''} maxLength={500} disabled={!canAck}
                                 onChange={(e) => setNotes((n) => ({ ...n, [a.id]: e.target.value }))} aria-label="Acknowledge note"
                                 data-testid={`ack-note-${a.id}`} />
                          <button className="btn btn-ack" onClick={() => ack(a.id)} disabled={!canAck || busy !== null}
                                  title={canAck ? 'Acknowledge' : denied} data-testid={`ack-${a.id}`}>Acknowledge</button>
                        </div>
                      ) : <span className="muted small">acknowledged</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {simulatorRunning && <FaultInjection api={api} projectId={projectId} registry={registry} onError={onError} />}
    </div>
  );
}

/** Simulator-only test aid: hold the sump level loop at a wire-break current, or report the PLC lost. */
function FaultInjection({ api, projectId, registry, onError }: { api: EngineApi; projectId: string; registry: Record<string, PlcTag>; onError: (e: unknown) => void }) {
  const [faults, setFaults] = useState<SimulatorFaults>({ wireBreak: [], commLoss: [] });
  const level = registry[A.sumpLevel] ?? Object.values(registry).find((t) => t.area === 'ai');
  const device = level?.deviceId ?? Object.values(registry)[0]?.deviceId;
  if (!level && !device) return null;

  async function toggle(kind: keyof SimulatorFaults, id: string) {
    const cur = new Set(faults[kind]);
    if (cur.has(id)) cur.delete(id);
    else cur.add(id);
    try {
      const r = await api.setSimulatorFaults(projectId, { ...faults, [kind]: [...cur] });
      setFaults(r.faults);
    } catch (e) {
      onError(e);
    }
  }

  return (
    <div className="fault-injection" data-testid="fault-injection">
      <span className="muted small">Simulator fault injection (SIMULATION only):</span>
      {level && (
        <button className={faults.wireBreak.includes(level.tagId) ? 'btn btn-warn' : 'btn'} onClick={() => toggle('wireBreak', level.tagId)}
                data-testid="fault-wire-break">
          {faults.wireBreak.includes(level.tagId) ? 'Restore' : 'Break'} {level.alias} loop
        </button>
      )}
      {device && (
        <button className={faults.commLoss.includes(device) ? 'btn btn-warn' : 'btn'} onClick={() => toggle('commLoss', device)}
                data-testid="fault-comm-loss">
          {faults.commLoss.includes(device) ? 'Restore PLC comms' : 'Drop PLC comms'}
        </button>
      )}
    </div>
  );
}

// ─── History ─────────────────────────────────────────────────────────────────

const PAGE = 100;

function AlarmHistory({ api, projectId, onError }: { api: EngineApi; projectId: string; onError: (e: unknown) => void }) {
  const [events, setEvents] = useState<AlarmEvent[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (offset = 0) => {
    setLoading(true);
    try {
      const r = await api.listAlarmEvents(projectId, { limit: PAGE, offset });
      setEvents((prev) => (offset === 0 ? r.events : [...prev, ...r.events]));
      setNext(r.nextOffset);
      setTotal(r.total);
    } catch (e) {
      onError(e);
    } finally {
      setLoading(false);
    }
  }, [api, projectId, onError]);

  useEffect(() => { load(0); }, [load]);

  return (
    <div>
      <div className="row gap alarm-toolbar">
        <span className="muted small" data-testid="history-summary">{events.length} of {total} events · newest first</span>
        <div className="grow" />
        <button className="btn" onClick={() => load(0)} disabled={loading} data-testid="history-refresh">↻ Refresh</button>
      </div>
      {events.length === 0 ? (
        <div className="empty-row" data-testid={loading ? 'history-loading' : 'no-history'}>{loading ? 'Loading alarm history…' : 'No alarm events yet.'}</div>
      ) : (
        <div className="table-scroll">
          <table className="data-table" data-testid="alarm-history">
            <thead><tr><th>Time</th><th>Event</th><th>Severity</th><th>Message</th><th>Tag</th><th>Value</th><th>User</th><th>Note</th></tr></thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id} data-testid={`event-${e.id}`}>
                  <td className="nowrap small">{formatTime(e.ts)}</td>
                  <td><span className={`event-chip event-${e.event.toLowerCase()}`}>{e.event}</span></td>
                  <td><span className={`sev-chip sev-${e.severity.toLowerCase()}`}>{e.severity}</span></td>
                  <td>{e.message}{e.simulation && <span className="sev-chip sim-chip">SIM</span>}</td>
                  <td className="mono small">{e.alias ?? e.tagId ?? '—'}</td>
                  <td className="nowrap">{alarmValueText({ type: e.type, value: e.value, engineeringUnit: null, qualityReason: null })}</td>
                  <td className="small">{e.user ? <span title={e.user.email ?? ''}>{e.user.name ?? e.user.email ?? e.user.id}{e.user.email ? <><br /><span className="muted">{e.user.email}</span></> : null}</span> : <span className="muted">system</span>}</td>
                  <td className="small">{e.note ?? (e.reason ? <span className="muted">{e.reason.replace('_', ' ')}</span> : '')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {next !== null && <button className="btn" onClick={() => load(next)} disabled={loading} data-testid="history-more">Load more</button>}
        </div>
      )}
    </div>
  );
}

// ─── Rules ───────────────────────────────────────────────────────────────────

function AlarmRules({ api, projectId, canManage, registry, onError }: {
  api: EngineApi; projectId: string; canManage: boolean; registry: Record<string, PlcTag>; onError: (e: unknown) => void;
}) {
  const [rules, setRules] = useState<AlarmRule[]>([]);
  const [editing, setEditing] = useState<AlarmRule | 'new' | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const units = useMemo(() => Object.fromEntries(Object.values(registry).map((t) => [t.tagId, t.engineeringUnit])), [registry]);

  const load = useCallback(async () => {
    try {
      setRules(await api.listAlarmRules(projectId));
    } catch (e) {
      onError(e);
    }
  }, [api, projectId, onError]);

  useEffect(() => { load(); }, [load]);

  async function toggle(rule: AlarmRule) {
    try {
      const updated = await api.updateAlarmRule(projectId, rule.id, { enabled: !rule.enabled });
      setRules((rs) => rs.map((r) => (r.id === rule.id ? updated : r)));
    } catch (e) {
      onError(e);
    }
  }

  async function applyDefaults() {
    try {
      const r = await api.applyAlarmTemplate(projectId);
      setInfo(`Pump House defaults: ${r.created.length} created, ${r.existing.length} already present${r.skipped.length ? `, ${r.skipped.length} skipped (tags missing)` : ''}.`);
      await load();
    } catch (e) {
      onError(e);
    }
  }

  async function remove(rule: AlarmRule) {
    try {
      await api.deleteAlarmRule(projectId, rule.id);
      setRules((rs) => rs.filter((r) => r.id !== rule.id));
      setEditing(null);
    } catch (e) {
      onError(e);
    }
  }

  return (
    <div>
      <div className="row gap wrap alarm-toolbar">
        <span className="muted small" data-testid="rules-summary">{rules.length} rules · {rules.filter((r) => r.enabled).length} enabled</span>
        <div className="grow" />
        {canManage ? (
          <>
            <button className="btn" onClick={applyDefaults} data-testid="rules-defaults">Add Pump House defaults</button>
            <button className="btn btn-primary" onClick={() => setEditing('new')} data-testid="rule-add">+ Add rule</button>
          </>
        ) : (
          <span className="muted small" data-testid="rules-readonly">Read only: rules are managed by engineer, admin or super_admin.</span>
        )}
        <button className="btn" onClick={load} data-testid="rules-refresh">↻</button>
      </div>
      {info && <div className="notice notice-info small">{info}</div>}
      {editing && canManage && (
        <RuleForm key={editing === 'new' ? 'new' : editing.id} rule={editing === 'new' ? null : editing} registry={registry}
                  onCancel={() => setEditing(null)} onDelete={editing === 'new' ? undefined : () => remove(editing)}
                  onSave={async (body) => {
                    try {
                      if (editing === 'new') {
                        const created = await api.createAlarmRule(projectId, body);
                        setRules((rs) => [...rs, created]);
                      } else {
                        const updated = await api.updateAlarmRule(projectId, editing.id, body);
                        setRules((rs) => rs.map((r) => (r.id === updated.id ? updated : r)));
                      }
                      setEditing(null);
                    } catch (e) {
                      onError(e);
                    }
                  }} />
      )}
      {rules.length === 0 ? (
        <div className="empty-row" data-testid="no-rules">No alarm rules yet.{canManage ? ' Add Pump House defaults or a rule of your own.' : ''}</div>
      ) : (
        <div className="table-scroll">
          <table className="data-table" data-testid="alarm-rules">
            <thead><tr><th>Enabled</th><th>Severity</th><th>Type</th><th>Tag / PLC</th><th>Condition</th><th>Deadband</th><th>Delay</th><th>Message</th><th /></tr></thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.id} className={r.enabled ? '' : 'rule-disabled'} data-testid={`rule-row-${r.id}`}>
                  <td>
                    <label className="switch">
                      <input type="checkbox" checked={r.enabled} disabled={!canManage} onChange={() => toggle(r)}
                             aria-label={`${r.enabled ? 'Disable' : 'Enable'} ${r.message}`} data-testid={`rule-toggle-${r.id}`} />
                      <span>{r.enabled ? 'ON' : 'OFF'}</span>
                    </label>
                  </td>
                  <td><span className={`sev-chip sev-${r.severity.toLowerCase()}`}>{r.severity}</span></td>
                  <td className="mono small">{r.type}</td>
                  <td className="mono small">{r.alias ?? (r.type === 'COMM_LOSS' ? `PLC ${r.deviceId?.slice(-6) ?? ''}` : r.tagId ?? '—')}</td>
                  <td className="nowrap" data-testid={`rule-condition-${r.id}`}>{conditionText(r.type, r.threshold, r.tagId ? units[r.tagId] : null)}</td>
                  <td>{ANALOG_RULES.includes(r.type) ? r.deadband : '—'}</td>
                  <td>{r.delaySeconds ? `${r.delaySeconds} s` : '—'}</td>
                  <td>{r.message}</td>
                  <td>{canManage && <button className="btn btn-ghost" onClick={() => setEditing(r)} data-testid={`rule-edit-${r.id}`}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function RuleForm({ rule, registry, onSave, onCancel, onDelete }: {
  rule: AlarmRule | null; registry: Record<string, PlcTag>; onSave: (body: AlarmRuleInput) => Promise<void>; onCancel: () => void; onDelete?: () => void;
}) {
  const tags = useMemo(() => Object.values(registry).sort((a, b) => a.alias.localeCompare(b.alias)), [registry]);
  const devices = useMemo(() => [...new Set(tags.map((t) => t.deviceId))], [tags]);
  const [type, setType] = useState<AlarmRuleType>(rule?.type ?? 'HI');
  const [tagId, setTagId] = useState(rule?.tagId ?? '');
  const [deviceId, setDeviceId] = useState(rule?.deviceId ?? devices[0] ?? '');
  const [threshold, setThreshold] = useState(rule?.threshold != null ? String(rule.threshold) : '');
  const [deadband, setDeadband] = useState(String(rule?.deadband ?? 0));
  const [delay, setDelay] = useState(String(rule?.delaySeconds ?? 0));
  const [severity, setSeverity] = useState<Severity>(rule?.severity ?? 'HIGH');
  const [message, setMessage] = useState(rule?.message ?? '');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const analog = ANALOG_RULES.includes(type);
  const wantArea = type === 'COMM_LOSS' ? null : type === 'DIGITAL_TRUE' || type === 'DIGITAL_FALSE' ? ['di', 'do'] : ['ai'];
  const choices = wantArea ? tags.filter((t) => wantArea.includes(t.area)) : [];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setProblem(null);
    const body: AlarmRuleInput = { type, severity, message: message.trim(), enabled, delaySeconds: Number(delay) || 0 };
    if (type === 'COMM_LOSS') {
      if (!deviceId) return setProblem('Choose a PLC');
      body.deviceId = deviceId;
      body.tagId = null;
    } else {
      if (!tagId) return setProblem('Choose a tag');
      body.tagId = tagId;
    }
    if (analog) {
      const t = Number(threshold);
      if (threshold.trim() === '' || !Number.isFinite(t)) return setProblem('Enter a numeric threshold');
      body.threshold = t;
      body.deadband = Number(deadband) || 0;
    } else {
      body.threshold = null;
      body.deadband = 0;
    }
    if (!body.message) return setProblem('Enter a message');
    setSaving(true);
    try {
      await onSave(body);
    } catch (err) {
      setProblem(err instanceof ApiError ? `${err.code}: ${err.message}` : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="rule-form" onSubmit={submit} data-testid="rule-form">
      <div className="rule-grid">
        <label>Type
          <select value={type} onChange={(e) => setType(e.target.value as AlarmRuleType)} data-testid="rule-type">
            {RULE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
        {type === 'COMM_LOSS' ? (
          <label>PLC
            <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)} data-testid="rule-device">
              {devices.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
        ) : (
          <label>Tag
            <select value={tagId} onChange={(e) => setTagId(e.target.value)} data-testid="rule-tag">
              <option value="">Choose a tag…</option>
              {choices.map((t) => <option key={t.tagId} value={t.tagId}>{t.alias}</option>)}
            </select>
          </label>
        )}
        {analog && (
          <>
            <label>Threshold
              <input className="input" type="number" step="any" value={threshold} onChange={(e) => setThreshold(e.target.value)} data-testid="rule-threshold" />
            </label>
            <label>Deadband
              <input className="input" type="number" step="any" min={0} value={deadband} onChange={(e) => setDeadband(e.target.value)} data-testid="rule-deadband" />
            </label>
          </>
        )}
        <label>Delay (s)
          <input className="input" type="number" step="any" min={0} max={3600} value={delay} onChange={(e) => setDelay(e.target.value)} data-testid="rule-delay" />
        </label>
        <label>Severity
          <select value={severity} onChange={(e) => setSeverity(e.target.value as Severity)} data-testid="rule-severity">
            {SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="grow">Message
          <input className="input" value={message} maxLength={200} onChange={(e) => setMessage(e.target.value)} data-testid="rule-message" />
        </label>
        <label className="switch">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} data-testid="rule-enabled" />
          <span>Enabled</span>
        </label>
      </div>
      {problem && <div className="notice notice-error small" data-testid="rule-problem">{problem}</div>}
      <div className="row gap">
        <button className="btn btn-primary" type="submit" disabled={saving} data-testid="rule-save">{rule ? 'Save rule' : 'Create rule'}</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
        {onDelete && <button className="btn btn-warn" type="button" onClick={onDelete} data-testid="rule-delete">Delete</button>}
      </div>
    </form>
  );
}
