'use client';

/**
 * Registered 4G controllers (D3.1): registration data plus REAL link status from backend
 * telemetry ("Awaiting first telemetry" when the controller has never reported — never faked).
 * D3.3 adds a separate MQTT connection badge ("Awaiting first connection" until a real session).
 */
import { useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, Eye, KeyRound, Loader2, Pencil, Trash2 } from 'lucide-react';
import type { CredentialStatus } from '@/lib/controllerRegistry';
import type { ControllerLinkState } from '@/lib/controllerStatus';
import { formatAge } from '@/lib/controllerStatus';
import type { ControllerPresence } from '@/lib/controllerPresence';
import { formatAuthFailureReason } from '@/lib/controllerPresence';
import { ControllerLinkBadge, NotReported } from './ControllerLinkBadge';
import { ControllerPresenceBadge } from './ControllerPresenceBadge';
import { controllerDetailHref } from './ControllerList';

export interface RegistryRow {
  id: string;
  name: string;
  assetId: string | null;         // null = provisioned before D3.1 registration
  model: string;
  io: string | null;
  imei: string | null;
  project: string | null;
  site: string | null;
  link: ControllerLinkState;
  ageMs: number | null;
  registeredAt: string;
  credentials: CredentialStatus;   // from public timestamps only
  presence: ControllerPresence;    // MQTT connection (D3.3), separate from `link`
}

const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const dash = <NotReported label="—" />;

function LastSeen({ ageMs }: { ageMs: number | null }) {
  return ageMs === null ? <NotReported label="Never" /> : <span className="tabular-nums">{formatAge(ageMs)}</span>;
}

/** Recent refused MQTT logins (category only), e.g. a controller flashed with an old password. */
function AuthFailureHint({ presence }: { presence: ControllerPresence }) {
  if (!presence.supported || presence.authFailuresLastHour === 0) return null;
  const reason = formatAuthFailureReason(presence.lastAuthFailureReason);
  return (
    <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1" title={reason ?? undefined}>
      {presence.authFailuresLastHour} login failure{presence.authFailuresLastHour === 1 ? '' : 's'} (1 h){reason ? ` · ${reason}` : ''}
    </p>
  );
}

type ActionHandlers ={ onEdit: (id: string) => void; onUnregister: (id: string) => void; onCredentials: (id: string) => void };

function CredentialLine({ status, bare = false }: { status: CredentialStatus; bare?: boolean }) {
  const cls = status.issued ? 'text-muted-foreground' : 'text-amber-700 dark:text-amber-400';
  return <p className={`text-[11px] ${bare ? '' : 'mt-1'} ${cls}`}>{bare ? '' : 'Credentials: '}{status.label}</p>;
}

function Actions({ row, canManage, onEdit, onUnregister, onCredentials }: { row: RegistryRow; canManage: boolean } & ActionHandlers) {
  const btn = 'inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-lg border border-border/50 hover:bg-muted/40 transition-colors';
  return (
    <div className="flex flex-wrap items-center gap-1.5 justify-end">
      <Link href={controllerDetailHref(row.id)} className={btn} aria-label={`View ${row.name}`}>
        <Eye className="w-3.5 h-3.5" aria-hidden="true" /> View
      </Link>
      {canManage && (
        <>
          <button type="button" onClick={() => onEdit(row.id)} className={btn} aria-label={`Edit ${row.name}`}>
            <Pencil className="w-3.5 h-3.5" aria-hidden="true" /> {row.assetId ? 'Edit' : 'Complete'}
          </button>
          <button type="button" onClick={() => onCredentials(row.id)} className={btn} aria-label={`${row.credentials.issued ? 'Rotate' : 'Issue'} MQTT credentials for ${row.name}`}>
            <KeyRound className="w-3.5 h-3.5" aria-hidden="true" /> {row.credentials.issued ? 'Rotate credentials' : 'Issue credentials'}
          </button>
          <button type="button" onClick={() => onUnregister(row.id)} className={`${btn} text-red-700 dark:text-red-400 hover:bg-red-500/10`} aria-label={`Unregister ${row.name}`}>
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" /> Unregister
          </button>
        </>
      )}
    </div>
  );
}

export function ControllerRegistry({ rows, canManage, onEdit, onUnregister, onCredentials }: { rows: RegistryRow[]; canManage: boolean } & ActionHandlers) {
  return (
    <>
      {/* ── Table (xl and up) ─────────────────────────────────────────── */}
      <div className="hidden xl:block overflow-x-auto rounded-xl border border-border/50 bg-card/60 backdrop-blur-sm">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border/50 text-left text-[11px] uppercase tracking-wider text-muted-foreground whitespace-nowrap">
              <th scope="col" className="px-4 py-3 font-semibold">Controller</th>
              <th scope="col" className="px-3 py-3 font-semibold">Model / IO</th>
              <th scope="col" className="px-3 py-3 font-semibold">IMEI</th>
              <th scope="col" className="px-3 py-3 font-semibold">Project / Site</th>
              <th scope="col" className="px-3 py-3 font-semibold">Status</th>
              <th scope="col" className="px-3 py-3 font-semibold">Registered / MQTT</th>
              <th scope="col" className="px-4 py-3 font-semibold text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-border/30 last:border-0 align-top">
                <td className="px-4 py-3 min-w-[180px]">
                  <p className="font-medium text-foreground break-words">{row.name}</p>
                  <p className="font-mono text-[12px] text-muted-foreground mt-0.5">{row.assetId ?? <span className="font-sans text-amber-700 dark:text-amber-400">Registration incomplete</span>}</p>
                </td>
                <td className="px-3 py-3">
                  <p className="font-mono text-[12px] whitespace-nowrap">{row.model}</p>
                  <p className="text-[12px] text-muted-foreground whitespace-nowrap mt-0.5">{row.io ?? dash}</p>
                </td>
                <td className="px-3 py-3 font-mono text-[12px] whitespace-nowrap">{row.imei ?? dash}</td>
                <td className="px-3 py-3 min-w-[140px]">
                  <p className="break-words">{row.project ?? dash}</p>
                  <p className="text-[12px] text-muted-foreground break-words mt-0.5">{row.site ?? ''}</p>
                </td>
                <td className="px-3 py-3 whitespace-nowrap">
                  <ControllerLinkBadge state={row.link} />
                  <p className="text-[11px] text-muted-foreground mt-1">Last seen: <LastSeen ageMs={row.ageMs} /></p>
                </td>
                <td className="px-3 py-3 whitespace-nowrap">
                  <p className="tabular-nums">{date(row.registeredAt)}</p>
                  <CredentialLine status={row.credentials} />
                  <div className="mt-1.5"><ControllerPresenceBadge presence={row.presence} /></div>
                  <AuthFailureHint presence={row.presence} />
                </td>
                <td className="px-4 py-3"><Actions row={row} canManage={canManage} onEdit={onEdit} onUnregister={onUnregister} onCredentials={onCredentials} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Cards (below xl) ──────────────────────────────────────────── */}
      <ul className="xl:hidden grid grid-cols-1 md:grid-cols-2 gap-3">
        {rows.map((row) => (
          <li key={row.id} className="rounded-xl border border-border/50 bg-card/70 p-4 flex flex-col gap-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-semibold leading-snug break-words">{row.name}</p>
                <p className="font-mono text-[12px] text-muted-foreground mt-0.5">{row.assetId ?? <span className="font-sans text-amber-700 dark:text-amber-400">Registration incomplete</span>}</p>
              </div>
              <ControllerLinkBadge state={row.link} />
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
              <dt className="text-muted-foreground">Model</dt><dd className="text-right font-mono break-all">{row.model}</dd>
              <dt className="text-muted-foreground">IO</dt><dd className="text-right">{row.io ?? dash}</dd>
              <dt className="text-muted-foreground">IMEI</dt><dd className="text-right font-mono">{row.imei ?? dash}</dd>
              <dt className="text-muted-foreground">Project</dt><dd className="text-right break-words">{row.project ?? dash}</dd>
              <dt className="text-muted-foreground">Site</dt><dd className="text-right break-words">{row.site ?? dash}</dd>
              <dt className="text-muted-foreground">Last seen</dt><dd className="text-right"><LastSeen ageMs={row.ageMs} /></dd>
              <dt className="text-muted-foreground">Registered</dt><dd className="text-right tabular-nums">{date(row.registeredAt)}</dd>
              <dt className="text-muted-foreground">MQTT credentials</dt><dd className="text-right"><CredentialLine status={row.credentials} bare /></dd>
              <dt className="text-muted-foreground">MQTT connection</dt><dd className="text-right"><ControllerPresenceBadge presence={row.presence} /><AuthFailureHint presence={row.presence} /></dd>
            </dl>
            <Actions row={row} canManage={canManage} onEdit={onEdit} onUnregister={onUnregister} onCredentials={onCredentials} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** Confirmation for the irreversible unregister (DELETE). */
export function UnregisterDialog({ name, assetId, busy, error, onCancel, onConfirm }: {
  name: string; assetId: string | null; busy: boolean; error: string | null; onCancel: () => void; onConfirm: () => void;
}) {
  const titleId = useId();
  const [typed, setTyped] = useState('');
  const expected = assetId ?? name;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-md rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-lg bg-red-500/10 border border-red-500/20 shrink-0">
            <AlertTriangle className="w-4 h-4 text-red-700 dark:text-red-400" aria-hidden="true" />
          </div>
          <div>
            <h2 id={titleId} className="text-base font-semibold text-foreground">Unregister controller?</h2>
            <p className="text-sm text-muted-foreground mt-1">
              <span className="font-medium text-foreground">{name}</span> will be removed from SCADA and any open commands are cancelled. This cannot be undone.
            </p>
          </div>
        </div>
        <div>
          <label htmlFor={`${titleId}-confirm`} className="block text-xs text-muted-foreground mb-1">
            Type <span className="font-mono font-semibold text-foreground">{expected}</span> to confirm
          </label>
          <input
            id={`${titleId}-confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus autoComplete="off"
            className="w-full px-3 py-2 text-sm bg-card/80 border border-border/50 rounded-xl outline-none focus:border-red-500/40 focus:ring-1 focus:ring-red-500/20"
          />
        </div>
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 hover:bg-muted/40 disabled:opacity-50">Cancel</button>
          <button
            type="button" onClick={onConfirm} disabled={busy || typed.trim() !== expected}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-xl bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Unregister
          </button>
        </div>
      </div>
    </div>
  );
}
