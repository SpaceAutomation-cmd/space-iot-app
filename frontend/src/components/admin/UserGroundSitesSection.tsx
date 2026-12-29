'use client';

/**
 * Admin Panel › Users › Edit User › Ground Sites: the Groundwater sites this user may view, as a
 * checklist (Select all / Clear, selected count). Same backend data as Admin Panel › Site Access
 * (GroundSite.owner + allowedUsers, lib/groundSiteAccess.ts); unchecking a site revokes access,
 * also for a site the user owns. Administrators see every site, so the list is informational there.
 */
import { useEffect, useState } from 'react';
import { CheckCircle, Info, Loader2, MapPin, Save } from 'lucide-react';
import {
  GroundSiteAccess, fetchGroundSiteAccess, fetchUserGroundSites, sameSelection, saveUserGroundSites, seesAllGroundSites, toggleId,
} from '@/lib/groundSiteAccess';

export interface UserGroundSitesSectionProps {
  userId: string;
  role: string;
  showToast: (msg: string, type?: 'success' | 'error') => void;
}

const buttonClass = 'inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

export function UserGroundSitesSection({ userId, role, showToast }: UserGroundSitesSectionProps) {
  const [sites, setSites] = useState<GroundSiteAccess[] | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [baseline, setBaseline] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const admin = seesAllGroundSites(role);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void Promise.all([fetchGroundSiteAccess(), fetchUserGroundSites(userId)]).then(([all, mine]) => {
      if (cancelled) return;
      if (!all.ok) { setError(all.message); return; }
      if (!mine.ok) { setError(mine.message); return; }
      setSites(all.data.sites);
      setChecked(mine.data.siteIds);
      setBaseline(mine.data.siteIds);
    });
    return () => { cancelled = true; };
  }, [userId, reloadKey]);

  const dirty = !sameSelection(checked, baseline);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    const r = await saveUserGroundSites(userId, checked);
    setBusy(false);
    if (!r.ok) { showToast(r.message, 'error'); return; }
    showToast(`Ground sites saved (${checked.length} site${checked.length === 1 ? '' : 's'}).`);
    setReloadKey((k) => k + 1);
  };

  return (
    <div className="space-y-3" aria-label="Ground sites this user can view">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <MapPin className="h-3.5 w-3.5" aria-hidden="true" /> Groundwater sites this user can view
        </span>
        <span data-testid="user-sites-count" className="rounded-full bg-brand-500/15 px-2 py-0.5 text-[11px] font-medium text-brand-400">{checked.length} selected</span>
      </div>
      {admin && (
        <div className="flex items-start gap-2 rounded-lg border border-sky-500/20 bg-sky-500/5 px-3 py-2 text-xs text-sky-400">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" /> Administrators always see every Groundwater site.
        </div>
      )}
      {error && <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</p>}
      {!sites && !error && <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Loading sites…</p>}
      {sites && !sites.length && <p className="text-xs text-muted-foreground">No Groundwater sites registered yet.</p>}
      {sites && sites.length > 0 && (
        <>
          <div className="flex gap-2">
            <button type="button" onClick={() => setChecked(sites.map((s) => s.id))} disabled={busy} className={`${buttonClass} border border-border/50 hover:bg-secondary/40`}>Select all</button>
            <button type="button" onClick={() => setChecked([])} disabled={busy} className={`${buttonClass} border border-border/50 hover:bg-secondary/40`}>Clear</button>
          </div>
          <ul className="max-h-72 space-y-1 overflow-y-auto pr-1">
            {sites.map((s) => (
              <li key={s.id}>
                <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-secondary/30">
                  <input
                    type="checkbox"
                    name="groundSite"
                    value={s.id}
                    checked={checked.includes(s.id)}
                    onChange={() => setChecked(toggleId(checked, s.id))}
                    disabled={busy}
                    className="h-4 w-4 rounded border-border"
                  />
                  <span className="min-w-0 truncate"><span className="font-medium">{s.displayName || s.siteId}</span> <span className="text-muted-foreground">· {s.siteTopic}</span></span>
                  {s.owner?.id === userId && <span className="shrink-0 rounded bg-secondary/60 px-1.5 text-[10px] text-muted-foreground">owner</span>}
                </label>
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-muted-foreground">View access only (live data, Live SLD, Command Area Map, Groundwater reports). Unchecking a site removes access at once.</p>
          <button type="button" onClick={() => void save()} disabled={busy || !dirty} className={`${buttonClass} w-full btn-primary bg-brand-500 py-2 text-white hover:bg-brand-600`}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : dirty ? <Save className="h-4 w-4" aria-hidden="true" /> : <CheckCircle className="h-4 w-4" aria-hidden="true" />}
            {dirty ? 'Save Ground Sites' : 'Saved'}
          </button>
        </>
      )}
    </div>
  );
}

export default UserGroundSitesSection;
