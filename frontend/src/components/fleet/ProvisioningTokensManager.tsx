'use client';

/**
 * SCADA › Provisioning › Batch tokens (engineer / admin / super_admin). A token is shown ONCE,
 * expires (≤ 7 days), has a use limit (≤ 1000) and can be scoped to a project / plant / site and
 * a board profile revision; revocation is immediate. There is no global fleet secret.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Check, Copy, KeyRound, Loader2, Plus, RefreshCw, ShieldOff, X } from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchHierarchyTree } from '@/store/slices/hierarchySlice';
import { plantsFor, sitesFor } from '@/lib/hierarchy';
import { BoardProfileView, pickProfile } from '@/lib/boardProfiles';
import { TokenView, createTokenApi, listBoardProfilesApi, listTokensApi, revokeTokenApi } from '@/lib/provisioningApi';

const inputCls = 'w-full min-w-0 px-2.5 py-1.5 text-sm bg-card/80 border border-border/50 rounded-lg outline-none focus:border-brand-500/40 dark:[color-scheme:dark]';
const STATE_CLS: Record<TokenView['state'], string> = {
  active: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  revoked: 'bg-red-500/15 text-red-700 dark:text-red-300',
  expired: 'bg-slate-500/15 text-muted-foreground',
  exhausted: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
};
const EXPIRY_OPTIONS = [{ h: 1, label: '1 hour' }, { h: 8, label: '8 hours' }, { h: 24, label: '1 day' }, { h: 72, label: '3 days' }, { h: 168, label: '7 days' }];

function CreateTokenDialog({ onClose, onCreated, isAdmin }: { onClose: () => void; onCreated: () => void; isAdmin: boolean }) {
  const titleId = useId();
  const dispatch = useDispatch<AppDispatch>();
  const { tree, loaded } = useSelector((s: RootState) => s.hierarchy);
  useEffect(() => { if (!loaded) dispatch(fetchHierarchyTree()); }, [loaded, dispatch]);
  const [profiles, setProfiles] = useState<BoardProfileView[]>([]);
  useEffect(() => { void listBoardProfilesApi().then((r) => { if (r.ok) setProfiles(r.data.profiles.map(pickProfile).filter((p): p is BoardProfileView => !!p && p.status === 'active')); }); }, []);
  const [name, setName] = useState('');
  const [hours, setHours] = useState(24);
  const [maxUses, setMaxUses] = useState('100');
  const [projectId, setProjectId] = useState('');
  const [plantId, setPlantId] = useState('');
  const [siteId, setSiteId] = useState('');
  const [boardProfileId, setBoardProfileId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ value: string; token: TokenView } | null>(null);
  const [copied, setCopied] = useState(false);
  const [stored, setStored] = useState(false);
  const uses = Number(maxUses);

  const create = async () => {
    setError(null);
    if (!name.trim()) { setError('Give the batch a name.'); return; }
    if (!Number.isInteger(uses) || uses < 1 || uses > 1000) { setError('Max uses: 1–1000.'); return; }
    if (!projectId && !isAdmin) { setError('Choose a project (engineers create project-scoped tokens).'); return; }
    setBusy(true);
    const r = await createTokenApi({
      name: name.trim(), expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString(), maxUses: uses,
      ...(projectId ? { projectId } : {}), ...(plantId ? { plantId } : {}), ...(siteId ? { siteId } : {}), ...(boardProfileId ? { boardProfileId } : {}),
    });
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    setSecret({ value: r.data.secret, token: r.data.token });
    onCreated();
  };
  const close = () => { setSecret(null); onClose(); };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy && !secret) close(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-lg rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between">
          <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold"><KeyRound className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" /> {secret ? 'Provisioning token — shown once' : 'New provisioning batch token'}</h2>
          {!secret && <button type="button" onClick={close} aria-label="Close" className="p-1 rounded-lg hover:bg-muted/50"><X className="w-4 h-4" /></button>}
        </div>
        {!secret ? (
          <>
            <div className="grid grid-cols-2 gap-3">
              <label className="block col-span-2"><span className="block text-[11px] text-muted-foreground mb-0.5">Batch name</span><input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Alpha North — Dec install week" /></label>
              <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Expires in</span>
                <select className={inputCls} value={hours} onChange={(e) => setHours(Number(e.target.value))}>{EXPIRY_OPTIONS.map((o) => <option key={o.h} value={o.h}>{o.label}</option>)}</select></label>
              <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Max uses (1–1000)</span><input className={inputCls} inputMode="numeric" value={maxUses} onChange={(e) => setMaxUses(e.target.value)} /></label>
              <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Project{isAdmin ? ' (optional)' : ''}</span>
                <select className={inputCls} value={projectId} onChange={(e) => { setProjectId(e.target.value); setPlantId(''); setSiteId(''); }}>
                  <option value="">{isAdmin ? 'Any project (fleet-wide)' : 'Choose…'}</option>
                  {tree?.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select></label>
              <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Plant (optional)</span>
                <select className={inputCls} value={plantId} disabled={!projectId} onChange={(e) => { setPlantId(e.target.value); setSiteId(''); }}>
                  <option value="">Any plant</option>{plantsFor(tree, projectId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select></label>
              <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Site (optional)</span>
                <select className={inputCls} value={siteId} disabled={!projectId} onChange={(e) => setSiteId(e.target.value)}>
                  <option value="">Any site</option>{sitesFor(tree, projectId, plantId).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select></label>
              <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Board revision (optional)</span>
                <select className={inputCls} value={boardProfileId} onChange={(e) => setBoardProfileId(e.target.value)}>
                  <option value="">Any revision</option>{profiles.map((p) => <option key={p.id} value={p.id}>{p.code} {p.hardwareRevision}</option>)}
                </select></label>
            </div>
            <p className="text-[11px] text-muted-foreground">Devices still have to match a registered, ARMED controller (IMEI, MAC, ICCID and pinout hash) — a token alone never issues credentials.</p>
            {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={close} className="px-4 py-2 text-sm rounded-xl border border-border/50">Cancel</button>
              <button type="button" onClick={create} disabled={busy} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
                {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Create token
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-amber-800 dark:text-amber-300">Copy this token now. Only its hash is stored, so it cannot be shown again. Put it in the batch config.h (PROVISIONING_TOKEN).</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 min-w-0 break-all px-3 py-2 rounded-xl bg-muted/30 font-mono text-xs select-all" data-testid="provisioning-token">{secret.value}</code>
              <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(secret.value); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* manual copy */ } }}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border/50">{copied ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />} Copy</button>
            </div>
            <p className="text-xs text-muted-foreground">Expires {new Date(secret.token.expiresAt).toLocaleString()} · {secret.token.maxUses} uses</p>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={stored} onChange={(e) => setStored(e.target.checked)} /> I have stored this token securely.</label>
            <div className="flex justify-end"><button type="button" disabled={!stored} onClick={close} className="px-4 py-2 text-sm font-semibold rounded-xl border border-border/50 disabled:opacity-50">Done</button></div>
          </>
        )}
      </div>
    </div>
  );
}

export function ProvisioningTokensManager({ isAdmin }: { isAdmin: boolean }) {
  const [tokens, setTokens] = useState<TokenView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await listTokensApi();
    if (!r.ok) { setError(r.message); return; }
    setError(null);
    setTokens(r.data.tokens);
  }, []);
  useEffect(() => { void load(); }, [load]);
  const active = useMemo(() => tokens?.filter((t) => t.state === 'active').length ?? 0, [tokens]);
  const revoke = async (t: TokenView) => {
    if (!window.confirm(`Revoke "${t.name}"? Devices that have not bootstrapped yet can no longer use it.`)) return;
    setBusyId(t.id);
    const r = await revokeTokenApi(t.id);
    setBusyId(null);
    if (!r.ok) { setError(r.message); return; }
    void load();
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{active} active token{active === 1 ? '' : 's'}. Tokens expire, have a use limit and can be revoked instantly.</p>
        <div className="flex gap-2">
          <button type="button" onClick={() => void load()} className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border/50"><RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Refresh</button>
          <button type="button" onClick={() => setCreating(true)} className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-brand-500/40"><Plus className="w-3.5 h-3.5" aria-hidden="true" /> New token</button>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      {!tokens ? <div className="h-24 rounded-xl bg-muted/20 animate-pulse" aria-busy="true" /> : tokens.length === 0 ? (
        <p className="text-sm text-muted-foreground py-6 text-center rounded-xl border border-dashed border-border/50">No tokens yet.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border/50">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground"><tr>
              <th scope="col" className="px-3 py-2 text-left">Batch</th><th scope="col" className="px-3 py-2 text-left">Scope</th>
              <th scope="col" className="px-3 py-2 text-right">Used</th><th scope="col" className="px-3 py-2 text-left">Expires</th>
              <th scope="col" className="px-3 py-2 text-left">State</th><th scope="col" className="px-3 py-2" />
            </tr></thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id} className="border-t border-border/30">
                  <td className="px-3 py-2"><p className="font-medium">{t.name}</p><p className="font-mono text-[11px] text-muted-foreground">{t.tokenPrefix}…</p></td>
                  <td className="px-3 py-2 text-xs">{[t.scope.names.project ?? 'All projects', t.scope.names.plant, t.scope.names.site].filter(Boolean).join(' › ')}{t.scope.names.boardProfile ? <span className="block text-muted-foreground">{t.scope.names.boardProfile}</span> : null}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{t.usedCount} / {t.maxUses}</td>
                  <td className="px-3 py-2 text-xs">{new Date(t.expiresAt).toLocaleString()}</td>
                  <td className="px-3 py-2"><span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${STATE_CLS[t.state]}`}>{t.state}</span></td>
                  <td className="px-3 py-2 text-right">
                    {t.state !== 'revoked' && (
                      <button type="button" onClick={() => revoke(t)} disabled={busyId === t.id} className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-red-500/30 text-red-700 dark:text-red-400 disabled:opacity-50">
                        {busyId === t.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <ShieldOff className="w-3.5 h-3.5" aria-hidden="true" />} Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && <CreateTokenDialog isAdmin={isAdmin} onClose={() => setCreating(false)} onCreated={() => void load()} />}
    </div>
  );
}
