'use client';

/**
 * SCADA › Ground Monitoring › Manage Sites: the per-customer GroundSite registry
 * (/api/ground-monitoring/sites, lib/groundSites.ts). Rendered by the wrapper page, outside the
 * sandboxed dashboard iframe.
 *
 *   - list: name, site ID / topic, owner (administrators), enabled switch, live status, Edit / Delete;
 *   - add / edit form: site ID (immutable once registered), display name, enabled, optional GPS
 *     latitude / longitude (places the well on the GIS Command Area Map), and for administrators an
 *     owner picker (GET /api/admin/users); engineers register sites for themselves;
 *   - administrators also see live or dropped site topics that are not registered yet, with a
 *     one-click "Register" that pre-fills the form;
 *   - delete asks for confirmation; every change shows its outcome and reloads the list.
 *
 * The backend enforces ownership and roles; this component only decides what it offers.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, MapPin, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import {
  DEFAULT_GROUND_PREFIX, GroundSiteForm, GroundSiteList, ManagedGroundSite, MAX_DISPLAY_NAME, OwnerOption,
  canAssignGroundSiteOwner, createGroundSite, createGroundSiteBody, deleteGroundSite, emptyGroundSiteForm,
  fetchGroundSiteList, fetchOwnerOptions, formatGeoPoint, formFromGroundSite, groundSiteName, groundSiteOwnerLabel,
  updateGroundSite, updateGroundSiteBody,
} from '@/lib/groundSites';

export interface GroundSitesManagerDialogProps {
  open: boolean;
  role: string;
  onClose: () => void;
  /** Called after any successful create / update / delete. */
  onChanged?: () => void;
}

type FormMode = { kind: 'closed' } | { kind: 'create' } | { kind: 'edit'; site: ManagedGroundSite };
type Notice = { tone: 'success' | 'error'; text: string } | null;

const formatTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

const inputClass = 'w-full rounded-lg border border-border/60 bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand-500/40 disabled:opacity-60';
const buttonClass = 'inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

export function GroundSitesManagerDialog({ open, role, onClose, onChanged }: GroundSitesManagerDialogProps) {
  const isAdmin = canAssignGroundSiteOwner(role);
  const [list, setList] = useState<GroundSiteList | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [owners, setOwners] = useState<OwnerOption[]>([]);
  const [ownersError, setOwnersError] = useState<string | null>(null);
  const [mode, setMode] = useState<FormMode>({ kind: 'closed' });
  const [form, setForm] = useState<GroundSiteForm>(emptyGroundSiteForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void fetchGroundSiteList().then((r) => {
      if (cancelled) return;
      setLoading(false);
      if (r.ok) setList(r.data);
      else setLoadError(r.message);
    });
    return () => { cancelled = true; };
  }, [open, reloadKey]);

  useEffect(() => {
    if (!open || !isAdmin) return;
    let cancelled = false;
    void fetchOwnerOptions().then((r) => {
      if (cancelled) return;
      if (r.ok) { setOwners(r.data); setOwnersError(null); } else setOwnersError(r.message);
    });
    return () => { cancelled = true; };
  }, [open, isAdmin]);

  // A fresh dialog each time it opens.
  useEffect(() => {
    if (open) return;
    setMode({ kind: 'closed' });
    setNotice(null);
    setConfirmDelete(null);
    setFormError(null);
  }, [open]);

  useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const prefix = list?.prefix ?? DEFAULT_GROUND_PREFIX;

  const startCreate = (siteId = '') => {
    setMode({ kind: 'create' });
    setForm(emptyGroundSiteForm(siteId));
    setFormError(null);
    setNotice(null);
    setConfirmDelete(null);
  };
  const startEdit = (site: ManagedGroundSite) => {
    setMode({ kind: 'edit', site });
    setForm(formFromGroundSite(site));
    setFormError(null);
    setNotice(null);
    setConfirmDelete(null);
  };
  const cancelForm = () => { setMode({ kind: 'closed' }); setFormError(null); };

  const succeeded = (text: string) => {
    setNotice({ tone: 'success', text });
    reload();
    onChanged?.();
  };

  const submit = async () => {
    if (busy || mode.kind === 'closed') return;
    const built = mode.kind === 'create'
      ? createGroundSiteBody(form, prefix, isAdmin)
      : updateGroundSiteBody(form, mode.site, isAdmin);
    if (!built.ok) { setFormError(built.message); return; }
    if (mode.kind === 'edit' && !Object.keys(built.body).length) {
      setMode({ kind: 'closed' });
      setNotice({ tone: 'success', text: 'No changes to save.' });
      return;
    }
    setBusy(true);
    setFormError(null);
    const r = mode.kind === 'create' ? await createGroundSite(built.body) : await updateGroundSite(mode.site.id, built.body);
    setBusy(false);
    if (!r.ok) { setFormError(r.message); return; }
    const name = mode.kind === 'create' ? (form.displayName.trim() || String(built.body.siteTopic).split('/').pop()) : groundSiteName({ ...mode.site, displayName: form.displayName.trim() });
    setMode({ kind: 'closed' });
    succeeded(mode.kind === 'create' ? `Registered ${name}.` : `Saved ${name}.`);
  };

  const toggleEnabled = async (site: ManagedGroundSite) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const r = await updateGroundSite(site.id, { enabled: !site.enabled });
    setBusy(false);
    if (!r.ok) { setNotice({ tone: 'error', text: r.message }); return; }
    succeeded(`${groundSiteName(site)} ${site.enabled ? 'disabled' : 'enabled'}.`);
  };

  const remove = async (site: ManagedGroundSite) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const r = await deleteGroundSite(site.id);
    setBusy(false);
    setConfirmDelete(null);
    if (!r.ok) { setNotice({ tone: 'error', text: r.message }); return; }
    if (mode.kind === 'edit' && mode.site.id === site.id) setMode({ kind: 'closed' });
    succeeded(`Deleted ${groundSiteName(site)}.`);
  };

  const editingOwner = mode.kind === 'edit' ? mode.site : null;
  const ownerKnown = !editingOwner?.owner || owners.some((o) => o.id === editingOwner.owner);
  const sites = list?.sites ?? [];
  const unregistered = isAdmin ? list?.unregistered ?? [] : [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4"
      role="presentation"
      onClick={() => { if (!busy) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ground-sites-title"
        className="flex w-full sm:max-w-3xl max-h-[92vh] flex-col overflow-hidden rounded-t-2xl sm:rounded-2xl border border-border/50 bg-card text-foreground shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3 border-b border-border/50 px-5 py-4">
          <div className="min-w-0">
            <h2 id="ground-sites-title" className="flex items-center gap-2 text-lg font-semibold">
              <MapPin className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Ground Monitoring sites
            </h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {isAdmin
                ? 'Register GLT500T sites and assign each one to its customer. Users only see the sites they own.'
                : 'Register your GLT500T sites. Only you and administrators can see them.'}
            </p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy} className={`${buttonClass} text-muted-foreground hover:bg-muted/60`}>
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {notice && (
            <div
              role={notice.tone === 'error' ? 'alert' : 'status'}
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${notice.tone === 'error'
                ? 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300'
                : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'}`}
            >
              {notice.tone === 'error'
                ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
              <span>{notice.text}</span>
            </div>
          )}

          {list && (
            <p className="text-xs text-muted-foreground">
              {list.requireRegistered
                ? 'This server only accepts data from registered, enabled sites.'
                : 'Registration is not enforced on this server: unregistered sites still stream to administrators.'}
              {' '}Topic prefix <code className="rounded bg-muted px-1">{prefix}</code>.
            </p>
          )}

          {unregistered.length > 0 && mode.kind === 'closed' && (
            <section aria-labelledby="ground-unregistered-title" className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3">
              <h3 id="ground-unregistered-title" className="text-sm font-semibold text-amber-800 dark:text-amber-300">Live sites not yet registered</h3>
              <ul className="mt-2 divide-y divide-amber-500/20">
                {unregistered.map((u) => (
                  <li key={u.siteTopic} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <div className="min-w-0 text-sm">
                      <span className="font-medium">{u.siteId}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{u.siteTopic} · last seen {formatTime(u.lastSeenAt)}{u.dropped ? ' · data dropped until registered' : ''}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => startCreate(u.siteId)}
                      className={`${buttonClass} border border-amber-500/50 text-amber-800 hover:bg-amber-500/10 dark:text-amber-300`}
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" /> Register
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {mode.kind !== 'closed' && (
            <form
              aria-label={mode.kind === 'create' ? 'Register site' : 'Edit site'}
              className="space-y-3 rounded-xl border border-border/60 bg-muted/20 p-4"
              onSubmit={(e) => { e.preventDefault(); void submit(); }}
            >
              <h3 className="text-sm font-semibold">{mode.kind === 'create' ? 'Register a site' : `Edit ${groundSiteName(mode.site)}`}</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">Site ID</span>
                  <input
                    name="siteId"
                    value={form.siteId}
                    onChange={(e) => setForm({ ...form, siteId: e.target.value })}
                    disabled={mode.kind === 'edit' || busy}
                    placeholder="bw3"
                    maxLength={200}
                    autoComplete="off"
                    className={inputClass}
                  />
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {mode.kind === 'edit' ? `Topic ${mode.site.siteTopic} (cannot be changed; delete and register again to move a device).` : `Becomes ${prefix}/<site ID>.`}
                  </span>
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">Display name</span>
                  <input
                    name="displayName"
                    value={form.displayName}
                    onChange={(e) => setForm({ ...form, displayName: e.target.value })}
                    disabled={busy}
                    placeholder="Village well 3"
                    maxLength={MAX_DISPLAY_NAME}
                    className={inputClass}
                  />
                </label>
                {isAdmin && (
                  <label className="block text-sm">
                    <span className="mb-1 block font-medium">Owner / customer</span>
                    <select
                      name="owner"
                      value={form.owner}
                      onChange={(e) => setForm({ ...form, owner: e.target.value })}
                      disabled={busy}
                      className={inputClass}
                    >
                      <option value="">{mode.kind === 'edit' ? 'Keep current owner' : 'Me (signed-in administrator)'}</option>
                      {!ownerKnown && editingOwner?.owner && (
                        <option value={editingOwner.owner}>{groundSiteOwnerLabel(editingOwner)}</option>
                      )}
                      {owners.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                    </select>
                    {ownersError && <span className="mt-1 block text-xs text-amber-700 dark:text-amber-300">Could not load users: {ownersError}</span>}
                  </label>
                )}
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">Latitude <span className="font-normal text-muted-foreground">(optional)</span></span>
                  <input
                    name="latitude"
                    inputMode="decimal"
                    value={form.latitude}
                    onChange={(e) => setForm({ ...form, latitude: e.target.value })}
                    disabled={busy}
                    placeholder="18.52043"
                    maxLength={20}
                    autoComplete="off"
                    className={inputClass}
                  />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium">Longitude <span className="font-normal text-muted-foreground">(optional)</span></span>
                  <input
                    name="longitude"
                    inputMode="decimal"
                    value={form.longitude}
                    onChange={(e) => setForm({ ...form, longitude: e.target.value })}
                    disabled={busy}
                    placeholder="73.85674"
                    maxLength={20}
                    autoComplete="off"
                    className={inputClass}
                  />
                  <span className="mt-1 block text-xs text-muted-foreground">WGS-84 decimal degrees. Places the well on the Command Area Map; leave both empty for none.</span>
                </label>
                <label className="flex items-center gap-2 self-end text-sm">
                  <input
                    type="checkbox"
                    name="enabled"
                    checked={form.enabled}
                    onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                    disabled={busy}
                    className="h-4 w-4 rounded border-border"
                  />
                  <span>Enabled (accept live data)</span>
                </label>
              </div>
              {formError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{formError}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" onClick={cancelForm} disabled={busy} className={`${buttonClass} border border-border/60 hover:bg-muted/60`}>Cancel</button>
                <button type="submit" disabled={busy} className={`${buttonClass} bg-brand-600 text-white hover:bg-brand-700`}>
                  {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  {mode.kind === 'create' ? 'Register site' : 'Save changes'}
                </button>
              </div>
            </form>
          )}

          <section aria-label="Registered sites">
            {loading && !list && (
              <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading sites…
              </p>
            )}
            {loadError && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">
                <span>{loadError}</span>
                <button type="button" onClick={reload} className={`${buttonClass} border border-red-500/40`}>
                  <RefreshCw className="h-4 w-4" aria-hidden="true" /> Retry
                </button>
              </div>
            )}
            {list && !sites.length && (
              <p className="py-6 text-center text-sm text-muted-foreground">No sites registered yet.</p>
            )}
            {sites.length > 0 && (
              <ul className="divide-y divide-border/50 rounded-xl border border-border/50">
                {sites.map((s) => (
                  <li key={s.id} className="flex flex-col gap-2 px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{groundSiteName(s)}</span>
                        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${s.enabled ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-slate-500/15 text-slate-600 dark:text-slate-300'}`}>
                          {s.enabled ? 'Enabled' : 'Disabled'}
                        </span>
                        {s.status && (
                          <span className={`rounded-full px-2 py-0.5 text-xs ${s.status === 'online' ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300' : 'bg-red-500/10 text-red-600 dark:text-red-300'}`}>
                            {s.status}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {s.displayName ? `${s.siteId} · ` : ''}{s.siteTopic}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">{s.coordinates ? `GPS ${formatGeoPoint(s.coordinates)}` : 'No GPS coordinates'}</p>
                      {isAdmin && <p className="truncate text-xs text-muted-foreground">Owner: {groundSiteOwnerLabel(s)}</p>}
                    </div>
                    {confirmDelete === s.id ? (
                      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={`Confirm delete ${groundSiteName(s)}`}>
                        <span className="text-xs text-red-600 dark:text-red-400">Delete {groundSiteName(s)}? Live data stops; stored readings are kept.</span>
                        <button type="button" onClick={() => void remove(s)} disabled={busy} className={`${buttonClass} bg-red-600 text-white hover:bg-red-700`}>
                          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Confirm delete
                        </button>
                        <button type="button" onClick={() => setConfirmDelete(null)} disabled={busy} className={`${buttonClass} border border-border/60 hover:bg-muted/60`}>Keep</button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={s.enabled}
                          aria-label={`${s.enabled ? 'Disable' : 'Enable'} ${groundSiteName(s)}`}
                          onClick={() => void toggleEnabled(s)}
                          disabled={busy}
                          className={`${buttonClass} border border-border/60 hover:bg-muted/60`}
                        >
                          {s.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button type="button" onClick={() => startEdit(s)} disabled={busy} className={`${buttonClass} border border-border/60 hover:bg-muted/60`}>
                          <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => { setNotice(null); setConfirmDelete(s.id); }}
                          disabled={busy}
                          className={`${buttonClass} border border-red-500/40 text-red-600 hover:bg-red-500/10 dark:text-red-400`}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" /> Delete
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-5 py-3">
          <button type="button" onClick={reload} disabled={loading || busy} className={`${buttonClass} border border-border/60 hover:bg-muted/60`}>
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
          </button>
          <button type="button" onClick={() => startCreate()} disabled={busy || mode.kind === 'create'} className={`${buttonClass} bg-brand-600 text-white hover:bg-brand-700`}>
            <Plus className="h-4 w-4" aria-hidden="true" /> Add site
          </button>
        </footer>
      </div>
    </div>
  );
}

export default GroundSitesManagerDialog;
