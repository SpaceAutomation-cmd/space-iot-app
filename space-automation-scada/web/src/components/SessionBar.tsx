import { useState, type FormEvent } from 'react';
import { CORE_URL, ENGINE_URL } from '../lib/config';
import { CoreAuthError, login, login2fa } from '../lib/coreAuth';
import type { StreamState } from '../lib/liveStream';
import { decodeToken, looksLikeJwt } from '../lib/session';
import type { EngineHealth, Me } from '../lib/types';

interface Props {
  token: string | null;
  me: Me | null;
  health: EngineHealth | null;
  streamState: StreamState;
  streamDetail: string | null;
  onToken: (token: string) => void;
  onSignOut: () => void;
}

function healthTone(h: EngineHealth | null): string {
  if (!h || typeof h.status !== 'string') return 'stale';
  return h.status === 'ok' ? 'good' : h.status === 'degraded' ? 'stale' : 'bad';
}

export function SessionBar({ token, me, health, streamState, streamDetail, onToken, onSignOut }: Props) {
  // Email + password sign-in is always the default tab.
  const [mode, setMode] = useState<'login' | 'paste'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pasted, setPasted] = useState('');
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const info = token ? decodeToken(token) : null;
  const expires = info?.exp ? new Date(info.exp * 1000) : null;
  const wsTone = streamState === 'CONNECTED' ? 'good' : streamState === 'DISCONNECTED' || streamState === 'AUTH_EXPIRED' ? 'bad' : 'stale';
  const wsLabel = streamState === 'CONNECTING' ? 'RECONNECTING' : streamState === 'AUTH_EXPIRED' ? 'SESSION EXPIRED' : streamState;

  async function submitLogin(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (tempToken) {
        onToken(await login2fa(tempToken, code.trim()));
        setTempToken(null);
      } else {
        const r = await login(email.trim(), password);
        if (r.kind === '2fa') setTempToken(r.tempToken);
        else onToken(r.token);
      }
      setPassword('');
      setCode('');
    } catch (err) {
      setError(err instanceof CoreAuthError ? err.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  }

  function submitPaste(e: FormEvent) {
    e.preventDefault();
    const t = pasted.trim().replace(/^Bearer\s+/i, '');
    if (!looksLikeJwt(t)) { setError('That does not look like a JWT access token'); return; }
    const d = decodeToken(t);
    if (d?.type && d.type !== 'access') { setError('Paste an ACCESS token (not a refresh or 2FA token)'); return; }
    setError(null);
    setPasted('');
    onToken(t);
  }

  return (
    <header className="session-bar">
      <div className="brand">
        <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="6" fill="#0b1220" stroke="#1e293b" /><path d="M6 22h20M10 22V12h12v10" stroke="#22d3ee" strokeWidth="2.5" fill="none" /></svg>
        <div>
          <div className="brand-name">SpaceIoT · Space Automation SCADA</div>
          <div className="brand-sub">Pump House HMI · Phase 1B</div>
        </div>
      </div>

      <div className="status-pills">
        <span className={`pill pill-${healthTone(health)}`} title={`${ENGINE_URL}/api/v1/scada/health`} data-testid="engine-health">
          ENGINE {health ? String(health.status ?? 'unknown').toUpperCase() : 'UNREACHABLE'}
          {health?.dependencies?.mongodb ? ` · DB ${String(health.dependencies.mongodb.status ?? health.dependencies.mongodb).toUpperCase()}` : ''}
        </span>
        <span className={`pill pill-${wsTone}`} title={streamDetail ?? undefined} data-testid="ws-state">WS {wsLabel}</span>
        <span className="pill pill-readonly" data-testid="readonly-indicator">🔒 READ-ONLY MODE (PHASE 1B)</span>
      </div>

      <div className="session">
        {token ? (
          <>
            <div className="who">
              <div>{me ? `${me.name} · ${me.role}` : 'Signed in'}</div>
              <div className="muted small">{expires ? `Token expires ${expires.toLocaleTimeString()}` : 'Token expiry unknown'}</div>
            </div>
            <button className="btn btn-ghost" onClick={onSignOut}>Sign out</button>
          </>
        ) : (
          <div className="auth-box">
            <div className="row gap small">
              <button type="button" className={mode === 'login' ? 'tab active' : 'tab'} data-testid="mode-login" aria-pressed={mode === 'login'}
                      onClick={() => { setMode('login'); setError(null); }}>Sign in (Email + Password)</button>
              <button type="button" className={mode === 'paste' ? 'tab active' : 'tab'} data-testid="mode-paste" aria-pressed={mode === 'paste'}
                      onClick={() => { setMode('paste'); setError(null); }}>Paste token</button>
            </div>
            {mode === 'login' && !CORE_URL ? (
              <div className="muted small" data-testid="login-disabled">Sign-in is off (VITE_SPACEIOT_CORE_URL is empty). Use Paste token.</div>
            ) : mode === 'login' ? (
              <form className="row gap" onSubmit={submitLogin} data-testid="login-form">
                {tempToken ? (
                  <input className="input" placeholder="6-digit authenticator code" value={code} onChange={(e) => setCode(e.target.value)}
                         inputMode="numeric" autoComplete="one-time-code" required />
                ) : (
                  <>
                    <input className="input" type="email" placeholder="SpaceIoT email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required data-testid="login-email" />
                    <input className="input" type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required data-testid="login-password" />
                  </>
                )}
                <button className="btn btn-primary" disabled={busy}>{busy ? '…' : tempToken ? 'Verify' : 'Sign in'}</button>
              </form>
            ) : (
              <form className="row gap" onSubmit={submitPaste} autoComplete="off" data-testid="paste-form">
                {/* type="text" + autoComplete="off": a password field would be filled by Chrome's password manager.
                    The value is masked with CSS (.token-input) instead. */}
                <input className="input mono token-input" type="text" name="spaceiot-access-token" id="spaceiot-access-token"
                       placeholder="Paste SpaceIoT access token (local dev)" value={pasted}
                       onChange={(e) => setPasted(e.target.value)} autoComplete="off" autoCorrect="off" autoCapitalize="off"
                       spellCheck={false} data-lpignore="true" data-1p-ignore="true" data-form-type="other"
                       aria-label="Access token" data-testid="token-input" />
                <button className="btn btn-primary">Use token</button>
              </form>
            )}
            {error && <div className="error-text small">{error}</div>}
          </div>
        )}
      </div>
    </header>
  );
}
