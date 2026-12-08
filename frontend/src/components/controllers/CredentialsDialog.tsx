'use client';

/**
 * Issue / rotate MQTT credentials for a 4G controller (D3.2).
 *
 * Secret handling: the one-time password lives ONLY in this component's state. It is never put
 * in Redux, localStorage, sessionStorage, URLs or logs; it is not rendered into the DOM until the
 * user reveals it; and it is cleared when the dialog closes. SpaceIoT stores only a hash, so the
 * password cannot be shown again — the dialog cannot be dismissed until the user confirms they
 * have stored it.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, Eye, EyeOff, KeyRound, Loader2, X } from 'lucide-react';
import { CatalogHints, fetchControllerCatalog, issueCredentialsApi, IssuedCredentials } from '@/lib/controllerRegistryApi';
import { maskSecret } from '@/lib/controllerRegistry';
import { BoardProfileView, pickProfile } from '@/lib/boardProfiles';
import { listBoardProfilesApi } from '@/lib/provisioningApi';
import { ConfigHCard } from '@/components/fleet/ConfigHCard';

export interface CredentialsTarget {
  id: string;
  name: string;
  assetId: string | null;
  /** Credentials already exist → this is a rotation. */
  issued: boolean;
  /** Fleet commissioning: the controller's board revision and APN, for the manual-mode config.h. */
  boardProfileId?: string | null;
  apn?: string | null;
}

interface Props {
  target: CredentialsTarget;
  /** Called after the backend issued/rotated credentials (refresh the list; keep the dialog open). */
  onIssued: () => void;
  onClose: () => void;
}

const inputCls = 'w-full px-3 py-2 text-sm bg-card/80 border border-border/50 rounded-xl outline-none focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20';

/**
 * Module-level (audit P3): defined inside CredentialsDialog it was a new component type on every
 * render, so each re-render (e.g. the "Copied" state flip) unmounted and remounted the button and
 * dropped keyboard focus from it.
 */
function CopyButton({ label, value, copied, onCopy }: { label: string; value: string; copied: boolean; onCopy: (label: string, value: string) => void }) {
  return (
    <button type="button" onClick={() => onCopy(label, value)} aria-label={`Copy ${label}`} className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border/50 hover:bg-muted/40 shrink-0">
      {copied ? <Check className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

export function CredentialsDialog({ target, onIssued, onClose }: Props) {
  const titleId = useId();
  const rotating = target.issued;
  const expected = target.assetId ?? target.name;
  const [ack, setAck] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<IssuedCredentials | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [stored, setStored] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Manual-mode config.h (single device): profile list + broker hints, loaded once a password exists.
  const [profiles, setProfiles] = useState<BoardProfileView[] | null>(null);
  const [profileId, setProfileId] = useState(target.boardProfileId ?? '');
  const [hints, setHints] = useState<CatalogHints>({});
  useEffect(() => {
    if (!result || profiles) return;
    void (async () => {
      const [bp, cat] = await Promise.all([listBoardProfilesApi(), fetchControllerCatalog()]);
      const list = bp.ok ? bp.data.profiles.map(pickProfile).filter((p): p is BoardProfileView => p !== null) : [];
      setProfiles(list);
      setProfileId((id) => id || list.find((p) => p.isDefault)?.id || '');
      if (cat.ok) setHints({ broker: cat.data.broker });
    })();
  }, [result, profiles]);
  const profile = profiles?.find((p) => p.id === profileId) ?? null;

  // Drop the secret from memory on close/unmount.
  const close = useCallback(() => {
    setResult(null);
    setRevealed(false);
    onClose();
  }, [onClose]);
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current); }, []);

  // Escape closes only before a password exists; afterwards the user must confirm storage.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy && !result) close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, result, close]);

  const canSubmit = !busy && (rotating ? typed.trim() === expected : ack);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const r = await issueCredentialsApi(target.id);
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    setResult(r.data);
    onIssued();
  };

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(null), 2000);
    } catch {
      setError('Copy failed. Reveal the password and copy it manually.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy && !result) close(); }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} className={`w-full ${result ? "max-w-2xl" : "max-w-lg"} max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4`}>
        <header className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="p-2 rounded-lg bg-brand-500/10 border border-brand-500/20 shrink-0">
              <KeyRound className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold text-foreground">
                {result ? 'MQTT credentials — shown once' : rotating ? 'Rotate MQTT credentials' : 'Issue MQTT credentials'}
              </h2>
              <p className="text-xs text-muted-foreground break-words">{target.name}{target.assetId ? ` · ${target.assetId}` : ''}</p>
            </div>
          </div>
          {!result && (
            <button type="button" onClick={close} disabled={busy} aria-label="Close" className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/50 disabled:opacity-50">
              <X className="w-4 h-4" />
            </button>
          )}
        </header>

        {!result ? (
          <>
            {rotating ? (
              <div className="flex items-start gap-2 px-3 py-2 rounded-xl border border-amber-500/25 bg-amber-500/5 text-sm text-amber-700 dark:text-amber-400">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>Rotating replaces the current password. The controller will not be able to reconnect until its firmware is updated with the new password. The new password is shown once.</span>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                A new MQTT password is generated for this controller and shown <span className="font-semibold text-foreground">once</span>.
                SpaceIoT stores only a hash and cannot show it again. Have a secure place ready to store it.
              </p>
            )}
            {rotating ? (
              <div>
                <label htmlFor={`${titleId}-confirm`} className="block text-xs text-muted-foreground mb-1">
                  Type <span className="font-mono font-semibold text-foreground">{expected}</span> to confirm
                </label>
                <input id={`${titleId}-confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus autoComplete="off" className={inputCls} />
              </div>
            ) : (
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5" autoFocus />
                <span>I understand the password is shown only once.</span>
              </label>
            )}
            {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
              <button type="button" onClick={close} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 hover:bg-muted/40 disabled:opacity-50">Cancel</button>
              <button type="button" onClick={submit} disabled={!canSubmit} className={`inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-xl text-white disabled:opacity-50 disabled:cursor-not-allowed ${rotating ? 'bg-amber-600 hover:bg-amber-700' : 'bg-gradient-to-r from-brand-500 to-cyan-500'}`}>
                {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                {rotating ? 'Rotate credentials' : 'Issue credentials'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-start gap-2 px-3 py-2 rounded-xl border border-red-500/25 bg-red-500/5 text-sm text-red-700 dark:text-red-400">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
              <span>Store this password securely now. It will not be shown again. Do not share it in chat or email.</span>
            </div>
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-xs text-muted-foreground mb-1">Username / Client ID</dt>
                <dd className="flex items-center gap-2"><code className="flex-1 min-w-0 break-all px-3 py-2 rounded-xl bg-muted/30 font-mono text-[13px]">{result.credentials.username}</code><CopyButton label="username" value={result.credentials.username} copied={copied === 'username'} onCopy={copy} /></dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground mb-1">Password</dt>
                <dd className="flex items-center gap-2">
                  <code data-testid="credential-password" className="flex-1 min-w-0 break-all px-3 py-2 rounded-xl bg-muted/30 font-mono text-[13px] select-all">
                    {revealed ? result.credentials.password : maskSecret(result.credentials.password)}
                  </code>
                  <button type="button" onClick={() => setRevealed((v) => !v)} aria-pressed={revealed} aria-label={revealed ? 'Hide password' : 'Reveal password'} className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border/50 hover:bg-muted/40 shrink-0">
                    {revealed ? <EyeOff className="w-3.5 h-3.5" aria-hidden="true" /> : <Eye className="w-3.5 h-3.5" aria-hidden="true" />}
                    {revealed ? 'Hide' : 'Reveal'}
                  </button>
                  <CopyButton label="password" value={result.credentials.password} copied={copied === 'password'} onCopy={copy} />
                </dd>
              </div>
            </dl>
            <p className="text-xs text-muted-foreground">{result.note}</p>
            {result.broker.enforcement === 'manual' && result.broker.permissions && (
              <div className="text-xs">
                <p className="text-muted-foreground mb-1">Broker permissions for this credential (nothing else):</p>
                <ul className="space-y-0.5 font-mono">
                  {result.broker.permissions.map((p) => <li key={p.topic} className="break-all">{p.allow}: {p.topic}</li>)}
                </ul>
              </div>
            )}
            {profiles && (
              <div className="space-y-2">
                {!target.boardProfileId && (
                  <label className="flex items-center gap-2 text-xs">
                    <span className="text-muted-foreground">Board revision for config.h:</span>
                    <select value={profileId} onChange={(e) => setProfileId(e.target.value)} className="px-2 py-1 text-xs rounded-lg border border-border/50 bg-card dark:[color-scheme:dark]">
                      {profiles.filter((p) => p.status === 'active').map((p) => <option key={p.id} value={p.id}>{p.code} {p.hardwareRevision}</option>)}
                    </select>
                  </label>
                )}
                {profile && (
                  <ConfigHCard compact input={{
                    profile, mode: 'manual', ctrlId: result.credentials.username, mqttPassword: result.credentials.password,
                    mqttHost: hints.broker?.host ?? null, mqttPort: hints.broker?.port ?? null, apn: target.apn ?? null,
                    controllerLabel: [target.name, target.assetId].filter(Boolean).join(' · '),
                  }} />
                )}
              </div>
            )}
            {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={stored} onChange={(e) => setStored(e.target.checked)} className="mt-0.5" />
              <span>I have stored this password securely.</span>
            </label>
            <div className="flex justify-end">
              <button type="button" onClick={close} disabled={!stored} className="px-4 py-2 text-sm font-medium rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50 disabled:cursor-not-allowed">
                Done
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
