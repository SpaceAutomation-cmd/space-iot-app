// Project Members (Batch 2, P1-7): the project owner (or an admin / super_admin member) shares a project
// with other SpaceIoT users as viewer, operator or engineer. The engine enforces every rule; this panel
// only lists, adds (by email + role) and removes members.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, type EngineApi } from '../lib/api';
import type { MemberRole, ProjectMember } from '../lib/types';

export const MEMBER_ROLES: { role: MemberRole; text: string }[] = [
  { role: 'viewer', text: 'Viewer: read-only (live values, trends, alarms)' },
  { role: 'operator', text: 'Operator: viewer + acknowledge alarms' },
  { role: 'engineer', text: 'Engineer: operator + alarm rules, PLC / tag configuration, gateways, simulator' },
];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Props {
  api: EngineApi;
  projectId: string;
  projectName: string;
  onClose: () => void;
  onChanged?: () => void;
}

export function ProjectMembers({ api, projectId, projectName, onClose, onChanged }: Props) {
  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<MemberRole>('viewer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const fail = (e: unknown) => setError(e instanceof ApiError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : 'Request failed');

  const load = useCallback(async () => {
    try {
      const r = await api.listMembers(projectId);
      setMembers(r.members);
    } catch (e) {
      fail(e);
      setMembers([]);
    }
  }, [api, projectId]);

  useEffect(() => { load(); }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    const address = email.trim();
    if (!EMAIL.test(address)) { setError('Enter the email address of a SpaceIoT user.'); return; }
    setBusy(true); setError(null); setInfo(null);
    try {
      const r = await api.addMember(projectId, address, role);
      setEmail('');
      setInfo(r.member.canAccessScada === false
        ? `${r.member.email ?? address} added as ${r.member.role}. They cannot open SCADA until their SpaceIoT account has SCADA access.`
        : `${r.member.email ?? address} is now ${r.member.role}.`);
      await load();
      onChanged?.();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function remove(m: ProjectMember) {
    setBusy(true); setError(null); setInfo(null);
    try {
      await api.removeMember(projectId, m.userId);
      setInfo(`${m.email ?? m.userId} removed.`);
      await load();
      onChanged?.();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-narrow" role="dialog" aria-modal="true" aria-label="Project members" data-testid="members-panel"
           onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div>
            <div className="modal-kicker">PROJECT MEMBERS</div>
            <h2>{projectName}</h2>
          </div>
          <button className="btn btn-ghost" onClick={onClose} aria-label="Close">✕</button>
        </header>
        <section className="modal-body">
          <form className="members-add" onSubmit={add} data-testid="member-add-form">
            <input className="input" type="email" placeholder="user@example.com" value={email} maxLength={254}
                   onChange={(e) => setEmail(e.target.value)} aria-label="Member email" data-testid="member-email" disabled={busy} />
            <select value={role} onChange={(e) => setRole(e.target.value as MemberRole)} aria-label="Member role" data-testid="member-role" disabled={busy}>
              {MEMBER_ROLES.map((r) => <option key={r.role} value={r.role}>{r.role}</option>)}
            </select>
            <button className="btn btn-primary" type="submit" disabled={busy || !email.trim()} data-testid="member-add">Add / update</button>
          </form>
          <ul className="muted small members-legend">
            {MEMBER_ROLES.map((r) => <li key={r.role}>{r.text}</li>)}
          </ul>
          {error && <div className="notice notice-error" data-testid="members-error">{error}</div>}
          {info && <div className="notice notice-info" data-testid="members-info">{info}</div>}
          {members === null ? (
            <div className="muted">Loading members…</div>
          ) : members.length === 0 ? (
            <div className="empty-row" data-testid="no-members">Not shared yet. Only you (and no one else) can open this project.</div>
          ) : (
            <table className="data-table" data-testid="members-table">
              <thead><tr><th>User</th><th>Role</th><th>Added</th><th /></tr></thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.userId} data-testid={`member-${m.userId}`}>
                    <td>{m.name ? <><b>{m.name}</b><br /></> : null}<span className="muted small">{m.email ?? m.userId}</span></td>
                    <td><span className={`role-chip role-${m.role}`}>{m.role}</span></td>
                    <td className="muted small">{m.addedAt ? new Date(m.addedAt).toLocaleString() : '—'}</td>
                    <td><button className="btn btn-ghost" onClick={() => remove(m)} disabled={busy} data-testid={`member-remove-${m.userId}`}>Remove</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}
