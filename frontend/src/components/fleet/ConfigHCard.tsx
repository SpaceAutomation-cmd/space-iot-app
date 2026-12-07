'use client';

/**
 * "ESP32 + EC200U-CN 4G — Sketch Configuration (config.h)" card. Same look as the Wi-Fi device
 * sketch card (AddDeviceModal), on an always-dark code surface. Secrets (one-time MQTT password,
 * provisioning token) are masked on screen until revealed; Copy and Download always contain the
 * real values. Nothing here is stored anywhere — the text lives only in this component.
 */
import { useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, Download, Eye, EyeOff } from 'lucide-react';
import {
  CONFIG_H_FILENAME, ConfigHInput, CodeToken, FIRMWARE_SKETCH_DIR, FIRMWARE_SKETCH_FILE, TokenKind, configHDownload, generateConfigH, hasPlaceholders,
  shortHash, tokenizeConfigLine,
} from '@/lib/boardProfiles';

const TOKEN_CLS: Record<TokenKind, string> = {
  comment: 'text-slate-500',
  directive: 'text-purple-400',
  macro: 'text-sky-300',
  string: 'text-amber-300',
  number: 'text-green-300',
  keyword: 'text-purple-400',
  plain: 'text-slate-200',
};

const mask = (v: string | null | undefined) => (v ? '*'.repeat(Math.min(Math.max(v.length, 8), 24)) : v);

/** The download is always named exactly config.h — the sketch includes it by that name. */
export function ConfigHCard({ input, compact = false }: { input: ConfigHInput; compact?: boolean }) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasSecret = !!(input.mqttPassword || input.provisioningToken);
  const full = useMemo(() => generateConfigH(input), [input]);
  const shown = useMemo(
    () => (revealed || !hasSecret ? full : generateConfigH({ ...input, mqttPassword: mask(input.mqttPassword), provisioningToken: mask(input.provisioningToken) })),
    [full, revealed, hasSecret, input],
  );
  const lines = useMemo(() => shown.trimEnd().split('\n').map(tokenizeConfigLine), [shown]);
  const placeholders = hasPlaceholders(full);

  const copy = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(full);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Copy failed. Use Download instead.');
    }
  };
  const download = () => {
    const file = configHDownload(full);
    const url = URL.createObjectURL(new Blob([file.text], { type: file.type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = file.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <section className="rounded-xl bg-sky-500/5 border border-sky-500/20 px-3 py-3 text-xs text-muted-foreground space-y-2" aria-label="Sketch configuration (config.h)">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold text-sky-700 dark:text-sky-400 flex items-center gap-1.5">
          📶 ESP32 + EC200U-CN 4G — Sketch Configuration (<code className="font-mono">config.h</code>)
        </p>
        <div className="flex items-center gap-1.5">
          {hasSecret && (
            <button type="button" onClick={() => setRevealed((v) => !v)} aria-pressed={revealed} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-border/60 hover:bg-muted/40">
              {revealed ? <EyeOff className="w-3.5 h-3.5" aria-hidden="true" /> : <Eye className="w-3.5 h-3.5" aria-hidden="true" />} {revealed ? 'Hide' : 'Reveal'}
            </button>
          )}
          <button type="button" onClick={copy} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-border/60 hover:bg-muted/40">
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />} {copied ? 'Copied' : 'Copy'}
          </button>
          <button type="button" onClick={download} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-sky-500/40 text-sky-700 dark:text-sky-300 hover:bg-sky-500/10">
            <Download className="w-3.5 h-3.5" aria-hidden="true" /> Download config.h
          </button>
        </div>
      </div>
      <p className="text-[11px]" data-testid="config-h-save-hint">
        Save directly into <code className="font-mono text-foreground">{FIRMWARE_SKETCH_DIR}/{CONFIG_H_FILENAME}</code> and open{' '}
        <code className="font-mono text-foreground">{FIRMWARE_SKETCH_FILE}</code> in Arduino IDE.
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px]">
        <span>Board <span className="font-mono text-foreground">{input.profile.code} {input.profile.hardwareRevision}</span></span>
        <span>Pinout hash <span className="font-mono text-foreground" title={input.profile.pinoutHash}>{shortHash(input.profile.pinoutHash)}</span></span>
        <span>Mode <span className="text-foreground">{input.mode === 'zero-touch' ? 'Zero-touch batch' : 'Single-device manual'}</span></span>
      </div>
      <pre className={`rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 font-mono text-[10.5px] leading-relaxed overflow-auto ${compact ? 'max-h-56' : 'max-h-96'}`} tabIndex={0} aria-label="config.h contents">
        {lines.map((tokens: CodeToken[], i) => (
          <div key={i} className="whitespace-pre">
            {tokens.length ? tokens.map((t, j) => <span key={j} className={TOKEN_CLS[t.kind]}>{t.text}</span>) : ' '}
          </div>
        ))}
      </pre>
      {placeholders && (
        <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          Still contains REPLACE placeholders — the firmware refuses to build until they are filled in.
        </p>
      )}
      {hasSecret && <p className="text-[11px]">Contains a secret. Download it straight to the flashing PC; do not paste it in chat or e-mail.</p>}
      {error && <p role="alert" className="text-red-700 dark:text-red-400">{error}</p>}
    </section>
  );
}
