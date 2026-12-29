'use client';

/**
 * Admin Panel › Site Access: per-site visibility of Groundwater (Ground Monitoring) sites.
 * Pick a site, tick the users who may view it ("Name · email (role)"), Save. Select all / Clear and
 * a selected-count badge make 1, 4 or all users a few clicks. Live sites that are not registered
 * yet can be registered here in one click. Admin / super_admin only (lib/groundSiteAccess.ts); the
 * backend enforces it. Site visibility is managed ONLY in the Admin Panel.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle, Loader2, MapPin, Plus, RefreshCw, Save, Search, Users } from 'lucide-react';
import {
  GroundSiteAccessList, accessCandidates, accessUserLabel, fetchGroundSiteAccess, registerGroundSiteAsAdmin,
  sameSelection, saveGroundSiteAccess, siteViewerIds, toggleId,
} from '@/lib/groundSiteAccess';

export interface GroundSiteAccessPanelProps {
  users: ReadonlyArray<{ _id: string; name?: string; email?: string; role?: string; isActive?: boolean }>;
  showToast: (msg: string, type?: 'success' | 'error') => void;
}

const buttonClass = 'inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

export function GroundSiteAccessPanel({ users, showToast }: GroundSiteAccessPanelProps) {
  const [list, setList] = useState<GroundSiteAccessList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [selectedSite, setSelectedSite] = useState<string | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [baseline, setBaseline] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchGroundSiteAccess().then((r) => {
      if (cancelled) return;
      setLoading(false);
      if (r.ok) setList(r.data); else setError(r.message);
    });
    return () => { cancelled = true; };
  }, [reloadKey]);

  const site = list?.sites.find((s) => s.id === selectedSite) ?? null;

  // Start the checklist from who can view the selected site now (after each load too).
  useEffect(() => {
    const viewers = site ? siteViewerIds(site) : [];
    setChecked(viewers);
    setBaseline(viewers);
  }, [site]);

  const candidates = useMemo(() => {
    const base = accessCandidates(users);
    // Keep viewers the user list does not hold (e.g. inactive or beyond the loaded page) visible and uncheckable.
    for (const u of site ? [...(site.owner ? [site.owner] : []), ...site.allowedUsers] : []) {
      if (baseline.includes(u.id) && !base.some((c) => c.id === u.id)) base.push(u);
    }
    return base;
  }, [users, site, baseline]);
  const visible = candidates.filter((u) => !filter.trim() || accessUserLabel(u).toLowerCase().includes(filter.trim().toLowerCase()));
  const dirty = !sameSelection(checked, baseline);

  const save = async () => {
    if (!site || busy) return;
    setBusy(true);
    const r = await saveGroundSiteAccess(site.id, checked);
    setBusy(false);
    if (!r.ok) { showToast(r.message, 'error'); return; }
    showToast(`Saved who can view ${site.displayName || site.siteId} (${checked.length} user${checked.length === 1 ? '' : 's'}).`);
    reload();
  };

  const register = async (siteTopic: string) => {
    if (busy) return;
    setBusy(true);
    const r = await registerGroundSiteAsAdmin(siteTopic);
    setBusy(false);
    if (!r.ok) { showToast(r.message, 'error'); return; }
    showToast(`Registered ${siteTopic}.`);
    reload();
  };

  return (
    <section aria-label="Ground site access" className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><MapPin className="h-4 w-4 text-brand-400" aria-hidden="true" /> Groundwater sites</h2>
          <button type="button" onClick={reload} disabled={loading || busy} className={`${buttonClass} border border-border/50 hover:bg-secondary/40`}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          Choose which users can view each site&apos;s live data, Live SLD, Command Area Map and Groundwater reports.
          Administrators always see every site. Viewing never grants commands or site edits.
        </p>
        {loading && !list && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading sites…</p>}
        {error && <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-400">{error}</p>}
        {list && !list.sites.length && <p className="text-sm text-muted-foreground">No Groundwater sites registered yet.</p>}
        {list && list.sites.length > 0 && (
          <ul className="divide-y divide-border/40 rounded-xl border border-border/40" aria-label="Registered sites">
            {list.sites.map((s) => {
              const count = siteViewerIds(s).length;
              const active = s.id === selectedSite;
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => { setSelectedSite(s.id); setFilter(''); }}
                    className={`flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors ${active ? 'bg-brand-500/10' : 'hover:bg-secondary/30'}`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{s.displayName || s.siteId}</span>
                      <span className="block truncate text-[11px] text-muted-foreground">{s.siteId} · {s.siteTopic}{s.enabled ? '' : ' · disabled'}</span>
                    </span>
                    <span className="shrink-0 rounded-full bg-secondary/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                      {count} user{count === 1 ? '' : 's'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {list && list.unregistered.length > 0 && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3">
            <h3 className="text-xs font-semibold text-amber-400">Live sites not yet registered</h3>
            <ul className="mt-2 space-y-1.5">
              {list.unregistered.map((u) => (
                <li key={u.siteTopic} className="flex items-center justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate"><span className="font-medium">{u.siteId}</span> <span className="text-muted-foreground">{u.siteTopic}</span></span>
                  <button type="button" onClick={() => void register(u.siteTopic)} disabled={busy} className={`${buttonClass} border border-amber-500/40 text-amber-400 hover:bg-amber-500/10`}>
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Register
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-border/40 bg-secondary/10 p-4">
        {!site ? (
          <p className="py-10 text-center text-sm text-muted-foreground">Select a site to choose who can view it.</p>
        ) : (
          <div className="space-y-3" aria-label={`Allowed users for ${site.displayName || site.siteId}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <Users className="h-4 w-4 text-brand-400" aria-hidden="true" /> Allowed Users · {site.displayName || site.siteId}
              </h3>
              <span data-testid="allowed-count" className="rounded-full bg-brand-500/15 px-2 py-0.5 text-[11px] font-medium text-brand-400">{checked.length} selected</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[10rem] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <input
                  name="userFilter"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter users"
                  className="h-8 w-full rounded-lg border border-border/50 bg-background pl-8 pr-2 text-xs focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
              </div>
              <button type="button" onClick={() => setChecked([...new Set([...checked, ...visible.map((u) => u.id)])])} disabled={busy} className={`${buttonClass} border border-border/50 hover:bg-secondary/40`}>Select all</button>
              <button type="button" onClick={() => setChecked(filter.trim() ? checked.filter((id) => !visible.some((u) => u.id === id)) : [])} disabled={busy} className={`${buttonClass} border border-border/50 hover:bg-secondary/40`}>Clear</button>
            </div>
            {!candidates.length && <p className="text-xs text-muted-foreground">No active non-admin users.</p>}
            <ul className="max-h-[22rem] space-y-1 overflow-y-auto pr-1">
              {visible.map((u) => (
                <li key={u.id}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-secondary/30">
                    <input
                      type="checkbox"
                      name="allowedUser"
                      value={u.id}
                      checked={checked.includes(u.id)}
                      onChange={() => setChecked(toggleId(checked, u.id))}
                      disabled={busy}
                      className="h-4 w-4 rounded border-border"
                    />
                    <span className="min-w-0 truncate">{accessUserLabel(u)}</span>
                    {site.owner?.id === u.id && <span className="shrink-0 rounded bg-secondary/60 px-1.5 text-[10px] text-muted-foreground">owner</span>}
                  </label>
                </li>
              ))}
            </ul>
            <p className="text-[11px] text-muted-foreground">Unchecking a user removes their access at once, the current owner included (you become the owner).</p>
            <button type="button" onClick={() => void save()} disabled={busy || !dirty} className={`${buttonClass} w-full btn-primary bg-brand-500 py-2 text-white hover:bg-brand-600`}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : dirty ? <Save className="h-4 w-4" aria-hidden="true" /> : <CheckCircle className="h-4 w-4" aria-hidden="true" />}
              {dirty ? 'Save' : 'Saved'}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

export default GroundSiteAccessPanel;
